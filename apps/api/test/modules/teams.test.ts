import { writeRow } from "@nd-factory/contracts/row-codec";
import { invitationCodec, seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { loginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createTeamHandlers, TEAM_OPERATION_NAMES } from "../../src/modules/teams/index.ts";
import { emailMatches, failed, INVITATION_TTL_MS, invitationStateOf, ownersRemainAfter, pageOf } from "../../src/modules/teams/rules.ts";
import { createSeatsOf } from "../../src/modules/teams/seats-of.ts";

// DynamoDB には触れない。表は偽の表（トランザクションは全件の条件を照らしてから書く）

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as Id<never> & `${K}_${string}`;
const TEAM = id("team", 1) as Id<"team">;
const usr = (n: number) => id("usr", n) as Id<"usr">;
const inv = (n: number) => id("inv", n) as Id<"inv">;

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

function seedTeam(table: FakeTable, version = 1): void {
  table.seed("teams", writeRow(teamCodec, { schema_version: 1, version, incarnation: INC, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
}
function seedSeat(table: FakeTable, userId: Id<"usr">, role: "owner" | "member", version = 1): void {
  table.seed("teams", writeRow(seatCodec, { schema_version: 1, version, incarnation: INC, team_id: TEAM, user_id: userId, role, added_at: AT }));
  table.setIndex("teams", "user-seats", [...(table.rows("teams").filter((r) => typeof r["sk"] === "string" && String(r["sk"]).startsWith("SEAT#")).map((r) => ({ sk: r["sk"], user_id: r["user_id"], team_id: r["team_id"], role: r["role"] })))]);
}
function seedInvitation(table: FakeTable, over: Partial<{ email: string; accepted_at: string; withdrawn_at: string; expires_at: string }> = {}): void {
  table.seed("teams", writeRow(invitationCodec, { schema_version: 1, version: 1, incarnation: INC, invitation_id: inv(1), team_id: TEAM, email: "guest@example.com", role: "member", created_by: usr(1), created_at: AT, expires_at: "2026-12-20T00:00:00.000Z", ...over }));
}
function seedLogin(table: FakeTable, userId: Id<"usr">, label: string | undefined, verified: boolean, subject = "s1"): void {
  table.seed("users", writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: userId, idp: "google", subject, cognito_sub: `acme-${subject}`, bound_auth_time: AT, linked_at: AT, ...(label === undefined ? {} : { account_label: label }), email_verified: verified }));
}
const commit = (table: FakeTable, writes: readonly TransactItem[]) => writeAtomically(table.db, writes);
const owners = (n: number): { id: Id<"usr">; role: "owner" }[] => Array.from({ length: n }, (_, k) => ({ id: usr(10 + k), role: "owner" }));

describe("rules", () => {
  const seat = (n: number, role: "owner" | "member") => ({ schema_version: 1 as const, version: 1, incarnation: INC, team_id: TEAM, user_id: usr(n), role, added_at: AT });
  it("ownersRemainAfter: 持ち主が 1 人のときは外す・メンバーにするで偽、持ち主にするで真", () => {
    const one = [seat(1, "owner"), seat(2, "member")];
    expect(ownersRemainAfter(one, { kind: "delete", userId: usr(1) })).toBe(false);
    expect(ownersRemainAfter(one, { kind: "role", userId: usr(1), role: "member" })).toBe(false);
    expect(ownersRemainAfter(one, { kind: "role", userId: usr(1), role: "owner" })).toBe(true);
    expect(ownersRemainAfter(one, { kind: "delete", userId: usr(2) })).toBe(true);
    expect(ownersRemainAfter(one, { kind: "role", userId: usr(2), role: "owner" })).toBe(true);
  });
  it("ownersRemainAfter: 持ち主が 2 人なら変更も削除も真", () => {
    const two = [seat(1, "owner"), seat(2, "owner")];
    expect(ownersRemainAfter(two, { kind: "delete", userId: usr(1) })).toBe(true);
    expect(ownersRemainAfter(two, { kind: "role", userId: usr(2), role: "member" })).toBe(true);
  });
  it("invitationStateOf: 4 つの状態と期限の境", () => {
    const base = { expires_at: new Date(NOW).toISOString() };
    expect(invitationStateOf({ ...base }, NOW - 1)).toBe("open");
    expect(invitationStateOf({ ...base }, NOW)).toBe("expired");
    expect(invitationStateOf({ ...base }, NOW + 1)).toBe("expired");
    expect(invitationStateOf({ ...base, withdrawn_at: AT }, NOW + 1)).toBe("withdrawn");
    expect(invitationStateOf({ ...base, accepted_at: AT, withdrawn_at: AT }, NOW + 1)).toBe("accepted");
  });
  it("emailMatches: 大文字小文字を問わず、検証済みのログインだけを数える", () => {
    expect(emailMatches("Guest@Example.com", [{ accountLabel: "guest@example.com", emailVerified: true }])).toBe(true);
    expect(emailMatches("guest@example.com", [{ accountLabel: "guest@example.com", emailVerified: false }])).toBe(false);
    expect(emailMatches("guest@example.com", [{ emailVerified: true }, { accountLabel: "other@example.com", emailVerified: true }])).toBe(false);
    expect(emailMatches("guest@example.com", [])).toBe(false);
  });
  it("pageOf: 限りがあれば next_cursor を返し、続きから読める", () => {
    const rows = ["c", "a", "b"];
    const first = pageOf(rows, (r) => r, { limit: 2 });
    expect(first).toEqual({ items: ["a", "b"], next_cursor: "b" });
    expect(pageOf(rows, (r) => r, { limit: 2, cursor: "b" })).toEqual({ items: ["c"], next_cursor: null });
  });
});

describe("createSeatsOf", () => {
  it("索引の候補を席の行で確かめ、役割つきで返す。席が無ければ空", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    expect(await createSeatsOf(table.db)(usr(1))).toEqual([{ teamId: TEAM, role: "owner" }]);
    expect(await createSeatsOf(table.db)(usr(2))).toEqual([]);
    // 席の行が消えた後の古い索引の候補は返さない
    table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${usr(1)}` });
    expect(await createSeatsOf(table.db)(usr(1))).toEqual([]);
  });
  it("表に届かなければ投げる", async () => {
    const table = fakeTable();
    seedSeat(table, usr(1), "owner");
    table.failReads(new Error("unavailable"));
    await expect(createSeatsOf(table.db)(usr(1))).rejects.toThrow();
  });
});

describe("チーム", () => {
  it("teams.create: チームの行と持ち主の席を 1 つのトランザクションに載せ、確定すると読める", async () => {
    const table = fakeTable();
    const out = await call("teams.create", table, usr(1), { name: "a".repeat(100), idempotency_key: "k" });
    expect(out.writes).toHaveLength(2);
    expect((await commit(table, out.writes)).ok).toBe(true);
    const teamId = (out.result as unknown as { item: { team_id: Id<"team"> } }).item.team_id;
    const got = await call("teams.get", table, usr(1), { team_id: teamId });
    expect(got.result).toMatchObject({ ok: true, item: { team_id: teamId, name: "a".repeat(100), version: 1 } });
    expect(table.row("teams", { pk: `TEAM#${teamId}`, sk: `SEAT#${usr(1)}` })).toMatchObject({ role: "owner" });
  });
  it("teams.get: 席の無い人には 404 not_found", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    expect((await call("teams.get", table, usr(2), { team_id: TEAM })).result).toEqual({ ok: false, status: 404, reason: "not_found" });
  });
  it("teams.list: 席を持つチームだけを自分の役割つきで返す", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(2), "member");
    expect((await call("teams.list", table, usr(2), {})).result).toEqual({ ok: true, items: [{ team_id: TEAM, name: "acme", my_role: "member" }], next_cursor: null });
    expect((await call("teams.list", table, usr(3), {})).result).toEqual({ ok: true, items: [], next_cursor: null });
  });
  it("廃した推論の列と持ち込みのキーの列を持つ保存済みの行も読め、名前を変えても列の値を前のまま残す（#1226）", async () => {
    const table = fakeTable();
    const saved = writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "byok", created_at: AT });
    table.seed("teams", { ...saved, model_key_id: id("key", 1) });
    seedSeat(table, usr(1), "owner");
    expect((await call("teams.get", table, usr(1), { team_id: TEAM })).result).toMatchObject({ ok: true, item: { team_id: TEAM, name: "acme", version: 1 } });
    const out = await call("teams.update", table, usr(1), { team_id: TEAM, name: "new", version: 1 });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })).toMatchObject({ name: "new", version: 2, default_inference: "byok" });
  });
  it("teams.update: 読んだ version を条件に名前を変え、古い version は 409", async () => {
    const table = fakeTable();
    seedTeam(table, 3);
    seedSeat(table, usr(1), "owner");
    const stale = await call("teams.update", table, usr(1), { team_id: TEAM, name: "new", version: 2 });
    expect(stale).toMatchObject({ result: { ok: false, status: 409, reason: "version_mismatch" }, writes: [] });
    const out = await call("teams.update", table, usr(1), { team_id: TEAM, name: "new", version: 3 });
    expect(out.result).toEqual({ ok: true, item: { team_id: TEAM, version: 4 } });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })).toMatchObject({ name: "new", version: 4 });
  });
});

