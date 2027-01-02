import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readRow } from "../src/row-codec.ts";
import { expireAtSeconds, type RowKey, SEQ_DIGITS, seqKey } from "../src/rows/common.ts";
import { decisionState, deliveryState } from "../src/rows/decisions.ts";
import { destinationKind, noticeKind } from "../src/rows/notices.ts";
import { invitationRow, seatRole } from "../src/rows/teams.ts";
import { usageKind } from "../src/rows/usage.ts";
import { emailLabel, GITHUB_CODE_KEEP_MS, idp, loginCodec, loginLinkState, loginRow } from "../src/rows/users.ts";
import { defineTables, type RowSpec, SETTLED_INDEXES, TABLE_PURPOSES, TABLES, type TableSpec, TableSpecError } from "../src/tables.ts";
import { AT, id, PRJ, ROW_CASES, USR } from "./fixtures/rows.ts";

// 詳細設計の行と、全体の設計が列を決めた 6 つの行（IdP の主体の一意の行・プロジェクト・割り当て・レーン・承認の依頼・操作の記録）
const DETAIL_ROWS = [
  "user",
  "login",
  "delegation",
  "team",
  "seat",
  "invitation",
  "machine",
  "usage_month",
  "repository",
  "sprint",
  "progress_event",
  "answer",
  "notice",
  "destination",
  "cost_record",
  "idempotency",
];
const OVERALL_ROWS = ["login_subject", "project", "assignment", "lane", "approval", "audit"];
// 認証（Cognito の sub から利用者を引く読み手・サインアウトしたセッションを断つ・ログインをつなぐ流れ・GitHub のサインインの仲介が使った認可コードの印）のために足した行
const AUTH_ROWS = ["cognito_subject", "session_revocation", "login_link", "github_code"];
// 行の書き手の設計（#109）の決定 10 で足した行（委任の使った時刻）
const WRITER_ROWS = ["delegation_used"];
// 許可されたドメイン（#770）で足した行
const ALLOWED_DOMAIN_ROWS = ["allowed_domain"];
// 手元の Chrome（#2206）と、フロントを開いていること（#2208）で足した行
const LOCAL_BROWSER_ROWS = ["local_browser", "browser_presence"];
// 入れたプラグインの選択（#2961）で足した行
const PLUGIN_ROWS = ["plugin"];
// 理解の記録（#1710）で足した行
const UNDERSTANDING_ROWS = ["understanding"];
// 最初の 1 件の案内（#4002・#4014）で足した行
const FIRST_GUIDE_ROWS = ["first_guide", "first_guide_view"];
// 多要素認証の行（#3499）
const MFA_ROWS = ["mfa_summary", "mfa_method", "mfa_challenge", "mfa_confirmation", "mfa_recovery", "mfa_phone_request"];
// 値を見た回数の行（#4175）
const SECRET_VIEW_ROWS = ["secret_views"];
// アカウントグループ（#3252）で足した行
const ACCOUNT_GROUP_ROWS = ["account_groups"];
// GitHub App の導入を結ぶ流れ（#5）で足した行（取引・結んだ導入）
const GITHUB_APP_ROWS = ["github_flow", "github_installation"];
// メインの重なりを防ぐ（#775）ために足した行
const PRIMARY_ROWS = ["primary_repository"];
// ログインの連携の解除（#106）で足した行（解除の予約）
const UNLINK_ROWS = ["login_delete"];
// 手元のマシンと手元の会話（#399）の行。テーブル local に置く（マシンの行は teams から移した）
const LOCAL_ROWS = ["machine_mark", "front_watch", "session_mark", "session_position", "machine_auth", "machine_pulse", "machine_bytes", "machine_proof", "machine_proofs_before", "local_env", "machine_status_link", "machine_status_read", "detach_changes", "machine_count", "session_number", "registration", "retired_key", "connection", "read_mark", "user_purge_mark", "team_purge_mark", "project_purge_mark", "purge_mark", "runs", "session_commands", "status", "tail", "chunk", "local_session", "local_input", "session_container", "session_branches", "session_queue", "session_editor", "session_terminal", "browser_connection", "session_handoff", "session_carry", "receiving_key", "mission_token", "consultation_diff", "auth_login", "cloud_setup", "cloud_setup_latest", "auth_states", "secret_scan", "github_request", "secret_check", "secret_transfer", "setting_change", "setting_plan", "development_confirmation", "dev_containers", "ndf_values", "ndf_schema", "ndf_view", "sub_patrol_pointer", "own_issues", "acceptance_test", "acceptance_tests", "acceptance_start", "queue_view", "talk_view", "talk_chunk", "storage_watch", "storage_record", "ndf_user_settings", "settings_backup", "ndf_user_receipt", "ndf_change", "ndf_pull"];
// 廃止したスプリントの保存済みの行（#632）。枠・進めている課題の印・スプリントの ID の引き当て
const SPRINT_ROWS = ["lane_slots", "issue_run", "sprint_ref"];
// 承認の依頼が足す行の種類。詳細設計（decisions.md）の行
const DECISION_ROWS = ["approval_ref", "approval_material", "open_approval", "answered_digest"];
// シークレット（#754）が足した行の種類。詳細設計（secrets.md）の行
const SECRET_ROWS = ["secret", "secret_value", "secret_name", "secret_deleted"];
// 別のプロジェクトへの渡し（#3674）が足した行の種類
const SECRET_SHARE_ROWS = ["secret_share", "secret_share_target"];
// フィーチャートグルの値（#1750）と SaaS オーナー（#1751）と開発者モード（#2209）と機能の使われ方（#2580）
const SAAS_ROWS = ["global_flag", "user_flag", "notice_flag_mark", "archived_projects_mark", "saas_owner_mark", "saas_owner", "developer_mode", "usage_day"];
// コネクタ（#2412）
const CONNECTOR_ROW_NAMES = ["connector_connection", "connector_flow", "connector_value", "connector_login", "connector_turn", "connector_app", "connector_limit", "connector_company", "connector_confirmation", "connector_auth_request", "connector_proof"];
// 作った後に書き換えるため、行の書き手の設計の決定 2 で version を持たせた行の種類
const REWRITTEN_ROWS = ["login", "login_subject", "login_link", "idempotency", "answer"];

