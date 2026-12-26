import { escapeIdentifier, escapeLiteral } from "pg";
import { describe, expect, it } from "vitest";
import {
  CATALOG_READS,
  type ProjectIdent,
  claimBinding,
  checkIsolationGuard,
  provisionProject,
} from "../../src/db-prep/provision.ts";
import { ADMIN_DATABASE, type SqlExecutor, type SqlValue } from "../../src/db-prep/sql-executor.ts";
import { FakeSqlExecutor, type SqlCall } from "./fake-sql-executor.ts";
import { itKeepsTransactionBoundary } from "./transaction-boundary.ts";

// 作り物の値だけを使う
const PROJECT: ProjectIdent = { projectId: "prj_acme_a", database: "acme_db_aaaaaaaa", role: "acme_role_aaaaaaaa" };
const PASSWORD = "acme-Password-0123456789abcdefghijklmnopqrstu";
// 手順の文の長さの上限（Data API の文の長さの上限を確かめていないため、十分小さく縛る）
const STATEMENT_LIMIT = 4 * 1024;

function allText(calls: SqlCall[]): string[] {
  return calls.flatMap((c) => (c.kind === "execute" ? [c.sql, ...(c.params ?? []).map((p) => String(p.value))] : []));
}

// 作り物の DB の状態。文を見て答えを返す
type FakeState = {
  tablePresent?: boolean;
  bindings?: Array<{ project_id: string; database_name: string; role_name: string }>;
  databaseExists?: boolean;
  roleExists?: boolean;
  guardDatabase?: { allow: boolean; others: number; public_connect: boolean } | undefined;
  guardRoleOtherDatabases?: number;
  // 取り消しの後の読み直しで、PUBLIC に残る権限の数（PUBLIC_DATABASE_GRANTS・PUBLIC_CATALOG_READS）
  publicDatabaseRemaining?: number;
  publicCatalogRemaining?: number;
  // 手順の 1 で読む、渡した名前のほかの接続を許すデータベースで PUBLIC が CONNECT を持つもの（OTHER_PUBLIC_DATABASES）
  publicOtherDatabases?: Array<{ exposed_oid: SqlValue; exposed_name: SqlValue }>;
  // 復旧の REVOKE の後に PUBLIC が残る数（EXPOSED_STILL_PUBLIC）
  exposedRemaining?: number;
  // 手順の 1 で切る権限の無い接続の残りの読みが、呼ばれるたびに返す数（REMAINING_UNAUTHORIZED）。尽きたら最後の数を返し続ける
  unauthorizedSessions?: number[];
  // 起動の途中の接続の読みが、呼ばれるたびに返す数（PENDING_ANY・PENDING_PROJECT）。尽きたら最後の数を返し続ける
  pendingStartups?: number[];
  // 手順の 5 の残りの読みが、呼ばれるたびに返す数。尽きたら最後の数を返し続ける
  remainingSessions?: number[];
};

function fakeDb(state: FakeState = {}): FakeSqlExecutor {
  const fake = new FakeSqlExecutor();
  let reads = 0;
  let unauthorizedReads = 0;
  let pendingReads = 0;
  fake.respond = (sql, params) => {
    if (sql.includes("AS pending")) {
      const seq = state.pendingStartups ?? [0];
      const n = seq[Math.min(pendingReads, seq.length - 1)];
      pendingReads += 1;
      return [{ pending: n ?? 0 }];
    }
    if (sql.includes("AS remaining") && sql.includes("has_database_privilege(s.usesysid")) {
      const seq = state.unauthorizedSessions ?? [0];
      const n = seq[Math.min(unauthorizedReads, seq.length - 1)];
      unauthorizedReads += 1;
      return [{ remaining: n ?? 0 }];
    }
    if (sql.includes("AS remaining")) {
      if (sql.includes("pg_database")) {
        const names = String(params?.find((p) => p.name === "names")?.value ?? "").split(",");
        return [{ remaining: state.publicDatabaseRemaining ?? 0, found: names.length }];
      }
      if (sql.includes("pg_class")) return [{ remaining: state.publicCatalogRemaining ?? 0 }];
      const seq = state.remainingSessions ?? [0];
      const n = seq[Math.min(reads, seq.length - 1)];
      reads += 1;
      return [{ remaining: n ?? 0 }];
    }
    if (sql.includes("AS exposed_oid")) return state.publicOtherDatabases ?? [];
    if (sql.includes("AS exposed_remaining")) return [{ exposed_remaining: state.exposedRemaining ?? 0 }];
    if (sql.includes("AS unauthorized_signalled")) return [{ unauthorized_signalled: 0 }];
    if (sql.includes("AS signalled")) return [{ signalled: 0 }];
    if (sql.includes("AS present")) return [{ present: state.tablePresent ?? true }];
    if (sql.includes("FROM nd_prep.bindings")) return state.bindings ?? [];
    if (sql.includes("AS database_exists")) {
      return [{ database_exists: state.databaseExists ?? false, role_exists: state.roleExists ?? false }];
    }
    if (sql.includes("AS others")) return state.guardDatabase ? [state.guardDatabase] : [];
    if (sql.includes("AS other_databases")) return [{ other_databases: state.guardRoleOtherDatabases ?? 0 }];
    if (sql.includes("AS found")) {
      if (sql.includes("pg_database")) return [{ found: state.databaseExists ?? false }];
      return [{ found: state.roleExists ?? false }];
    }
    if (sql.includes("AS name")) return CATALOG_READS.map((name) => ({ name }));
    return [];
  };
  return fake;
}

