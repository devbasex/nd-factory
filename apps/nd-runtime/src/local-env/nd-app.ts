import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { localEnvStatus } from "@nd-factory/contracts/rows/local/local-envs";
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
/** 起こすのを待つ長さ。イメージの組み立て（30 分）と、サービスが応えるまで（15 分）が収まる */
const UP_WAIT_MS = 60 * 60_000;
/** 止める・消すのを待つ長さ。起こしている途中なら、起き終わってから行う */
const CHANGE_WAIT_MS = 60 * 60_000;

/** `path` は、コードを写すリポジトリの根 */
const requestFile = z.discriminatedUnion("op", [
  z.strictObject({ request_id: z.uuid(), op: z.literal("up"), definition: z.unknown(), path: z.string().startsWith(`${WORK}/`).max(4096) }),
  z.strictObject({ request_id: z.uuid(), op: z.enum(["status", "stop", "remove"]) }),
]);
export type NdAppAsk = z.infer<typeof requestFile>;

const refusal = z.enum([...LOCAL_ENV_FAILURE_CODES, "feature_off", "no_project", "machine_stopped", "storage_reserving", "error"]);
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("status"), env: localEnvStatus }),
  z.strictObject({ result: z.literal("removed") }),
  z.strictObject({ result: z.literal("refused"), code: refusal, details: z.array(z.string()) }),
]);
export type NdAppOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-app up             リポジトリの ${DEFINITION_FILE} で検証環境を立ち上げ、今のコードを写す。終わるまで待つ
  nd-app status [--json] 状態を出す
  nd-app open           同じ PC から開く URL を出す
  nd-app stop           止める（データは残る）
  nd-app remove         データも消す（戻せない）
検証環境は、プロジェクトと PC の組に 1 つで、同じプロジェクトのほかのセッションと共に使う。1 時間使わないか、最後のセッションが止まると止まる`;

const REFUSALS: Readonly<Record<z.infer<typeof refusal>, string>> = {
  definition: `${DEFINITION_FILE} の形が違います`,
  undeclared_volume: "イメージが宣言するデータの置き場が、volumes にも caches にもありません",
  dockerfile: "Dockerfile を使えません",
  image_failed: "イメージを用意できませんでした",
  copy_failed: "コードを写せませんでした",
  code_too_large: "コードが大きすぎます（上限のバイト数）",
  port_taken: "前に使っていたポートを、PC のほかのプログラムが使っています",
  start_failed: "起動できませんでした",
  memory_limit: "memory_mb の合計が上限を超えています",
  too_many: "同時に動かせる検証環境は 2 つまでです。動いているもの",
  images_too_large: "イメージの合計が上限を超えています",
  storage_short: "PC のストレージの空きが足りないので、立ち上げられません",
  code_missing: "写したコードがありません。nd-app up で、今のコードを写してください",
  docker_failed: "PC の Docker の操作に失敗しました",
  feature_off: "検証環境の機能は、まだ使えません",
  no_project: "このセッションのプロジェクトがまだ分かりません。始めた直後なら、1 分ほど待ってもう一度実行してください",
  machine_stopped: "PC を休ませているので、立ち上げられません",
  storage_reserving: "PC のディスクの空き容量を確保している途中なので、立ち上げられません",
  error: "nd ランタイムで想定外の失敗が起きました",
};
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
  else if (outcome.result === "refused") io.err([`${REFUSALS[outcome.code]}${outcome.details.length === 0 ? "" : ":"}`, ...outcome.details].join("\n"));
  if (outcome === null || outcome.result === "refused") return 1;
  if (outcome.result === "removed") {
    io.out("検証環境を、データも含めて消しました");
    return 0;
  }
  const { env } = outcome;
  if (operation !== "open") {
    for (const line of isJson ? [JSON.stringify(env)] : statusLines(env)) io.out(line);
    return 0;
  }
  if (env.state !== "running" || env.urls.local === null) {
    io.err(`検証環境は動いていません（${STATES[env.state]}）。nd-app up で立ち上げてください`);
    return 1;
  }
  io.out(env.urls.local);
  io.err("初めて開くときは、利用者がフロントの「アプリを開く」を押す。開いたタブがあれば、新しいタブを開かずにそのタブを操作する");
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
  const ask = async (item: NdAppAsk, waitMs?: number): Promise<NdAppOutcome | null> => await relayAndWait(join(place.dir, REQUESTS_DIR), item, resultFile, { ...(waitMs === undefined ? {} : { waitMs }), ...deps });
  const newId = (): string => newIdempotencyKey(createClock());

  const repository = operation === "up" ? await readRepository(deps.git ?? createCommandRunner("git", io.env), deps.read ?? (async (path) => await readFile(path, "utf8"))) : null;
  if (typeof repository === "string") {
    io.err(repository);
    return 1;
  }
  // 長く待つ操作の前に、nd ランタイムが答えるかを短い待ちで確かめる
  const now = await ask({ request_id: newId(), op: "status" });
  if (operation === "status" || operation === "open" || now?.result !== "status") return show(operation, now, isJson, io);
  const done = repository === null ? await ask({ request_id: newId(), op: operation as "stop" | "remove" }, CHANGE_WAIT_MS) : await ask({ request_id: newId(), op: "up", ...repository }, UP_WAIT_MS);
  return show(operation, done, isJson, io);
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
