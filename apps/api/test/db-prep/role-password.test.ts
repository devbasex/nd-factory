import { describe, expect, it } from "vitest";
import { auditClasses, paramLogProblem, prepareRolePassword, rolePasswordStatement } from "../../src/db-prep/role-password.ts";
import { ADMIN_DATABASE, type Row } from "../../src/db-prep/sql-executor.ts";
import { FakeSqlExecutor } from "./fake-sql-executor.ts";

// 作り物の値だけを使う
const ROLE = "acme_role_aaaaaaaa";
const PASSWORD = "acme-Role-Password-0123456789abcdefghij";

describe("rolePasswordStatement", () => {
  it("DO の本文に載るのは役割の名前と決まった文だけで、引数の印（:）を持たない", () => {
    for (const mode of ["create_login", "alter_login", "alter"] as const) {
      const s = rolePasswordStatement(ROLE, mode);
      expect(s.startsWith("DO $nd_role_password$")).toBe(true);
      expect(s).toContain(`'${ROLE}'`);
      expect(s).not.toContain(":");
      expect(s).not.toContain("SCRAM-SHA-256");
      // 打った文の失敗と文の取り消しを受けて、決まった文の誤りに替える
      expect(s).toContain("EXCEPTION WHEN query_canceled OR others THEN");
      expect(s).toContain("ERRCODE = SQLSTATE");
    }
  });

  it("形に合わない役割の名前は投げ、例外の文に名前を入れない", () => {
    for (const role of ["Acme_Secret_Role", "acme'); DROP ROLE x; --", "a"]) {
      expect(() => rolePasswordStatement(role, "alter")).toThrow("役割の名前が形に合わない");
    }
  });
});

describe("pgAudit の設定の読み", () => {
  it("分類の並びを pgAudit と同じく左から読み、all と none と引き算と引用符を受ける", () => {
    expect([...(auditClasses("ddl, role") ?? [])].sort()).toEqual(["ddl", "role"]);
    expect(auditClasses("all, -role")?.has("role")).toBe(false);
    expect(auditClasses("ALL")?.has("role")).toBe(true);
    // none はビットを足さないだけで、先に効いた分類を消さない
    expect([...(auditClasses("role, none") ?? [])]).toEqual(["role"]);
    expect(auditClasses("none, role")?.has("role")).toBe(true);
    expect(auditClasses("all, -none")?.has("role")).toBe(true);
    expect(auditClasses("none")?.size).toBe(0);
    // 引用符の付いた名前も分類として読み、大小を問わない
    expect(auditClasses('"role"')?.has("role")).toBe(true);
    expect(auditClasses('ddl,"ROLE"')?.has("role")).toBe(true);
    expect(auditClasses('all, "-role"')?.has("role")).toBe(false);
    expect(auditClasses(" ddl ,\twrite ")?.has("write")).toBe(true);
    expect(auditClasses("")?.size).toBe(0);
    expect(auditClasses("  ")?.size).toBe(0);
  });

  it("pgAudit が受けない並び（形の誤り・知らない分類）は読めないとする", () => {
    for (const list of ["ddl,", ",ddl", "ddl role", '"role', '""', "-\"role\"", "roles", "ddl,,role", '" role"']) {
      expect(auditClasses(list)).toBeUndefined();
    }
  });

  it("pgAudit が無いか、引数の値も役割の文も書かない設定なら通す", () => {
    const safe = { normal: "0", on_error: "0", print_plan: "off", print_parse: "off", print_rewritten: "off", explain_min_duration: null };
    for (const audit of [
      { audit_log: null, audit_parameter: null },
      { audit_log: "none", audit_parameter: "off" },
      { audit_log: "ddl, write", audit_parameter: "off" },
      { audit_log: "all, -role", audit_parameter: "off" },
      { audit_log: "ddl, none", audit_parameter: "off" },
    ]) {
      expect(paramLogProblem({ ...safe, ...audit })).toBeUndefined();
    }
  });

  it("pg_stat_statements が無いか、入れ子の utility 文を追わない設定なら通し、追う設定なら止める", () => {
    const safe = { normal: "0", on_error: "0", print_plan: "off", print_parse: "off", print_rewritten: "off", explain_min_duration: null };
    for (const stmts of [
      { stmts_track: null, stmts_track_utility: null },
      { stmts_track: "top", stmts_track_utility: "on" },
      { stmts_track: "none", stmts_track_utility: "on" },
      { stmts_track: "all", stmts_track_utility: "off" },
    ]) {
      expect(paramLogProblem({ ...safe, ...stmts })).toBeUndefined();
    }
    for (const stmts of [
      { stmts_track: "all", stmts_track_utility: "on" },
      { stmts_track: "ALL", stmts_track_utility: null },
    ]) {
      expect(paramLogProblem({ ...safe, ...stmts })).toContain("pg_stat_statements");
    }
  });
});

