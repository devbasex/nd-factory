import { readRow, writeRow, type AnyRowCodec, type RowCodec, type StoredIdentity } from "@nd-factory/contracts/row-codec";
import { cognitoSubjectCodec, loginCodec, loginLinkCodec, loginSubjectCodec, userCodec, type CognitoSubjectRow } from "@nd-factory/contracts/rows/users";
import type { CognitoLogin } from "@nd-factory/core/auth";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { buildFirstSignin, buildLink, buildRelink, type Loaded, type RelinkRead } from "../../src/modules/users/writes.ts";

// buildLink の [3]（つなぐ主体の対応の行 COGNITO#<sub> / COGNITO）の組み立てを固定する（I-005 の直しの前の振る舞い）。
// 対応の行は buildFirstSignin・buildRelink の bindingOf と同じ形で、値は流れの行の candidate_* から取る。
// bound_auth_time は candidate_auth_time の文字列をそのまま写す（秒の小数の無い形も書き換えない）

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const UUID_A = "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
const LINK_ID = "8f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5d";
const UUID_Y = "af1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5f";
const USER_ID = "usr_01890a5d-ac96-774b-bcce-000000000001" as Id<"usr">;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STORED: StoredIdentity = {
  schema_version: { kind: "value", value: 1 },
  version: { kind: "value", value: 1 },
  incarnation: { kind: "value", value: INC },
};

function loaded<L>(codec: RowCodec<L>, row: Record<string, unknown>): Loaded<L> {
  const raw = writeRow(codec, { schema_version: 1, version: 1, incarnation: INC, ...row } as never) as Record<string, unknown>;
  const read = readRow(codec as unknown as AnyRowCodec, raw);
  if (!read.ok) throw new Error(`読めない: ${read.reason}`);
  return { row: read.row as L, raw, stored: STORED };
}

const linkRow = (over: Record<string, unknown> = {}) =>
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
    ...over,
  });
const userRow = () => loaded(userCodec, { user_id: USER_ID, login_count: 1, display_name: "acme", created_at: AT });
const confirmed = { idempotencyKey: UUID_Y, emailVerified: true } as const;

// 対応の行の書き込みの 1 件の全体（incarnation は putIfAbsent が新しく振るため、照らした後に除く）
function expectBinding(w: TransactItem | undefined, row: Omit<CognitoSubjectRow, "incarnation" | "schema_version" | "version">): void {
  expect(w).toBeDefined();
  const { incarnation, ...item } = (w?.item ?? {}) as Record<string, unknown>;
  expect(incarnation).toMatch(UUID_V4);
  expect(incarnation).not.toBe("00000000-0000-4000-8000-000000000000");
  expect({ ...w, item }).toEqual({
    table: "users",
    op: "put",
    key: { pk: `COGNITO#${row.cognito_sub}`, sk: "COGNITO" },
    item: { pk: `COGNITO#${row.cognito_sub}`, sk: "COGNITO", schema_version: 1, version: 1, ...row },
    condition: cond.notExists("pk"),
    onConflict: "state_mismatch",
  });
  // 読み手の形で読み直せる（行の形に合う）
  expect(readRow(cognitoSubjectCodec as unknown as AnyRowCodec, w?.item as Record<string, unknown>).ok).toBe(true);
}

