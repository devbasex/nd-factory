import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { storedBytesIn30Days } from "../../src/modules/local/quota.ts";
import { localReadAllowed } from "../../src/modules/local/visibility.ts";

// 手元の会話を読める主体の判定（I30）と、保存した量の数え方

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const OWNER = id("usr", 1);
const OTHER = id("usr", 2);
const PRJ = id("prj", 5);

const human = (userId: typeof OWNER): Principal => ({ kind: "human", userId, cognitoSub: "acme-sub-1", sessionId: "acme-jti-1", boundAuthTime: "2026-12-11T03:00:00.000Z", authTime: 1 });
const delegation = (userId: typeof OWNER, scope: { projectIds: (typeof PRJ)[]; localMachines?: boolean }): Principal => ({
  kind: "delegation",
  userId,
  delegationId: id("dlg", 30),
  scope: { operations: "read", ...scope },
  clientName: "acme-agent",
});

describe("localReadAllowed", () => {
  it("持ち主本人のログインは読める", () => {
    expect(localReadAllowed(human(OWNER), OWNER)).toBe(true);
  });

  it("フラグ localMachines の立つふつうの委任で、委任した人が持ち主なら読める（範囲のプロジェクトが空でも）", () => {
    expect(localReadAllowed(delegation(OWNER, { projectIds: [], localMachines: true }), OWNER)).toBe(true);
    expect(localReadAllowed(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), OWNER)).toBe(true);
  });

  it("フラグの無い委任は読めない", () => {
    expect(localReadAllowed(delegation(OWNER, { projectIds: [PRJ] }), OWNER)).toBe(false);
    expect(localReadAllowed(delegation(OWNER, { projectIds: [PRJ], localMachines: false }), OWNER)).toBe(false);
  });

  it("オーガナイザー専用の委任は、フラグが立っていても読めない", () => {
    const organizerOnly = Object.assign(delegation(OWNER, { projectIds: [PRJ], localMachines: true }), { organizerOnly: true });
    expect(localReadAllowed(organizerOnly, OWNER)).toBe(false);
  });

  it("同じチームの人を含むほかの人のログインと委任は読めない", () => {
    expect(localReadAllowed(human(OTHER), OWNER)).toBe(false);
    expect(localReadAllowed(delegation(OTHER, { projectIds: [], localMachines: true }), OWNER)).toBe(false);
  });

  it("ランナー・マシン・GitHub・見回り・DB の用意・まだ結んでいない人は読めない", () => {
    const others: Principal[] = [
      { kind: "runner", laneId: id("lane", 1), projectId: PRJ, generation: 1 },
      { kind: "machine", userId: OWNER, machineId: id("mch", 1) },
      { kind: "github" },
      { kind: "patrol" },
      { kind: "db_prep", projectId: PRJ, prepId: "prep-1" },
      { kind: "newcomer", login: { cognitoSub: "s", username: "u", sessionId: "j", idp: "google", subject: "x", authTime: 1 } },
    ];
    for (const principal of others) expect(localReadAllowed(principal, OWNER)).toBe(false);
  });
});

describe("storedBytesIn30Days", () => {
  const NOW = Date.parse("2026-12-11T03:04:05.000Z");
  const day = (offset: number) => new Date(NOW - offset * 86_400_000).toISOString().slice(0, 10);

  it("今日を含む直近 30 日の箱の合計を返す", () => {
    expect(storedBytesIn30Days({ [day(0)]: 10, [day(29)]: 5 }, NOW)).toBe(15);
  });

  it("30 日前の箱と未来の箱は数えない", () => {
    expect(storedBytesIn30Days({ [day(30)]: 100, [day(-1)]: 100 }, NOW)).toBe(0);
  });

  it("箱が無ければ 0", () => {
    expect(storedBytesIn30Days({}, NOW)).toBe(0);
    expect(storedBytesIn30Days(undefined, NOW)).toBe(0);
  });
});
