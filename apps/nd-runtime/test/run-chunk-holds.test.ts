import { describe, expect, it } from "vitest";
import type { Conv } from "../src/conversations.ts";
import { createChunkHolds, holdReason } from "../src/run/chunk-holds.ts";
import { nextSend, type SendView } from "../src/schedule.ts";

// 会話の送信が途切れた長さと、待たせた理由（docs/nd-factory/runtime-log-reading.md の「会話の送信が途切れた行」）

const START = Date.parse("2026-01-01T00:00:00.000Z");
const at = (seconds: number): number => START + seconds * 1000;
const iso = (seconds: number): string => new Date(at(seconds)).toISOString();
const A = "ses_a";
const B = "ses_b";

type Reason = ReturnType<typeof holdReason>;

/** フロントが見ている間（2 秒おきに回が来る）の見張り。`pending` に入れたセッションに、送っていない分がある */
function setUp(startedAt = -3600) {
  const lines: Record<string, unknown>[] = [];
  const pending = new Set<string>();
  const blocked = new Set<string>();
  const convs = (): Conv[] => [...pending].map((containerId) => ({ containerId, notice: { startedAt: iso(startedAt) } }) as Conv);
  const holds = createChunkHolds({ warn: (name, fields) => void lines.push({ name, ...fields }) }, convs, (id) => blocked.has(id));
  const turn = (seconds: number, reason: Reason = "other", over: { paused?: boolean; intervalMs?: number } = {}): void =>
    holds.turned({ reason, paused: reason === "paused", intervalMs: 2_000, ...over }, at(seconds));
  /** 回の頭の読み取り。読んで分かった、送っていない分のあるセッションを渡す */
  const read = (seconds: number, sessions: readonly string[] = [], isRead = true): void => {
    for (const session of sessions) pending.add(session);
    holds.read(at(seconds), isRead, at(seconds));
  };
  const sent = (seconds: number, ...sessions: string[]): void => {
    for (const session of sessions) pending.delete(session);
    holds.sent(new Set(sessions), at(seconds));
  };
  turn(0);
  read(0);
  return { holds, lines, pending, blocked, turn, read, sent };
}

describe("途切れの行", () => {
  it("回が長く来なかった後に、たまっていた分を送れると、回が来るはずだった時刻からの長さと理由を 1 行残す", () => {
    const { lines, turn, read, sent } = setUp();
    turn(1);
    for (let s = 2; s < 91; s += 5) turn(s, "queued");
    turn(91, "other");
    read(91, [A]);
    sent(91, A);
    expect(lines).toEqual([{ name: "chunks_held", session_id: A, reason: "queued", since: iso(2), lasted_ms: 89_000, ended: true }]);
  });

  it("送れないまま続くと、30 秒を超えたときと、長さが倍になるたびにだけ残し、送れたら終わりを残す", () => {
    const { lines, turn, read, sent } = setUp();
    read(2, [A]);
    for (let s = 2; s <= 300; s += 1) turn(s, "backoff");
    sent(301, A);
    expect(lines.map(({ lasted_ms, ended }) => [lasted_ms, ended])).toEqual([[31_000, false], [61_000, false], [121_000, false], [241_000, false], [299_000, true]]);
    expect(new Set(lines.map(({ since, reason }) => `${since} ${reason}`))).toEqual(new Set([`${iso(2)} backoff`]));
  });

  it("理由が入れ替わったときは、一番長く待たせたものにする", () => {
    const { lines, turn, read, sent } = setUp();
    read(2, [A]);
    turn(2, "backoff");
    turn(12, "limited");
    turn(27, "queued");
    sent(37, A);
    expect(lines).toMatchObject([{ reason: "limited", lasted_ms: 35_000 }]);
  });

  it("セッションごとに数え、送れたほかのセッションの行は残さない", () => {
    const { lines, turn, read, sent } = setUp();
    read(2, [A, B]);
    turn(2, "queued");
    sent(4, B);
    turn(40, "queued");
    expect(lines).toMatchObject([{ session_id: A, since: iso(2) }]);
  });

  it("一時停止の後の片付けを待つセッションは、ほかの理由があっても一時停止にする", () => {
    const { lines, blocked, turn, read } = setUp();
    blocked.add(A);
    read(2, [A]);
    turn(2, "other");
    turn(40, "other");
    expect(lines).toMatchObject([{ session_id: A, reason: "paused" }]);
  });

  it("ちょうど 30 秒では残さない", () => {
    const { lines, turn, read, sent } = setUp();
    read(2, [A]);
    turn(32, "backoff");
    sent(32, A);
    expect(lines).toEqual([]);
  });

  it("コンテナを読めない回は、回が来たと数えない", () => {
    const { lines, read, sent } = setUp();
    for (let s = 2; s < 50; s += 2) read(s, [], false);
    read(50, [A]);
    sent(50, A);
    expect(lines).toMatchObject([{ since: iso(2), lasted_ms: 48_000 }]);
  });
});