const ajv = new Ajv2020({ strict: true, validateFormats: false });

// バイナリの列（Uint8Array）は JSON Schema に写せないので、その列は何でも通す形にする
const jsonSchemaOf = (schema: z.ZodType) => z.toJSONSchema(schema, { unrepresentable: "any" });

function without(row: Readonly<Record<string, unknown>>, column: string): Record<string, unknown> {
  const { [column]: _dropped, ...rest } = row;
  return rest;
}

function keyOf(name: string, row: unknown): RowKey {
  const c = ROW_CASES[name];
  if (c === undefined) throw new Error(`行の種類が無い: ${name}`);
  return (c.keyOf as (r: unknown) => RowKey)(row);
}

function tableOfRow(name: string): TableSpec {
  const spec = Object.values(TABLES).find((t) => t.rows.some((r) => r.name === name));
  if (spec === undefined) throw new Error(`行の種類の表が無い: ${name}`);
  return spec;
}

const cases = Object.entries(ROW_CASES);

describe("行の形（受け入れ条件 8）", () => {
  it("行の形の見本がすべてそろい、どの表の行の種類とも 1 対 1 に当たる", () => {
    expect(Object.keys(ROW_CASES).sort()).toEqual([...DETAIL_ROWS, ...OVERALL_ROWS, ...AUTH_ROWS, ...WRITER_ROWS, ...ALLOWED_DOMAIN_ROWS, ...LOCAL_BROWSER_ROWS, ...PLUGIN_ROWS, ...UNDERSTANDING_ROWS, ...FIRST_GUIDE_ROWS, ...ACCOUNT_GROUP_ROWS, ...MFA_ROWS, ...UNLINK_ROWS, ...GITHUB_APP_ROWS, ...PRIMARY_ROWS, ...LOCAL_ROWS, ...SPRINT_ROWS, ...DECISION_ROWS, ...SECRET_ROWS, ...SECRET_SHARE_ROWS, ...SECRET_VIEW_ROWS, ...SAAS_ROWS, ...CONNECTOR_ROW_NAMES].sort());
    const specRows = Object.values(TABLES).flatMap((t) => t.rows.map((r) => r.name));
    expect(specRows.sort()).toEqual(Object.keys(ROW_CASES).sort());
  });

  it.each(cases)("%s: 作り物の行が通り、JSON Schema の検証と結果が合う", (_name, c) => {
    expect(c.schema.safeParse(c.sample).success).toBe(true);
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    expect(validate(c.sample)).toBe(true);
  });

  it.each(cases)("%s: schema_version の無い行が落ちる", (_name, c) => {
    const row = without(c.sample, "schema_version");
    expect(c.schema.safeParse(row).success).toBe(false);
    expect(ajv.compile(jsonSchemaOf(c.schema))(row)).toBe(false);
  });

  it.each(cases.filter(([, c]) => c.overwrite))("%s: 上書きの行で version の無い行が落ちる", (_name, c) => {
    const row = without(c.sample, "version");
    expect(c.schema.safeParse(row).success).toBe(false);
    expect(ajv.compile(jsonSchemaOf(c.schema))(row)).toBe(false);
  });

  it.each(cases.filter(([name]) => name !== "audit"))("%s: 記録の表のほかの行は行の世代 incarnation を UUID の形で必須にする", (_name, c) => {
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    for (const row of [without(c.sample, "incarnation"), { ...c.sample, incarnation: "not-a-uuid" }, { ...c.sample, incarnation: 1 }]) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it("記録の表の行は incarnation を持たない（追記だけで、表の移しも書き直さない）", () => {
    const c = ROW_CASES["audit"];
    if (c === undefined) throw new Error("audit が無い");
    expect(Object.keys((c.schema as z.ZodObject).shape)).not.toContain("incarnation");
    expect(c.schema.safeParse(c.sample).success).toBe(true);
  });

  it("作った後に書き換える行の種類（ログインの組・IdP の主体の一意の行・ログインをつなぐ流れ・冪等の鍵・答え・委任の使った時刻）は上書きの行で version を持つ", () => {
    for (const name of [...REWRITTEN_ROWS, ...WRITER_ROWS]) {
      expect(ROW_CASES[name]?.overwrite).toBe(true);
      expect(Object.keys((ROW_CASES[name]?.schema as z.ZodObject).shape)).toContain("version");
    }
  });

  it("上書きの行は表の仕様の overwrite の行と一致する", () => {
    const overwrite = Object.values(TABLES).flatMap((t) => t.rows.filter((r) => r.writes === "overwrite").map((r) => r.name));
    expect(overwrite.sort()).toEqual(cases.filter(([, c]) => c.overwrite).map(([name]) => name).sort());
  });

  it.each(cases)("%s: 知らない列を落として読む", (_name, c) => {
    const parsed = c.schema.parse({ ...c.sample, next_only: "x" }) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty("next_only");
  });

  it.each(cases)("%s: 鍵を組めて、並びの鍵が表の行の種類のうち最初に当たるものが自分である", (name, c) => {
    const key = keyOf(name, c.schema.parse(c.sample));
    const spec = tableOfRow(name);
    expect(key.pk.length).toBeGreaterThan(0);
    if (spec.sortKey === null) {
      expect(key.sk).toBeNull();
      return;
    }
    expect(key.sk).not.toBeNull();
    const hit = spec.rows.find((r) => r.skPattern?.test(key.sk ?? "") === true);
    expect(hit?.name).toBe(name);
  });

  it("空を許す列を持った行も通る", () => {
    const full = {
      ...ROW_CASES["delegation"]?.sample,
      revoked_at: AT,
    };
    expect(ROW_CASES["delegation"]?.schema.safeParse(full).success).toBe(true);
    const team = { ...ROW_CASES["team"]?.sample, monthly_cap: { amount_minor: 10000, currency: "JPY" } };
    expect(ROW_CASES["team"]?.schema.safeParse(team).success).toBe(true);
  });

  it.each([
    ["user", "created_at"],
    ["sprint", "started_at"],
    ["notice", "occurred_at"],
    ["audit", "at"],
  ])("%s の %s: 時刻帯の無い日時が落ちる", (name, column) => {
    const c = ROW_CASES[name];
    expect(c?.schema.safeParse({ ...c.sample, [column]: "2026-11-17T03:04:05" }).success).toBe(false);
    expect(c?.schema.safeParse({ ...c.sample, [column]: "2026-11-17T12:04:05+09:00" }).success).toBe(false);
  });

  it("通貨の無い金額が落ちる（I15）", () => {
    const cost = ROW_CASES["cost_record"];
    expect(cost?.schema.safeParse({ ...cost.sample, amount: { amount_minor: 100 } }).success).toBe(false);
    const team = ROW_CASES["team"];
    expect(team?.schema.safeParse({ ...team.sample, monthly_cap: { amount_minor: 100 } }).success).toBe(false);
    // 月の使った量は 2 列で持ち、どちらかが欠けると落ちる
    const usage = ROW_CASES["usage_month"];
    expect(usage?.schema.safeParse(without(usage.sample, "used_currency")).success).toBe(false);
    expect(usage?.schema.safeParse(without(usage.sample, "used_amount_minor")).success).toBe(false);
    expect(usage?.schema.safeParse({ ...usage.sample, used_amount_minor: 1.5 }).success).toBe(false);
  });

  it("Cognito の主体の対応の行は状態を持たず、結んだ利用者と結んだ時のサインインの時刻を必須にする", () => {
    const c = ROW_CASES["cognito_subject"];
    if (c === undefined) throw new Error("cognito_subject が無い");
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    expect(c.schema.safeParse(c.sample).success).toBe(true);
    expect(validate(c.sample)).toBe(true);
    const rejected = ["cognito_sub", "cognito_username", "idp", "subject", "user_id", "bound_auth_time", "version"].map((column) => without(c.sample, column));
    rejected.push({ ...c.sample, bound_auth_time: "2026-11-21T12:04:05+09:00" }, { ...c.sample, idp: "okta" });
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it.each(["login", "login_subject"])("%s: Cognito の主体の対応の行の鍵と結んだ時のサインインの時刻を必須にする", (name) => {
    const c = ROW_CASES[name];
    if (c === undefined) throw new Error(`${name} が無い`);
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    const rejected = [without(c.sample, "cognito_sub"), without(c.sample, "bound_auth_time"), { ...c.sample, cognito_sub: "" }, { ...c.sample, bound_auth_time: "2026-11-21T12:04:05+09:00" }];
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it("利用者の行は結んだログインの数を 1 以上の整数で必須にし、読み戻しで落とさない", () => {
    const c = ROW_CASES["user"];
    if (c === undefined) throw new Error("user が無い");
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    expect((c.schema.parse({ ...c.sample, login_count: 2 }) as Record<string, unknown>)["login_count"]).toBe(2);
    const rejected = [without(c.sample, "login_count"), { ...c.sample, login_count: 0 }, { ...c.sample, login_count: 1.5 }, { ...c.sample, login_count: "1" }];
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it("セッションの取り消しの行は sub と origin_jti から鍵を組み、取り消した時刻と TTL を必須にする", () => {
    const c = ROW_CASES["session_revocation"];
    if (c === undefined) throw new Error("session_revocation が無い");
    expect(keyOf("session_revocation", c.sample)).toEqual({ pk: `COGNITO#${String(c.sample["cognito_sub"])}`, sk: "REVOKED#session-1" });
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    const rejected = ["cognito_sub", "session_id", "revoked_at", "expire_at"].map((column) => without(c.sample, column));
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it("ログインをつなぐ流れの行は利用者と流れの ID から鍵を組み、3 つの状態と状態ごとの列を持つ", () => {
    const c = ROW_CASES["login_link"];
    if (c === undefined) throw new Error("login_link が無い");
    expect(keyOf("login_link", c.sample)).toEqual({ pk: `USER#${USR}`, sk: `LINK#${String(c.sample["link_id"])}` });
    expect(loginLinkState.options).toEqual(["open", "verified", "used"]);
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    const open = { ...c.sample, code_verifier: "verifier-acme" };
    const verified = {
      ...c.sample,
      state: "verified",
      exchange_idempotency_key: "0b6f7f0e-1d2c-4b3a-9e8f-7a6b5c4d3e2f",
      exchange_fingerprint: "b".repeat(64),
      candidate_sub: "7e1d2c3b-4a59-4687-9f0e-1d2c3b4a5968",
      candidate_username: "google_1234567890",
      candidate_idp: "google",
      candidate_subject: "1234567890",
      candidate_auth_time: AT,
      account_label: "ops@example.com",
    };
    const used = {
      ...c.sample,
      state: "used",
      exchange_idempotency_key: "0b6f7f0e-1d2c-4b3a-9e8f-7a6b5c4d3e2f",
      exchange_fingerprint: "b".repeat(64),
      account_label: "ops@example.com",
      used_idempotency_key: "1c7a8b9d-2e3f-4a5b-8c6d-7e8f9a0b1c2d",
      linked_idp: "google",
      linked_subject: "1234567890",
    };
    for (const row of [open, verified, used]) {
      expect(c.schema.safeParse(row).success).toBe(true);
      expect(validate(row)).toBe(true);
    }
    const rejected = [
      { ...c.sample, state: "expired" },
      { ...c.sample, link_id: "not-a-uuid" },
      { ...verified, account_label: "" },
      { ...verified, exchange_fingerprint: "short" },
      { ...used, linked_idp: "okta" },
      ...["link_id", "state", "created_at", "user_id", "session_sub", "session_id", "session_bound_auth_time", "idp", "expires_at", "expire_at"].map((column) => without(c.sample, column)),
    ];
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it("使った認可コードの印の行は認可コードの SHA-256 から鍵を組み、使った時刻と TTL を必須にする（#86）", () => {
    const c = ROW_CASES["github_code"];
    if (c === undefined) throw new Error("github_code が無い");
    expect(keyOf("github_code", c.sample)).toEqual({ pk: `GHCODE#${String(c.sample["code_sha256"])}`, sk: "GHCODE" });
    expect(TABLES.users.rows.find((r) => r.name === "github_code")?.writes).toBe("append");
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    const rejected = ["code_sha256", "used_at", "expire_at"].map((column) => without(c.sample, column));
    // 64 桁の 16 進でない値（認可コードそのもの・桁の違い・大文字）
    rejected.push(...["code-acme", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64)].map((code_sha256) => ({ ...c.sample, code_sha256 })));
    rejected.push({ ...c.sample, used_at: "2026-11-17T12:04:05+09:00" });
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
    // 印は 15 分残す
    expect(GITHUB_CODE_KEEP_MS).toBe(15 * 60 * 1000);
  });

  it("委任の行は最後に使った時刻を持たず（読むと落とす）、委任の使った時刻の行が利用者と委任から鍵を組む", () => {
    const delegation = ROW_CASES["delegation"];
    const used = ROW_CASES["delegation_used"];
    if (delegation === undefined || used === undefined) throw new Error("委任の行が無い");
    expect(Object.keys((delegation.schema as z.ZodObject).shape)).not.toContain("last_used_at");
    expect(delegation.schema.parse({ ...delegation.sample, last_used_at: AT })).not.toHaveProperty("last_used_at");
    expect(keyOf("delegation_used", used.sample)).toEqual({ pk: `USER#${USR}`, sk: `DELEGATION_USED#${String(used.sample["delegation_id"])}` });
    expect(Object.keys((used.schema as z.ZodObject).shape).sort()).toEqual(["delegation_id", "expire_at", "incarnation", "last_used_at", "schema_version", "user_id", "version"]);
    const validate = ajv.compile(z.toJSONSchema(used.schema));
    const rejected = ["delegation_id", "user_id", "last_used_at", "version", "incarnation"].map((column) => without(used.sample, column));
    rejected.push({ ...used.sample, last_used_at: "2026-11-17T12:04:05+09:00" }, { ...used.sample, delegation_id: USR });
    for (const row of rejected) {
      expect(used.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
    // 委任の行と委任の使った時刻の行は同じ利用者の区切りに並び、並びの鍵の頭で取り違えない
    const usedKey = keyOf("delegation_used", used.sample);
    expect(TABLES.users.rows.find((r) => r.skPattern?.test(usedKey.sk ?? "") === true)?.name).toBe("delegation_used");
    expect(TABLES.users.rows.find((r) => r.skPattern?.test(keyOf("delegation", delegation.sample).sk ?? "") === true)?.name).toBe("delegation");
  });

  it("解除の予約の行は利用者とソートキー LOGIN_DELETE から鍵を組み、上書きの行で、TTL の列を持たない（#106 の受け入れ条件 10・不変条件 L5）", () => {
    const c = ROW_CASES["login_delete"];
    if (c === undefined) throw new Error("login_delete が無い");
    const key = keyOf("login_delete", c.sample);
    expect(key).toEqual({ pk: `USER#${USR}`, sk: "LOGIN_DELETE" });
    // db-users の行の種類のうち、最初に当たるのは login_delete で、login・login_subject のパターンには当たらない
    expect(TABLES.users.rows.find((r) => r.skPattern?.test(key.sk ?? "") === true)?.name).toBe("login_delete");
    for (const name of ["login", "login_subject"]) {
      expect(TABLES.users.rows.find((r) => r.name === name)?.skPattern?.test(key.sk ?? "")).toBe(false);
    }
    expect(TABLES.users.rows.find((r) => r.name === "login_delete")?.writes).toBe("overwrite");
    expect(c.overwrite).toBe(true);
    const columns = Object.keys((c.schema as z.ZodObject).shape).sort();
    expect(columns).toEqual(
      ["attempt_id", "cognito_sub", "idp", "incarnation", "lease_key", "lease_until", "reserved_at", "schema_version", "subject", "user_id", "version"].sort(),
    );
    expect(columns).not.toContain("expire_at");
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    const required = ["user_id", "idp", "subject", "cognito_sub", "reserved_at", "attempt_id", "lease_key", "lease_until"];
    const rejected = required.map((column) => without(c.sample, column));
    rejected.push(
      { ...c.sample, attempt_id: "not-a-uuid" },
      { ...c.sample, lease_key: "not-a-uuid" },
      { ...c.sample, lease_until: "2026-11-17T12:04:05+09:00" },
      { ...c.sample, reserved_at: "2026-11-17T12:04:05+09:00" },
      { ...c.sample, idp: "gitlab" },
    );
    for (const row of rejected) {
      expect(c.schema.safeParse(row).success).toBe(false);
      expect(validate(row)).toBe(false);
    }
  });

  it.each(["idempotency", "audit", "session_revocation", "login_link", "github_code", "github_flow", "secret_deleted", "session_carry"])("%s: TTL の列は 10 桁の秒の整数だけを通す", (name) => {
    const c = ROW_CASES[name];
    if (c === undefined) throw new Error(`${name} が無い`);
    const validate = ajv.compile(jsonSchemaOf(c.schema));
    for (const v of [9_999_999_999, 1_000_000_000]) {
      expect(c.schema.safeParse({ ...c.sample, expire_at: v }).success).toBe(true);
      expect(validate({ ...c.sample, expire_at: v })).toBe(true);
    }
    // ミリ秒の値・桁の足りない値・整数でない値・文字の値
    for (const v of [1_795_000_000_000, 999_999_999, 1_795_000_000.5, "1795000000"]) {
      expect(c.schema.safeParse({ ...c.sample, expire_at: v }).success).toBe(false);
      expect(validate({ ...c.sample, expire_at: v })).toBe(false);
    }
  });

  it("expireAtSeconds は期限の UNIX のミリ秒を切り捨てて秒の整数にする", () => {
    expect(expireAtSeconds(1_795_000_000_000)).toBe(1_795_000_000);
    expect(expireAtSeconds(1_795_000_000_999)).toBe(1_795_000_000);
    expect(expireAtSeconds(Date.parse(AT))).toBe(1_794_884_645);
    // 書いた値は行の形の TTL の列を通る
    const c = ROW_CASES["session_revocation"];
    expect(c?.schema.safeParse({ ...c.sample, expire_at: expireAtSeconds(Date.parse(AT) + 31 * 86_400_000) }).success).toBe(true);
  });

  it("形の版が整数の 1 でない行が落ちる", () => {
    const c = ROW_CASES["user"];
    for (const v of [0, 2, "1", 1.5]) expect(c?.schema.safeParse({ ...c.sample, schema_version: v }).success).toBe(false);
  });

  it("状態と種類の値は英小文字の識別子で持つ（決定 15）", () => {
    expect(decisionState.options).toEqual(["waiting", "answered", "canceled"]);
    expect(deliveryState.options).toEqual(["pending", "delivering", "delivered", "failed"]);
    expect(seatRole.options).toEqual(["owner", "member"]);
    expect(idp.options).toEqual(["google", "github"]);
    expect(destinationKind.options).toEqual(["web_push", "slack"]);
    expect(usageKind.options).toEqual(["compute", "inference", "machine_time"]);
    expect(noticeKind.options).toEqual(["approval", "sprint_finished", "sprint_stopped", "cap_reached", "question", "verification", "storage", "front", "mfa", "mfa_request", "connector_auth"]);
    const lane = ROW_CASES["lane"];
    expect(lane?.schema.safeParse({ ...lane.sample, state: "動いている" }).success).toBe(false);
  });

  it("廃した推論の列は、前の版が書いた値（managed・byok）でも落とさずに読む（#1226）", () => {
    for (const name of ["team", "sprint"] as const) {
      const c = ROW_CASES[name];
      const column = name === "team" ? "default_inference" : "inference";
      for (const v of ["managed", "byok"]) expect(c?.schema.safeParse({ ...c.sample, [column]: v }).success, `${name} ${v}`).toBe(true);
    }
  });

  it("鍵は行の列から組む", () => {
    expect(keyOf("seat", ROW_CASES["seat"]?.sample)).toEqual({ pk: `TEAM#${id("team", 2)}`, sk: `SEAT#${USR}` });
    expect(keyOf("progress_event", { ...ROW_CASES["progress_event"]?.sample, seq: 12 })).toEqual({ pk: `PROJECT#${PRJ}#SPRINT#${id("spr", 4)}`, sk: `SEQ#${"12".padStart(SEQ_DIGITS, "0")}` });
    expect(keyOf("answer", ROW_CASES["answer"]?.sample).sk).toMatch(/^APPROVAL#apr_.+#ANSWER#/);
    expect(keyOf("idempotency", ROW_CASES["idempotency"]?.sample).sk).toBeNull();
    expect(keyOf("audit", { ...ROW_CASES["audit"]?.sample, actor: { kind: null } }).pk).toBe("ANON#2026-11-17");
    expect(keyOf("audit", { ...ROW_CASES["audit"]?.sample, project_id: PRJ }).pk).toBe(`PROJECT#${PRJ}`);
  });

  it("並びの鍵の連番は 0 で埋め、文字の並びが数の並びと同じになる", () => {
    expect(seqKey(9) < seqKey(10)).toBe(true);
    expect(() => seqKey(-1)).toThrow(RangeError);
    expect(() => seqKey(1.5)).toThrow(RangeError);
    expect(() => seqKey(10 ** SEQ_DIGITS)).toThrow(RangeError);
  });
});

describe("TABLES", () => {
  it("14 の表の名前の末尾・鍵・TTL の列が詳細設計と一致する", () => {
    expect(Object.keys(TABLES)).toEqual([...TABLE_PURPOSES]);
    for (const spec of Object.values(TABLES)) {
      expect(spec.suffix).toBe(`db-${spec.purpose}`);
      expect(spec.partitionKey).toBe("pk");
      expect(spec.sortKey).toBe(spec.purpose === "idempotency" ? null : "sk");
    }
    const ttl = Object.values(TABLES).filter((t) => t.ttlAttribute === "expire_at").map((t) => t.purpose);
    expect(ttl.sort()).toEqual(["audit", "connectors", "idempotency", "local", "notices", "projects", "saas", "secrets", "teams", "users"]);
  });

  it("11 の索引の鍵と写す列が詳細設計と一致する", () => {
    const indexes = Object.values(TABLES).flatMap((t) => t.indexes.map((i) => ({ table: t.purpose, ...i })));
    expect(indexes).toEqual([
      { table: "users", name: "account-labels", partitionKey: "account_label", sortKey: "user_id", projection: ["email_verified"] },
      { table: "teams", name: "user-seats", partitionKey: "user_id", sortKey: "team_id", projection: ["role"] },
      { table: "projects", name: "team-projects", partitionKey: "current_team_id", sortKey: "project_id", projection: ["name", "current_assign_id"] },
      { table: "projects", name: "transfers", partitionKey: "transfer_pending", sortKey: "transfer_to_team_id", projection: ["project_id", "transfer_in_progress"] },
      { table: "sprints", name: "machine-lanes", partitionKey: "open_machine_id", sortKey: "queued_at", projection: ["project_id", "sprint_id", "lane_id"] },
      { table: "sprints", name: "team-lanes", partitionKey: "open_team_id", sortKey: "queued_at", projection: ["project_id", "sprint_id", "lane_id", "waiting_issues"] },
      { table: "decisions", name: "waiting", partitionKey: "project_id", sortKey: "waiting_since", projection: ["approval_id"] },
      { table: "notices", name: "digest-pending", partitionKey: "digest_pending", sortKey: "sk", projection: ["user_id"] },
      { table: "local", name: "purge-pending", partitionKey: "purge_pending", sortKey: "sk", projection: ["machine_id", "user_id"] },
      { table: "local", name: "local-sessions", partitionKey: "pk", sortKey: "started_at", projection: ["container_id"] },
      { table: "local", name: "container-sessions", partitionKey: "container_id", sortKey: "started_at", projection: ["machine_id"] },
      { table: "local", name: "listed-sessions", partitionKey: "listed_container_id", sortKey: "started_at", projection: ["container_name", "name", "role", "last_chunk_at", "ndf_version", "open_questions", "state", "continues", "expire_at"] },
    ]);
  });

  // 新しい索引をここへ足すと、反映の後の埋めている間に、その索引を読む操作が 503 を返す（#3099）。
  // 新しい索引は queryNewIndex で読む（docs/nd-factory/detail/database.md の「索引を足す」）
  it("埋め終わったとみなす索引は、#3099 の前からある 10 件から増えない", () => {
    expect(SETTLED_INDEXES).toEqual(["account-labels", "user-seats", "team-projects", "transfers", "machine-lanes", "team-lanes", "waiting", "digest-pending", "purge-pending", "local-sessions"]);
  });

  it("索引の鍵と写す列は、その表の行の列にある", () => {
    for (const spec of Object.values(TABLES)) {
      for (const index of spec.indexes) {
        const columns = spec.rows.flatMap((r) => Object.keys((ROW_CASES[r.name]?.schema as z.ZodObject).shape));
        // 表の鍵の列（pk・sk）は行の形に持たない（行の種類ごとの keyOf が組む）
        for (const column of [index.partitionKey, index.sortKey, ...index.projection]) if (column !== "sk" && column !== "pk") expect(columns).toContain(column);
      }
    }
  });

  it("db-local で started_at の列を持つのは手元の会話の行だけ（索引 local-sessions・container-sessions にチャンクの行が載らない）", () => {
    const holders = TABLES.local.rows.filter((r) => "started_at" in (ROW_CASES[r.name]?.schema as z.ZodObject).shape).map((r) => r.name);
    expect(holders).toEqual(["local_session"]);
  });

  it("db-teams で user_id の列を持つのは、席の行だけ", () => {
    const holders = TABLES.teams.rows.filter((r) => "user_id" in (ROW_CASES[r.name]?.schema as z.ZodObject).shape).map((r) => r.name);
    expect(holders).toEqual(["seat"]);
  });

  it("TTL の列を持つ表の、TTL の列を持つ行が詳細設計と一致する", () => {
    const holders = Object.values(TABLES).flatMap((t) => t.rows.filter((r) => "expire_at" in (ROW_CASES[r.name]?.schema as z.ZodObject).shape).map((r) => r.name));
    expect(holders.sort()).toEqual(["acceptance_start", "acceptance_test", "acceptance_tests", "answered_digest", "audit", "auth_login", "browser_connection", "browser_presence", "chunk", "cloud_setup", "cloud_setup_latest", "connection", "connector_auth_request", "connector_confirmation", "connector_flow", "connector_proof", "connector_turn", "consultation_diff", "delegation", "delegation_used", "development_confirmation", "first_guide_view", "github_code", "github_flow", "github_request", "idempotency", "invitation", "local_input", "local_session", "login_link", "machine_proof", "machine_proofs_before", "machine_status_link", "machine_status_read", "mfa_challenge", "mfa_confirmation", "mfa_phone_request", "mfa_recovery", "mission_token", "ndf_change", "ndf_pull", "ndf_schema", "ndf_values", "ndf_view", "notice", "own_issues", "queue_view", "read_mark", "registration", "runs", "secret_check", "secret_deleted", "secret_scan", "secret_transfer", "secret_views", "session_carry", "session_commands", "session_editor", "session_handoff", "session_mark", "session_position", "session_queue", "session_revocation", "session_terminal", "setting_change", "setting_plan", "status", "storage_record", "sub_patrol_pointer", "tail", "talk_chunk", "talk_view", "usage_day"]);
  });

  const base = Object.values(TABLES);
  const cost = TABLES.usage.rows[0] as RowSpec;
  const idem = TABLES.idempotency.rows[0] as RowSpec;

  it("同じ索引の名前の重なりで投げる", () => {
    const dup = base.map((t) => (t.purpose === "usage" ? { ...t, indexes: [{ name: "waiting", partitionKey: "project_id", sortKey: "occurred_at", projection: [] }] } : t));
    expect(() => defineTables(dup)).toThrow(TableSpecError);
  });

  it("名前の末尾・行の種類の名前の重なり・表の欠けで投げる", () => {
    expect(() => defineTables(base.map((t) => (t.purpose === "usage" ? { ...t, suffix: "db-audit" } : t)))).toThrow(TableSpecError);
    expect(() => defineTables(base.map((t) => (t.purpose === "usage" ? { ...t, rows: [{ ...cost, name: "audit" }] } : t)))).toThrow(TableSpecError);
    expect(() => defineTables(base.filter((t) => t.purpose !== "usage"))).toThrow(TableSpecError);
  });

  it("並びの鍵の有無と行の種類の skPattern が合わないと投げる", () => {
    expect(() => defineTables(base.map((t) => (t.purpose === "idempotency" ? { ...t, rows: [{ ...idem, skPattern: /.*/ }] } : t)))).toThrow(TableSpecError);
    expect(() => defineTables(base.map((t) => (t.purpose === "usage" ? { ...t, rows: [{ ...cost, skPattern: null }] } : t)))).toThrow(TableSpecError);
  });
});

describe("シークレットの行（#754）", () => {
  it.each(["usr", "prj", "team"])("%s を置き場にでき、どの行も同じ区切りに入る", (kind) => {
    const holder_id = id(kind, 1);
    for (const name of SECRET_ROWS) {
      const row = { ...ROW_CASES[name]!.sample, holder_id };
      expect(ROW_CASES[name]!.schema.safeParse(row).success).toBe(true);
      expect(keyOf(name, row).pk).toBe(`HOLDER#${holder_id}`);
    }
  });

  it("手元のマシンは置き場にできない", () => {
    for (const name of SECRET_ROWS) expect(ROW_CASES[name]!.schema.safeParse({ ...ROW_CASES[name]!.sample, holder_id: id("mch", 1) }).success).toBe(false);
  });

  it("渡しの行は渡し先の、渡し先を探す行は元のプロジェクトの区切りに入り、利用者とチームは置き場にできない（#3674）", () => {
    const [share, target] = SECRET_SHARE_ROWS.map((name) => ROW_CASES[name]!.sample) as [Record<string, unknown>, Record<string, unknown>];
    expect(keyOf("secret_share", share)).toEqual({ pk: `HOLDER#${PRJ}`, sk: `SHARED#${String(share["secret_id"])}` });
    expect(keyOf("secret_share_target", target)).toEqual({ pk: `HOLDER#${String(share["from_project_id"])}`, sk: `SHARED_TO#${String(share["secret_id"])}#${PRJ}` });
    for (const name of SECRET_SHARE_ROWS) for (const kind of ["usr", "team"]) expect(ROW_CASES[name]!.schema.safeParse({ ...ROW_CASES[name]!.sample, holder_id: id(kind, 1) }).success).toBe(false);
  });

  it.each(["npm_token", "1TOKEN", "A-B", "A=B", ""])("環境変数の名前でない %j を断る", (name) => {
    for (const row of ["secret", "secret_name", "secret_deleted"]) expect(ROW_CASES[row]!.schema.safeParse({ ...ROW_CASES[row]!.sample, name }).success).toBe(false);
  });

  it("名前の行の鍵は、置き場がプロジェクトのときだけ登録したチームも入り、移した後のチームの名前とぶつからない", () => {
    const row = { ...ROW_CASES["secret_name"]!.sample, holder_id: PRJ };
    expect(keyOf("secret_name", row).sk).toBe("NAME#NPM_TOKEN");
    expect(keyOf("secret_name", { ...row, team_id: id("team", 1) }).sk).toBe(`NAME#NPM_TOKEN#${id("team", 1)}`);
  });

  it("一覧が読む行は、平文も暗号文も持たない", () => {
    const parsed = ROW_CASES["secret"]!.schema.parse({ ...ROW_CASES["secret"]!.sample, value: "x", ciphertext: new Uint8Array([1]) });
    expect(Object.keys(parsed as object)).not.toEqual(expect.arrayContaining(["value"]));
    expect(Object.keys(parsed as object)).not.toEqual(expect.arrayContaining(["ciphertext"]));
  });

  it("暗号文は 1〜40,960 バイトだけを受ける（版 1 の KMS の直の暗号文は 6,144 バイトまで）", () => {
    const accepts = (size: number) => ROW_CASES["secret_value"]!.schema.safeParse({ ...ROW_CASES["secret_value"]!.sample, ciphertext: new Uint8Array(size), envelope: "esdk" }).success;
    expect([0, 1, 40_960, 40_961].map(accepts)).toEqual([false, true, true, false]);
  });
});

describe("メールの正規形 emailLabel（#4）", () => {
  it("前後の空白を除いて小文字へそろえ、1〜254 字を受ける", () => {
    expect(emailLabel.parse("  Ops@Example.COM ")).toBe("ops@example.com");
    expect(emailLabel.safeParse("").success).toBe(false);
    expect(emailLabel.safeParse("   ").success).toBe(false);
    expect(emailLabel.safeParse(`${"a".repeat(242)}@example.com`).success).toBe(true);
    expect(emailLabel.safeParse(`${"a".repeat(243)}@example.com`).success).toBe(false);
  });

  it("ログインの組は、hosted_domain を足す前の行も読め、値が無いものとして返る", () => {
    const { hosted_domain: _domain, ...before } = ROW_CASES["login"]!.sample as Record<string, unknown>;
    const read = readRow(loginCodec, { ...before, pk: `USER#${String(before["user_id"])}`, sk: `LOGIN#${String(before["idp"])}#${String(before["subject"])}` });
    if (!read.ok) throw new Error(read.reason);
    expect(read.row.hosted_domain).toBeUndefined();
  });

  it("ログインの組は account_label（任意）と email_verified（必須）を持ち、招待の行は email を持つ", () => {
    const login = { ...ROW_CASES["login"]!.sample };
    expect(loginRow.safeParse(login).success).toBe(true);
    const { account_label: _label, ...withoutLabel } = login as Record<string, unknown>;
    expect(loginRow.safeParse(withoutLabel).success).toBe(true);
    const { email_verified: _verified, ...withoutVerified } = login as Record<string, unknown>;
    expect(loginRow.safeParse(withoutVerified).success).toBe(false);
    expect(loginRow.parse({ ...login, account_label: " Ops@Example.com " })).toMatchObject({ account_label: "ops@example.com" });
    const invitation = { ...ROW_CASES["invitation"]!.sample };
    expect(invitationRow.safeParse(invitation).success).toBe(true);
    const { email: _email, ...withoutEmail } = invitation as Record<string, unknown>;
    expect(invitationRow.safeParse(withoutEmail).success).toBe(false);
  });
});
