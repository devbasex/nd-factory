import { readRow, writeRow, type AnyRowCodec, type RowCodec, type Stored, type StoredIdentity } from "@nd-factory/contracts/row-codec";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { loginCodec, loginDeleteCodec, loginSubjectCodec, userCodec, type LoginDeleteRow } from "@nd-factory/contracts/rows/users";
import type { CognitoLogin } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { cond, writeAtomically, type Condition, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createTeamHandlers, type TEAM_OPERATION_NAMES } from "../../src/modules/teams/index.ts";
import { buildRelink, type Loaded, type RelinkRead } from "../../src/modules/users/writes.ts";

// 書かない照らし（op: "check"）の「保存してあった version と incarnation のまま」の条件の今の振る舞いを固定する。
// writes.ts の buildRelink の予約の行の照合（sameVersion）と、seats.ts の残る持ち主の席の照らし（seatUnchanged）。
// 条件は attribute_exists(pk) と、version・incarnation のそれぞれを「保存の値があれば =、無ければ attribute_not_exists」にした and

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const OTHER_INC = "4f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5c";
// 予約の行の貸し出しの値（作り物の UUID）
const LEASE = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
const id = (kind: string, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const USER_ID = id("usr", 1) as Id<"usr">;

const value = (v: unknown): Stored => ({ kind: "value", value: v });
const absent: Stored = { kind: "absent" };

describe("buildRelink: 予約の行の照合（sameVersion）", () => {
  const login: CognitoLogin = {
    cognitoSub: "acme-sub-b",
    username: "google_acme-sub-b",
    sessionId: "acme-jti-b",
    idp: "google",
    subject: "acme-google-1",
    authTime: NOW / 1000,
    accountLabel: null,
    emailVerified: true,
  };
  const reservationRow = (): Record<string, unknown> =>
    writeRow(loginDeleteCodec, {
      schema_version: 1,
      version: 2,
      incarnation: INC,
      user_id: USER_ID,
      idp: "github",
      subject: "acme-github-1",
      cognito_sub: "acme-sub-other",
      reserved_at: AT,
      attempt_id: "5f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b",
      lease_key: LEASE,
      lease_until: AT,
    } as never) as Record<string, unknown>;
  // 置き換えの組み立てに使う行（予約の照合とは関係しない。中身は使い場所の形だけ合わせる）
  const plain = <L>(codec: RowCodec<L>, row: Record<string, unknown>): Loaded<L> => {
    const raw = writeRow(codec, { schema_version: 1, version: 1, incarnation: INC, ...row } as never) as Record<string, unknown>;
    const read = readRow(codec as unknown as AnyRowCodec, raw);
    if (!read.ok) throw new Error(`読めない: ${read.reason}`);
    return { row: read.row as L, raw, stored: { schema_version: value(1), version: value(1), incarnation: value(INC) } };
  };
  const readWith = (stored: StoredIdentity | null): RelinkRead => {
    const common = { user_id: USER_ID, idp: "google", subject: "acme-google-1", cognito_sub: "acme-sub-a", bound_auth_time: AT };
    return {
      subject: plain(loginSubjectCodec, common),
      login: plain(loginCodec, { ...common, linked_at: AT, email_verified: true }),
      previousBinding: null,
      user: plain(userCodec, { user_id: USER_ID, login_count: 1, display_name: "acme", created_at: AT }),
      reservation: stored === null ? null : ({ row: reservationRow() as unknown as LoginDeleteRow, raw: reservationRow(), stored } as Loaded<LoginDeleteRow>),
    };
  };
  const guardOf = (writes: readonly TransactItem[]) => writes.find((w) => w.key.sk === "LOGIN_DELETE");
  const check = (condition: Condition): TransactItem => ({
    table: "users",
    op: "check",
    key: { pk: `USER#${USER_ID}`, sk: "LOGIN_DELETE" },
    condition,
    onConflict: "state_mismatch",
  });

  it("予約の行が無ければ、照合は「行が無いこと」", () => {
    expect(guardOf(buildRelink(login, readWith(null), NOW_ISO))).toEqual(check(cond.notExists("pk")));
  });

  it.each([
    ["version と incarnation の両方に値", value(2), value(INC), cond.and(cond.exists("pk"), cond.eq("version", 2), cond.eq("incarnation", INC))],
    ["incarnation が無い", value(2), absent, cond.and(cond.exists("pk"), cond.eq("version", 2), cond.notExists("incarnation"))],
    ["version が無い", absent, value(INC), cond.and(cond.exists("pk"), cond.notExists("version"), cond.eq("incarnation", INC))],
    ["両方とも無い（attribute_exists(pk) は残る）", absent, absent, cond.and(cond.exists("pk"), cond.notExists("version"), cond.notExists("incarnation"))],
    ["形の違う保存の値（文字列の version）もそのまま", value("2"), value(INC), cond.and(cond.exists("pk"), cond.eq("version", "2"), cond.eq("incarnation", INC))],
  ])("予約の行があれば、保存してあった値のままであることを照合する: %s", (_name, version, incarnation, condition) => {
    const stored: StoredIdentity = { schema_version: value(1), version, incarnation };
    expect(guardOf(buildRelink(login, readWith(stored), NOW_ISO))).toEqual(check(condition));
  });

  it("schema_version は条件に入れない（保存の schema_version が違っても同じ条件）", () => {
    const a = buildRelink(login, readWith({ schema_version: value(1), version: value(2), incarnation: value(INC) }), NOW_ISO);
    const b = buildRelink(login, readWith({ schema_version: absent, version: value(2), incarnation: value(INC) }), NOW_ISO);
    expect(guardOf(a)).toEqual(guardOf(b));
  });

  it("照合は表の上で、読んだときのままなら通り、version・incarnation が変わったか行が消えていれば外れる", async () => {
    const stored: StoredIdentity = { schema_version: value(1), version: value(2), incarnation: value(INC) };
    const guard = guardOf(buildRelink(login, readWith(stored), NOW_ISO))!;
    const run = async (row: Record<string, unknown> | null) => {
      const table = fakeTable();
      if (row !== null) table.seed("users", row);
      return writeAtomically(table.db, [guard]);
    };
    expect(await run(reservationRow())).toEqual({ ok: true });
    const failed = { ok: false, failed: [{ index: 0, onConflict: "state_mismatch" }] };
    expect(await run({ ...reservationRow(), version: 3 })).toEqual(failed);
    expect(await run({ ...reservationRow(), incarnation: OTHER_INC })).toEqual(failed);
    expect(await run(null)).toEqual(failed);
  });
});

describe("seats: 残る持ち主の席の照らし（seatUnchanged）", () => {
  const TEAM = id("team", 1) as Id<"team">;
  const usr = (n: number) => id("usr", n) as Id<"usr">;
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

  const teamRow = () =>
    writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }) as Record<string, unknown>;
  const seatRow = (n: number, role: "owner" | "member", version: number, legacy = false): Record<string, unknown> => {
    const row = writeRow(seatCodec, { schema_version: 1, version, incarnation: INC, team_id: TEAM, user_id: usr(n), role, added_at: AT }) as Record<string, unknown>;
    if (!legacy) return row;
    const { incarnation: _i, ...rest } = row;
    return rest;
  };
  function seeded(keeper: Record<string, unknown>) {
    const table = fakeTable();
    table.seed("teams", teamRow());
    table.seed("teams", keeper);
    table.seed("teams", seatRow(2, "owner", 1));
    table.seed("teams", seatRow(3, "member", 1));
    return table;
  }
  const keeperCheck = (condition: Condition): TransactItem => ({
    table: "teams",
    op: "check",
    key: { pk: `TEAM#${TEAM}`, sk: `SEAT#${usr(1)}` },
    condition,
    onConflict: "rebuild",
  });
  const checkOf = (writes: readonly TransactItem[]) => writes.filter((w) => w.op === "check");

  it("保存の値があれば version・incarnation の = と、持ち主であること（role = owner）を照らす", async () => {
    const table = seeded(seatRow(1, "owner", 5));
    const out = await call("seats.delete", table, usr(1), { team_id: TEAM, user_id: usr(2), version: 1 });
    expect(checkOf(out.writes)).toEqual([keeperCheck(cond.and(cond.exists("pk"), cond.eq("version", 5), cond.eq("incarnation", INC), cond.eq("role", "owner")))]);
    expect(out.writes[2]).toEqual(checkOf(out.writes)[0]);
  });

  it("incarnation を持たない旧形式の席は、incarnation が無いことを照らす（読み手が補った値で組まない）", async () => {
    const table = seeded(seatRow(1, "owner", 5, true));
    const out = await call("seats.update", table, usr(1), { team_id: TEAM, user_id: usr(2), version: 1, role: "member" });
    expect(checkOf(out.writes)).toEqual([keeperCheck(cond.and(cond.exists("pk"), cond.eq("version", 5), cond.notExists("incarnation"), cond.eq("role", "owner")))]);
  });

  it("照らしは表の上で、読んだときのままなら通り、席の version・incarnation・役割が変わったか席が消えていれば rebuild で外れる", async () => {
    for (const legacy of [false, true]) {
      const keeper = seatRow(1, "owner", 5, legacy);
      const out = await call("seats.delete", seeded(keeper), usr(1), { team_id: TEAM, user_id: usr(2), version: 1 });
      const check = checkOf(out.writes)[0]!;
      const run = async (row: Record<string, unknown> | null) => {
        const table = fakeTable();
        if (row !== null) table.seed("teams", row);
        return writeAtomically(table.db, [check]);
      };
      const failed = { ok: false, failed: [{ index: 0, onConflict: "rebuild" }] };
      expect(await run(keeper)).toEqual({ ok: true });
      expect(await run({ ...keeper, version: 6 })).toEqual(failed);
      expect(await run({ ...keeper, incarnation: OTHER_INC })).toEqual(failed);
      expect(await run({ ...keeper, role: "member" })).toEqual(failed);
      expect(await run(null)).toEqual(failed);
    }
  });
});