describe("席", () => {
  const item = (userId: Id<"usr">, version = 1, extra: object = {}) => ({ team_id: TEAM, user_id: userId, version, ...extra });

  it("seats.list: 呼び名と役割を返す。利用者の行が無ければ呼び名は空", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "member");
    table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: usr(1), login_count: 1, display_name: "acme", created_at: AT }));
    const out = await call("seats.list", table, usr(1), { team_id: TEAM });
    expect(out.result).toMatchObject({ ok: true, items: [{ user_id: usr(1), display_name: "acme", role: "owner" }, { user_id: usr(2), display_name: "", role: "member" }] });
  });

  describe("seats.list のアカウントの表示", () => {
    // 1: 呼び名のある持ち主、2: 呼び名の無いメンバー、3: 呼び名もアカウントの表示も無いメンバー
    const seeded = (): FakeTable => {
      const table = fakeTable();
      seedTeam(table);
      seedSeat(table, usr(1), "owner");
      seedSeat(table, usr(2), "member");
      seedSeat(table, usr(3), "member");
      table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: usr(1), login_count: 1, display_name: "acme", created_at: AT }));
      seedLogin(table, usr(1), "ops@example.com", true);
      seedLogin(table, usr(2), undefined, true);
      seedLogin(table, usr(2), "guest@example.com", true, "s2");
      seedLogin(table, usr(3), undefined, true);
      return table;
    };
    const rowOf = (n: number, role: "owner" | "member", over: object = {}) => ({ user_id: usr(n), display_name: "", role, added_at: AT, version: 1, ...over });
    const withoutLabels = { ok: true, items: [rowOf(1, "owner", { display_name: "acme" }), rowOf(2, "member"), rowOf(3, "member")], next_cursor: null };

    it("持ち主には、呼び名の無い席にだけ返す。アカウントの表示が無い席には入れない", async () => {
      expect((await call("seats.list", seeded(), usr(1), { team_id: TEAM })).result).toEqual({
        ...withoutLabels,
        items: [rowOf(1, "owner", { display_name: "acme" }), rowOf(2, "member", { account_label: "guest@example.com" }), rowOf(3, "member")],
      });
    });

    it("メンバーの応答には入らない（自分の席でも）", async () => {
      expect((await call("seats.list", seeded(), usr(2), { team_id: TEAM })).result).toEqual(withoutLabels);
    });

    it("持ち主の委任の応答には入らない", async () => {
      const table = seeded();
      const ctx = { ...ctxOf(table, usr(1)), principal: { kind: "delegation", userId: usr(1) } } as unknown as HandlerContext;
      expect((await handlers["seats.list"]({ team_id: TEAM }, ctx)).result).toEqual(withoutLabels);
    });
  });

  it("持ち主が 100 人でも書き込みは 3 件（dispatch の 4 件と合わせて 7 件）", async () => {
    const table = fakeTable();
    seedTeam(table);
    for (const o of owners(100)) seedSeat(table, o.id, "owner");
    seedSeat(table, usr(500), "member");
    const self = owners(100)[0]!.id;
    const other = owners(100)[1]!.id;
    expect((await call("seats.delete", table, self, item(self))).writes).toHaveLength(3);
    expect((await call("seats.delete", table, self, item(other))).writes).toHaveLength(3);
    expect((await call("seats.update", table, self, item(other, 1, { role: "member" }))).writes).toHaveLength(3);
    expect((await call("seats.update", table, self, item(usr(500), 1, { role: "owner" }))).writes).toHaveLength(3);
  });

  it("残る持ち主の席は、自分の席が対象でなければ自分の席、対象なら ID が最も小さいほかの持ち主の席", async () => {
    const table = fakeTable();
    seedTeam(table);
    for (const n of [3, 2, 1]) seedSeat(table, usr(n), "owner");
    const keysOf = (writes: readonly TransactItem[]) => writes.filter((w) => w.op === "check").map((w) => w.key.sk);
    expect(keysOf((await call("seats.delete", table, usr(3), item(usr(1)))).writes)).toEqual([`SEAT#${usr(3)}`]);
    expect(keysOf((await call("seats.delete", table, usr(3), item(usr(3)))).writes)).toEqual([`SEAT#${usr(1)}`]);
  });

  it("2 人の持ち主が互いを外しても、1 人は残る", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "owner");
    const aRemovesB = await call("seats.delete", table, usr(1), item(usr(2)));
    const bRemovesA = await call("seats.delete", table, usr(2), item(usr(1)));
    expect((await commit(table, aRemovesB.writes)).ok).toBe(true);
    // 後の方はチームの行の version が上がっているため条件が外れ、rebuild の件だけが外れる
    const second = await commit(table, bRemovesA.writes);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.failed.every((f) => f.onConflict === "rebuild")).toBe(true);
    // 組み直し: 読み直すと、外された人の席はもう無いので 404
    expect((await call("seats.delete", table, usr(2), item(usr(1)))).result).toEqual({ ok: false, status: 404, reason: "not_found" });
    const owning = table.rows("teams").filter((r) => String(r["sk"]).startsWith("SEAT#") && r["role"] === "owner");
    expect(owning).toHaveLength(1);
  });

  it("last_owner: 最後の持ち主を外す・メンバーにするは 409。版の照合が先", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "member");
    expect((await call("seats.delete", table, usr(1), item(usr(1)))).result).toEqual({ ok: false, status: 409, reason: "last_owner" });
    expect((await call("seats.update", table, usr(1), item(usr(1), 1, { role: "member" }))).result).toEqual({ ok: false, status: 409, reason: "last_owner" });
    expect((await call("seats.delete", table, usr(1), item(usr(1), 9))).result).toEqual({ ok: false, status: 409, reason: "version_mismatch" });
  });

  it("持ち主が 1 人だけで、自分の席へ役割 owner を送る変更は確定する。席の無い人は 404", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    const out = await call("seats.update", table, usr(1), item(usr(1), 1, { role: "owner" }));
    expect(out.result).toEqual({ ok: true, item: { user_id: usr(1), version: 2 } });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect((await call("seats.delete", table, usr(1), item(usr(9)))).result).toEqual({ ok: false, status: 404, reason: "not_found" });
  });

  it("残る持ち主の席が確定の前に変わると、条件が外れて組み直しになる", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "owner");
    const out = await call("seats.delete", table, usr(1), item(usr(2)));
    // 残る持ち主（自分の席）を別の要求が先に書き換える
    seedSeat(table, usr(1), "owner", 2);
    const outcome = await commit(table, out.writes);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failed.every((f) => f.onConflict === "rebuild")).toBe(true);
  });

  it("seats.delete: 確定すると席の行が消える", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "member");
    const out = await call("seats.delete", table, usr(1), item(usr(2)));
    expect(out.result).toEqual({ ok: true, item: { user_id: usr(2) } });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${usr(2)}` })).toBeUndefined();
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })).toMatchObject({ version: 2 });
  });
});

describe("seats.leave（自分で抜ける。#621）", () => {
  it("メンバーは自分で抜けられ、確定すると自分の席の行だけが消える", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "member");
    const out = await call("seats.leave", table, usr(2), { team_id: TEAM });
    expect(out.result).toEqual({ ok: true, item: { team_id: TEAM } });
    // メンバーが抜けても持ち主の数は変わらないので、残る持ち主の照らしは足さない
    expect(out.writes).toHaveLength(2);
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${usr(2)}` })).toBeUndefined();
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${usr(1)}` })).toBeDefined();
  });

  it("最後の持ち主は抜けられない（409 last_owner）。何も書かない", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "member");
    expect(await call("seats.leave", table, usr(1), { team_id: TEAM })).toEqual({ result: { ok: false, status: 409, reason: "last_owner" }, writes: [] });
  });

  it("ほかの持ち主がいれば持ち主も抜けられ、残る持ち主の席を照らす", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "owner");
    const out = await call("seats.leave", table, usr(2), { team_id: TEAM });
    expect(out.result).toEqual({ ok: true, item: { team_id: TEAM } });
    expect(out.writes.filter((w) => w.op === "check").map((w) => w.key.sk)).toEqual([`SEAT#${usr(1)}`]);
    expect((await commit(table, out.writes)).ok).toBe(true);
  });

  it("2 人の持ち主が同時に抜けても、1 人は残る", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    seedSeat(table, usr(2), "owner");
    const first = await call("seats.leave", table, usr(1), { team_id: TEAM });
    const second = await call("seats.leave", table, usr(2), { team_id: TEAM });
    expect((await commit(table, first.writes)).ok).toBe(true);
    expect((await commit(table, second.writes)).ok).toBe(false);
    // 組み直すと、残る持ち主は自分だけなので断る
    expect((await call("seats.leave", table, usr(2), { team_id: TEAM })).result).toEqual({ ok: false, status: 409, reason: "last_owner" });
  });

  it("席の無い人は 404", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedSeat(table, usr(1), "owner");
    expect((await call("seats.leave", table, usr(9), { team_id: TEAM })).result).toEqual({ ok: false, status: 404, reason: "not_found" });
  });
});