// 0 の確かめが通る行（pgAudit・auto_explain・pg_stat_statements・rds.restrict_password_commands が無い）
const SAFE_ROW: Row = {
  normal: "0",
  on_error: "0",
  print_plan: "off",
  print_parse: "off",
  print_rewritten: "off",
  explain_min_duration: null,
  audit_log: null,
  audit_parameter: null,
};

describe("prepareRolePassword（作り物の SqlExecutor）", () => {
  it("検証子を引数で渡し、同じトランザクションで DO を打つ。平文と検証子はどの文の本文にも無い", async () => {
    const fake = new FakeSqlExecutor();
    const opts = { database: ADMIN_DATABASE, transactionId: "tx-1" };
    await prepareRolePassword(ROLE, PASSWORD, "alter")(fake, opts);
    const ex = fake.calls.flatMap((c) => (c.kind === "execute" ? [c] : []));
    expect(ex).toHaveLength(3);
    // 検証子を送る前に、通常の文の設定と pgAudit の設定を読み、失敗の文の設定を置く
    expect(ex[0]!.sql).toContain("current_setting('log_parameter_max_length')");
    expect(ex[0]!.sql).not.toContain("set_config('log_parameter_max_length'");
    expect(ex[0]!.sql).toContain("set_config('log_parameter_max_length_on_error', '0', true)");
    expect(ex[0]!.sql).toContain("set_config('debug_print_plan', 'off', true)");
    expect(ex[0]!.sql).toContain("set_config('debug_print_parse', 'off', true)");
    expect(ex[0]!.sql).toContain("set_config('debug_print_rewritten', 'off', true)");
    expect(ex[0]!.sql).toContain("current_setting('pg_stat_statements.track', true)");
    expect(ex[0]!.sql).toContain("current_setting('pg_stat_statements.track_utility', true)");
    expect(ex[0]!.sql).toContain("current_setting('auto_explain.log_min_duration', true)");
    expect(ex[0]!.sql).toContain("current_setting('pgaudit.log', true)");
    expect(ex[0]!.sql).toContain("current_setting('pgaudit.log_parameter', true)");
    expect(ex[0]!.sql).toContain("current_setting('rds.restrict_password_commands', true)");
    expect(ex[0]!.sql).toContain("pg_has_role(current_user, r.oid, 'MEMBER')");
    expect(ex[0]!.sql).toContain("r.rolname = 'rds_password'");
    expect(ex[0]!.params).toBeUndefined();
    expect(ex[1]!.sql).toContain("set_config('nd_prep.role_verifier', CAST(:verifier AS text), true)");
    expect(ex[1]!.params).toEqual([{ name: "verifier", value: expect.stringMatching(/^SCRAM-SHA-256\$4096:/) }]);
    for (const c of ex) {
      expect(c.transactionId).toBe("tx-1");
      expect(c.sql).not.toContain("SCRAM-SHA-256$");
      expect(c.sql).not.toContain(PASSWORD);
      expect(JSON.stringify(c.params ?? [])).not.toContain(PASSWORD);
    }
  });

  it("引数の値を記録しない設定か pgAudit の設定が安全と読めなければ、検証子を送らずに投げる", async () => {
    const safe = {
      normal: "0",
      on_error: "0",
      print_plan: "off",
      print_parse: "off",
      print_rewritten: "off",
      explain_min_duration: null,
      audit_log: null,
      audit_parameter: null,
    };
    const rows: Row[] = [
      { ...safe, normal: "-1" },
      { ...safe, normal: "64B" },
      { ...safe, on_error: "64B" },
      { ...safe, print_plan: "on" },
      { ...safe, print_parse: "on" },
      { ...safe, print_rewritten: "on" },
      { ...safe, stmts_track: "all", stmts_track_utility: "on" },
      { ...safe, explain_min_duration: "0" },
      { ...safe, explain_min_duration: "100ms" },
      { ...safe, audit_parameter: "on" },
      { ...safe, audit_log: "ddl, role" },
      { ...safe, audit_log: "all, -misc" },
      { ...safe, audit_log: "role, none" },
      { ...safe, audit_log: '"role"' },
      { ...safe, audit_log: "ddl, roles" },
      {},
    ];
    for (const row of rows) {
      const fake = new FakeSqlExecutor();
      fake.respond = (sql) => (sql.includes("current_setting('log_parameter_max_length')") ? [row] : []);
      const opts = { database: ADMIN_DATABASE, transactionId: "tx-1" };
      await expect(prepareRolePassword(ROLE, PASSWORD, "alter")(fake, opts)).rejects.toThrow("検証子を送らずに止めた");
      expect(fake.statements()).toHaveLength(1);
      expect(JSON.stringify(fake.calls)).not.toContain("SCRAM-SHA-256");
    }
  });

  it("rds.restrict_password_commands が有効で管理の役割が rds_password を持たない（役割が無いも含む）なら、検証子を送らずに投げる", async () => {
    for (const restrict of ["on", "1", "true", " ON "]) {
      for (const member of [false, null]) {
        const fake = new FakeSqlExecutor();
        fake.respond = (sql) =>
          sql.includes("current_setting('log_parameter_max_length')") ? [{ ...SAFE_ROW, restrict_password: restrict, has_rds_password: member }] : [];
        const opts = { database: ADMIN_DATABASE, transactionId: "tx-1" };
        await expect(prepareRolePassword(ROLE, PASSWORD, "alter")(fake, opts)).rejects.toThrow("rds_password");
        expect(fake.statements()).toHaveLength(1);
        expect(JSON.stringify(fake.calls)).not.toContain("SCRAM-SHA-256");
      }
    }
  });

  it("rds.restrict_password_commands の値が読めない形なら、検証子を送らずに投げる", async () => {
    for (const restrict of [1, true, "maybe"]) {
      const fake = new FakeSqlExecutor();
      fake.respond = (sql) =>
        sql.includes("current_setting('log_parameter_max_length')") ? [{ ...SAFE_ROW, restrict_password: restrict, has_rds_password: true }] : [];
      const opts = { database: ADMIN_DATABASE, transactionId: "tx-1" };
      await expect(prepareRolePassword(ROLE, PASSWORD, "alter")(fake, opts)).rejects.toThrow("rds.restrict_password_commands");
      expect(fake.statements()).toHaveLength(1);
    }
  });

  it("rds.restrict_password_commands が有効で rds_password を持つとき・無効のとき・設定が無いとき（Aurora の外）は検証子を送る", async () => {
    const extras: Row[] = [
      { restrict_password: "on", has_rds_password: true },
      { restrict_password: "off", has_rds_password: null },
      { restrict_password: null, has_rds_password: null },
      {},
    ];
    for (const extra of extras) {
      const fake = new FakeSqlExecutor();
      fake.respond = (sql) => (sql.includes("current_setting('log_parameter_max_length')") ? [{ ...SAFE_ROW, ...extra }] : []);
      const opts = { database: ADMIN_DATABASE, transactionId: "tx-1" };
      await prepareRolePassword(ROLE, PASSWORD, "alter")(fake, opts);
      expect(fake.statements()).toHaveLength(3);
    }
  });

  it("確かめの文が失敗したら、検証子を送らずにその失敗を投げる", async () => {
    const fake = new FakeSqlExecutor();
    fake.failOn = (c) => (c.kind === "execute" && c.sql.includes("log_parameter_max_length") ? new Error("permission denied") : undefined);
    const opts = { database: ADMIN_DATABASE, transactionId: "tx-1" };
    await expect(prepareRolePassword(ROLE, PASSWORD, "alter")(fake, opts)).rejects.toThrow("permission denied");
    expect(fake.statements()).toHaveLength(1);
    expect(JSON.stringify(fake.calls)).not.toContain("SCRAM-SHA-256");
  });

  it("印字できない文字のパスワードは文を作る時に投げ、何も打たない", () => {
    expect(() => prepareRolePassword(ROLE, "acme-パスワード", "alter")).toThrow();
  });
});
