import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunBase } from "../src/run/base.ts";
import { createLink, EXIT_OUTDATED, type SendFailure } from "../src/run/link.ts";

// 要求の列の、送れなかった後の待ちと止まり方（現状固定。根拠は今の実装の出力）

const START = Date.parse("2026-01-01T00:00:00.000Z");
const NETWORK: SendFailure = { kind: "retry", reason: "network", network: { code: "ECONNREFUSED" } as never };
const REJECTED: SendFailure = { kind: "rejected", status: 400, reason: "bad", response: { status: 400, reason: "bad", signed: true } };
const SKEWED: SendFailure = { kind: "stopped", exitCode: 1, status: 401, reason: "clock_skew" };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-link-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function setUp(sendTimes: readonly number[] | null = []) {
  const clock = { ms: START };
  const logs: unknown[] = [];
  const errors: string[] = [];
  const states: unknown[] = [];
  const base = { dir, now: () => clock.ms, log: (name: string, fields?: unknown) => logs.push([name, fields]), io: { err: (text: string) => errors.push(text) }, ctx: {} } as unknown as RunBase;
  return { link: createLink(base, sendTimes, (state) => states.push(state), () => undefined), clock, logs, errors, states };
}

describe("要求の列（現状固定）", () => {
  it("前の起動の最後の時刻を引き継ぎ、時刻を読めなければ最初の要求の前に待つ", () => {
    expect(setUp([1, 2]).link).toMatchObject({ lastRequestAtMs: 2, blockedUntilMs: 0, stopReason: "signal" });
    const unread = setUp(null).link;
    expect(unread.lastRequestAtMs).toBeNull();
    expect(unread.blockedUntilMs).toBeGreaterThan(START);
  });

  it("つながらない間は全部の要求の間隔を倍にして 60 秒まで延ばし、通ると元に戻す", async () => {
    const { link, states, logs } = setUp();
    link.mark("heartbeat");
    const waits = Array.from({ length: 6 }, () => (link.handleFailure(NETWORK), link.blockedUntilMs - START));
    expect(waits).toEqual([4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    expect(link.backoffs.size).toBe(0);
    expect(link.lastFailure).toEqual({ at: "2026-01-01T00:00:00.000Z", reason: "network", network: { code: "ECONNREFUSED" } });
    link.mark("heartbeat");
    expect(await link.finish(null)).toEqual({});
    expect([states, link.lastFailure, link.lastOkAtMs]).toEqual([[null], null, START]);
    expect(logs.at(-1)).toEqual(["send_recovered", { kind: "heartbeat", since: "2026-01-01T00:00:00.000Z", lasted_ms: 0, failures: 6 }]);
    link.blockedUntilMs = 0;
    link.handleFailure(NETWORK);
    expect(link.blockedUntilMs - START).toBe(4_000);
  });

  it("応答のある失敗は、その種類だけを待たせ、運んだセッションごとに行を残す", async () => {
    const { link, logs } = setUp();
    link.mark("heartbeat", ["ses_a", "ses_b", "ses_a"]);
    link.handleFailure(REJECTED);
    link.mark("heartbeat", ["ses_a"]);
    link.handleFailure(REJECTED);
    expect([link.blockedUntilMs, [...link.backoffs]]).toEqual([0, [["heartbeat", { untilMs: START + 8_000, delayMs: 8_000 }]]]);
    const line = (session_id: string, failures: number) => ["send_failed", { kind: "heartbeat", session_id, reason: "400", status: 400, api_reason: "bad", signed: true, since: "2026-01-01T00:00:00.000Z", failures }];
    expect(logs).toEqual([line("ses_a", 1), line("ses_b", 1), line("ses_a", 2)]);
    link.mark("heartbeat", ["ses_b"]);
    await link.afterOk();
    await link.afterOk();
    expect(link.backoffs.size).toBe(0);
    expect(logs.slice(3)).toEqual([["send_recovered", { kind: "heartbeat", session_id: "ses_b", since: "2026-01-01T00:00:00.000Z", lasted_ms: 0, failures: 1 }]]);
  });

  it("量の上限は、要求の全部か会話の中身だけを、指定の秒数だけ待たせる", () => {
    const { link, logs } = setUp();
    expect(link.handleFailure({ kind: "limited", limited: "request_limit", retryAfterSeconds: 5 })).toEqual({});
    expect(link.handleFailure({ kind: "limited", limited: "storage_limit", retryAfterSeconds: 9 })).toEqual({});
    expect(link).toMatchObject({ blockedUntilMs: START + 5_000, chunksBlockedUntilMs: START + 9_000, limited: { kind: "storage_limit", untilMs: START + 9_000 } });
    expect(logs).toEqual([["limited", { reason: "request_limit", retry_after: 5 }], ["limited", { reason: "storage_limit", retry_after: 9 }]]);
  });

  it("時計のずれは 6 回まで 10 秒ずつ待ち、続けば止める。間に通れば数え直す", async () => {
    const { link, errors } = setUp();
    for (let i = 0; i < 6; i += 1) expect(link.handleFailure(SKEWED)).toEqual({});
    expect(link.blockedUntilMs).toBe(START + 10_000);
    await link.afterOk();
    for (let i = 0; i < 6; i += 1) expect(link.handleFailure(SKEWED)).toEqual({});
    expect(errors).toEqual([]);
    expect(link.handleFailure(SKEWED)).toEqual({ exit: 1 });
    expect([errors, link.stopReason]).toEqual([["PC の時計を合わせてください"], "clock_skew"]);
  });

  it("登録の取り消しと古い版では、することを出して止める", async () => {
    const { link, errors, logs } = setUp();
    expect(await link.finish({ kind: "stopped", exitCode: 3, status: 401, reason: "revoked" })).toEqual({ exit: 3 });
    expect(link.stopReason).toBe("revoked");
    expect(link.handleFailure({ kind: "outdated", outdated: "9.0.0" })).toEqual({ exit: EXIT_OUTDATED });
    expect(link.stopReason).toBe("outdated");
    expect(errors).toEqual(["フロントで登録し直してください", "nd ランタイムを更新してください"]);
    expect(logs).toEqual([["stopped", { reason: "revoked", status: 401 }], ["runtime_outdated", { min_version: "9.0.0" }]]);
  });

  it("壁時計が戻ると、待ちと続いている失敗の始まりを同じだけ早め、進んだときは待ちを変えない", async () => {
    const { link, clock, logs } = setUp();
    link.mark("heartbeat");
    link.handleFailure(NETWORK);
    link.handleFailure(REJECTED);
    link.lastHeartbeatAtMs = START;
    link.lastRoundAtMs = START;
    link.clockJumped(1_000);
    expect(link).toMatchObject({ lastHeartbeatAtMs: null, lastRequestAtMs: START, lastRoundAtMs: START, blockedUntilMs: START + 4_000 });
    expect(link.backoffs.size).toBe(0);
    link.clockJumped(-1_000);
    clock.ms = START - 1_000;
    expect(link).toMatchObject({ lastRequestAtMs: null, lastRoundAtMs: null, blockedUntilMs: START + 3_000, chunksBlockedUntilMs: -1_000 });
    link.mark("heartbeat");
    await link.afterOk();
    expect(logs.at(-1)).toEqual(["send_recovered", { kind: "heartbeat", since: "2025-12-31T23:59:59.000Z", lasted_ms: 0, failures: 2 }]);
  });
});
