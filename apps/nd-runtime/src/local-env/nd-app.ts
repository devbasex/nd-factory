import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { capacity } from "@nd-factory/contracts/capacity";
import { LOCAL_ENV_ROUTES, type LocalEnvDevice, type LocalEnvRoute, sshForwardCommand, wslForwardCommand } from "@nd-factory/contracts/local-env-routes";
import { type LOCAL_ENV_CAPACITY_CODES, localEnvStatus } from "@nd-factory/contracts/rows/local/local-envs";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { NOT_DELIVERED, type RelayReading, type RelayResultJobs, relayAndWait, relayRequestsOf, type RelayWait } from "../approval-triages.ts";
import { RELAY_ROOT } from "../collect.ts";
import { type CommandRunner, createCommandRunner } from "../command.ts";
import { containerPlace } from "../hook.ts";
import type { Io } from "../io.ts";
import { LOCAL_ENV_FAILURE_CODES } from "./containers.ts";
import type { LocalEnvStatus } from "./records.ts";
import { WORK } from "../session-containers.ts";

// セッションの中のコマンド `nd-app`（docs/nd-factory/local-environment.md の「NDF との分担」）。nd-session-message と同じく共有の場所
// （`/nd-relay/<コンテナ>/local-envs/`）へ頼みを書き、nd ランタイムが PC の Docker で行って結果を書き戻す。
// 受付の合言葉は返さない（受け取るのは、フロントで開く本人だけ）

const REQUESTS_DIR = "local-envs";
const DEFINITION_FILE = join(".ndf", "local-env.json");
/** 頼みの大きさの上限。共有の場所から読む長さ（approval-triages.ts）に収める */
const DEFINITION_BYTES_MAX = 200_000;
/** 起こすのを待つ長さ。上限が空くまでの 2 時間と、イメージの組み立て（30 分）・サービスが応えるまで（15 分）が収まる */
const UP_WAIT_HOURS = 3;
const UP_WAIT_MS = UP_WAIT_HOURS * 60 * 60_000;
/** 起こすのを待つ間に、上限が空くのを待っているかを見る間隔 */
const WAITING_CHECK_MS = 10_000;
/** 止める・消すのを待つ長さ。起こしている途中なら、起き終わってから行う */
const CHANGE_WAIT_MS = 60 * 60_000;

/** `path` は、コードを写すリポジトリの根 */
const requestFile = z.discriminatedUnion("op", [
  z.strictObject({ request_id: z.uuid(), op: z.literal("up"), definition: z.unknown(), path: z.string().startsWith(`${WORK}/`).max(4096) }),
  z.strictObject({ request_id: z.uuid(), op: z.enum(["status", "stop", "remove"]) }),
]);
export type NdAppAsk = z.infer<typeof requestFile>;

const refusal = z.enum([...LOCAL_ENV_FAILURE_CODES, "feature_off", "no_project", "machine_stopped", "storage_reserving", "wait_ended", "error"]);
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("status"), env: localEnvStatus, running: z.array(z.string()).optional() }),
  z.strictObject({ result: z.literal("removed") }),
  z.strictObject({ result: z.literal("refused"), code: refusal, details: z.array(z.string()), capacity: capacity.optional() }),
]);
export type NdAppOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-app up             リポジトリの ${DEFINITION_FILE} で検証環境を立ち上げ、今のコードを写す。終わるまで待つ。上限が空くのを待つときは、空いたら自動で続ける
  nd-app status [--json] 状態を出す
  nd-app open           同じ PC から開く URL と、ほかの端末から開く道を試す順に出す
  nd-app stop           止める（データは残る）
  nd-app remove         データも消す（戻せない）
