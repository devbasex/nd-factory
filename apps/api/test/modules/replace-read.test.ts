import {
  readRow,
  rowReplaceOf,
  writeRow,
  type AnyRowCodec,
  type RowCodec,
  type StoredIdentity,
} from "@nd-factory/contracts/row-codec";
import {
  invitationCodec,
  seatCodec,
  teamCodec,
} from "@nd-factory/contracts/rows/teams";
import {
  cognitoSubjectCodec,
  loginCodec,
  loginDeleteCodec,
  loginLinkCodec,
  loginSubjectCodec,
  userCodec,
} from "@nd-factory/contracts/rows/users";
import type { CognitoLogin } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import {
  cond,
  type Condition,
  type TransactItem,
} from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import {
  fakeTable,
  type FakeTable,
} from "../../../../packages/core/test/fakes/table.ts";
import {
  createTeamHandlers,
  type TEAM_OPERATION_NAMES,
} from "../../src/modules/teams/index.ts";
import {
  buildLink,
  buildRelink,
  buildReservation,
  buildUnlink,
  type Loaded,
  type RelinkRead,
  type UnlinkRead,
} from "../../src/modules/users/writes.ts";

// 読んだ行の置き換え（rowReplaceOf → replaceIfVersion。version・incarnation は読み手の見る形の値、expect は保存してあった値）の
// 振る舞いを、writes.ts・seats.ts・invitations.ts の全ての使い場所で固定する。
// 保存してあった値（stored）と読み手の見る形の値（row）をわざと違えて、条件は stored から、書く値は row から作ることを確かめる

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const UUID_A = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
const UUID_B = "7f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5c";
const LINK_ID = "8f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5d";
const UUID_Y = "af1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5f";
const USER_ID = "usr_01890a5d-ac96-774b-bcce-000000000001" as Id<"usr">;

// 読み手の見る形の version は 3。保存してあった値は version が 7（形の違う値の代わり）、incarnation は無い（旧形式）
const ROW_VERSION = 3;
const STORED: StoredIdentity = {
  schema_version: { kind: "value", value: 1 },
  version: { kind: "value", value: 7 },
  incarnation: { kind: "absent" },
};
const storedCondition = [
  cond.exists("pk"),
  cond.eq("version", 7),
  cond.notExists("incarnation"),
];

// 行を書き手の形で作り、読み直して Loaded にする（stored だけ差し替える）
function loaded<L>(
  codec: RowCodec<L>,
  row: Record<string, unknown>,
  stored: StoredIdentity = STORED,
): Loaded<L> {
  const raw = writeRow(codec, {
    schema_version: 1,
    version: ROW_VERSION,
    incarnation: INC,
    ...row,
  } as never) as Record<string, unknown>;
  const read = readRow(codec as unknown as AnyRowCodec, raw);
  if (!read.ok) throw new Error(`読めない: ${read.reason}`);
  return { row: read.row as L, raw, stored };
}

// 置き換えの 1 件の全体。item は rowReplaceOf の戻り値に、row の version に 1 を足した値と row の incarnation を足したもの
function replaced<L extends { version: number; incarnation: string }>(
  table: "users" | "teams",
  codec: RowCodec<L>,
  read: { row: L; raw: Readonly<Record<string, unknown>> },
  next: L,
  condition: Condition,
  onConflict: TransactItem["onConflict"],
): TransactItem {
  const item = {
    ...rowReplaceOf(codec, read.raw, next),
    version: read.row.version + 1,
    incarnation: read.row.incarnation,
  } as unknown as TransactItem["item"];
  return {
    table,
    op: "put",
    key: { pk: read.raw["pk"] as string, sk: read.raw["sk"] as string },
    item,
    condition,
    onConflict,
  };
}

const userLoaded = () =>
  loaded(userCodec, {
    user_id: USER_ID,
    login_count: 2,
    display_name: "acme",
    created_at: AT,
  });
const githubLogin = () =>
  loaded(loginCodec, {
    user_id: USER_ID,
    idp: "github",
    subject: "acme-github-1",
    cognito_sub: "acme-sub-g",
    bound_auth_time: AT,
    linked_at: AT,
    email_verified: true,
  });

