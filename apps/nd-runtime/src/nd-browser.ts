import { join } from "node:path";
import { parseArgs } from "node:util";
import { browserConnectionsCreateRequest } from "@nd-factory/contracts/machine-endpoint";
import { BROWSER_PURPOSE_MAX } from "@nd-factory/contracts/rows/local/browser-connections";
import { idOf } from "@nd-factory/contracts/ids";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { NOT_DELIVERED, readRelayRequests, relayAndWait, type RelayWait, writeRelayResult } from "./approval-triages.ts";
import { BROWSER_STATE_FILE, type BrowserState, readBrowserState } from "./browser-port.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { sleep as sleepFor } from "./state.ts";

// 手元の Chrome へつなぐコマンド `nd-browser`（docs/nd-factory/detail/nd-browser.md）。connect は、nd-approvals の返しと同じく
// 共有の場所（`/nd-relay/<コンテナ>/browser-connections/`）へ頼みを書き、nd ランタイムが API へ送って結果を書き戻す。
// つながったかは、コンテナの中の口が置く控え（browser-port.ts）で見る。status と close は、控えの口と話すだけで、nd ランタイムを通さない

const REQUESTS_DIR = "browser-connections";
/** 頼みを受けた後、本人が「つなぐ」を押すのを待つ長さ（ミリ秒）。頼みの受け渡しの 60 秒と合わせ、AI のコマンドの時間の上限（2 分）に収める */
const CONNECT_WAIT_MS = 50_000;
const CONNECT_POLL_MS = 1_000;

const requestFile = browserConnectionsCreateRequest.pick({ purpose: true, origins: true }).extend({ request_id: z.uuid() });
/** コンテナの中の、まだ結果の無い頼み 1 件。session_id は、頼みを読んだコンテナから決める */
export type BrowserConnectionAsk = z.infer<typeof requestFile> & { readonly session_id: string };

/** 結果のファイル。unavailable は API がこの操作を持たないか出していない、restart はセッションの世代が分からない、failed は API が受けなかった */
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("asked"), connection_id: idOf("bcn") }),
  z.strictObject({ result: z.enum(["unavailable", "restart"]) }),
  z.strictObject({ result: z.literal("failed"), status: z.int() }),
]);
export type BrowserConnectionOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-browser connect --origin <オリジン> [--origin <オリジン>] --purpose <目的>
      利用者の PC の Chrome への接続を頼む。利用者が会話のカードで許可すると接続し、接続先の URL を出す。
      <オリジン> は https://staging.example.com の形、<目的> は利用者に見せる文（${BROWSER_PURPOSE_MAX} 字まで）。接続した後にオリジンを追加するときも同じ形で頼む
  nd-browser status
      接続しているかと、接続先の URL を出す
  nd-browser close
      接続を切る`;

const USE = "Playwright の chromium.connectOverCDP(URL) に渡して使ってください";
const REFUSALS: Readonly<Record<"unavailable" | "restart", string>> = {
  unavailable: "PC の Chrome への接続は、この nd-factory ではまだ使えません",
  restart: "このセッションでは、PC の Chrome への接続をまだ使えません。セッションを再起動すると使えます",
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
  const item = requestFile.safeParse({ request_id: newIdempotencyKey(createClock()), purpose: values.purpose ?? "", origins: values.origin ?? [] });
  if (!item.success) return usage(`頼む内容の形が違います: ${item.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("、")}`);
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-browser は、セッションのコンテナの中で実行します");
    return 1;
  }
  const outcome = await relayAndWait(join(place.dir, REQUESTS_DIR), item.data, resultFile, deps);
  if (outcome?.result !== "asked") {
    io.err(outcome === null ? NOT_DELIVERED : outcome.result === "failed" ? `頼めませんでした: サーバーが受けませんでした（${outcome.status}）` : REFUSALS[outcome.result]);
    return 1;
  }
  const before = await connected(statePath);
  if (before?.connection_id === outcome.connection_id) {
    io.out(`今の接続へのオリジンの追加を頼みました。利用者が許可するまでは、追加したオリジンを開けません。URL は変わりません: ${before.url}`);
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

/** コンテナの中の、まだ結果の無い頼み。頼んだセッションは、頼みを読んだコンテナにする。読めなければ空 */
export async function readBrowserConnectionAsks(place: SessionPlace, signal?: AbortSignal): Promise<BrowserConnectionAsk[]> {
  return (await readRelayRequests(place, REQUESTS_DIR, requestFile, signal)).map((item) => ({ ...item, session_id: place.container_id }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeBrowserConnectionOutcome(place: SessionPlace, requestId: string, outcome: BrowserConnectionOutcome, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayResult(place, REQUESTS_DIR, requestId, outcome, signal);
}
