// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ApiReply, ApiSender } from "../../src/offline/api-transport.ts";
import { checkDeadline, type DeadlineInput, KEY_RESEND_MS, readApiTime } from "../../src/offline/resend-time.ts";

// 送り直しの期限（#28 の詳細設計の「送り直しの期限」）

const HOUR = 3_600_000;
const owner = { userId: "u", fingerprint: "f" };
type ApiCall = Parameters<ApiSender>[0];

describe("期限", () => {
  const item = (over: Partial<DeadlineInput>): DeadlineInput => ({
    kind: "confirm",
    pressedAt: 0,
    pressedFloor: 0,
    sendStarted: false,
    sentAt: null,
    ...over,
  });

  it("確定待ちは API の時刻で 23 時間 58 分未満、端末の時刻で 24 時間未満だけ送る", () => {
    expect(checkDeadline(item({}), 23 * HOUR + 58 * 60_000 - 1, 1)).toBe("send");
    expect(checkDeadline(item({}), 23 * HOUR + 58 * 60_000, 1)).toBe("expired");
    expect(checkDeadline(item({}), 1, 24 * HOUR)).toBe("expired");
    expect(checkDeadline(item({ pressedFloor: null }), 1, 1)).toBe("expired");
    expect(checkDeadline(item({}), null, 1)).toBe("expired");
  });

  it("送ったことのある件は期限切れでなく結果未確認にし、送り直しは 23 時間未満だけにする", () => {
    expect(checkDeadline(item({ sendStarted: true, sentAt: 0 }), 1, 24 * HOUR)).toBe("unknown");
    const queued = item({ kind: "queued", sendStarted: true, sentAt: 0 });
    expect(checkDeadline(queued, 23 * HOUR - 1, 1)).toBe("send");
    expect(checkDeadline(queued, 23 * HOUR, 1)).toBe("unknown");
    expect(checkDeadline({ ...queued, sentAt: null }, 1, 1)).toBe("unknown");
    expect(checkDeadline(queued, null, 1)).toBe("unknown");
  });

  it("直に送った件は、端末の時計と performance.now() のどちらかが 23 時間を越えたら送り直さない", () => {
    const direct = item({ kind: "direct", sendStarted: true, sentAt: 1_000, sentPerf: 500 });
    expect(checkDeadline(direct, 2_000, 1_000 + KEY_RESEND_MS - 1, 500 + KEY_RESEND_MS - 1)).toBe("send");
    // スリープで performance.now() が止まっても、端末の時計の経過で止める
    expect(checkDeadline(direct, 2_000, 1_000 + KEY_RESEND_MS, 501)).toBe("unknown");
    // 端末の時計を戻されても、performance.now() の経過で止める
    expect(checkDeadline(direct, 2_000, 1_000, 500 + KEY_RESEND_MS)).toBe("unknown");
  });

  it("直に送った件は、初回の時刻か API の時刻が読めないと送り直さない", () => {
    const direct = item({ kind: "direct", sendStarted: true, sentAt: 1_000, sentPerf: 500 });
    expect(checkDeadline(direct, null, 1_001, 501)).toBe("unknown");
    expect(checkDeadline({ ...direct, sentAt: null }, 2_000, 1_001, 501)).toBe("unknown");
    expect(checkDeadline({ ...direct, sentPerf: undefined }, 2_000, 1_001, 501)).toBe("unknown");
    expect(checkDeadline(direct, 2_000, 1_001)).toBe("unknown");
    expect(checkDeadline({ ...direct, sendStarted: false }, null, 1_001, 501)).toBe("send");
  });
});

describe("API の時刻の読み出し", () => {
  const response = (date: string | null, status = 200): ApiReply => ({
    kind: "response",
    status,
    retryAfter: null,
    date,
    owner,
    result: status === 200 ? { ok: true, results: [] as never } : { ok: false, status, reason: "x" },
  });
  const deps = { round: owner, perfNow: () => 7, wallNow: () => 9 };

  it("projects.list の最初のページを 1 回読み、応答の Date から時刻を得る", async () => {
    const calls: ApiCall[] = [];
    const date = "Thu, 26 Nov 2026 00:00:00 GMT";
    const read = await readApiTime(async (call) => (calls.push(call), response(date)), deps);
    expect(calls).toEqual([{ name: "projects.list", items: [{}], round: owner }]);
    expect(read).toMatchObject({ apiNow: Date.parse(date), since: { perf: 7, wall: 9 } });
  });

  it("Date が無いか読めないと時刻は null", async () => {
    expect((await readApiTime(async () => response(null), deps)).apiNow).toBeNull();
    expect((await readApiTime(async () => response("not a date"), deps)).apiNow).toBeNull();
  });

  it("応答を失ったか拒まれたときは、前に受けた Date を使わず null を返し、応答をそのまま渡す", async () => {
    const lost = await readApiTime(async () => ({ kind: "network", owner }), deps);
    expect(lost).toMatchObject({ apiNow: null, reply: { kind: "network" } });
    const limited = await readApiTime(async () => response("Thu, 26 Nov 2026 00:00:00 GMT", 429), deps);
    expect(limited).toMatchObject({ apiNow: null, reply: { status: 429 } });
  });
});
