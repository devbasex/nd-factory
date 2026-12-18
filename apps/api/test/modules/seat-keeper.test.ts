import { writeRow } from "@nd-factory/contracts/row-codec";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { createClock } from "@nd-factory/core/clock";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createTeamHandlers, type TEAM_OPERATION_NAMES } from "../../src/modules/teams/index.ts";

// seats.ts の changeSeat の「残す持ち主の席」の選び方の今の振る舞いを固定する。
// 要求者が対象でなければ要求者の席（要求者が持ち主のままの照らしを兼ねる）、対象なら、ほかの持ち主のうち利用者の ID が最も小さい席。
// 要求者がもう持ち主でなければ 403、席が無ければ 404 で書き込みなし。

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as Id<"team">;
const usr = (n: number) => `usr_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as Id<"usr">;

const clock = createClock(() => NOW);
const handlers = createTeamHandlers({ clock });
const ctxOf = (table: FakeTable, userId: Id<"usr">): HandlerContext =>
  ({
    principal: { kind: "human", userId, cognitoSub: "acme-sub", sessionId: "acme-jti", boundAuthTime: AT, authTime: 1 },
    authz: { decision: "allow", projectId: null, role: null },
    clock,
    db: table.db,
    sessionRevokedAt: null,
    checkRequester: (async () => true) as unknown as HandlerContext["checkRequester"],
    attemptId: "attempt",
  }) as HandlerContext;
const call = (name: (typeof TEAM_OPERATION_NAMES)[number], table: FakeTable, userId: Id<"usr">, item: unknown) => (handlers[name] as Handler)(item, ctxOf(table, userId));

type Seat = readonly [n: number, role: "owner" | "member"];
function seeded(seats: readonly Seat[]): FakeTable {
  const table = fakeTable();
  table.seed("teams", writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
  for (const [n, role] of seats) table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: usr(n), role, added_at: AT }));
  return table;
}
const item = (n: number, extra: object = {}) => ({ team_id: TEAM, user_id: usr(n), version: 1, ...extra });
const keepersOf = (writes: readonly TransactItem[]) => writes.filter((w) => w.op === "check").map((w) => w.key.sk);
const seatKey = (n: number) => `SEAT#${usr(n)}`;

type Kind = "delete" | "member";
const run = (kind: Kind, table: FakeTable, requester: number, target: number) =>
  kind === "delete" ? call("seats.delete", table, usr(requester), item(target)) : call("seats.update", table, usr(requester), item(target, { role: "member" }));

describe.each<Kind>(["delete", "member"])("残す持ち主の席の選び方（%s）", (kind) => {
  it("要求者が対象でない持ち主なら、ID がより小さい持ち主がいても要求者の席", async () => {
    const table = seeded([[1, "owner"], [2, "owner"], [5, "owner"], [7, "member"]]);
    expect(keepersOf((await run(kind, table, 5, 2)).writes)).toEqual([seatKey(5)]);
  });

  it("要求者が対象そのものなら、ほかの持ち主のうち ID が最も小さい席", async () => {
    const table = seeded([[4, "owner"], [9, "owner"], [3, "owner"], [1, "member"]]);
    expect(keepersOf((await run(kind, table, 9, 9)).writes)).toEqual([seatKey(3)]);
  });

  it("要求者がメンバーなら 403 role_insufficient、席を持たない人なら 404 not_found で書き込みなし", async () => {
    const table = seeded([[1, "member"], [6, "owner"], [3, "owner"]]);
    expect(await run(kind, table, 1, 6)).toEqual({ result: { ok: false, status: 403, reason: "role_insufficient" }, writes: [] });
    expect(await run(kind, table, 99, 6)).toEqual({ result: { ok: false, status: 404, reason: "not_found" }, writes: [] });
  });

  it("ID の比べ方は 16 進の桁の順（…09 は …0a・…0b より前）", async () => {
    const table = seeded([[0x0a, "owner"], [0x09, "owner"], [0x0b, "owner"]]);
    expect(keepersOf((await run(kind, table, 0x0b, 0x0b)).writes)).toEqual([seatKey(0x09)]);
  });

  it("メンバーの席が対象でも要求者の席の照らしを入れる", async () => {
    const table = seeded([[2, "owner"], [4, "owner"], [5, "member"]]);
    expect(keepersOf((await run(kind, table, 4, 5)).writes)).toEqual([seatKey(4)]);
  });

  it("照らしは書き込みの 3 件目（席・チームの行の後）で、ちょうど 1 件", async () => {
    const table = seeded([[1, "owner"], [2, "owner"]]);
    const out = await run(kind, table, 1, 2);
    expect(out.writes).toHaveLength(3);
    expect(out.writes[2]).toMatchObject({ table: "teams", op: "check", key: { pk: `TEAM#${TEAM}`, sk: seatKey(1) }, onConflict: "rebuild" });
  });
});

describe("持ち主にする変更", () => {
  it("ほかの人を持ち主にするときは、要求者の席の照らしを入れる（書き込みは 3 件）", async () => {
    const out = await call("seats.update", seeded([[1, "owner"], [2, "member"]]), usr(1), item(2, { role: "owner" }));
    expect(out.result).toEqual({ ok: true, item: { user_id: usr(2), version: 2 } });
    expect(keepersOf(out.writes)).toEqual([seatKey(1)]);
    expect(out.writes).toHaveLength(3);
  });

  it("自分の席を持ち主のままにするときは、席の書き込みの条件だけで足りる（書き込みは 2 件）", async () => {
    const out = await call("seats.update", seeded([[1, "owner"]]), usr(1), item(1, { role: "owner" }));
    expect(keepersOf(out.writes)).toEqual([]);
    expect(out.writes).toHaveLength(2);
  });
});
