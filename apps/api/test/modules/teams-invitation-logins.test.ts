import { writeRow } from "@nd-factory/contracts/row-codec";
import { invitationCodec } from "@nd-factory/contracts/rows/teams";
import { loginCodec } from "@nd-factory/contracts/rows/users";
import { createClock } from "@nd-factory/core/clock";
import type { Db, KeyCondition, Page, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";

// invitations.accept が受ける人のログインを読むところ（loginsOf）の振る舞いを固定する:
// users の LOGIN# を強い整合で、lastKey が null になるまでページを送って読み、形の合わない行は数えない

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as Id<never> & `${K}_${string}`;
const TEAM = id("team", 1) as Id<"team">;
const usr = (n: number) => id("usr", n) as Id<"usr">;
const inv = (n: number) => id("inv", n) as Id<"inv">;
const clock = createClock(() => NOW);
const handlers = createTeamHandlers({ clock });

type QueryCall = { table: string; keyCond: KeyCondition; consistent: boolean; startKey: StoredRow | null | undefined };

// 偽の表の query は 1 ページで全部返すので、users の読みだけ pageSize 件ずつに切って lastKey を返す包みを被せる。
// emptyFirst のときは、最初に「空のページで続きがある」ページを挟む
function paged(table: FakeTable, pageSize: number, emptyFirst = false): { db: Db; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const inner = table.db;
  let servedEmpty = false;
  const db: Db = {
    ...inner,
    async query(name, keyCond, opts) {
      calls.push({ table: name, keyCond, consistent: opts.consistent, startKey: opts.startKey });
      if (name !== "users") return inner.query(name, keyCond, opts);
      const { startKey, limit: _limit, ...rest } = opts;
      const all = (await inner.query(name, keyCond, rest)).items;
      if (emptyFirst && !servedEmpty) {
        servedEmpty = true;
        return { items: [], lastKey: { pk: String(all[0]?.["pk"] ?? "X"), sk: "LOGIN#" } };
      }
      const from = startKey == null ? 0 : all.findIndex((r) => String(r["sk"]) > String(startKey["sk"]));
      const start = from < 0 ? all.length : from;
      const items = all.slice(start, start + pageSize);
      const last = items.at(-1);
      const more = start + pageSize < all.length;
      const page: Page = { items, lastKey: more && last !== undefined ? { pk: last["pk"], sk: last["sk"] } : null };
      return page;
    },
  };
  return { db, calls };
}

const ctxOf = (db: Db, userId: Id<"usr">): HandlerContext =>
  ({
    principal: { kind: "human", userId, cognitoSub: "acme-sub", sessionId: "acme-jti", boundAuthTime: AT, authTime: 1 },
    authz: { decision: "allow", projectId: null, role: null },
    clock,
    db,
    sessionRevokedAt: null,
    checkRequester: (async () => true) as unknown as HandlerContext["checkRequester"],
    attemptId: "attempt",
  }) as HandlerContext;

const accept = (db: Db, userId: Id<"usr">) => (handlers["invitations.accept"] as Handler)({ invitation_id: inv(1), team_id: TEAM, idempotency_key: "k" }, ctxOf(db, userId));

function seedInvitation(table: FakeTable): void {
  table.seed("teams", writeRow(invitationCodec, { schema_version: 1, version: 1, incarnation: INC, invitation_id: inv(1), team_id: TEAM, email: "guest@example.com", role: "member", created_by: usr(1), created_at: AT, expires_at: "2026-12-20T00:00:00.000Z" }));
}
function seedLogin(table: FakeTable, userId: Id<"usr">, label: string | undefined, verified: boolean, subject: string): void {
  table.seed("users", writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: userId, idp: "google", subject, cognito_sub: `acme-${subject}`, bound_auth_time: AT, linked_at: AT, ...(label === undefined ? {} : { account_label: label }), email_verified: verified }));
}
const loginSks = (table: FakeTable, userId: Id<"usr">) =>
  table
    .rows("users")
    .filter((r) => r["pk"] === `USER#${userId}` && String(r["sk"]).startsWith("LOGIN#"))
    .map((r) => String(r["sk"]))
    .sort();
const userCalls = (calls: QueryCall[]) => calls.filter((c) => c.table === "users");
const OK = { ok: true, item: { team_id: TEAM, invitation_id: inv(1) } };
const NOT_FOUND = { ok: false, status: 404, reason: "not_found" };

