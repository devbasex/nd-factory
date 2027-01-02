import type { z } from "zod";
import { type MachineRoute, type OnRejected, SEND_WINDOW_MS, type SendResult, sendSigned } from "../client.ts";
import { REQUEST_SPACING_MS, type RequestKind, type SendBackoff } from "../schedule.ts";
import { readState, type RuntimeState } from "../state.ts";
import type { RuntimeSnapshot } from "../status.ts";
import { DELETED_HINT } from "../deleted-machine.ts";
import type { RunBase } from "./base.ts";
import { type RefusedRequest, refusedItems } from "./refused-requests.ts";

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

/** 止まる理由ごとの、利用者がすること。無い理由は、登録し直す */
const STOPPED_HINTS: ReadonlyMap<string, string> = new Map([
  ["clock_skew", "PC の時計を合わせてください"],
  ["machine_deleted", DELETED_HINT],
]);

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

/** 要求の列の今の値 */
type LinkState = {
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
  /** 要求の最後の失敗（状態の写しに載せる）。要求が通ったら消す */
  lastFailure: RuntimeSnapshot["last_failure"];
  stopReason: string;
};

export type Link = LinkState & {
  /** これから送る種類と時刻と、特定のセッションの分を運ぶ要求なら、運ぶセッション（コンテナ）の ID を覚える。ID は失敗の行に残す */
  mark(kind: RequestKind, sessions?: readonly string[]): void;
  /** 1 回送り、応答を読む。形の違う応答は `UNREADABLE` にする。運ぶセッションが `mark` の後に決まるときは `sessions` で渡す。`onRejected` は、要求ごと断られたときの、呼び手の処理で、省けない（決まりは docs/nd-factory/refusal-rules.md の「断られた要求の扱い」、直し方は `OnRejected` の説明） */
  request<T>(route: MachineRoute, body: unknown, shape: z.ZodType<T>, sessions: readonly string[] | undefined, onRejected: OnRejected): Promise<Answer<T>>;
  /** 種類を覚えて 1 回送り、応答を読む。束で送るときの `sessions` は、件ごとに同じ順で並べ、どのセッションの分か分からない件は null にする。`onRejected` は、要求ごと断られたときの、呼び手の処理で、省けない（決まりは docs/nd-factory/refusal-rules.md の「断られた要求の扱い」、直し方は `OnRejected` の説明）。束の中の 1 件だけが断られたときは呼ばない */
  exchange<T>(kind: RequestKind, route: MachineRoute, body: unknown, shape: z.ZodType<T>, sessions: readonly (string | null)[], onRejected: OnRejected): Promise<Answer<T>>;
  /** 1 回のやり取りを終える */
  finish(failed: SendFailure | null): Promise<Step>;
  /** 直前に送った要求（`lastRequestKind`）の、送れなかった結果を扱う。止めるときは終了コードを返す */
  handleFailure(result: SendFailure): Step;
  /** 応答の値（間隔・WebSocket の URL）を取り込む。2xx の後 */
  afterOk(): Promise<void>;
  /** 壁時計が `moved` ミリ秒動いた。戻されたときは、先の時刻で覚えた待ちを、戻された分だけ早める */
  clockJumped(moved: number): void;
};

/** 続いている失敗を数え、送れなかった行と、また通った行を残す */
function createStreaks(link: LinkState, log: RunBase["log"]) {
  /** 直前に送った要求が運ぶセッション。結果を扱い終えたら null（送らずに終えた回を、通ったと数えない） */
  let carried: readonly string[] | null = null;
  /** 続いている失敗。要求の種類と、運んだセッションごとに数える（ほかのセッションの失敗を、回数に混ぜない） */
  const streaks = new Map<string, { sinceMs: number; failures: number }>();

  /** 直前の要求の失敗の行を書く先。運んだセッションごとに 1 つで、PC 全体の要求では、セッションの ID の無い 1 つ */
  const takeTargets = () => {
    const kind = link.lastRequestKind;
    const sessions = [...new Set(carried)];
    carried = null;
    const targets = sessions.length === 0 ? [{ kind }] : sessions.map((session_id) => ({ kind, session_id }));
    return targets.map((fields) => ({ key: JSON.stringify(fields), fields }));
  };
  return {
    carry: (sessions: readonly string[]): void => {
      carried = sessions;
    },
    carried: (): readonly string[] => carried ?? [],
    noteFailed: (result: Extract<SendFailure, { kind: "retry" | "rejected" }>, at: number): void => {
      const { response } = result;
      const reason = result.kind === "retry" ? result.reason : String(result.status);
      link.lastFailure = { at: new Date(at).toISOString(), reason, ...(result.kind === "retry" && result.network !== undefined ? { network: result.network } : {}) };
      for (const { key, fields } of takeTargets()) {
        const { sinceMs, failures } = streaks.get(key) ?? { sinceMs: at, failures: 0 };
        streaks.set(key, { sinceMs, failures: failures + 1 });
        log("send_failed", {
          ...fields,
          reason,
          ...(response === undefined ? {} : { status: response.status, api_reason: response.reason, signed: response.signed }),
          since: new Date(sinceMs).toISOString(),
          failures: failures + 1,
        });
      }
    },
    noteRecovered: (at: number): void => {
      if (carried === null) return;
      for (const { key, fields } of takeTargets()) {
        const streak = streaks.get(key);
        if (streak === undefined) continue;
        streaks.delete(key);
        log("send_recovered", { ...fields, since: new Date(streak.sinceMs).toISOString(), lasted_ms: at - streak.sinceMs, failures: streak.failures });
      }
    },
    /** 壁時計が `moved` ミリ秒動いた分だけ、始まりをずらす */
    shift: (moved: number): void => {
      for (const streak of streaks.values()) streak.sinceMs += moved;
    },
  };
}

