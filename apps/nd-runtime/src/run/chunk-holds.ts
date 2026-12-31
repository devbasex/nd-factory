import type { Conv } from "../conversations.ts";
import type { RuntimeLogger } from "../logs.ts";
import { REQUEST_SPACING_MS, type SendDecision, type SendView } from "../schedule.ts";

// 会話の送信が途切れた長さと、待たせた理由。送り方は変えず、見て行を残すだけにする（docs/nd-factory/runtime-log-reading.md の「会話の送信が途切れた行」）

/** これより長く送れなかったら行を残す（ミリ秒）。続く間は、長さが倍になるたびに残す */
const HOLD_NOTE_MS = 30_000;

/** 待たせた理由。失敗の後の待ち・上限の待ち・一時停止・ほかの要求の順番待ち・そのほか */
type HoldReason = "backoff" | "limited" | "paused" | "queued" | "other";

/** 会話のチャンクを今送れない理由。`requestLimitedUntilMs` は 429 `request_limit` の待ちの終わり、`windowFull` は 5 分の送信の本数を使い切ったか */
export function holdReason(view: SendView, decision: SendDecision, limits: { requestLimitedUntilMs: number; windowFull: boolean }, at: number): HoldReason {
  if (view.paused) return "paused";
  if (limits.windowFull || at < view.chunksBlockedUntilMs || (at < view.blockedUntilMs && at < limits.requestLimitedUntilMs)) return "limited";
  if (at < view.blockedUntilMs || at < (view.backoffs.get("chunk")?.untilMs ?? 0)) return "backoff";
  if (decision.kind === "chunk") return "other";
  // 要求と要求の間を空ける待ちも、前の要求の順番待ちに数える
  const isSpacing = view.lastRequestAtMs !== null && at < view.lastRequestAtMs + REQUEST_SPACING_MS;
  return decision.kind !== "wait" || isSpacing ? "queued" : "other";
}

/** 送れていない間。`waits` は理由ごとの待った長さ、`nextNoteMs` は次に行を残す長さ */
type Hold = { sinceMs: number; nextNoteMs: number; readonly waits: Map<HoldReason, number> };
const newHold = (sinceMs: number, waits?: ReadonlyMap<HoldReason, number>): Hold => ({ sinceMs, nextNoteMs: HOLD_NOTE_MS, waits: new Map(waits) });
const longestWait = ({ waits }: Hold): HoldReason => [...waits].sort(([, a], [, b]) => b - a)[0]?.[0] ?? "other";

/** `pendingConvs` は送っていない分のある会話ログ、`blockedPlace` は一時停止の後の片付けを終えていないコンテナか */
export function createChunkHolds(logger: Pick<RuntimeLogger, "warn">, pendingConvs: () => readonly Conv[], blockedPlace: (containerId: string) => boolean) {
  /** セッション（コンテナ）ごとの、送れていない間 */
  const holds = new Map<string, Hold>();
  /** 次の回が遅れている間。会話ログは回の頭でしか読まないので、始まりは回が来るはずだった時刻にする。まだ読めていなければ null */
  let late: Hold | null = null;
  let readAtMs = 0;
  let intervalMs = 0;
  let reason: HoldReason = "other";
  let lastAtMs = 0;

  /** 前に見た時刻からの長さを、その間の理由に足す */
  const advance = (at: number): void => {
    const charge = (hold: Hold, why: HoldReason): void => {
      const waited = at - Math.max(lastAtMs, hold.sinceMs);
      if (waited > 0) hold.waits.set(why, (hold.waits.get(why) ?? 0) + waited);
    };
    for (const [session, hold] of holds) charge(hold, blockedPlace(session) ? "paused" : reason);
    if (late !== null) charge(late, reason);
    lastAtMs = at;
  };
  const note = (session: string, hold: Hold, at: number, ended: boolean): void =>
    logger.warn("chunks_held", { session_id: session, reason: longestWait(hold), since: new Date(hold.sinceMs).toISOString(), lasted_ms: at - hold.sinceMs, ended });
  /** 送っていない分のあるセッションと、その会話の始まりの時刻。送る分の無くなったセッションは忘れる */
  const syncPending = (): Map<string, number> => {
    const pending = new Map<string, number>();
    for (const { containerId, notice } of pendingConvs()) pending.set(containerId, Math.min(pending.get(containerId) ?? Number.POSITIVE_INFINITY, Date.parse(notice.startedAt)));
    for (const session of holds.keys()) if (!pending.has(session)) holds.delete(session);
    return pending;
  };
  const awaitRound = (at: number): void => {
    readAtMs = at;
    late = newHold(at + intervalMs);
  };

  return {
    /** 次に送るものを選んだ。`next` は、ここから次に選ぶまでの様子 */
    turned: (next: { reason: HoldReason; paused: boolean; intervalMs: number }, at: number): void => {
      advance(at);
      syncPending();
      for (const [session, hold] of holds) {
        const lasted = at - hold.sinceMs;
        if (lasted <= hold.nextNoteMs) continue;
        note(session, hold, at, false);
        while (hold.nextNoteMs <= lasted) hold.nextNoteMs *= 2;
      }
      ({ reason, intervalMs } = next);
      if (late === null) return;
      const dueMs = readAtMs + intervalMs;
      // 一時停止の間に書かれた分は送らないので、遅れに数えない。間隔が変わったら、来るはずの時刻を決め直す（縮んだときは、今より前にしない）
      if (next.paused) late = newHold(at);
      else if (dueMs > late.sinceMs) late = newHold(dueMs);
      else if (at < late.sinceMs) late.sinceMs = Math.max(at, dueMs);
    },
    /** 回の頭で会話ログを読んだ。`startedAt` は読み始めた時刻、`isRead` はコンテナを読めたか（読めなければ、回はまだ来ていないとみなす） */
    read: (startedAt: number, isRead: boolean, at: number): void => {
      advance(at);
      const sinceMs = isRead && late !== null ? Math.min(late.sinceMs, startedAt) : at;
      for (const [session, conversationAt] of syncPending()) {
        if (!holds.has(session)) holds.set(session, newHold(Math.max(sinceMs, conversationAt), isRead ? late?.waits : undefined));
      }
      if (isRead) awaitRound(at);
    },
    /** これらのセッションの分をサーバーが受けた。長く途切れていれば、行を残す */
    sent: (sessions: ReadonlySet<string>, at: number): void => {
      advance(at);
      for (const session of sessions) {
        const hold = holds.get(session);
        if (hold !== undefined && at - hold.sinceMs > HOLD_NOTE_MS) note(session, hold, at, true);
        holds.delete(session);
      }
      const pending = syncPending();
      for (const session of sessions) if (pending.has(session)) holds.set(session, newHold(at));
    },
    /** 壁時計が大きく動いた。スリープしていた間は送れない時間に数えず、今から数え直す */
    restart: (at: number): void => {
      holds.clear();
      lastAtMs = at;
      if (late !== null) awaitRound(at);
    },
  };
}