describe("invitations.accept のログインの読み（loginsOf）", () => {
  it("一致するログインが最後のページにだけあっても、ページを最後まで送って見つける", async () => {
    const table = fakeTable();
    seedInvitation(table);
    seedLogin(table, usr(2), "other@example.com", true, "s1");
    seedLogin(table, usr(2), "guest@example.com", false, "s2");
    seedLogin(table, usr(2), "third@example.com", true, "s3");
    seedLogin(table, usr(2), "Guest@Example.com", true, "s4");
    const { db, calls } = paged(table, 1);
    expect((await accept(db, usr(2))).result).toEqual(OK);
    expect(userCalls(calls)).toHaveLength(4);
  });

  it("users の読みはすべて強い整合で、LOGIN# の前方一致、startKey は前のページの lastKey を順に渡し、null で止まる", async () => {
    const table = fakeTable();
    seedInvitation(table);
    for (const s of ["s1", "s2", "s3", "s4", "s5"]) seedLogin(table, usr(2), "other@example.com", true, s);
    const { db, calls } = paged(table, 2);
    expect((await accept(db, usr(2))).result).toEqual(NOT_FOUND);
    const users = userCalls(calls);
    expect(users).toHaveLength(3);
    const sks = loginSks(table, usr(2));
    expect(users.map((c) => c.startKey ?? null)).toEqual([null, { pk: `USER#${usr(2)}`, sk: sks[1] }, { pk: `USER#${usr(2)}`, sk: sks[3] }]);
    for (const c of users) {
      expect(c.consistent).toBe(true);
      expect(c.keyCond).toEqual({ partition: { column: "pk", value: `USER#${usr(2)}` }, sort: { column: "sk", op: "begins_with", value: "LOGIN#" } });
    }
  });

  it("ログインが無ければ 1 回だけ読み、404 で何も書かない", async () => {
    const table = fakeTable();
    seedInvitation(table);
    const { db, calls } = paged(table, 1);
    expect(await accept(db, usr(2))).toEqual({ result: NOT_FOUND, writes: [] });
    expect(userCalls(calls)).toHaveLength(1);
    expect(userCalls(calls)[0]?.startKey ?? null).toBeNull();
  });

  it("空のページでも lastKey があれば続きを読む", async () => {
    const table = fakeTable();
    seedInvitation(table);
    seedLogin(table, usr(2), "guest@example.com", true, "s1");
    const { db, calls } = paged(table, 1, true);
    expect((await accept(db, usr(2))).result).toEqual(OK);
    expect(userCalls(calls)).toHaveLength(2);
  });

  it("形の合わない行は投げずに読み飛ばし、続きのページの一致を数える", async () => {
    const table = fakeTable();
    seedInvitation(table);
    table.seed("users", { pk: `USER#${usr(2)}`, sk: "LOGIN#aaa#broken", account_label: "guest@example.com", email_verified: true });
    seedLogin(table, usr(2), "guest@example.com", true, "s1");
    const { db, calls } = paged(table, 1);
    expect((await accept(db, usr(2))).result).toEqual(OK);
    expect(userCalls(calls).length).toBeGreaterThanOrEqual(2);
  });

  it("形の合わない行だけでは一致の根拠にしない（404）", async () => {
    const table = fakeTable();
    seedInvitation(table);
    table.seed("users", { pk: `USER#${usr(2)}`, sk: "LOGIN#aaa#broken", account_label: "guest@example.com", email_verified: true });
    const { db } = paged(table, 1);
    expect(await accept(db, usr(2))).toEqual({ result: NOT_FOUND, writes: [] });
  });

  it("別の人のログインは読まない（相手の pk の行だけを見る）", async () => {
    const table = fakeTable();
    seedInvitation(table);
    seedLogin(table, usr(3), "guest@example.com", true, "s1");
    const { db } = paged(table, 1);
    expect((await accept(db, usr(2))).result).toEqual(NOT_FOUND);
  });

  it("招待が無ければログインを読まずに 404", async () => {
    const table = fakeTable();
    seedLogin(table, usr(2), "guest@example.com", true, "s1");
    const { db, calls } = paged(table, 1);
    expect(await accept(db, usr(2))).toEqual({ result: NOT_FOUND, writes: [] });
    expect(userCalls(calls)).toHaveLength(0);
  });
});