describe("buildLink の [3] 対応の行", () => {
  it("candidate_* と流れの行の利用者から、無いときだけ書く対応の行を組む", () => {
    const writes = buildLink(linkRow(), userRow(), NOW_ISO, confirmed);
    expect(writes).toHaveLength(5);
    expectBinding(writes[3], {
      cognito_sub: "acme-sub-b",
      cognito_username: "github_acme-sub-b",
      idp: "github",
      subject: "acme-github-1",
      user_id: USER_ID,
      bound_auth_time: AT,
    });
  });

  it("対応の行の列は、この 9 つ（キー・版・incarnation を含む）だけで、流れの行の他の列を持ち込まない", () => {
    const writes = buildLink(linkRow(), userRow(), NOW_ISO, confirmed);
    expect(Object.keys(writes[3]?.item ?? {}).sort()).toEqual(
      ["bound_auth_time", "cognito_sub", "cognito_username", "idp", "incarnation", "pk", "schema_version", "sk", "subject", "user_id", "version"].sort(),
    );
  });

  it("bound_auth_time は candidate_auth_time の文字列をそのまま写す（秒の小数の無い形・ミリ秒を持つ形）", () => {
    for (const at of ["2026-12-01T00:00:00Z", "2026-12-09T23:59:58.123Z", "2026-12-01T00:00:00.5Z"]) {
      const writes = buildLink(linkRow({ candidate_auth_time: at }), userRow(), NOW_ISO, confirmed);
      expect(writes[3]?.item?.["bound_auth_time"]).toBe(at);
      // ログインの組と一意の行も同じ値
      expect(writes[1]?.item?.["bound_auth_time"]).toBe(at);
      expect(writes[2]?.item?.["bound_auth_time"]).toBe(at);
    }
  });

  it("cognito_username は candidate_username（sub から作らない）、idp・subject は candidate_idp・candidate_subject（流れの行の idp ではない）", () => {
    const writes = buildLink(
      linkRow({ idp: "github", candidate_sub: "acme-sub-z", candidate_username: "Google_odd-name", candidate_idp: "google", candidate_subject: "acme-google-9" }),
      userRow(),
      NOW_ISO,
      confirmed,
    );
    expectBinding(writes[3], {
      cognito_sub: "acme-sub-z",
      cognito_username: "Google_odd-name",
      idp: "google",
      subject: "acme-google-9",
      user_id: USER_ID,
      bound_auth_time: AT,
    });
  });

  it("account_label の有無と emailVerified は対応の行に載らない", () => {
    const { account_label: _drop, ...noLabel } = linkRow().row;
    const a = buildLink(linkRow(), userRow(), NOW_ISO, { idempotencyKey: UUID_Y, emailVerified: false });
    const b = buildLink(loaded(loginLinkCodec, noLabel as Record<string, unknown>), userRow(), NOW_ISO, confirmed);
    for (const w of [a[3], b[3]]) {
      expect(w?.item).not.toHaveProperty("account_label");
      expect(w?.item).not.toHaveProperty("email_verified");
    }
    const strip = (w: TransactItem | undefined) => ({ ...w, item: { ...w?.item, incarnation: "-" } });
    expect(strip(a[3])).toEqual(strip(b[3]));
  });

  it("呼ぶたびに incarnation を新しく振る", () => {
    const a = buildLink(linkRow(), userRow(), NOW_ISO, confirmed);
    const b = buildLink(linkRow(), userRow(), NOW_ISO, confirmed);
    expect(a[3]?.item?.["incarnation"]).not.toBe(b[3]?.item?.["incarnation"]);
  });

  it.each(["candidate_sub", "candidate_username", "candidate_idp", "candidate_subject", "candidate_auth_time"])("%s が無い流れの行は組まずに投げる", (column) => {
    const { [column as keyof ReturnType<typeof linkRow>["row"]]: _drop, ...rest } = linkRow().row;
    expect(() => buildLink(loaded(loginLinkCodec, rest as Record<string, unknown>), userRow(), NOW_ISO, confirmed)).toThrow("確定する流れの行に、つなぐ主体が無い");
  });
});

// 同じ対応の行を、初回と付け替えは CognitoLogin から組む。値の取り出し元は違っても、同じ値なら同じ行になることを固定する
describe("対応の行の形は 3 つの組み立てで同じ", () => {
  const authSec = Date.parse(AT) / 1000;
  const login: CognitoLogin = {
    cognitoSub: "acme-sub-b",
    username: "github_acme-sub-b",
    sessionId: "acme-jti-b",
    idp: "github",
    subject: "acme-github-1",
    authTime: authSec,
    accountLabel: "ops@example.com",
    emailVerified: true,
  };
  const strip = (w: TransactItem | undefined) => ({ ...w, item: { ...w?.item, incarnation: "-" } });

  it("buildFirstSignin の [3]・buildRelink の対応の行・buildLink の [3] は incarnation を除いて等しい", () => {
    const first = buildFirstSignin(login, USER_ID, NOW_ISO)[3];
    const relinkRead: RelinkRead = {
      subject: loaded(loginSubjectCodec, { user_id: USER_ID, idp: "github", subject: "acme-github-1", cognito_sub: "acme-sub-a", bound_auth_time: AT }),
      login: loaded(loginCodec, {
        user_id: USER_ID,
        idp: "github",
        subject: "acme-github-1",
        cognito_sub: "acme-sub-a",
        bound_auth_time: AT,
        linked_at: AT,
        email_verified: true,
      }),
      previousBinding: null,
      user: userRow(),
      reservation: null,
    };
    const relink = buildRelink(login, relinkRead, NOW_ISO).find((w) => w.key.pk === "COGNITO#acme-sub-b");
    const linked = buildLink(linkRow(), userRow(), NOW_ISO, confirmed)[3];
    expectBinding(first, { cognito_sub: "acme-sub-b", cognito_username: "github_acme-sub-b", idp: "github", subject: "acme-github-1", user_id: USER_ID, bound_auth_time: AT });
    expect(strip(relink)).toEqual(strip(first));
    expect(strip(linked)).toEqual(strip(first));
  });
});