describe("buildLink の置き換え", () => {
  const link = () =>
    loaded(loginLinkCodec, {
      link_id: LINK_ID,
      state: "verified",
      created_at: AT,
      user_id: USER_ID,
      session_sub: "acme-sub-a",
      session_id: "acme-jti-a",
      session_bound_auth_time: AT,
      idp: "github",
      exchange_idempotency_key: UUID_A,
      exchange_fingerprint: "0".repeat(64),
      candidate_sub: "acme-sub-b",
      candidate_username: "github_acme-sub-b",
      candidate_idp: "github",
      candidate_subject: "acme-github-1",
      candidate_auth_time: AT,
      account_label: "ops@example.com",
      expires_at: new Date(NOW + 60_000).toISOString(),
      expire_at: Math.floor((NOW + 60_000) / 1000),
    });

  it("[0] 流れの行は used へ置き換え、条件は保存してあった version・incarnation と「verified・期限の前」", () => {
    const l = link();
    const writes = buildLink(l, userLoaded(), NOW_ISO, {
      idempotencyKey: UUID_Y,
      emailVerified: true,
    });
    const [w0] = writes;
    expect(w0).toEqual(
      replaced(
        "users",
        loginLinkCodec,
        l,
        {
          link_id: LINK_ID,
          state: "used",
          created_at: AT,
          user_id: USER_ID,
          session_sub: "acme-sub-a",
          session_id: "acme-jti-a",
          session_bound_auth_time: AT,
          idp: "github",
          exchange_idempotency_key: UUID_A,
          exchange_fingerprint: "0".repeat(64),
          account_label: "ops@example.com",
          used_idempotency_key: UUID_Y,
          linked_idp: "github",
          linked_subject: "acme-github-1",
          expires_at: new Date(NOW + 60_000).toISOString(),
          expire_at: w0?.item?.["expire_at"] as number,
          schema_version: 1,
          version: ROW_VERSION,
          incarnation: INC,
        },
        cond.and(
          ...storedCondition,
          cond.and(
            cond.eq("state", "verified"),
            cond.gt("expires_at", NOW_ISO),
          ),
        ),
        "state_mismatch",
      ),
    );
    expect(w0?.item).toMatchObject({
      version: ROW_VERSION + 1,
      incarnation: INC,
      state: "used",
    });
    expect(w0?.item).not.toHaveProperty("candidate_sub");
    expect(w0?.item).not.toHaveProperty("code_verifier");
  });

  it("[4] 利用者の行は login_count を 1 足して置き換え、条件は保存してあった値だけ（rebuild）", () => {
    const u = userLoaded();
    const writes = buildLink(link(), u, NOW_ISO, {
      idempotencyKey: UUID_Y,
      emailVerified: true,
    });
    expect(writes[4]).toEqual(
      replaced(
        "users",
        userCodec,
        u,
        { ...u.row, login_count: 3 },
        cond.and(...storedCondition),
        "rebuild",
      ),
    );
    expect(writes[4]?.item).toMatchObject({
      login_count: 3,
      version: ROW_VERSION + 1,
      incarnation: INC,
    });
  });

  it("保存してあった値が row と同じでも、条件は stored の値で組む", () => {
    const sameStored: StoredIdentity = {
      schema_version: { kind: "value", value: 1 },
      version: { kind: "value", value: ROW_VERSION },
      incarnation: { kind: "value", value: INC },
    };
    const u = loaded(
      userCodec,
      {
        user_id: USER_ID,
        login_count: 2,
        display_name: "acme",
        created_at: AT,
      },
      sameStored,
    );
    const writes = buildLink(link(), u, NOW_ISO, {
      idempotencyKey: UUID_Y,
      emailVerified: true,
    });
    expect(writes[4]?.condition).toEqual(
      cond.and(
        cond.exists("pk"),
        cond.eq("version", ROW_VERSION),
        cond.eq("incarnation", INC),
      ),
    );
  });
});

