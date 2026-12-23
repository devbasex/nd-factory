import type { z } from "zod";
import { type MachineRoute, SEND_WINDOW_MS, type SendResult, sendSigned } from "../client.ts";
import { REQUEST_SPACING_MS, type RequestKind, type SendBackoff } from "../schedule.ts";
import { readState, type RuntimeState } from "../state.ts";
import type { RuntimeSnapshot } from "../status.ts";
import type { RunBase } from "./base.ts";

// サーバーへの要求の列。1 本ずつ送り、送れなかったときの待ちと、止めるかを決める

/** 429 の待ちと再試行の待ちの上限（ミリ秒） */
const RETRY_MAX_MS = 60_000;
/** 更新が要る（フロントからの更新を受けられないとき） */
export const EXIT_OUTDATED = 4;
/** 登録のコマンドが送る時刻のファイルを作らなかったとき、最初の要求の前に待つ（ミリ秒） */
const STARTUP_WAIT_MS = SEND_WINDOW_MS;
/** 時計のずれ（clock_skew）で断られたら、OS が時計を合わせるのを、この間隔でこの回数（合わせて 60 秒）まで待って送り直す */
const CLOCK_SKEW_RETRY_MS = 10_000;
const CLOCK_SKEW_TRIES = 6;

export type SendFailure = Exclude<SendResult, { kind: "ok" }>;

/** 2xx だが、応答の形が違う */
export const UNREADABLE: SendFailure = { kind: "retry", reason: "response_invalid" };
/** サーバーが受けたか拒んだので、同じものをもう送らないか */
export const isSettled = (failed: SendFailure | null): boolean => failed === null || failed.kind === "rejected";
/** サーバーの返事が無かったか。返事があれば、次のハートビートの応答が知らせるまで受け取りに行かない */
export const isUnanswered = (failed: SendFailure): boolean => failed !== UNREADABLE && failed.kind !== "rejected";

/** 送った後。止めるときは終了コードを持つ */
export type Step = { exit: number } | { exit?: undefined };
type Answer<T> = { data: T; failed: null } | { data: null; failed: SendFailure };

export type Link = {
  lastRequestAtMs: number | null;
  lastRequestKind: RequestKind | null;
  lastHeartbeatAtMs: number | null;
  /** 前の回の始まりの時刻 */
  lastRoundAtMs: number | null;
  blockedUntilMs: number;
  chunksBlockedUntilMs: number;
  intervalMs: number;
  wakePending: boolean;
  /** 応答はあるが送れなかった種類ごとの待ち。その種類が通ったら消す */
  readonly backoffs: Map<RequestKind | null, SendBackoff>;
  /** 最後に 2xx を受けた時刻と、量の上限の待ち（状態の写しに載せる） */
  lastOkAtMs: number | null;
  limited: { kind: "request_limit" | "storage_limit"; untilMs: number } | null;
  /** 端末キーで署名できなかった最後の失敗（状態の写しに載せる）。要求が通ったら消す */
  signingFailed: RuntimeSnapshot["signing_failed"];
  stopReason: string;
  /** これから送る種類と時刻を覚える */
  mark(kind: RequestKind): void;
  /** 1 回送り、応答を読む。形の違う応答は `UNREADABLE` にする */
  request<T>(route: MachineRoute, body: unknown, shape: z.ZodType<T>): Promise<Answer<T>>;
  /** 種類を覚えて 1 回送り、応答を読む */
  exchange<T>(kind: RequestKind, route: MachineRoute, body: unknown, shape: z.ZodType<T>): Promise<Answer<T>>;
  /** 1 回のやり取りを終える */
  finish(failed: SendFailure | null): Promise<Step>;
  /** 直前に送った要求（`lastRequestKind`）の、送れなかった結果を扱う。止めるときは終了コードを返す */
  handleFailure(result: SendFailure): Step;
  /** 応答の値（間隔・WebSocket の URL）を取り込む。2xx の後 */
  afterOk(): Promise<void>;
  /** 壁時計が `moved` ミリ秒動いた。戻されたときは、先の時刻で覚えた待ちを、戻された分だけ早める */
  clockJumped(moved: number): void;
};