describe("残さないとき", () => {
  it("送るものが無ければ、回が長く来なくても残さない", () => {
    const { lines, turn, read } = setUp();
    for (let s = 1; s < 200; s += 5) turn(s, "queued");
    read(200);
    turn(201);
    expect(lines).toEqual([]);
  });

  it("フロントが見ていない間の 60 秒おきの回で送れていて、途中で 2 秒おきに変わっても残さない", () => {
    const { lines, turn, read, sent } = setUp();
    for (const round of [60, 120]) {
      for (let s = round - 60; s <= round; s += 5) turn(s, "other", { intervalMs: 60_000 });
      read(round, [A]);
      sent(round, A);
    }
    turn(121, "other", { intervalMs: 60_000 });
    turn(175, "other", { intervalMs: 2_000 });
    read(177, [A]);
    sent(177, A);
    expect(lines).toEqual([]);
  });

  it("続けて送れている間は、残りがあっても残さない", () => {
    const { lines, holds, pending, turn, read } = setUp();
    read(2, [A]);
    for (let s = 4; s < 100; s += 2) {
      turn(s);
      holds.sent(new Set([A]), at(s));
    }
    expect(pending.has(A)).toBe(true);
    expect(lines).toEqual([]);
  });

  it("一時停止の間と、始まる前の時間と、スリープしていた間は数えない", () => {
    const paused = setUp();
    for (let s = 2; s < 100; s += 5) paused.turn(s, "paused");
    paused.turn(100);
    paused.read(101, [A]);
    paused.sent(101, A);
    const young = setUp(95);
    young.turn(1, "queued");
    young.read(100, [A]);
    young.sent(100, A);
    const slept = setUp();
    slept.read(2, [A]);
    slept.holds.restart(at(3_600));
    slept.turn(3_600);
    slept.read(3_602, [A]);
    slept.sent(3_602, A);
    expect([paused.lines, young.lines, slept.lines]).toEqual([[], [], []]);
  });
});

describe("待たせた理由", () => {
  const VIEW: SendView = {
    lastRequestAtMs: at(-10), lastRequestKind: "heartbeat", lastHeartbeatAtMs: at(-10), blockedUntilMs: 0, backoffs: new Map(), chunksBlockedUntilMs: 0,
    paused: false, wsConnected: true, wsRetryAtMs: null, hasPending: true, roundRemaining: false, wakePending: false, unreported: false, heartbeatReading: false, heartbeatHurried: false, intervalMs: 2_000, lastRoundAtMs: START,
  };
  const LATER = at(20);
  it.each<[string, Reason, Partial<SendView>, { requestLimitedUntilMs?: number; windowFull?: boolean }]>([
    ["会話の送信の失敗の後", "backoff", { backoffs: new Map([["chunk", { untilMs: LATER, delayMs: 20_000 }]]) }, {}],
    ["つながらない間", "backoff", { blockedUntilMs: LATER }, {}],
    ["前の量の上限が終わった後の、つながらない間", "backoff", { blockedUntilMs: LATER }, { requestLimitedUntilMs: at(-1) }],
    ["要求の量の上限", "limited", { blockedUntilMs: LATER }, { requestLimitedUntilMs: LATER }],
    ["会話の量の上限", "limited", { chunksBlockedUntilMs: LATER }, {}],
    ["5 分の本数の上限", "limited", {}, { windowFull: true }],
    ["一時停止", "paused", { paused: true, blockedUntilMs: LATER }, {}],
    ["先に送る要求がある", "queued", { secretPlansDue: true }, {}],
    ["前の要求からの 2 秒", "queued", { lastRequestAtMs: at(-1) }, {}],
    ["次の回を待っている", "other", {}, {}],
    ["会話を送っている", "other", { lastRoundAtMs: at(-5) }, {}],
  ])("%sは %s", (_name, expected, over, limits) => {
    const view = { ...VIEW, ...over };
    expect(holdReason(view, nextSend(view, START), { requestLimitedUntilMs: 0, windowFull: false, ...limits }, START)).toBe(expected);
  });
});
