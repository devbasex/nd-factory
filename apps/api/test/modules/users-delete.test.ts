import { writeRow } from "@nd-factory/contracts/row-codec";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { allowedDomainCodec, cognitoSubjectCodec, localBrowserCodec, loginCodec, loginDeleteCodec, loginSubjectCodec, understandingCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { TABLE_PURPOSES } from "@nd-factory/contracts/tables";
import type { CognitoAdmin } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { cond, writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { purgeUser, type ScheduledDeps } from "../../src/entries/scheduled-fn.ts";
import { releaseSeatsOf } from "../../src/modules/teams/delete.ts";
import { displayNameOf } from "../../src/modules/teams/seats.ts";
import { usersDeleteHandler, USER_DELETE_MAX_WRITES } from "../../src/modules/users/delete.ts";
import type { UserModuleDeps } from "../../src/modules/users/index.ts";

// 退会（users.delete。#131）。ハンドラーと偽の表で、消すもの・残すもの・断る条件と、定期ジョブが消し終えた後に個人情報が読めないことを確かめる。
// DynamoDB と Cognito には触れない。値は作り物だけ

const NOW = Date.parse("2026-12-18T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const clock = createClock(() => NOW);
const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;
const USER = id("usr", 1) as Id<"usr">;
const OTHER = id("usr", 2) as Id<"usr">;
const UNDERSTANDING_ISSUE = "acme/web#12";
const TEAM_A = id("team", 1) as Id<"team">;
const TEAM_B = id("team", 2) as Id<"team">;

// 消した利用者の個人情報（呼び名・メールアドレス・IdP の主体）。消し終えた後にどの表にも残らないことを確かめる
const NAME = "acme-departing";
const EMAIL = "departing@example.com";
const SUBJECT = "acme-google-departing";
const COGNITO_SUB = "acme-sub-departing";
const DELETE_REQUEST = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a51";
const PURGE_ATTEMPT = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a52";
const PURGE_LEASE = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a53";
const USERNAME = "google_acme-sub-departing";

type CognitoCalls = { readonly deleted: string[]; readonly signedOut: string[] };

function cognitoOf(calls: CognitoCalls): CognitoAdmin {
  return {
    getUser: async (username) => (username === USERNAME && !calls.deleted.includes(username) ? { sub: COGNITO_SUB, identities: [], email: EMAIL, emailVerified: true } : null),
    globalSignOut: async (username) => void calls.signedOut.push(username),
    deleteUser: async (username) => void calls.deleted.push(username),
  };
}

// 席を外す件は api-fn と同じくチームのモジュールが組む
const depsOf = (calls: CognitoCalls): UserModuleDeps => ({
  cognito: cognitoOf(calls),
  clock,
  releaseSeats: releaseSeatsOf,
  config: {
    appClientId: "acme-client",
    authorizeUrl: "https://login.example.com/oauth2/authorize",
    tokenUrl: "https://login.example.com/oauth2/token",
    webOrigin: "https://app.example.com",
    idpNames: { google: "Google", github: "github" },
    enabledIdps: ["google"],
    loginPrompts: { google: null, github: null },
  },
  link: { exchange: async () => ({ ok: false }), verify: async () => ({ ok: false, reason: "invalid" }) as never },
});

const ctxOf = (table: FakeTable, checks: { passed: boolean } = { passed: true }): HandlerContext =>
  ({
    principal: { kind: "human", userId: USER, cognitoSub: COGNITO_SUB, sessionId: "acme-jti", boundAuthTime: AT, authTime: 1 },
    authz: { decision: "allow", projectId: null, role: null },
    clock,
    db: table.db,
    sessionRevokedAt: null,
    checkRequester: (async () => checks.passed) as unknown as HandlerContext["checkRequester"],
    attemptId: "attempt",
    requestScope: new Map(),
  }) as unknown as HandlerContext;

const meta = { schema_version: 1 as const, incarnation: INC };

function seedUser(table: FakeTable): void {
  table.seed("users", writeRow(userCodec, { ...meta, version: 3, user_id: USER, login_count: 1, display_name: NAME, created_at: AT }));
  table.seed(
    "users",
    writeRow(loginCodec, { ...meta, version: 1, user_id: USER, idp: "google", subject: SUBJECT, cognito_sub: COGNITO_SUB, bound_auth_time: AT, linked_at: AT, account_label: EMAIL, email_verified: true }),
  );
  table.seed("users", writeRow(loginSubjectCodec, { ...meta, version: 1, user_id: USER, idp: "google", subject: SUBJECT, cognito_sub: COGNITO_SUB, bound_auth_time: AT }));
  table.seed("users", writeRow(cognitoSubjectCodec, { ...meta, version: 1, cognito_sub: COGNITO_SUB, cognito_username: USERNAME, idp: "google", subject: SUBJECT, user_id: USER, bound_auth_time: AT }));
  // 定期ジョブが消す行（許可されたドメイン・手元の Chrome・理解の記録・通知先・最終閲覧時刻）
  table.seed("users", writeRow(allowedDomainCodec, { ...meta, version: 1, user_id: USER, domain: "example.com", created_at: AT }));
  table.seed(
    "users",
    writeRow(localBrowserCodec, { ...meta, version: 1, local_browser_id: id("lbr", 1), user_id: USER, name: "macOS の Chrome", os: "macos", public_key: `B${"A".repeat(86)}`, origins: ["https://staging.example.com"], created_at: AT }),
  );
  table.seed("users", writeRow(understandingCodec, { ...meta, user_id: USER, viewpoint: "security", stage: "discussed", at: AT, issue: UNDERSTANDING_ISSUE }));
  table.seed("notices", { pk: `USER#${USER}`, sk: "DEST#dst_1", schema_version: 1, label: EMAIL });
  table.seed("local", { pk: `USER#${USER}`, sk: "LOCAL_READ", schema_version: 1 });
  table.seed("secrets", { pk: `HOLDER#${USER}`, sk: "SECRET#sec_1", schema_version: 1 });
  // 操作の記録は主体を利用者の ID だけで持つ（Value 4）。記録は消さない
  table.seed("audit", { pk: `USER#${USER}`, sk: `${AT}#aud_1`, actor: { kind: "human", user_id: USER }, operation: "users.update", target_ids: [] });
}

function seedTeam(table: FakeTable, teamId: Id<"team">, seats: readonly { readonly userId: Id<"usr">; readonly role: "owner" | "member" }[]): void {
  table.seed("teams", writeRow(teamCodec, { ...meta, version: 1, team_id: teamId, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
  for (const seat of seats) table.seed("teams", writeRow(seatCodec, { ...meta, version: 1, team_id: teamId, user_id: seat.userId, role: seat.role, added_at: AT }));
  const index = table.rows("teams").filter((r) => String(r["sk"]).startsWith("SEAT#")).map((r) => ({ sk: r["sk"], user_id: r["user_id"], team_id: r["team_id"], role: r["role"] }));
  table.setIndex("teams", "user-seats", index);
}

const call = (table: FakeTable, calls: CognitoCalls, version = 3): Promise<HandlerOutput> => usersDeleteHandler(depsOf(calls))({ version, idempotency_key: DELETE_REQUEST }, ctxOf(table));
const commit = (table: FakeTable, writes: readonly TransactItem[]) => writeAtomically(table.db, writes);
const noCalls = (): CognitoCalls => ({ deleted: [], signedOut: [] });

function scheduledDeps(table: FakeTable): ScheduledDeps {
  return {
    db: table.db,
    clock,
    log: createLogger({ request_id: "scheduled", fn: "scheduled-fn", endpoint: "scheduled" }, () => {}),
    remainingMs: () => 60_000,
    buildRetire: () => [],
    closeApprovals: async () => {},
    noticeSilentMachines: async () => {},
    noticeSilentFronts: async () => {},
    settleTransfers: async () => {},
    purgeMovedSecrets: async () => {},
    closeConnection: async () => {},
    closeEditors: async () => {},
    removeCarries: async () => {},
    purgeLeftConsultations: async () => {},
    purgeExpiredCarries: async () => {},
  };
}

describe("users.delete（退会。#131）", () => {
  it("利用者の行・ログイン・IdP の主体の行・Cognito の対応の行・席を消し、削除待ちの行を書き、Cognito の利用者を消す", async () => {
    const table = fakeTable();
    seedUser(table);
    seedTeam(table, TEAM_A, [
      { userId: USER, role: "owner" },
      { userId: OTHER, role: "owner" },
    ]);
    seedTeam(table, TEAM_B, [
      { userId: OTHER, role: "owner" },
      { userId: USER, role: "member" },
    ]);
    const calls = noCalls();
    const out = await call(table, calls);
    expect(out.result).toEqual({ ok: true, item: { user_id: USER } });
    expect(calls).toEqual({ deleted: [USERNAME], signedOut: [USERNAME] });
    expect(await commit(table, out.writes)).toEqual({ ok: true });

    expect(table.row("users", { pk: `USER#${USER}`, sk: "USER" })).toBeUndefined();
    expect(table.row("users", { pk: `USER#${USER}`, sk: `LOGIN#google#${SUBJECT}` })).toBeUndefined();
    expect(table.row("users", { pk: `LOGIN#google#${SUBJECT}`, sk: "LOGIN" })).toBeUndefined();
    expect(table.row("users", { pk: `COGNITO#${COGNITO_SUB}`, sk: "COGNITO" })).toBeUndefined();
    expect(table.row("teams", { pk: `TEAM#${TEAM_A}`, sk: `SEAT#${USER}` })).toBeUndefined();
    expect(table.row("teams", { pk: `TEAM#${TEAM_B}`, sk: `SEAT#${USER}` })).toBeUndefined();
    // ほかの人の席とチームは残る
    expect(table.row("teams", { pk: `TEAM#${TEAM_A}`, sk: `SEAT#${OTHER}` })).toBeDefined();
    expect(table.row("teams", { pk: `TEAM#${TEAM_B}`, sk: "TEAM" })).toBeDefined();
    expect(table.row("local", { pk: `USER#${USER}`, sk: "PURGE_USER" })).toMatchObject({ user_id: USER, requested_at: new Date(NOW).toISOString(), purge_pending: "1" });
  });

  it("ほかに持ち主のいないチームがあれば 409 last_owner で断り、Cognito を呼ばない（チームが持ち主なしにならない）", async () => {
    const table = fakeTable();
    seedUser(table);
    seedTeam(table, TEAM_A, [
      { userId: USER, role: "owner" },
      { userId: OTHER, role: "member" },
    ]);
    const calls = noCalls();
    expect(await call(table, calls)).toEqual({ result: { ok: false, status: 409, reason: "last_owner" }, writes: [] });
    expect(calls.deleted).toEqual([]);
  });

  it("1 人だけのチームの持ち主も 409 last_owner（先にチームを消す）", async () => {
    const table = fakeTable();
    seedUser(table);
    seedTeam(table, TEAM_A, [{ userId: USER, role: "owner" }]);
    expect((await call(table, noCalls())).result).toEqual({ ok: false, status: 409, reason: "last_owner" });
  });

  it("消したチーム（チームの行が無い）に残る席は、持ち主の数を照らさずに外す", async () => {
    const table = fakeTable();
    seedUser(table);
    seedTeam(table, TEAM_A, [{ userId: USER, role: "owner" }]);
    await commit(table, [{ table: "teams", op: "delete", key: { pk: `TEAM#${TEAM_A}`, sk: "TEAM" }, condition: cond.exists("pk"), onConflict: "fail" }]);
    const out = await call(table, noCalls());
    expect(out.result).toEqual({ ok: true, item: { user_id: USER } });
    expect(await commit(table, out.writes)).toEqual({ ok: true });
    expect(table.row("teams", { pk: `TEAM#${TEAM_A}`, sk: `SEAT#${USER}` })).toBeUndefined();
  });

  it("持ち主の席を外す件は、残る持ち主の席が変わっていないことを照らす（同時に抜けた持ち主がいれば確定しない）", async () => {
    const table = fakeTable();
    seedUser(table);
    seedTeam(table, TEAM_A, [
      { userId: USER, role: "owner" },
      { userId: OTHER, role: "owner" },
    ]);
    const out = await call(table, noCalls());
    // 読んだ後に、もう 1 人の持ち主が抜けた
    table.seed("teams", writeRow(seatCodec, { ...meta, version: 2, team_id: TEAM_A, user_id: OTHER, role: "member", added_at: AT }));
    expect((await commit(table, out.writes)).ok).toBe(false);
    expect(table.row("users", { pk: `USER#${USER}`, sk: "USER" })).toBeDefined();
  });

  it("読んだ版が違えば 409 version_mismatch、連携の解除の途中なら 409 login_delete_in_progress", async () => {
    const table = fakeTable();
    seedUser(table);
    expect((await call(table, noCalls(), 2)).result).toEqual({ ok: false, status: 409, reason: "version_mismatch" });
    table.seed(
      "users",
      writeRow(loginDeleteCodec, {
        ...meta,
        version: 1,
        user_id: USER,
        idp: "google",
        subject: SUBJECT,
        cognito_sub: COGNITO_SUB,
        reserved_at: AT,
        attempt_id: PURGE_ATTEMPT,
        lease_key: PURGE_LEASE,
        lease_until: AT,
      }),
    );
    expect((await call(table, noCalls())).result).toEqual({ ok: false, status: 409, reason: "login_delete_in_progress" });
  });

  it("1 回の書き込みに収まらない数の席があれば 409 too_many_teams", async () => {
    const table = fakeTable();
    seedUser(table);
    for (let n = 0; n < USER_DELETE_MAX_WRITES; n += 1) seedTeam(table, id("team", 100 + n) as Id<"team">, [{ userId: USER, role: "member" }]);
    // 席のほかに、利用者・ログイン・IdP の主体・Cognito の対応・削除待ちの 5 件を書く
    const capacity = { now: 80, limit: 75, unit: "items", reduce: "remove" };
    expect((await call(table, noCalls())).result).toEqual({ ok: false, status: 409, reason: "too_many_teams", capacity });
  });

  it("抜けられるチームの数は、書き込みの多いチームから数え、その数までチームを減らせば退会できる", async () => {
    const table = fakeTable();
    seedUser(table);
    // 持ち主の席は、残る持ち主の照らしも書くので 1 チームで 2 件になる
    const seatsOf = (n: number) => (n < 30 ? [{ userId: USER, role: "owner" }, { userId: OTHER, role: "owner" }] as const : [{ userId: USER, role: "member" }] as const);
    for (let n = 0; n < 50; n += 1) seedTeam(table, id("team", 100 + n) as Id<"team">, seatsOf(n));
    expect((await call(table, noCalls())).result).toMatchObject({ reason: "too_many_teams", capacity: { now: 50, limit: 45 } });

    const left = fakeTable();
    seedUser(left);
    for (let n = 0; n < 45; n += 1) seedTeam(left, id("team", 100 + n) as Id<"team">, seatsOf(n));
    expect((await call(left, noCalls())).result).toMatchObject({ ok: true });
  });

  // 現状固定（#1884 のリファクタリングの前に、今の振る舞いを記録する）
  it("現状固定: IdP の主体の行がほかの利用者のもので、Cognito の対応の行が無いログインは、その行を消さず Cognito も呼ばない", async () => {
    const table = fakeTable();
    seedUser(table);
    table.remove("users", { pk: `COGNITO#${COGNITO_SUB}`, sk: "COGNITO" });
    table.seed("users", writeRow(loginSubjectCodec, { ...meta, version: 1, user_id: OTHER, idp: "google", subject: SUBJECT, cognito_sub: COGNITO_SUB, bound_auth_time: AT }));
    const calls = noCalls();
    const out = await call(table, calls);
    expect(out.result).toEqual({ ok: true, item: { user_id: USER } });
    expect(calls).toEqual({ deleted: [], signedOut: [] });
    expect(out.writes.map((w) => `${w.table} ${w.op} ${JSON.stringify(w.key ?? null)}`)).toEqual([
      `users delete ${JSON.stringify({ pk: `USER#${USER}`, sk: "USER" })}`,
      `users delete ${JSON.stringify({ pk: `USER#${USER}`, sk: `LOGIN#google#${SUBJECT}` })}`,
      `local put ${JSON.stringify({ pk: `USER#${USER}`, sk: "PURGE_USER" })}`,
    ]);
    expect(await commit(table, out.writes)).toEqual({ ok: true });
    expect(table.row("users", { pk: `LOGIN#google#${SUBJECT}`, sk: "LOGIN" })).toMatchObject({ user_id: OTHER });
  });

  it("要求元の照合が外れたら、Cognito を呼ばずに 409 state_mismatch", async () => {
    const table = fakeTable();
    seedUser(table);
    const calls = noCalls();
    const out = await usersDeleteHandler(depsOf(calls))({ version: 3, idempotency_key: DELETE_REQUEST }, ctxOf(table, { passed: false }));
    expect(out).toEqual({ result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] });
    expect(calls.deleted).toEqual([]);
  });

  it("定期ジョブが消し終えると、呼び名・メールアドレス・IdP の主体・理解の記録がどの表にも残らず、操作の記録は利用者の ID だけを残して名前を引けない", async () => {
    const table = fakeTable();
    seedUser(table);
    const out = await call(table, noCalls());
    expect(await commit(table, out.writes)).toEqual({ ok: true });
    expect(await purgeUser(scheduledDeps(table), USER, () => 60_000)).toBe("done");

    const everything = JSON.stringify(TABLE_PURPOSES.map((purpose) => table.rows(purpose)));
    for (const value of [NAME, EMAIL, SUBJECT, UNDERSTANDING_ISSUE]) expect(everything, value).not.toContain(value);
    expect(table.rows("users").filter((r) => String(r["pk"]) === `USER#${USER}`)).toEqual([]);
    expect(table.rows("notices").filter((r) => String(r["pk"]) === `USER#${USER}`)).toEqual([]);
    expect(table.rows("local").filter((r) => String(r["pk"]) === `USER#${USER}`)).toEqual([]);
    expect(table.rows("secrets")).toEqual([]);
    // 記録は追記だけで残り、主体の利用者の ID から名前を引くと空になる（監査ログのページは名前を出せない）
    expect(table.rows("audit")).toHaveLength(1);
    expect(await displayNameOf(table.db, USER)).toBe("");
  });
});