/** `sendTimes` は、前の起動までに送った時刻（読めなければ null）。`onOk` は 2xx の後に、読み直した状態を渡して呼ぶ */
export function createLink(base: RunBase, sendTimes: readonly number[] | null, onOk: (state: RuntimeState | null) => void): Link {
  const { dir, io, ctx, now, log } = base;
  /** つながらないときの、すべての要求の間隔 */
  let retryDelayMs = REQUEST_SPACING_MS;
  /** 時計のずれで続けて断られた回数 */
  let clockSkews = 0;

  const handleFailure = (result: SendFailure): Step => {
    const at = now();
    switch (result.kind) {
      case "outdated":
        link.stopReason = "outdated";
        log("runtime_outdated", { min_version: result.outdated });
        io.err("nd ランタイムを更新してください");
        return { exit: EXIT_OUTDATED };
      case "stopped":
        link.stopReason = result.reason;
        if (result.reason === "clock_skew" && clockSkews < CLOCK_SKEW_TRIES) {
          // スリープから戻った直後は、OS がまだ時計を合わせていないことがある
          clockSkews += 1;
          link.blockedUntilMs = Math.max(link.blockedUntilMs, at + CLOCK_SKEW_RETRY_MS);
          log("clock_skew_waiting");
          return {};
        }
        log("stopped", { reason: result.reason, status: result.status });
        io.err(result.reason === "clock_skew" ? "PC の時計を合わせてください" : "フロントで登録し直してください");
        return { exit: result.exitCode };
      case "limited": {
        const until = at + result.retryAfterSeconds * 1000;
        if (result.limited === "request_limit") link.blockedUntilMs = Math.max(link.blockedUntilMs, until);
        else link.chunksBlockedUntilMs = Math.max(link.chunksBlockedUntilMs, until);
        link.limited = { kind: result.limited, untilMs: until };
        log("limited", { reason: result.limited, retry_after: result.retryAfterSeconds });
        return {};
      }
      case "retry":
      case "rejected": {
        // つながらない・5xx・拒み: 送信済みのオフセットを進めず、間隔を倍にして 60 秒まで延ばす。
        // つながらないときはどの種類も通らないので全部を、応答があったときは失敗した種類だけを待たせる
        const doubled = (delayMs: number): number => Math.min(delayMs * 2, RETRY_MAX_MS);
        if (result.kind === "retry" && result.reason === "network") {
          retryDelayMs = doubled(retryDelayMs);
          link.blockedUntilMs = Math.max(link.blockedUntilMs, at + retryDelayMs);
        } else {
          const delayMs = doubled(link.backoffs.get(link.lastRequestKind)?.delayMs ?? REQUEST_SPACING_MS);
          link.backoffs.set(link.lastRequestKind, { untilMs: at + delayMs, delayMs });
        }
        log("send_failed", { kind: link.lastRequestKind, reason: result.kind === "retry" ? result.reason : String(result.status) });
        return {};
      }
    }
  };

  const afterOk = async (): Promise<void> => {
    const state = await readState(dir);
    if (state?.request_interval_seconds !== undefined) link.intervalMs = state.request_interval_seconds * 1000;
    onOk(state);
    retryDelayMs = REQUEST_SPACING_MS;
    link.backoffs.delete(link.lastRequestKind);
    link.lastOkAtMs = now();
    link.signingFailed = null;
    clockSkews = 0;
  };

  const request: Link["request"] = async (route, body, shape) => {
    const result = await sendSigned(route, body, ctx);
    if (result.kind !== "ok") return { data: null, failed: result };
    const parsed = shape.safeParse(result.body);
    return parsed.success ? { data: parsed.data, failed: null } : { data: null, failed: UNREADABLE };
  };
  const mark = (kind: RequestKind): void => {
    link.lastRequestAtMs = now();
    link.lastRequestKind = kind;
  };

  const link: Link = {
    lastRequestAtMs: sendTimes?.at(-1) ?? null,
    lastRequestKind: null,
    lastHeartbeatAtMs: null,
    lastRoundAtMs: null,
    blockedUntilMs: sendTimes === null ? now() + STARTUP_WAIT_MS : 0,
    chunksBlockedUntilMs: 0,
    intervalMs: REQUEST_SPACING_MS,
    wakePending: false,
    backoffs: new Map(),
    lastOkAtMs: null,
    limited: null,
    signingFailed: null,
    stopReason: "signal",
    mark,
    request,
    exchange: async (kind, route, body, shape) => {
      mark(kind);
      return await request(route, body, shape);
    },
    finish: async (failed) => {
      if (failed !== null) return handleFailure(failed);
      await afterOk();
      return {};
    },
    handleFailure,
    afterOk,
    clockJumped: (moved) => {
      link.lastHeartbeatAtMs = null;
      link.backoffs.clear();
      if (moved > 0) return;
      link.lastRequestAtMs = null;
      link.lastRoundAtMs = null;
      link.blockedUntilMs += moved;
      link.chunksBlockedUntilMs += moved;
    },
  };
  return link;
}
