import { join } from "node:path";
import { parseArgs } from "node:util";
import { browserConnectionsCreateRequest, type BrowserConnectionStatus, browserConnectionStatus } from "@nd-factory/contracts/machine-endpoint";
import { BROWSER_PURPOSE_MAX } from "@nd-factory/contracts/rows/local/browser-connections";
import { LOCAL_BROWSER_ORIGINS_MAX } from "@nd-factory/contracts/rows/users";
import { idOf } from "@nd-factory/contracts/ids";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { NOT_DELIVERED, type RelayReading, type RelayResultJobs, relayRequestsOf, relayAndWait, type RelayWait } from "./approval-triages.ts";
import { BROWSER_STATE_FILE, type BrowserState, readBrowserState } from "./browser-port.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import { failedFile, nextText, rejectedText } from "./rejected-requests.ts";
import { sleep as sleepFor } from "./state.ts";

// 手元の Chrome へつなぐコマンド `nd-browser`（docs/nd-factory/detail/nd-browser.md）。connect は、nd-approvals の返しと同じく
// 共有の場所（`/nd-relay/<コンテナ>/browser-connections/`）へ頼みを書き、nd ランタイムが API へ送って結果を書き戻す。
// つながったかは、コンテナの中の口が置く控え（browser-port.ts）で見る。つながっている間の status と close は、控えの口と話すだけで、nd ランタイムを通さない。
// つながっていないときの status だけは、直前に切れた理由と時刻を、connect と同じ道で API から読む

const REQUESTS_DIR = "browser-connections";
/** 頼みを受けた後、本人が「つなぐ」を押すのを待つ長さ（ミリ秒）。頼みの受け渡しの 60 秒と合わせ、AI のコマンドの時間の上限（2 分）に収める */
const CONNECT_WAIT_MS = 50_000;
const CONNECT_POLL_MS = 1_000;
/** 切れた理由を待つ長さ（ミリ秒）。nd ランタイムが頼みを読む間隔の 5 秒より十分に長く、答えない前の版でも status を長く待たせない */
const STATUS_WAIT_MS = 20_000;

const requestFile = browserConnectionsCreateRequest.pick({ purpose: true, origins: true }).extend({ request_id: z.uuid() });
/** 直前に切れた理由を読む頼み。前の版の nd ランタイムは形が違うものとして読まず、結果を返さない */
const statusFile = z.strictObject({ request_id: z.uuid(), op: z.literal("status") });
const askFile = z.union([requestFile, statusFile]);
/** コンテナの中の、まだ結果の無い頼み 1 件。session_id は、頼みを読んだコンテナから決める */
export type BrowserConnectionAsk = z.infer<typeof askFile> & { readonly session_id: string };