describe("buildRelink の置き換え", () => {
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

  it("ログインの組と一意の行を、cognito_sub・bound_auth_time を新しい値にして置き換え、条件に「前の cognito_sub・利用者」を足す", () => {
    const subject = loaded(loginSubjectCodec, {
      user_id: USER_ID,
      idp: "google",
      subject: "acme-google-1",
      cognito_sub: "acme-sub-a",
      bound_auth_time: AT,
    });
    const l = loaded(loginCodec, {
      user_id: USER_ID,
      idp: "google",
      subject: "acme-google-1",
      cognito_sub: "acme-sub-a",
      bound_auth_time: AT,
      linked_at: AT,
      email_verified: true,
    });
    const read: RelinkRead = {
      subject,
      login: l,
      previousBinding: null,
      user: userLoaded(),
      reservation: null,
    };
    const writes = buildRelink(login, read, NOW_ISO);
    const unchanged = cond.and(
      cond.eq("cognito_sub", "acme-sub-a"),
      cond.eq("user_id", USER_ID),
    );
    expect(writes[1]).toEqual(
      replaced(
        "users",
        loginCodec,
        l,
        { ...l.row, cognito_sub: "acme-sub-b", bound_auth_time: NOW_ISO },
        cond.and(...storedCondition, unchanged),
        "state_mismatch",
      ),
    );
    expect(writes[2]).toEqual(
      replaced(
        "users",
        loginSubjectCodec,
        subject,
        { ...subject.row, cognito_sub: "acme-sub-b", bound_auth_time: NOW_ISO },
        cond.and(...storedCondition, unchanged),
        "state_mismatch",
      ),
    );
    expect(writes[1]?.item).toMatchObject({
      version: ROW_VERSION + 1,
      incarnation: INC,
      cognito_sub: "acme-sub-b",
    });
  });
});

describe("buildReservation と buildUnlink の置き換え", () => {
  const binding = () =>
    loaded(cognitoSubjectCodec, {
      cognito_sub: "acme-sub-g",
      cognito_username: "github_acme-sub-g",
      idp: "github",
      subject: "acme-github-1",
      user_id: USER_ID,
      bound_auth_time: AT,
    });
  const reservation = () =>
    loaded(loginDeleteCodec, {
      user_id: USER_ID,
      idp: "github",
      subject: "acme-github-1",
      cognito_sub: "acme-sub-g",
      reserved_at: AT,
      attempt_id: UUID_A,
      lease_key: UUID_B,
      lease_until: AT,
    });
  const unlinkRead = (): UnlinkRead => ({
    user: userLoaded(),
    login: githubLogin(),
    binding: binding(),
    reservation: reservation(),
  });
  const sameTarget = cond.and(
    cond.eq("idp", "github"),
    cond.eq("subject", "acme-github-1"),
    cond.eq("cognito_sub", "acme-sub-g"),
  );
  const ATTEMPT = "8f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5d";

  it("takeover: 予約の行の attempt_id・lease_key・lease_until を書き換え、条件は保存してあった値・リースの期限切れ・同じログイン", () => {
    const read = unlinkRead();
    const r = read.reservation!;
    const [w0] = buildReservation("takeover", read, {
      attemptId: ATTEMPT,
      leaseKey: UUID_Y,
      nowMs: NOW,
    });
    const until = w0?.item?.["lease_until"] as string;
    expect(Date.parse(until)).toBeGreaterThan(NOW);
    expect(w0).toEqual(
      replaced(
        "users",
        loginDeleteCodec,
        r,
        {
          ...r.row,
          attempt_id: ATTEMPT,
          lease_key: UUID_Y,
          lease_until: until,
        },
        cond.and(
          ...storedCondition,
          cond.and(cond.lt("lease_until", NOW_ISO), sameTarget),
        ),
        "state_mismatch",
      ),
    );
    expect(w0?.item).toMatchObject({
      version: ROW_VERSION + 1,
      incarnation: INC,
    });
  });

  it("extend: lease_until だけを延ばし、条件は保存してあった値・自分の実行・同じログイン", () => {
    const read = unlinkRead();
    const r = read.reservation!;
    const [w0] = buildReservation("extend", read, {
      attemptId: ATTEMPT,
      leaseKey: UUID_Y,
      nowMs: NOW,
    });
    const until = w0?.item?.["lease_until"] as string;
    expect(Date.parse(until)).toBeGreaterThan(NOW);
    expect(w0).toEqual(
      replaced(
        "users",
        loginDeleteCodec,
        r,
        { ...r.row, lease_until: until },
        cond.and(
          ...storedCondition,
          cond.and(cond.eq("attempt_id", ATTEMPT), sameTarget),
        ),
        "state_mismatch",
      ),
    );
  });

  it("buildUnlink [4]: 利用者の行を login_count を 1 引いて置き換え、条件は保存してあった値だけ（rebuild）", () => {
    const read = unlinkRead();
    const writes = buildUnlink(read, ATTEMPT);
    expect(writes[4]).toEqual(
      replaced(
        "users",
        userCodec,
        read.user,
        { ...read.user.row, login_count: 1 },
        cond.and(...storedCondition),
        "rebuild",
      ),
    );
    expect(writes[4]?.item).toMatchObject({
      login_count: 1,
      version: ROW_VERSION + 1,
      incarnation: INC,
    });
  });
});