describe("招待", () => {
  const accept = (table: FakeTable, userId: Id<"usr">) => call("invitations.accept", table, userId, { invitation_id: inv(1), team_id: TEAM, idempotency_key: "k" });

  it("invitations.create: 期限は 7 日で、確定すると一覧に pending で載る", async () => {
    const table = fakeTable();
    seedSeat(table, usr(1), "owner");
    const out = await call("invitations.create", table, usr(1), { team_id: TEAM, email: "guest@example.com", role: "member", idempotency_key: "k" });
    expect(out.writes).toHaveLength(2);
    expect((await commit(table, out.writes)).ok).toBe(true);
    const listed = await call("invitations.list", table, usr(1), { team_id: TEAM });
    expect(listed.result).toMatchObject({ ok: true, items: [{ email: "guest@example.com", role: "member", state: "pending", expires_at: new Date(NOW + INVITATION_TTL_MS).toISOString() }] });
    // 招待の期限（7 日）から 90 日で消える
    expect(table.rows("teams").find((r) => String(r["sk"]).startsWith("INVITE#"))?.["expire_at"]).toBe(Math.floor(NOW / 1000) + 97 * 86_400);
  });

  it("招待のリンクだけでは席が作れない: 検証済みで一致するメールが無ければ 404 で何も書かない", async () => {
    const table = fakeTable();
    seedInvitation(table);
    // ログインが無い・メールが違う・検証済みでない
    expect(await accept(table, usr(2))).toEqual({ result: { ok: false, status: 404, reason: "not_found" }, writes: [] });
    seedLogin(table, usr(2), "other@example.com", true);
    seedLogin(table, usr(2), "guest@example.com", false, "s2");
    expect(await accept(table, usr(2))).toEqual({ result: { ok: false, status: 404, reason: "not_found" }, writes: [] });
    expect(table.rows("teams").some((r) => r["sk"] === `SEAT#${usr(2)}`)).toBe(false);
  });

  it("相手でない人には、受け済み・取り下げ済み・期限切れの招待でも 404（状態を知らせない）", async () => {
    for (const over of [{ accepted_at: AT }, { withdrawn_at: AT }, { expires_at: "2026-12-01T00:00:00.000Z" }]) {
      const table = fakeTable();
      seedInvitation(table, over);
      seedLogin(table, usr(2), "other@example.com", true);
      expect((await accept(table, usr(2))).result).toEqual({ ok: false, status: 404, reason: "not_found" });
    }
  });

  it("一致した人には 3 つの 409 を返す", async () => {
    const cases: [object, string][] = [
      [{ accepted_at: AT }, "invitation_accepted"],
      [{ withdrawn_at: AT }, "invitation_withdrawn"],
      [{ expires_at: "2026-12-10T03:04:05.000Z" }, "invitation_expired"],
    ];
    for (const [over, reason] of cases) {
      const table = fakeTable();
      seedInvitation(table, over);
      seedLogin(table, usr(2), "Guest@Example.com", true);
      expect((await accept(table, usr(2))).result).toEqual({ ok: false, status: 409, reason });
    }
  });

  it("一致した人が受けると、席と受けた印が書かれ、チームの行の version は上がらない", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedInvitation(table);
    seedLogin(table, usr(2), "guest@example.com", true);
    const out = await accept(table, usr(2));
    expect(out.result).toEqual({ ok: true, item: { team_id: TEAM, invitation_id: inv(1) } });
    expect((await commit(table, out.writes)).ok).toBe(true);
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${usr(2)}` })).toMatchObject({ role: "member" });
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: `INVITE#${inv(1)}` })).toMatchObject({ accepted_by: usr(2), accepted_at: new Date(NOW).toISOString() });
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })).toMatchObject({ version: 1 });
  });

  it("同時の 2 つで 1 つだけ受ける: 負けた方の外れは受け済み（別の人）か既に席がある（同じ人）", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedInvitation(table);
    seedLogin(table, usr(2), "guest@example.com", true);
    seedLogin(table, usr(3), "guest@example.com", true);
    const first = await accept(table, usr(2));
    const other = await accept(table, usr(3));
    const same = await accept(table, usr(2));
    expect((await commit(table, first.writes)).ok).toBe(true);
    const lostOther = await commit(table, other.writes);
    expect(lostOther.ok).toBe(false);
    if (!lostOther.ok) expect(lostOther.failed.map((f) => f.index)).toEqual([1]);
    expect(other.conflicts?.[1]).toEqual({ result: { ok: false, status: 409, reason: "invitation_accepted" } });
    const lostSame = await commit(table, same.writes);
    expect(lostSame.ok).toBe(false);
    if (!lostSame.ok) expect(lostSame.failed.map((f) => f.index)).toEqual([0, 1]);
    expect(same.writes[0]?.onConflict).toBe("state_mismatch");
  });

  it("invitations.delete: open と expired に取り下げの印を書き、受け済みと取り下げ済みは 409", async () => {
    for (const over of [{}, { expires_at: "2026-12-01T00:00:00.000Z" }]) {
      const table = fakeTable();
      seedSeat(table, usr(1), "owner");
      seedInvitation(table, over);
      const out = await call("invitations.delete", table, usr(1), { team_id: TEAM, invitation_id: inv(1) });
      expect(out.result).toEqual({ ok: true, item: { invitation_id: inv(1) } });
      expect((await commit(table, out.writes)).ok).toBe(true);
      expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: `INVITE#${inv(1)}` })).toMatchObject({ withdrawn_at: new Date(NOW).toISOString() });
    }
    for (const [over, reason] of [[{ accepted_at: AT }, "invitation_accepted"], [{ withdrawn_at: AT }, "invitation_withdrawn"]] as const) {
      const table = fakeTable();
      seedSeat(table, usr(1), "owner");
      seedInvitation(table, over);
      expect((await call("invitations.delete", table, usr(1), { team_id: TEAM, invitation_id: inv(1) })).result).toEqual({ ok: false, status: 409, reason });
    }
    const table = fakeTable();
    seedSeat(table, usr(1), "owner");
    expect((await call("invitations.delete", table, usr(1), { team_id: TEAM, invitation_id: inv(1) })).result).toEqual({ ok: false, status: 404, reason: "not_found" });
  });
});

describe("createTeamHandlers", () => {
  it("13 操作のハンドラーを返す", () => {
    expect(Object.keys(handlers).sort()).toEqual([...TEAM_OPERATION_NAMES].sort());
    expect(TEAM_OPERATION_NAMES).toHaveLength(13);
  });
});

describe("要素の失敗の結果", () => {
  it("上限で断るときに渡した今の値・上限・減らし方を持ち、渡さなければ項目ごと無い", () => {
    const capacity = { now: 5, limit: 5, unit: "items", reduce: "remove" } as const;
    expect(failed(409, "too_many_teams", capacity)).toStrictEqual({ ok: false, status: 409, reason: "too_many_teams", capacity });
    expect(failed(409, "too_many_teams")).toStrictEqual({ ok: false, status: 409, reason: "too_many_teams" });
  });
});