// 結果のファイル。unavailable は API がこの操作を持たないか出していない、restart はセッションの世代が分からない、failed は API が受けなかった
const connectResult = z.discriminatedUnion("result", [z.strictObject({ result: z.literal("asked"), connection_id: idOf("bcn") }), z.strictObject({ result: z.enum(["unavailable", "restart"]) }), failedFile]);
const statusResult = z.discriminatedUnion("result", [z.strictObject({ result: z.literal("status"), ...browserConnectionStatus.shape }), z.strictObject({ result: z.literal("unavailable") }), failedFile]);
export type BrowserConnectionOutcome = z.infer<typeof connectResult> | z.infer<typeof statusResult>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-browser connect --purpose <目的> [--origin <オリジン>]...
      利用者の PC の Chrome への接続を頼む。利用者が会話のカードで許可すると接続し、接続先の URL を出す。
      <目的> は利用者に見せる文（${BROWSER_PURPOSE_MAX} 字まで）。<オリジン> は開くサイトを利用者に見せるためのもので、https://staging.example.com の形で書く。付けなくても、どのサイトも開ける
  nd-browser status
      接続しているかと、接続先の URL を出す。接続していなければ、直前の接続が切れた理由と時刻を出す
  nd-browser close
      接続を切る`;

const USE = "Playwright の chromium.connectOverCDP(URL) に渡して使ってください";
const REFUSALS: Readonly<Record<"unavailable" | "restart", string>> = {
  unavailable: `PC の Chrome への接続は、この nd-factory ではまだ使えません。${nextText("none")}`,
  restart: "このセッションでは、PC の Chrome への接続をまだ使えません。セッションを再起動すると使えます",
};

const ASK_AGAIN = "まだ使うなら、nd-browser connect で頼み直してください";
const ASK_USER = "頼み直す前に、続けてよいかを利用者に確認してください";
const TELL_USER = "利用者に伝えてください";
const WAITING = "利用者の許可を待っている頼みがあります。頼み直さずに待ってください";
/** 切れた理由ごとの、起きたことと、AI が次にすること */
const END_REASONS: Readonly<Record<NonNullable<BrowserConnectionStatus["ended"]>["reason"], readonly [happened: string, next: string]>> = {
  refused: ["利用者が接続を許可しませんでした", ASK_USER],
  busy: ["別の nd-factory のページが Chrome に接続していました", "そのページで切断するよう利用者に伝えてから、頼み直してください"],
  page: ["利用者が nd-factory のページで切断したか、別の接続に切り替えました", ASK_USER],
  finished: ["nd-browser close で使い終わりました", "また使うなら、nd-browser connect で頼んでください"],
  icon: ["利用者が拡張機能のアイコンから切断しました", ASK_USER],
  banner: ["利用者が Chrome の帯の「キャンセル」で切断しました", ASK_USER],
  failed: ["拡張機能かページの誤りで切れました", ASK_AGAIN],
  // idle と max_duration は、前の版の API が切った接続の行にだけ残る。今は時間では切らない
  idle: ["前のバージョンの nd-factory が、15 分間操作がなかったので切りました。今は、時間では切れません", ASK_AGAIN],
  max_duration: ["前のバージョンの nd-factory が、接続してから 8 時間が過ぎたので切りました。今は、時間では切れません", ASK_AGAIN],
  lost: ["中継の接続が切れました（ページを閉じたか読み直した・通信が切れた・nd ランタイムが更新された・nd-browser close で切った、のどれか）", ASK_AGAIN],
  unreachable: ["nd ランタイムが時間のうちに接続を受け取りませんでした", ASK_AGAIN],
  replaced: ["同じ接続が再接続されました", "少し待ってから nd-browser status で確認してください"],
  session: ["セッションが停止したので切れました", ASK_AGAIN],
  team: ["このPCでチームを使用しなくなったか、利用者がチームのメンバーでなくなったので切れました", TELL_USER],
  sign_out: ["利用者がサインアウトしたので切れました", "利用者がもう一度サインインした後に頼み直してください"],
  machine: ["このPCの登録が解除されたので切れました", TELL_USER],
  browser: ["利用者がこの Chrome の登録を削除したので切れました", ASK_USER],
};

export type NdBrowserDeps = RelayWait & { readonly relayRoot?: string; readonly statePath?: string };

/** 控えの口へ、合言葉つきの URL で話す。返事が無いか断られたら偽 */
async function speak({ url }: BrowserState, method: "GET" | "DELETE"): Promise<boolean> {
  try {
    // eslint-disable-next-line no-restricted-globals -- 外部ではなく、同じコンテナの中のループバックの口と話す
    return (await fetch(url.replace(/^ws:/, "http:"), { method, signal: AbortSignal.timeout(5_000) })).ok;
  } catch {
    return false;
  }
}

/** 今つながっている接続。控えが残っていても、口が動いていなければ null */
async function connected(statePath: string): Promise<BrowserState | null> {
  const state = await readBrowserState(statePath);
  return state !== null && (await speak(state, "GET")) ? state : null;
}

async function connect(args: readonly string[], io: Io, deps: NdBrowserDeps, statePath: string): Promise<number> {
  const usage = (problem: string): number => {
    io.err(problem);
    io.err(USAGE);
    return 2;
  };
  let values;
  try {
    values = parseArgs({ args: [...args], options: { origin: { type: "string", multiple: true }, purpose: { type: "string" } }, allowPositionals: false, strict: true }).values;
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
  // オリジンは利用者に見せるだけなので、上限を超えても断らず、後に書いたものを残す
  const item = requestFile.safeParse({ request_id: newIdempotencyKey(createClock()), purpose: values.purpose ?? "", origins: (values.origin ?? []).slice(-LOCAL_BROWSER_ORIGINS_MAX) });
  if (!item.success) return usage(`頼む内容の形が違います: ${item.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("、")}`);
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-browser は、セッションのコンテナの中で実行します");
    return 1;
  }
  const outcome = await relayAndWait(join(place.dir, REQUESTS_DIR), item.data, connectResult, deps);
  if (outcome?.result !== "asked") {
    io.err(outcome === null ? NOT_DELIVERED : outcome.result === "failed" ? `頼めませんでした: ${rejectedText(outcome)}` : REFUSALS[outcome.result]);
    return 1;
  }
  const before = await connected(statePath);
  if (before?.connection_id === outcome.connection_id) {
    io.out(`もう接続しています。どのサイトも、この URL のまま開けます: ${before.url}\n${USE}`);
    return 0;
  }
  const sleep = deps.sleep ?? sleepFor;
  for (let waited = 0; waited < (deps.waitMs ?? CONNECT_WAIT_MS); waited += deps.pollMs ?? CONNECT_POLL_MS) {
    const state = await connected(statePath);
    if (state?.connection_id === outcome.connection_id) {
      io.out(`接続しました: ${state.url}\n${USE}`);
      return 0;
    }
    await sleep(deps.pollMs ?? CONNECT_POLL_MS);
  }
  io.err("頼みを出しましたが、まだ接続していません。利用者が会話のカードで許可すると接続します。その後に nd-browser status で URL を読んでください");
  return 1;
}

/** つながっていないときの status に足す文。直前に切れた理由と時刻を、nd ランタイムに頼んで読む。URL・ページの中身・オリジンは出さない */
async function lastEnd(io: Io, deps: NdBrowserDeps): Promise<readonly string[]> {
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) return [];
  const item = { request_id: newIdempotencyKey(createClock()), op: "status" } satisfies z.infer<typeof statusFile>;
  const outcome = await relayAndWait(join(place.dir, REQUESTS_DIR), item, statusResult, { ...deps, waitMs: deps.waitMs ?? STATUS_WAIT_MS });
  if (outcome?.result !== "status") {
    const why = outcome === null ? "" : `: ${outcome.result === "failed" ? rejectedText(outcome) : REFUSALS[outcome.result]}`;
    return [`直前の接続が切れた理由は読めませんでした${why}`];
  }
  const { ended, waiting } = outcome;
  if (ended === null) return waiting ? [WAITING] : [];
  const [happened, next] = END_REASONS[ended.reason];
  return [`直前の接続が切れた時刻: ${ended.ended_at}`, `理由: ${happened}`, waiting ? WAITING : next];
}

/** `nd-browser connect|status|close`。終了コード: 0 済んだ・1 つながっていないか断られた・2 引数の誤り */
export async function ndBrowserCommand(args: readonly string[], io: Io, deps: NdBrowserDeps = {}): Promise<number> {
  const [action, ...rest] = args;
  const statePath = deps.statePath ?? BROWSER_STATE_FILE;
  if (action === "connect") return await connect(rest, io, deps, statePath);
  if ((action !== "status" && action !== "close") || rest.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const state = await connected(statePath);
  if (state === null) {
    io.err("接続していません");
    if (action === "status") for (const line of await lastEnd(io, deps)) io.err(line);
    return 1;
  }
  if (action === "status") {
    io.out(`接続しています: ${state.url}\n${USE}`);
    return 0;
  }
  const closed = await speak(state, "DELETE");
  if (closed) io.out("接続を切りました");
  else io.err("接続を切れませんでした。nd-browser status で確認してください");
  return closed ? 0 : 1;
}

// ---- nd ランタイムの側 ----

/** 読んだもののうち、まだ結果の無い頼み。頼んだセッションは、頼みを読んだコンテナにする */
export function browserConnectionAsksOf(reading: RelayReading): BrowserConnectionAsk[] {
  return relayRequestsOf(reading, REQUESTS_DIR, askFile).map((item) => ({ ...item, session_id: reading.container_id }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeBrowserConnectionOutcome(jobs: RelayResultJobs, sessionId: string, requestId: string, outcome: BrowserConnectionOutcome): Promise<boolean> {
  return await jobs.write_relay_result({ session_id: sessionId, dir: REQUESTS_DIR, request_id: requestId, outcome });
}