describe("名前の形の照らし", () => {
  const bad: Array<[string, ProjectIdent]> = [
    ["データベースの名前が形に合わない", { ...PROJECT, database: "Acme-DB" }],
    ["役割の名前が形に合わない", { ...PROJECT, role: "acme role" }],
    ["データベースの名前が短すぎる", { ...PROJECT, database: "acme" }],
    ["プロジェクトの ID が空", { ...PROJECT, projectId: "" }],
  ];
  for (const [name, project] of bad) {
    it(`${name}なら SQL を打たずに投げる`, async () => {
      for (const run of [
        (s: SqlExecutor) => claimBinding(s, project),
        (s: SqlExecutor) => checkIsolationGuard(s, project),
        (s: SqlExecutor) => provisionProject(s, { ...project, password: PASSWORD }),
      ]) {
        const fake = fakeDb();
        await expect(run(fake)).rejects.toThrow();
        expect(fake.calls).toHaveLength(0);
      }
    });
  }

  it("例外の文に渡された名前を入れない", async () => {
    const fake = fakeDb();
    const err = await provisionProject(fake, { ...PROJECT, database: "Acme-Secret-Name", password: PASSWORD }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("Acme-Secret-Name");
  });
});

describe("claimBinding（作り物の SqlExecutor）", () => {
  it("管理のデータベースの 1 つのトランザクションで、結び付きの鎖を取ってから引く。値は引数で渡す", async () => {
    const fake = fakeDb();
    expect(await claimBinding(fake, PROJECT)).toBe("bound");
    expect(fake.calls[0]).toEqual({ kind: "begin", database: ADMIN_DATABASE });
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
    const executes = fake.calls.filter((c) => c.kind === "execute");
    expect(executes[0]!.sql).toContain("pg_advisory_xact_lock(hashtext('nd-prep:bindings'))");
    for (const c of executes) {
      expect(c.transactionId).toBe("tx-1");
      expect(c.database).toBe(ADMIN_DATABASE);
      for (const v of [PROJECT.projectId, PROJECT.database, PROJECT.role]) expect(c.sql).not.toContain(v);
    }
    const insert = executes.find((c) => c.sql.includes("INSERT INTO nd_prep.bindings"));
    expect(insert?.params).toEqual(
      expect.arrayContaining([
        { name: "project_id", value: PROJECT.projectId },
        { name: "database_name", value: PROJECT.database },
        { name: "role_name", value: PROJECT.role },
      ]),
    );
  });

  it("表が無ければ、結び付きの鎖の後にスキーマの鎖を取り、カタログを読み直してから作る", async () => {
    const fake = fakeDb({ tablePresent: false });
    expect(await claimBinding(fake, PROJECT)).toBe("bound");
    const s = fake.statements();
    const bindingsLock = s.findIndex((x) => x.includes("hashtext('nd-prep:bindings')"));
    const schemaLock = s.findIndex((x) => x.includes("hashtext('nd-prep:schema')"));
    const create = s.findIndex((x) => x.includes("CREATE TABLE nd_prep.bindings"));
    expect(bindingsLock).toBe(0);
    expect(schemaLock).toBeGreaterThan(bindingsLock);
    expect(create).toBeGreaterThan(schemaLock);
    expect(s.filter((x) => x.includes("AS present")).every((x) => x.includes("pg_catalog.pg_class") || x.includes("pg_catalog.pg_namespace"))).toBe(
      true,
    );
    expect(s.some((x) => x.includes("REVOKE ALL ON nd_prep.bindings FROM PUBLIC"))).toBe(true);
  });

  it("表があれば作る文とスキーマの鎖を打たない", async () => {
    const fake = fakeDb({ tablePresent: true });
    await claimBinding(fake, PROJECT);
    expect(fake.statements().some((x) => x.includes("CREATE"))).toBe(false);
    expect(fake.statements().some((x) => x.includes("nd-prep:schema"))).toBe(false);
  });

  it("当たる行も資源も無ければ bound で行を足す", async () => {
    const fake = fakeDb();
    expect(await claimBinding(fake, PROJECT)).toBe("bound");
    expect(fake.statements().some((x) => x.includes("INSERT INTO nd_prep.bindings"))).toBe(true);
  });

  it("当たる行が無いがデータベースか役割が既にあれば conflict で行を足さない", async () => {
    for (const s of [{ databaseExists: true }, { roleExists: true }]) {
      const fake = fakeDb(s);
      expect(await claimBinding(fake, PROJECT)).toBe("conflict");
      expect(fake.statements().some((x) => x.includes("INSERT"))).toBe(false);
    }
  });

  it("当たる行が 1 つで 3 つの値がすべて同じなら retry", async () => {
    const fake = fakeDb({
      bindings: [{ project_id: PROJECT.projectId, database_name: PROJECT.database, role_name: PROJECT.role }],
      databaseExists: true,
      roleExists: true,
    });
    expect(await claimBinding(fake, PROJECT)).toBe("retry");
    expect(fake.statements().some((x) => x.includes("INSERT"))).toBe(false);
  });

  it("当たる行の値のどれかが違うか、当たる行が 2 つ以上なら conflict", async () => {
    const row = { project_id: PROJECT.projectId, database_name: PROJECT.database, role_name: PROJECT.role };
    for (const bindings of [
      [{ ...row, project_id: "prj_acme_b" }],
      [{ ...row, database_name: "acme_db_bbbbbbbb" }],
      [{ ...row, role_name: "acme_role_bbbbbbbb" }],
      [
        { ...row, role_name: "acme_role_bbbbbbbb" },
        { ...row, project_id: "prj_acme_c", database_name: "acme_db_cccccccc" },
      ],
    ]) {
      const fake = fakeDb({ bindings });
      expect(await claimBinding(fake, PROJECT)).toBe("conflict");
      expect(fake.statements().some((x) => x.includes("INSERT"))).toBe(false);
    }
  });

  it("途中の文が投げたら rollback して投げ、commit を呼ばない", async () => {
    const fake = fakeDb();
    const failure = new Error("boom");
    fake.failOn = (c) => (c.kind === "execute" && c.sql.includes("INSERT") ? failure : undefined);
    await expect(claimBinding(fake, PROJECT)).rejects.toBe(failure);
    expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    expect(fake.calls.some((c) => c.kind === "commit")).toBe(false);
  });

  it("rollback も投げたら元の失敗を投げる", async () => {
    const fake = fakeDb();
    const failure = new Error("boom");
    fake.failOn = (c) => {
      if (c.kind === "execute" && c.sql.includes("INSERT")) return failure;
      if (c.kind === "rollback") return new Error("rollback failed");
      return undefined;
    };
    await expect(claimBinding(fake, PROJECT)).rejects.toBe(failure);
  });

  it("commit が投げたらそのまま投げる", async () => {
    const fake = fakeDb();
    const failure = new Error("commit lost");
    fake.failOn = (c) => (c.kind === "commit" ? failure : undefined);
    await expect(claimBinding(fake, PROJECT)).rejects.toBe(failure);
  });
});

describe("checkIsolationGuard（作り物の SqlExecutor）", () => {
  it("データベースも役割も無ければ ok", async () => {
    expect(await checkIsolationGuard(fakeDb({ guardDatabase: undefined }), PROJECT)).toBe("ok");
  });

  it("接続を許さないデータベースでは PUBLIC の CONNECT を数えない", async () => {
    const fake = fakeDb({ guardDatabase: { allow: false, others: 0, public_connect: true } });
    expect(await checkIsolationGuard(fake, PROJECT)).toBe("ok");
  });

  it("接続を許すデータベースで PUBLIC が CONNECT を持てば conflict", async () => {
    const fake = fakeDb({ guardDatabase: { allow: true, others: 0, public_connect: true } });
    expect(await checkIsolationGuard(fake, PROJECT)).toBe("conflict");
  });

  it("データベースがほかの役割へ結ばれていれば conflict", async () => {
    const fake = fakeDb({ guardDatabase: { allow: true, others: 1, public_connect: false } });
    expect(await checkIsolationGuard(fake, PROJECT)).toBe("conflict");
  });

  it("役割がほかのデータベースへ結ばれていれば conflict", async () => {
    const fake = fakeDb({ guardDatabase: undefined, guardRoleOtherDatabases: 1 });
    expect(await checkIsolationGuard(fake, PROJECT)).toBe("conflict");
  });

  it("管理のデータベースで打ち、名前は引数で渡す", async () => {
    const fake = fakeDb();
    await checkIsolationGuard(fake, PROJECT);
    for (const c of fake.calls) {
      expect(c.kind).toBe("execute");
      if (c.kind !== "execute") continue;
      expect(c.database).toBe(ADMIN_DATABASE);
      expect(c.sql).not.toContain(PROJECT.database);
      expect(c.sql).not.toContain(PROJECT.role);
    }
  });
});

describe("provisionProject（作り物の SqlExecutor）", () => {
  it("CREATE DATABASE は管理のデータベースでトランザクションの外で打ち、ALLOW_CONNECTIONS false で作る", async () => {
    const fake = fakeDb({ databaseExists: false });
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    const create = fake.calls.find((c) => c.kind === "execute" && c.sql.startsWith("CREATE DATABASE"));
    expect(create).toMatchObject({ database: ADMIN_DATABASE, transactionId: undefined });
    expect(create?.kind === "execute" && create.sql).toBe(`CREATE DATABASE ${escapeIdentifier(PROJECT.database)} WITH ALLOW_CONNECTIONS false`);
  });

  it("手順の 1〜6 の順に打つ", async () => {
    const fake = fakeDb({ databaseExists: false, roleExists: false });
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    const s = fake.statements();
    const db = escapeIdentifier(PROJECT.database);
    const role = escapeIdentifier(PROJECT.role);
    const at = (needle: string): number => {
      const i = s.findIndex((x) => x.includes(needle));
      expect(i, needle).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at('REVOKE CONNECT, TEMPORARY ON DATABASE "postgres" FROM PUBLIC'),
      at('REVOKE CONNECT, TEMPORARY ON DATABASE "template1" FROM PUBLIC'),
      at("has_database_privilege('public'"),
      at("AS exposed_oid"),
      at("AS unauthorized_signalled"),
      at("AS pending FROM pg_catalog.pg_locks"),
      at("AS remaining FROM pg_catalog.pg_stat_activity s JOIN"),
      at("CREATE DATABASE"),
      at(`REVOKE CONNECT, TEMPORARY ON DATABASE ${db} FROM PUBLIC`),
      at(`ALTER DATABASE ${db} WITH ALLOW_CONNECTIONS true`),
      at("REVOKE SELECT ON"),
      at("has_any_column_privilege('public'"),
      at("AS signalled"),
      at("d.datname = :database_name"),
      at("AS remaining FROM pg_catalog.pg_stat_activity s WHERE s.datname = :database_name"),
      at("set_config('nd_prep.role_verifier'"),
      at("'CREATE ROLE %I WITH LOGIN PASSWORD %L'"),
      at(`GRANT ${role} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`),
      at(`CREATE SCHEMA IF NOT EXISTS ${role} AUTHORIZATION ${role}`),
      at(`ALTER ROLE ${role} SET search_path TO ${role}`),
      at(`GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${role}`),
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // 最後に与える
    expect(order.at(-1)).toBe(s.length - 1);
  });

  it("4 のカタログの外しと 6 のスキーマはプロジェクトのデータベースで打ち、ほかは管理のデータベースで打つ", async () => {
    const fake = fakeDb();
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    for (const c of fake.calls) {
      if (c.kind !== "execute") continue;
      const inProject =
        c.sql.startsWith("REVOKE SELECT ON") || c.sql.includes("AS name") || c.sql.includes("has_any_column_privilege") || c.sql.includes("SCHEMA");
      expect(c.database, c.sql).toBe(inProject ? PROJECT.database : ADMIN_DATABASE);
    }
  });

  it("3 の REVOKE と読み直しと ALLOW_CONNECTIONS true を 1 つのトランザクションで打つ", async () => {
    const fake = fakeDb();
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    const db = escapeIdentifier(PROJECT.database);
    const revoke = fake.calls.find((c) => c.kind === "execute" && c.sql === `REVOKE CONNECT, TEMPORARY ON DATABASE ${db} FROM PUBLIC`);
    const allow = fake.calls.find((c) => c.kind === "execute" && c.sql === `ALTER DATABASE ${db} WITH ALLOW_CONNECTIONS true`);
    const verify = fake.calls.find(
      (c) => c.kind === "execute" && c.sql.includes("has_database_privilege('public'") && c.params?.[0]?.value === PROJECT.database,
    );
    expect(revoke?.kind === "execute" && revoke.transactionId).toBeTruthy();
    expect(allow?.kind === "execute" && allow.transactionId).toBe(revoke?.kind === "execute" && revoke.transactionId);
    expect(verify?.kind === "execute" && verify.transactionId).toBe(revoke?.kind === "execute" && revoke.transactionId);
  });

  it("取り消しの後に PUBLIC の権限が残れば、役割を作らず接続を与えずに投げる（1・3・4 のどれでも）", async () => {
    for (const state of [{ publicDatabaseRemaining: 1 }, { publicCatalogRemaining: 1 }]) {
      const fake = fakeDb(state);
      await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toThrow();
      expect(fake.statements().some((x) => x.includes("CREATE ROLE %I") || x.startsWith("GRANT"))).toBe(false);
    }
    // 3 で残れば ALLOW_CONNECTIONS true を打たずに巻き戻す
    const fake = fakeDb();
    fake.respond = ((inner) => (sql, params) => {
      if (sql.includes("has_database_privilege('public'") && params?.[0]?.value === PROJECT.database) return [{ remaining: 1, found: 1 }];
      return inner(sql, params);
    })(fake.respond);
    await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toThrow();
    expect(fake.statements().some((x) => x.includes("ALLOW_CONNECTIONS true"))).toBe(false);
    expect(fake.calls.at(-1)?.kind).toBe("rollback");
  });

  it("ほかの接続を許すデータベースで PUBLIC が CONNECT を持てば、何も作らず接続を与えずに投げる。照らしから外すのは 1 と 3 で外すものだけ", async () => {
    const exposed = [
      { exposed_oid: "16401", exposed_name: "acme_b_db" },
      { exposed_oid: "16402", exposed_name: 'acme "c" db' },
    ];
    const fake = fakeDb({ publicOtherDatabases: exposed });
    await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toThrow("ほかのデータベースで PUBLIC が接続を持っていた");
    expect(fake.statements().some((x) => x.startsWith("CREATE") || x.startsWith("ALTER") || x.startsWith("GRANT"))).toBe(false);
    const check = fake.calls.find((c) => c.kind === "execute" && c.sql.includes("AS exposed_oid"));
    expect(check).toMatchObject({ database: ADMIN_DATABASE, transactionId: undefined });
    expect(check?.kind === "execute" && check.params).toEqual([{ name: "names", value: ["postgres", "template1", PROJECT.database].join(",") }]);
  });

  it("ほかのデータベースの PUBLIC の CONNECT を見つけたら、そこを PUBLIC から外し、読み直し、権限の無い接続を切ってから投げる", async () => {
    const exposed = [
      { exposed_oid: "16401", exposed_name: "acme_b_db" },
      { exposed_oid: "16402", exposed_name: 'acme "c" db' },
    ];
    const fake = fakeDb({ publicOtherDatabases: exposed, unauthorizedSessions: [1, 0] });
    const waits: number[] = [];
    await expect(
      provisionProject(fake, { ...PROJECT, password: PASSWORD }, { now: () => 0, sleep: async (ms) => void waits.push(ms) }),
    ).rejects.toThrow("外し、権限の無い接続を切った");
    const s = fake.statements();
    const at = (needle: string): number => s.findIndex((x) => x.includes(needle));
    // 名前は識別子として逃がして打つ
    expect(s).toContain(`REVOKE CONNECT, TEMPORARY ON DATABASE ${escapeIdentifier("acme_b_db")} FROM PUBLIC`);
    expect(s).toContain(`REVOKE CONNECT, TEMPORARY ON DATABASE ${escapeIdentifier('acme "c" db')} FROM PUBLIC`);
    // 外す → 読み直す → 切る（新しい接続を断ってから、繋いだままの接続を断つ）
    expect(at("AS exposed_oid")).toBeLessThan(at('"acme_b_db" FROM PUBLIC'));
    expect(at('"acme ""c"" db" FROM PUBLIC')).toBeLessThan(at("AS exposed_remaining"));
    expect(at("AS exposed_remaining")).toBeLessThan(at("AS unauthorized_signalled"));
    expect(s.filter((x) => x.includes("AS unauthorized_signalled"))).toHaveLength(2);
    expect(waits).toEqual([500]);
    // 切る相手は、どのデータベースでも今の権限で CONNECT を持たない接続
    const signal = fake.calls.find((c) => c.kind === "execute" && c.sql.includes("AS unauthorized_signalled"));
    expect(signal?.kind === "execute" && signal.sql).toContain("NOT pg_catalog.has_database_privilege(s.usesysid, d.oid, 'CONNECT')");
    expect(signal?.kind === "execute" && signal.sql).not.toContain(":oids");
    expect(signal).toMatchObject({ database: ADMIN_DATABASE, transactionId: undefined });
    // 起動の途中の接続は、外したデータベースに限らず、すべてのデータベースで読む
    const pending = fake.calls.find((c) => c.kind === "execute" && c.sql.includes("AS pending"));
    expect(pending?.kind === "execute" && pending.params).toBeUndefined();
    expect(pending?.kind === "execute" && pending.sql).not.toMatch(/:names|:oids|:database_name/);
    // 例外の文に名前を入れない
    await provisionProject(fakeDb({ publicOtherDatabases: exposed }), { ...PROJECT, password: PASSWORD }).catch((e: Error) => {
      expect(e.message).not.toContain("acme_b_db");
    });
  });

  it("復旧の REVOKE の後も PUBLIC が残れば、接続を切ってから外せなかったとして投げる。接続が期限まで残れば投げる", async () => {
    const exposed = [{ exposed_oid: "16401", exposed_name: "acme_b_db" }];
    const left = fakeDb({ publicOtherDatabases: exposed, exposedRemaining: 1 });
    await expect(provisionProject(left, { ...PROJECT, password: PASSWORD })).rejects.toThrow("外せなかった");
    expect(left.statements().some((x) => x.includes("AS unauthorized_signalled"))).toBe(true);
    let t = 0;
    const stuck = fakeDb({ publicOtherDatabases: exposed, unauthorizedSessions: [1] });
    await expect(
      provisionProject(stuck, { ...PROJECT, password: PASSWORD }, { deadlineMs: 1_000, pollMs: 500, now: () => t, sleep: async (ms) => void (t += ms) }),
    ).rejects.toThrow("期限の内に終わらなかった");
    expect(stuck.statements().some((x) => x.startsWith("CREATE") || x.startsWith("GRANT"))).toBe(false);
  });

  it("ほかのデータベースの照らしが読めない形なら、外さず何も作らずに投げる", async () => {
    for (const row of [{ exposed_oid: 16401, exposed_name: "acme_b_db" }, { exposed_oid: "1;x", exposed_name: "acme_b_db" }, { exposed_oid: "16401", exposed_name: null }]) {
      const fake = fakeDb({ publicOtherDatabases: [row] });
      await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toThrow("読めなかった");
      expect(fake.statements().some((x) => x.startsWith("REVOKE CONNECT, TEMPORARY ON DATABASE \"acme_b_db\"") || x.startsWith("CREATE") || x.startsWith("GRANT"))).toBe(false);
    }
  });

  it("ほかのデータベースで PUBLIC が CONNECT を持たなくても、毎回すべてのデータベースで権限の無い接続を切ってから先へ進む", async () => {
    // 前の用意が取り消しを確定した後・切り終える前に止まった打ち直しでも、繋いだままの接続を拾う
    const fake = fakeDb({ unauthorizedSessions: [1, 0] });
    const waits: number[] = [];
    await provisionProject(fake, { ...PROJECT, password: PASSWORD }, { now: () => 0, sleep: async (ms) => void waits.push(ms) });
    const s = fake.statements();
    expect(s.filter((x) => x.includes("AS unauthorized_signalled"))).toHaveLength(2);
    expect(waits.slice(0, 1)).toEqual([500]);
    expect(s.findIndex((x) => x.includes("AS unauthorized_signalled"))).toBeLessThan(s.findIndex((x) => x.startsWith("CREATE DATABASE")));
    const remaining = fake.calls.filter((c) => c.kind === "execute" && c.sql.includes("has_database_privilege(s.usesysid"));
    expect(remaining.at(-1)).toMatchObject({ database: ADMIN_DATABASE, transactionId: undefined });
    const pending = fake.calls.find((c) => c.kind === "execute" && c.sql.includes("AS pending"));
    expect(pending?.kind === "execute" && pending.params).toBeUndefined();
    // 期限まで残れば何も作らずに投げる
    let t = 0;
    const stuck = fakeDb({ unauthorizedSessions: [1] });
    await expect(
      provisionProject(stuck, { ...PROJECT, password: PASSWORD }, { deadlineMs: 1_000, pollMs: 500, now: () => t, sleep: async (ms) => void (t += ms) }),
    ).rejects.toThrow("期限の内に終わらなかった");
    expect(stuck.statements().some((x) => x.startsWith("CREATE") || x.startsWith("GRANT"))).toBe(false);
  });

  it("起動の途中の接続が残る間は、残りが 0 でも終えず、起動の途中の読みの後に残りを読む（1 と 5）", async () => {
    const fake = fakeDb({ pendingStartups: [1, 0] });
    const waits: number[] = [];
    await provisionProject(fake, { ...PROJECT, password: PASSWORD }, { now: () => 0, sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([500]);
    const s = fake.statements();
    // 1 の切り: 送り → 起動の途中 → 残り を 2 回
    const sweep = s.filter(
      (x) => x.includes("AS unauthorized_signalled") || (x.includes("AS pending") && !x.includes(":database_name")) || x.includes("has_database_privilege(s.usesysid"),
    );
    expect(sweep.map((x) => (x.includes("AS pending") ? "pending" : x.includes("AS unauthorized_signalled") ? "signal" : "remaining"))).toEqual([
      "signal",
      "pending",
      "remaining",
      "signal",
      "pending",
      "remaining",
    ]);
    // 5 の起動の途中の読みは、プロジェクトのデータベースの名前で読む
    const project = fake.calls.find((c) => c.kind === "execute" && c.sql.includes("AS pending") && c.sql.includes(":database_name"));
    expect(project?.kind === "execute" && project.params).toEqual([{ name: "database_name", value: PROJECT.database }]);
    // 起動の途中の接続が期限まで残れば、役割に接続を与えずに投げる。読めない形も残ったものとして扱う
    for (const respond of [(n: number) => [{ pending: n }], () => [{ pending: "1" }]]) {
      let t = 0;
      const stuck = fakeDb();
      stuck.respond = ((inner) => (sql, params) => (sql.includes("AS pending") ? respond(1) : inner(sql, params)))(stuck.respond);
      await expect(
        provisionProject(stuck, { ...PROJECT, password: PASSWORD }, { deadlineMs: 1_000, pollMs: 500, now: () => t, sleep: async (ms) => void (t += ms) }),
      ).rejects.toThrow("期限の内に終わらなかった");
      expect(stuck.statements().some((x) => x.startsWith("CREATE") || x.startsWith("GRANT"))).toBe(false);
    }
  });

  it("前の用意が B の取り消しを確定した直後に止まった打ち直しでも、B への起動の途中の接続が載るまで待ってから切る相手を読む", async () => {
    // 1 回目: B の PUBLIC の CONNECT を外して確定し、切りの前に止まる。取り消しの前に照らしを通った A の接続は起動の途中
    const exposed = [{ exposed_oid: "16401", exposed_name: "acme_b_db" }];
    const first = fakeDb({ publicOtherDatabases: exposed });
    first.respond = ((inner) => (sql, params) => {
      if (sql.includes("AS unauthorized_signalled")) throw new Error("止めた");
      return inner(sql, params);
    })(first.respond);
    await expect(provisionProject(first, { ...PROJECT, password: PASSWORD })).rejects.toThrow("止めた");
    expect(first.statements()).toContain(`REVOKE CONNECT, TEMPORARY ON DATABASE ${escapeIdentifier("acme_b_db")} FROM PUBLIC`);

    // 打ち直し: B はもう PUBLIC の CONNECT を持たず、照らしに現れない。A の接続は 1 回目の読みではまだ統計に載らず、
    // 鎖だけを持つ。載った後の読みで切る相手として現れ、切れてから先へ進む
    const retry = fakeDb({ pendingStartups: [1, 0], unauthorizedSessions: [0, 1, 0] });
    const waits: number[] = [];
    await provisionProject(retry, { ...PROJECT, password: PASSWORD }, { now: () => 0, sleep: async (ms) => void waits.push(ms) });
    const s = retry.statements();
    const sweep = s.filter(
      (x) => x.includes("AS unauthorized_signalled") || (x.includes("AS pending") && !x.includes(":database_name")) || x.includes("has_database_privilege(s.usesysid"),
    );
    // 起動の途中が 1 の間は残りが 0 でも終えず、載った接続を切り、残りが 0 と読んでから終える
    expect(sweep.map((x) => (x.includes("AS pending") ? "pending" : x.includes("AS unauthorized_signalled") ? "signal" : "remaining"))).toEqual([
      "signal",
      "pending",
      "remaining",
      "signal",
      "pending",
      "remaining",
      "signal",
      "pending",
      "remaining",
    ]);
    expect(waits.slice(0, 2)).toEqual([500, 500]);
    // 起動の途中の読みは、今回取り消したデータベースに限らない（B の名前も OID も渡さない）
    const pending = retry.calls.filter((c) => c.kind === "execute" && c.sql.includes("AS pending") && !c.sql.includes(":database_name"));
    for (const c of pending) {
      expect(c.kind === "execute" && c.params).toBeUndefined();
      expect(c.kind === "execute" && c.sql).not.toMatch(/:names|:oids/);
    }
    expect(s.findIndex((x) => x.includes("AS unauthorized_signalled"))).toBeLessThan(s.findIndex((x) => x.startsWith("CREATE DATABASE")));
  });

  it("取り消しの読み直しで見つかるデータベースの数が足りなければ投げる", async () => {
    const fake = fakeDb();
    fake.respond = ((inner) => (sql, params) => (sql.includes("has_database_privilege('public'") ? [{ remaining: 0, found: 1 }] : inner(sql, params)))(
      fake.respond,
    );
    await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toThrow();
    expect(fake.statements().some((x) => x.startsWith("CREATE DATABASE"))).toBe(false);
  });

  it("5 は待たないシグナルを送り、残りが 0 になるまで間隔をおいて読み直す", async () => {
    const fake = fakeDb({ remainingSessions: [2, 1, 0] });
    const waits: number[] = [];
    await provisionProject(
      fake,
      { ...PROJECT, password: PASSWORD },
      { deadlineMs: 15_000, pollMs: 500, now: () => 0, sleep: async (ms) => void waits.push(ms) },
    );
    expect(waits).toEqual([500, 500]);
    const s = fake.statements();
    expect(s.filter((x) => x.includes("AS signalled"))).toHaveLength(3);
    expect(s.filter((x) => x.includes("AS remaining FROM pg_catalog.pg_stat_activity s WHERE s.datname"))).toHaveLength(3);
    expect(s.some((x) => x.startsWith("GRANT CONNECT"))).toBe(true);
  });

  it("5 で期限を過ぎても接続が残れば、役割に接続を与えずに投げる。待ちは期限までの残りで切り詰める", async () => {
    const fake = fakeDb({ remainingSessions: [1] });
    let t = 0;
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      t += ms;
    };
    await expect(
      provisionProject(fake, { ...PROJECT, password: PASSWORD }, { deadlineMs: 1_200, pollMs: 500, now: () => t, sleep }),
    ).rejects.toThrow();
    expect(waits).toEqual([500, 500, 200]);
    expect(fake.statements().filter((x) => x.includes("AS remaining FROM pg_catalog.pg_stat_activity s WHERE s.datname"))).toHaveLength(4);
    expect(fake.statements().some((x) => x.includes("CREATE ROLE %I") || x.startsWith("GRANT"))).toBe(false);
  });

  it("6 は作り直しでも、スキーマの前に管理の役割へ SET できる所属を与える", async () => {
    const fake = fakeDb({ databaseExists: true, roleExists: true });
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    const s = fake.statements();
    const role = escapeIdentifier(PROJECT.role);
    const grant = s.indexOf(`GRANT ${role} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`);
    expect(grant).toBeGreaterThan(s.findIndex((x) => x.startsWith(`ALTER ROLE ${role} WITH LOGIN`)));
    expect(grant).toBeLessThan(s.findIndex((x) => x.startsWith("CREATE SCHEMA")));
  });

  it("データベースが既にあれば作らない（作り直し）", async () => {
    const fake = fakeDb({ databaseExists: true });
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    expect(fake.statements().some((x) => x.startsWith("CREATE DATABASE"))).toBe(false);
  });

  it("役割が既にあれば ALTER ROLE でパスワードを書き直す（作り直し）", async () => {
    const fake = fakeDb({ databaseExists: true, roleExists: true });
    await provisionProject(fake, { ...PROJECT, password: PASSWORD });
    const s = fake.statements();
    const alter = s.findIndex((x) => x.startsWith("DO $nd_role_password$") && x.includes("'ALTER ROLE %I WITH LOGIN PASSWORD %L'"));
    expect(alter).toBeGreaterThan(0);
    expect(s[alter]).toContain(escapeLiteral(PROJECT.role));
    expect(s.some((x) => x.includes("CREATE ROLE %I"))).toBe(false);
    // 検証子は引数で渡し、同じトランザクションで打つ。どの文の本文にも検証子が無い
    const ex = fake.calls.flatMap((c) => (c.kind === "execute" ? [c] : []));
    const stage = ex[alter - 1]!;
    expect(stage.sql).toContain("set_config('nd_prep.role_verifier', CAST(:verifier AS text), true)");
    expect(stage.params).toEqual([{ name: "verifier", value: expect.stringMatching(/^SCRAM-SHA-256\$4096:/) }]);
    expect(stage.transactionId).toBeDefined();
    expect(ex[alter]!.transactionId).toBe(stage.transactionId);
    for (const x of s) expect(x).not.toContain("SCRAM-SHA-256$");
  });

  it("文と引数のどれにもパスワードの平文が現れない（作る・作り直しの両方）", async () => {
    for (const roleExists of [false, true]) {
      const fake = fakeDb({ roleExists, databaseExists: roleExists });
      await provisionProject(fake, { ...PROJECT, password: PASSWORD });
      const texts = allText(fake.calls);
      expect(texts.some((t) => t.includes("SCRAM-SHA-256$"))).toBe(true);
      for (const t of texts) expect(t).not.toContain(PASSWORD);
    }
  });

  it("用意の文と結び付きと守りの文はどれも 4 KiB 未満", async () => {
    const calls: SqlCall[] = [];
    for (const state of [{ tablePresent: false }, { roleExists: true, databaseExists: true }, {}]) {
      const fake = fakeDb(state);
      await claimBinding(fake, PROJECT);
      await checkIsolationGuard(fake, PROJECT);
      await provisionProject(fake, { ...PROJECT, password: PASSWORD });
      calls.push(...fake.calls);
    }
    const sizes = calls.flatMap((c) => (c.kind === "execute" ? [Buffer.byteLength(c.sql, "utf8")] : []));
    expect(sizes.length).toBeGreaterThan(10);
    for (const n of sizes) expect(n).toBeLessThan(STATEMENT_LIMIT);
  });

  it("SQL が投げたら、その先を打たずに投げる", async () => {
    const fake = fakeDb();
    const failure = new Error("boom");
    fake.failOn = (c) => (c.kind === "execute" && c.sql.startsWith("CREATE DATABASE") ? failure : undefined);
    await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toBe(failure);
    expect(fake.statements().some((x) => x.includes("CREATE ROLE"))).toBe(false);
  });

  it("トランザクションの中の文が投げたら rollback して投げる", async () => {
    const fake = fakeDb();
    const failure = new Error("boom");
    fake.failOn = (c) => (c.kind === "execute" && c.sql.startsWith("ALTER DATABASE") ? failure : undefined);
    await expect(provisionProject(fake, { ...PROJECT, password: PASSWORD })).rejects.toBe(failure);
    expect(fake.calls.at(-1)?.kind).toBe("rollback");
  });

  it("印字できない文字のパスワードは SQL を打たずに投げる", async () => {
    const fake = fakeDb();
    await expect(provisionProject(fake, { ...PROJECT, password: "acme\u0000pw" })).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("claimBinding のトランザクションの境（作り物の SqlExecutor）", () => {
  for (const state of [{}, { tablePresent: false }]) {
    describe(state.tablePresent === false ? "表が無い" : "表が有る", () => {
      itKeepsTransactionBoundary((fake) => claimBinding(fake, PROJECT), () => fakeDb(state), 1);
    });
  }
});

describe("provisionProject のトランザクションの境（作り物の SqlExecutor）", () => {
  // 1 の postgres・template1 の PUBLIC の取り消し、3 の PUBLIC の取り消しと接続の許し、6 の役割の作成か書き直し
  for (const state of [{}, { roleExists: true, databaseExists: true }]) {
    describe(state.roleExists ? "作り直し" : "初めて", () => {
      itKeepsTransactionBoundary((fake) => provisionProject(fake, { ...PROJECT, password: PASSWORD }), () => fakeDb(state), 3);
    });
  }
});
