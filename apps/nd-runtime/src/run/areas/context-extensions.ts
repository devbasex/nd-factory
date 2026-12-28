import type { ContextExtensionAnswered, ContextExtensionOutcome } from "@nd-factory/contracts/machine-endpoint";
import { type Extension, giveAnswer, isSettledExtension, openWait, watchExtension } from "../../context-extensions.ts";
import { DISCONNECTED_INTERVAL_MS } from "../../schedule.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** 判断開始の値のこれだけ手前から、細かく見る。会話の量が遅れて届く分の余裕 */
const NEAR_TOKENS = 50_000;
/** 打てなかった `docker exec` を打ち直すまでの間（ミリ秒） */
const RETRY_MS = 5_000;

/** 動いているセッション 1 つ。`stamp` は最後に見た状態のファイルの印、`reported` は最後に知らせた待ちの ID */
type Watched = { stamp: string; reading: boolean; retryAtMs: number; extension: Extension | null; reported: string | null };
/** 受け取って、まだ結果の無い答え */
type Pending = { readonly answered: ContextExtensionAnswered; giving: boolean; retryAtMs: number };

/** 会話の量の上限の延長の待ちを見つけてすぐ送り、答えをコンテナの NDF へ渡して結果を送る（docs/nd-factory/context-extension.md） */
export function createArea({ base: { log, now, status, waker }, link, readings, sessions, featureFlags }: RunContext): RunArea {
  const isOn = (): boolean => featureFlags.isOn("context_extension") && !status.paused;
  const closing = new AbortController();
  const watched = new Map<string, Watched>();
  /** 一時停止で凍っているセッション。読まず、答えも渡さず、見た印を残す */
  let paused: ReadonlySet<string> = new Set();
  const pending = new Map<string, Pending>();
  /** 答えの ID ごとの、まだ受け取られていない結果 */
  const outcomes = new Map<string, ContextExtensionOutcome>();
  /** 待ちがある間に、フロントから知らせがあった。答えかもしれないので、会話の送信より先に受け取りに行く */
  let woken = false;

  const waitOf = ({ extension }: Watched): Extension["wait"] => (extension === null ? null : openWait(extension, now()));

  /** 細かく見るセッションか。待っている間と、オーガナイザーの会話が上限に近く、まだ延長が決まっていない間 */
  const isWatchable = (sessionId: string, { extension }: Watched): boolean => {
    if (extension?.state === "waiting") return true;
    const organizers = readings.reportedAll().filter((n) => n.containerId === sessionId && n.role === "organizer");
    const current = organizers.reduce<(typeof organizers)[number] | undefined>((last, n) => (last === undefined || Date.parse(n.startedAt) > Date.parse(last.startedAt) ? n : last), undefined);
    if (extension !== null && isSettledExtension(extension) && extension.conversation === current?.sessionId) return false;
    const context = readings.containerScan?.statuses.find((s) => s.containerId === sessionId && s.sessionId === current?.sessionId)?.item.status.context;
    // 量か値が分からない会話は、近いものとして見る
    return context?.used_tokens === undefined || context.decide_from === undefined || context.used_tokens >= context.decide_from - NEAR_TOKENS;
  };

  const read = async (sessionId: string, one: Watched): Promise<void> => {
    one.reading = true;
    const got = await watchExtension(sessions.manager.runnerOf(sessionId, "sh"), sessionId, one.stamp, closing.signal);
    one.reading = false;
    if (closing.signal.aborted) return;
    if (got === null) one.retryAtMs = now() + RETRY_MS;
    else Object.assign(one, got);
    waker.wake();
  };

  const give = async (one: Pending): Promise<void> => {
    const { session_id, wait_id, answer_id } = one.answered;
    one.giving = true;
    const result = await giveAnswer(sessions.manager.runnerOf(session_id, "ndf"), one.answered, now, closing.signal);
    one.giving = false;
    if (closing.signal.aborted) return;
    if (result === null) {
      one.retryAtMs = now() + RETRY_MS;
      if (!(await sessions.manager.isPaused(session_id))) log("context_extension_not_given", { session_id });
      return;
    }
    pending.delete(answer_id);
    outcomes.set(answer_id, { session_id, wait_id, answer_id, result });
    waker.wake();
  };

  return {
    poll: (at) => {
      if (!isOn()) return;
      for (const [sessionId, one] of watched) if (!paused.has(sessionId) && !one.reading && at >= one.retryAtMs && isWatchable(sessionId, one)) void read(sessionId, one);
      for (const one of pending.values()) if (!paused.has(one.answered.session_id) && !one.giving && at >= one.retryAtMs) void give(one);
    },
    due: () => {
      const all = [...watched.values()];
      const isChanged = all.some((one) => (waitOf(one)?.wait_id ?? null) !== one.reported);
      // WebSocket が切れていると答えの知らせが届かないので、待つ間は間隔を詰めて受け取りに行く
      const isStale = all.some((one) => waitOf(one) !== null) && now() >= (link.lastHeartbeatAtMs ?? 0) + DISCONNECTED_INTERVAL_MS;
      return { contextExtensionsDue: outcomes.size > 0 || (isOn() && (woken || isChanged || isStale)) };
    },
    heartbeat: () => {
      const reports = isOn() ? [...watched].map(([session_id, one]) => ({ session_id, wait: waitOf(one), reported: one.reported })).filter(({ wait, reported }) => wait !== null || reported !== null) : [];
      return {
        ...(reports.length === 0 ? {} : { context_extensions: reports.map(({ session_id, wait }) => ({ session_id, wait })) }),
        // 一時停止の間も、止める前に渡した答えの結果は知らせる
        ...(outcomes.size === 0 ? {} : { context_extension_results: [...outcomes.values()] }),
      };
    },
    sending: () => {
      woken = false;
    },
    heard: (response, containers) => {
      const running = new Set(containers.filter(({ state }) => state === "running").map(({ session_id }) => session_id));
      paused = new Set(containers.filter(({ state }) => state === "paused").map(({ session_id }) => session_id));
      for (const sessionId of watched.keys()) if (!running.has(sessionId) && !paused.has(sessionId)) watched.delete(sessionId);
      for (const sessionId of running) if (!watched.has(sessionId)) watched.set(sessionId, { stamp: "", reading: false, retryAtMs: 0, extension: null, reported: null });
      // サーバーは結果を受けるまで毎回載せ、期限の 60 秒後にやめる。載らなくなった答えは打ち直さない
      const answers = new Map((response.context_extension_answers ?? []).map((answered) => [answered.answer_id, answered]));
      for (const answerId of pending.keys()) if (!answers.has(answerId)) pending.delete(answerId);
      for (const [answerId, answered] of answers) if (!pending.has(answerId) && !outcomes.has(answerId)) pending.set(answerId, { answered, giving: false, retryAtMs: 0 });
    },
    reported: (body) => {
      for (const { session_id, wait } of body.context_extensions ?? []) {
        const one = watched.get(session_id);
        if (one !== undefined) one.reported = wait?.wait_id ?? null;
      }
      for (const { answer_id } of body.context_extension_results ?? []) outcomes.delete(answer_id);
    },
    woken: (type) => {
      if (type === "wake" && [...watched.values()].some((one) => waitOf(one) !== null)) woken = true;
    },
    clockBack: () => {
      for (const one of [...watched.values(), ...pending.values()]) one.retryAtMs = 0;
    },
    close: () => closing.abort(),
  };
}