/** 送れなかった結果から、次に送るまでの待ちと、止めるかを決める */
function createFailureHandler({ io, now, log }: RunBase, link: LinkState, noteFailed: ReturnType<typeof createStreaks>["noteFailed"]) {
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
        io.err(STOPPED_HINTS.get(result.reason) ?? "フロントで登録し直してください");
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
        noteFailed(result, at);
        return {};
      }
    }
  };
  /** 要求が通ったので、延ばした間隔と回数を元に戻す */
  const reset = (): void => {
    retryDelayMs = REQUEST_SPACING_MS;
    clockSkews = 0;
  };
  return { handleFailure, reset };
}

/** `sendTimes` は、前の起動までに送った時刻（読めなければ null）。`onOk` は 2xx の後に、読み直した状態を渡して呼ぶ。`onRefused` は、API が断った（4xx）要求ごとと、束の中の断られた件ごとに呼ぶ */
export function createLink(base: RunBase, sendTimes: readonly number[] | null, onOk: (state: RuntimeState | null) => void, onRefused: (request: RefusedRequest) => void): Link {
  const { dir, ctx, now, log } = base;
  const state: LinkState = {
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
    lastFailure: null,
    stopReason: "signal",
  };
  const streaks = createStreaks(state, log);
  const { handleFailure, reset } = createFailureHandler(base, state, streaks.noteFailed);

  const afterOk = async (): Promise<void> => {
    const saved = await readState(dir);
    if (saved?.request_interval_seconds !== undefined) state.intervalMs = saved.request_interval_seconds * 1000;
    onOk(saved);
    reset();
    state.backoffs.delete(state.lastRequestKind);
    state.lastOkAtMs = now();
    streaks.noteRecovered(state.lastOkAtMs);
    state.signingFailed = null;
    state.lastFailure = null;
  };
  const request: Link["request"] = async (route, body, shape, sessions, onRejected) => {
    if (sessions !== undefined) streaks.carry(sessions);
    const result = await sendSigned(route, body, ctx, (failed) => {
      onRefused({ route, body, sessions: streaks.carried(), failed });
      onRejected(failed);
    });
    if (result.kind !== "ok") return { data: null, failed: result };
    const parsed = shape.safeParse(result.body);
    return parsed.success ? { data: parsed.data, failed: null } : { data: null, failed: UNREADABLE };
  };
  const mark: Link["mark"] = (kind, sessions = []) => {
    state.lastRequestAtMs = now();
    state.lastRequestKind = kind;
    streaks.carry(sessions);
  };

  // 呼び手が書き換える値を上の関数も読むので、写しを作らず state そのものに足して返す
  return Object.assign(state, {
    mark,
    request,
    exchange: async (kind, route, body, shape, sessions, onRejected) => {
      mark(kind, sessions.filter((id) => id !== null));
      const answer = await request(route, body, shape, undefined, onRejected);
      if (answer.failed === null) for (const item of refusedItems(route, body, answer.data, sessions)) onRefused(item);
      return answer;
    },
    finish: async (failed) => {
      if (failed !== null) return handleFailure(failed);
      await afterOk();
      return {};
    },
    handleFailure,
    afterOk,
    clockJumped: (moved) => {
      state.lastHeartbeatAtMs = null;
      state.backoffs.clear();
      if (moved > 0) return;
      state.lastRequestAtMs = null;
      state.lastRoundAtMs = null;
      state.blockedUntilMs += moved;
      state.chunksBlockedUntilMs += moved;
      streaks.shift(moved);
    },
  } satisfies Omit<Link, keyof LinkState>);
}