// チームの席と招待。旧形式の行（incarnation が無い）を読むと、row の incarnation は鍵から決まる値で、stored は absent になる
describe("席と招待の置き換え（旧形式の行）", () => {
  const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as Id<"team">;
  const usr = (n: number) =>
    `usr_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as Id<"usr">;
  const INV = "inv_01890a5d-ac96-774b-bcce-000000000001" as Id<"inv">;
  const clock = createClock(() => NOW);
  const handlers = createTeamHandlers({ clock });
  const ctxOf = (table: FakeTable, userId: Id<"usr">): HandlerContext =>
    ({
      principal: {
        kind: "human",
        userId,
        cognitoSub: "acme-sub",
        sessionId: "acme-jti",
        boundAuthTime: AT,
        authTime: 1,
      },
      authz: { decision: "allow", projectId: null, role: null },
      clock,
      db: table.db,
      sessionRevokedAt: null,
      checkRequester: (async () =>
        true) as unknown as HandlerContext["checkRequester"],
      attemptId: "attempt",
    }) as HandlerContext;
  const call = (
    name: (typeof TEAM_OPERATION_NAMES)[number],
    table: FakeTable,
    userId: Id<"usr">,
    item: unknown,
  ) => (handlers[name] as Handler)(item, ctxOf(table, userId));

  // incarnation を持たない（U3b より前の）行を表に置く
  const legacy = <L>(
    codec: RowCodec<L>,
    row: Record<string, unknown>,
  ): Record<string, unknown> => {
    const { incarnation: _i, ...rest } = writeRow(codec, {
      schema_version: 1,
      incarnation: INC,
      ...row,
    } as never) as Record<string, unknown>;
    return rest;
  };
  const readBack = <L>(codec: RowCodec<L>, raw: Record<string, unknown>) => {
    const read = readRow(codec as unknown as AnyRowCodec, raw);
    if (!read.ok) throw new Error(`読めない: ${read.reason}`);
    expect(read.stored.incarnation).toEqual({ kind: "absent" });
    return {
      row: read.row as L & { version: number; incarnation: string },
      raw,
    };
  };
  const legacyCondition = (version: number) =>
    cond.and(
      cond.exists("pk"),
      cond.eq("version", version),
      cond.notExists("incarnation"),
    );

  function seeded() {
    const table = fakeTable();
    const team = legacy(teamCodec, {
      version: 4,
      team_id: TEAM,
      name: "acme",
      plan: "unlimited",
      currency: "JPY",
      default_place: "machine",
      default_inference: "managed",
      created_at: AT,
    });
    const owner = legacy(seatCodec, {
      version: 1,
      team_id: TEAM,
      user_id: usr(1),
      role: "owner",
      added_at: AT,
    });
    const member = legacy(seatCodec, {
      version: 2,
      team_id: TEAM,
      user_id: usr(2),
      role: "member",
      added_at: AT,
    });
    for (const r of [team, owner, member]) table.seed("teams", r);
    return { table, team, owner, member };
  }

  // 要求者の席が、読んだ行のまま持ち主であることの照らし
  const requesterCheck = (seat: Record<string, unknown>) => ({
    table: "teams",
    op: "check",
    key: { pk: seat["pk"], sk: seat["sk"] },
    condition: cond.and(
      cond.exists("pk"),
      cond.eq("version", 1),
      cond.notExists("incarnation"),
      cond.eq("role", "owner"),
    ),
    onConflict: "rebuild",
  });

  it("seats.update: 席は役割を変えて置き換え（version_mismatch）、チームの行は同じ中身で置き換える（rebuild）", async () => {
    const { table, team, owner, member } = seeded();
    const out = await call("seats.update", table, usr(1), {
      team_id: TEAM,
      user_id: usr(2),
      version: 2,
      role: "owner",
    });
    const t = readBack(teamCodec, team);
    const m = readBack(seatCodec, member);
    expect(out.writes).toEqual([
      replaced(
        "teams",
        seatCodec,
        m,
        { ...m.row, role: "owner" } as never,
        legacyCondition(2),
        "version_mismatch",
      ),
      replaced(
        "teams",
        teamCodec,
        t,
        t.row as never,
        legacyCondition(4),
        "rebuild",
      ),
      requesterCheck(owner),
    ]);
    expect(out.writes[0]?.item).toMatchObject({
      version: 3,
      incarnation: m.row.incarnation,
      role: "owner",
    });
    expect(out.writes[1]?.item).toMatchObject({
      version: 5,
      incarnation: t.row.incarnation,
    });
    expect(out.result).toEqual({
      ok: true,
      item: { user_id: usr(2), version: 3 },
    });
  });

  it("seats.delete: チームの行の置き換えは同じ形（rebuild）", async () => {
    const { table, team } = seeded();
    const out = await call("seats.delete", table, usr(1), {
      team_id: TEAM,
      user_id: usr(2),
      version: 2,
    });
    const t = readBack(teamCodec, team);
    expect(out.writes[1]).toEqual(
      replaced(
        "teams",
        teamCodec,
        t,
        t.row as never,
        legacyCondition(4),
        "rebuild",
      ),
    );
  });

  const invitation = () =>
    legacy(invitationCodec, {
      version: 6,
      invitation_id: INV,
      team_id: TEAM,
      email: "guest@example.com",
      role: "member",
      created_by: usr(1),
      created_at: AT,
      expires_at: "2026-12-20T00:00:00.000Z",
    });

  it("invitations.accept: 招待の行に accepted_by・accepted_at を足して置き換える（version_mismatch）", async () => {
    const table = fakeTable();
    const raw = invitation();
    table.seed("teams", raw);
    table.seed(
      "users",
      writeRow(loginCodec, {
        schema_version: 1,
        version: 1,
        incarnation: INC,
        user_id: usr(2),
        idp: "google",
        subject: "s1",
        cognito_sub: "acme-s1",
        bound_auth_time: AT,
        linked_at: AT,
        account_label: "guest@example.com",
        email_verified: true,
      }),
    );
    const out = await call("invitations.accept", table, usr(2), {
      team_id: TEAM,
      invitation_id: INV,
      idempotency_key: "k",
    });
    const i = readBack(invitationCodec, raw);
    expect(out.writes[1]).toEqual(
      replaced(
        "teams",
        invitationCodec,
        i,
        { ...i.row, accepted_by: usr(2), accepted_at: NOW_ISO } as never,
        legacyCondition(6),
        "version_mismatch",
      ),
    );
    expect(out.writes[1]?.item).toMatchObject({
      version: 7,
      incarnation: i.row.incarnation,
    });
  });

  it("invitations.delete: 招待の行に withdrawn_at を足して置き換える（version_mismatch）", async () => {
    const { table, owner } = seeded();
    const raw = invitation();
    table.seed("teams", raw);
    const out = await call("invitations.delete", table, usr(1), {
      team_id: TEAM,
      invitation_id: INV,
      idempotency_key: "k",
    });
    const i = readBack(invitationCodec, raw);
    expect(out.writes).toEqual([
      replaced(
        "teams",
        invitationCodec,
        i,
        { ...i.row, withdrawn_at: NOW_ISO } as never,
        legacyCondition(6),
        "version_mismatch",
      ),
      requesterCheck(owner),
    ]);
  });
});