検証環境は、プロジェクトと PC の組に 1 つで、同じプロジェクトのほかのセッションと共に使う。1 時間使わないか、最後のセッションが止まると止まる`;

const REFUSALS: Readonly<Record<z.infer<typeof refusal>, string>> = {
  definition: `${DEFINITION_FILE} の形が違います`,
  undeclared_volume: "イメージが宣言するデータの置き場が、volumes にも caches にもありません",
  dockerfile: "Dockerfile を使えません",
  image_failed: "イメージを用意できませんでした",
  copy_failed: "コードを写せませんでした",
  code_too_large: "コードの大きさが上限を超えています",
  port_taken: "前に使っていたポートを、PC のほかのプログラムが使っています",
  start_failed: "起動できませんでした",
  memory_limit: "memory_mb の合計が上限を超えています",
  too_many: "同時に動かせる検証環境は 2 つまでです。動いているもの",
  images_too_large: "イメージの合計が上限を超えています",
  storage_short: "PC のストレージの空きが足りないので、立ち上げられません",
  storage_recovering: "PC のストレージの空きは足りましたが、段階が戻るのを待っています",
  code_missing: "写したコードがありません。nd-app up で、今のコードを写してください",
  docker_failed: "PC の Docker の操作に失敗しました",
  serve_left: "検証環境に張った Tailscale の serve を外せませんでした。PC の Tailscale を動かしてから、もう一度実行してください",
  feature_off: "検証環境の機能は、まだ使えません",
  no_project: "このセッションのプロジェクトがまだ分かりません。始めた直後なら、1 分ほど待ってもう一度実行してください",
  machine_stopped: "PC を休ませているので、立ち上げられません",
  storage_reserving: "PC のディスクの空き容量を確保している途中なので、立ち上げられません",
  wait_ended: "止める操作かセッションの停止で、待っていた頼みを取り下げました",
  error: "nd ランタイムで想定外の失敗が起きました",
};
/** 上限ごとの減らし方 */
const REDUCES: Readonly<Record<(typeof LOCAL_ENV_CAPACITY_CODES)[number], string>> = {
  memory_limit: `${DEFINITION_FILE} の services の memory_mb を減らしてください`,
  images_too_large: "小さいイメージに替えるか、サービスを減らしてください",
  code_too_large: "使わない大きなファイルを消すか、.gitignore に足してください",
  storage_short: "PC の使わないファイルやイメージを消して、空きを増やしてください",
};
const isReducible = (code: string): code is keyof typeof REDUCES => Object.hasOwn(REDUCES, code);
const capacityLines = ({ code, capacity: reached }: Extract<NdAppOutcome, { result: "refused" }>): string[] =>
  reached === undefined || !isReducible(code) ? [] : [`今の値: ${reached.now} ${reached.unit}、上限: ${reached.limit} ${reached.unit}`, `減らし方: ${REDUCES[code]}`];
const WAITS: Readonly<Record<NonNullable<LocalEnvStatus["waiting"]>["code"], string>> = {
  storage_reserving: "PC のディスクの空き容量を確保しているので、終わるのを待っています",
  storage_recovering: "PC のストレージの空きは足りたので、段階が戻るのを待っています",
  too_many: "同時に動かせる検証環境は 2 つまでなので、どれかが止まるのを待っています",
};
const waitingLine = ({ env: { waiting }, running = [] }: Extract<NdAppOutcome, { result: "status" }>): string | null =>
  waiting === undefined ? null : `${WAITS[waiting.code]}${running.length === 0 ? "" : `（動いているもの: ${running.join("・")}）`}。${waiting.resumes ? "空いたら自動で続けるので、頼み直さずに待ってください" : "空いたら、もう一度頼むと動きます"}`;
const STATES: Readonly<Record<LocalEnvStatus["state"], string>> = { preparing: "準備中", running: "動作中", stopped: "停止中", failed: "起動できません" };
const REASONS: Readonly<Record<NonNullable<LocalEnvStatus["reason"]>, string>> = {
  user: "止める操作",
  last_session: "最後のセッションが止まった",
  idle: "1 時間使わなかった",
  machine: "PC を休ませたか、PC か Docker が再起動した",
  storage: "ストレージの空きが少ない",
};

const statusLines = ({ name, state, reason, memory_mb, urls, code_at }: LocalEnvStatus): string[] => [
  `${name}: ${STATES[state]}${reason === null ? "" : `（${REASONS[reason]}。データは残っている）`}`,
  ...(memory_mb === null ? [] : [`メモリ: ${memory_mb.total} MB（うち DB ${memory_mb.db} MB）`]),
  ...(code_at === null ? [] : [`コードを写した時刻: ${code_at}`]),
  ...(state === "running" && urls.local !== null ? [`URL: ${urls.local}`] : []),
];

/** 道ごとの案内。SSH の宛先は会話に書かせず、本人がターミナルで埋める */
const ROUTE_GUIDES: Readonly<Record<LocalEnvRoute, (port: number, tailnet: string | null) => string>> = {
  ssh: (port) => `SSH のポートフォワード（所有PC へ SSH で入れるとき）。利用者が、手元のターミナルで <宛先> を書き替えて打つ:
     ${sshForwardCommand({ port })}
     Windows に ssh が無ければ、PowerShell で WSL の中の ssh を使う:
     ${wslForwardCommand({ port })}
     何も出ずに待ったままならつながっている。フロントの「アプリを開く」を押し、どこで見ているかを聞かれたら「このPC で動いている」を選ぶ（前に「別の PC で見ている」と答えていたら、「くわしく」の「選び直す」で消してから押す）
     「Address already in use」と出たら、手元で ${port} を使っているプログラムを止めて打ち直す`,
  tailscale: (_port, tailnet) => `すでに入っている Tailscale（所有PC と手元の端末の両方に入り、同じアカウントのとき）。${tailnet === null ? "今は Tailscale の URL が無いので、この道では開けない。次へ進む" : `開く URL: ${tailnet}`}`,
  enable_ssh: () => "所有PC の SSH を有効にして、SSH のポートフォワードへ戻る。同じネットワークから入れる口が増えるので、そのことを先に伝え、利用者が選んだときだけ進む",
  ssh_app: (port) => `ポートを転送できる SSH のアプリ（すでに使っているときだけ）。手元の ${port} を、所有PC の 127.0.0.1:${port} へ転送する。フロントの「アプリを開く」は、スマートフォンではまだアプリを開けないので、今は次へ進む`,
  install_tailscale: (_port, tailnet) => `Tailscale を両方の端末に入れ、同じアカウントでログインして、Tailscale の道へ戻る${tailnet === null ? "。今は Tailscale の URL が無いので、入れても開けない" : ""}`,
};
const DEVICES: Readonly<Record<LocalEnvDevice, string>> = { pc: "別の PC から", phone: "スマートフォンから" };

/** `nd-app open` の、URL に添える次の一手。順はフロントと同じ元（local-env-routes.ts）から取る */
const openGuide = (local: string, tailnet: string | null): string =>
  [
    "この URL は、検証環境が動いている PC（所有PC）のブラウザーでだけ、そのまま開ける",
    "初めて開くときは、利用者がフロントの「アプリを開く」を押す。開いたタブがあれば、新しいタブを開かずにそのタブを操作する",
    "ほかの端末で見ているなら、次の順に 1 つずつ案内し、開けなければ次へ進む。SSH の宛先・パスワード・鍵は、会話に書かせない",
    ...(Object.keys(DEVICES) as LocalEnvDevice[]).flatMap((device) => [
      `${DEVICES[device]}:`,
      ...LOCAL_ENV_ROUTES[device].map((route, index) => `  ${index + 1}. ${ROUTE_GUIDES[route](Number(new URL(local).port), tailnet)}`),
    ]),
    "どれでも開けなければ、所有PC のブラウザーで開くか、AI が表示を撮って見せる",
  ].join("\n");

const OPERATIONS = ["up", "status", "open", "stop", "remove"] as const;
type Operation = (typeof OPERATIONS)[number];
const isOperation = (word: string | undefined): word is Operation => (OPERATIONS as readonly (string | undefined)[]).includes(word);

/** 今いるリポジトリの根と、その環境定義。無ければ理由の文 */
async function readRepository(git: CommandRunner, read: (path: string) => Promise<string>): Promise<{ readonly path: string; readonly definition: unknown } | string> {
  const found = await git(["rev-parse", "--show-toplevel"]).catch(() => null);
  const path = found?.stdout.trim() ?? "";
  if (found?.code !== 0 || path === "") return "リポジトリの中で実行してください";
  if (!path.startsWith(`${WORK}/`)) return `${WORK} の下のリポジトリで実行してください`;
  const text = await read(join(path, DEFINITION_FILE)).catch(() => null);
  if (text === null) return `${join(path, DEFINITION_FILE)} がありません`;
  if (Buffer.byteLength(text) > DEFINITION_BYTES_MAX) return `${DEFINITION_FILE} が大きすぎます（${DEFINITION_BYTES_MAX} バイトまで）`;
  try {
    return { path, definition: JSON.parse(text) as unknown };
  } catch {
    return `${DEFINITION_FILE} を JSON として読めません`;
  }
}

/** 結果を出し、終了コードを返す */
function show(operation: Operation, outcome: NdAppOutcome | null, isJson: boolean, io: Io): number {
  if (outcome === null) io.err(NOT_DELIVERED);
  else if (outcome.result === "refused") io.err([`${REFUSALS[outcome.code]}${outcome.details.length === 0 ? "" : ":"}`, ...outcome.details, ...capacityLines(outcome)].join("\n"));
  if (outcome === null || outcome.result === "refused") return 1;
  if (outcome.result === "removed") {
    io.out("検証環境を、データも含めて消しました");
    return 0;
  }
  const { env } = outcome;
  if (operation !== "open") {
    const waiting = waitingLine(outcome);
    for (const line of isJson ? [JSON.stringify(env)] : [...statusLines(env), ...(waiting === null ? [] : [waiting])]) io.out(line);
    return 0;
  }
  if (env.state !== "running" || env.urls.local === null) {
    io.err(`検証環境は動いていません（${STATES[env.state]}）。nd-app up で立ち上げてください`);
    return 1;
  }
  io.out(env.urls.local);
  io.err(openGuide(env.urls.local, env.urls.tailnet));
  return 0;
}

/** `nd-app up|status|open|stop|remove`。終了コード: 0 できた・1 できなかったか結果が届かない・2 引数の誤り */
export async function ndAppCommand(args: readonly string[], io: Io, deps: RelayWait & { relayRoot?: string; git?: CommandRunner; read?: (path: string) => Promise<string> } = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: { json: { type: "boolean" } }, allowPositionals: true, strict: true });
  } catch {
    parsed = null;
  }
  const [operation, ...rest] = parsed?.positionals ?? [];
  const isJson = parsed?.values.json === true;
  if (!isOperation(operation) || rest.length > 0 || (isJson && operation !== "status")) {
    io.err(USAGE);
    return 2;
  }
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-app は、セッションのコンテナの中で実行します");
    return 1;
  }
  const ask = async (item: NdAppAsk, waitMs?: number, whileWaiting?: RelayWait["whileWaiting"]): Promise<NdAppOutcome | null> => await relayAndWait(join(place.dir, REQUESTS_DIR), item, resultFile, { ...(waitMs === undefined ? {} : { waitMs }), ...(whileWaiting === undefined ? {} : { whileWaiting }), ...deps });
  const newId = (): string => newIdempotencyKey(createClock());

  /** 起こす。上限が空くのを待っている間は、そのことを出す。待ち切れなければ、頼みを取り下げて "waited" を返す */
  const up = async (given: { readonly path: string; readonly definition: unknown }): Promise<NdAppOutcome | null | "waited"> => {
    let shown: string | null = null;
    const whileWaiting = async (waitedMs: number): Promise<void> => {
      if (waitedMs === 0 || waitedMs % WAITING_CHECK_MS !== 0) return;
      const now = await ask({ request_id: newId(), op: "status" });
      // 読めなければ、前に出したままにする
      if (now?.result !== "status") return;
      const line = waitingLine(now);
      if (line !== null && line !== shown) io.err(line);
      shown = line;
    };
    const outcome = await ask({ request_id: newId(), op: "up", ...given }, UP_WAIT_MS, whileWaiting);
    if (outcome !== null || shown === null) return outcome;
    io.err(`${UP_WAIT_HOURS} 時間待っても空かなかったので、頼みを取り下げました。空いてから、もう一度実行してください`);
    return "waited";
  };

  const repository = operation === "up" ? await readRepository(deps.git ?? createCommandRunner("git", io.env), deps.read ?? (async (path) => await readFile(path, "utf8"))) : null;
  if (typeof repository === "string") {
    io.err(repository);
    return 1;
  }
  // 長く待つ操作の前に、nd ランタイムが答えるかを短い待ちで確かめる
  const now = await ask({ request_id: newId(), op: "status" });
  if (operation === "status" || operation === "open" || now?.result !== "status") return show(operation, now, isJson, io);
  const done = repository === null ? await ask({ request_id: newId(), op: operation as "stop" | "remove" }, CHANGE_WAIT_MS) : await up(repository);
  return done === "waited" ? 1 : show(operation, done, isJson, io);
}

// ---- nd ランタイムの側 ----

/** 読んだもののうち、まだ結果の無い頼み */
export const ndAppAsksOf = (reading: RelayReading): NdAppAsk[] => relayRequestsOf(reading, REQUESTS_DIR, requestFile);

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export const writeNdAppOutcome = async (jobs: RelayResultJobs, sessionId: string, requestId: string, outcome: NdAppOutcome): Promise<boolean> =>
  await jobs.write_relay_result({ session_id: sessionId as Parameters<RelayResultJobs["write_relay_result"]>[0]["session_id"], dir: REQUESTS_DIR, request_id: requestId, outcome });

const ENTRY = "/usr/local/bin/nd-app";
/** コンテナに `nd-app` の入口を置くか消す `docker` の引数。機能を使えない間は置かない（NDF は、入口があればほかの道を使わない） */
export const ndAppEntryArgs = (container: string, isOn: boolean): readonly string[] => [
  ...["exec", "--user", "0", container, "sh", "-c"],
  isOn ? `printf '#!/bin/sh\\nexec bash /opt/nd-session/session.sh runtime nd-app "$@"\\n' > ${ENTRY}.new && chmod 755 ${ENTRY}.new && mv -f ${ENTRY}.new ${ENTRY}` : `rm -f ${ENTRY}`,
];
