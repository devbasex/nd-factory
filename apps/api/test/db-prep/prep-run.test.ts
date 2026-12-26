import { describe, expect, it } from "vitest";
import { PREP_RUN_RETENTION_DAYS, claimPrepRun } from "../../src/db-prep/prep-run.ts";
import { ADMIN_DATABASE } from "../../src/db-prep/sql-executor.ts";
import { FakeSqlExecutor } from "./fake-sql-executor.ts";
import { itKeepsTransactionBoundary } from "./transaction-boundary.ts";

describe("claimPrepRun（作り物の SqlExecutor）", () => {
  function fakeWith(present: boolean, inserted: boolean): FakeSqlExecutor {
    const fake = new FakeSqlExecutor();
    fake.respond = (sql) => {
      if (sql.includes("AS present")) return [{ present }];
      if (sql.includes("RETURNING")) return inserted ? [{ prep_id: "prep-1" }] : [];
      return [];
    };
    return fake;
  }

  it("管理のデータベースの 1 つのトランザクションで打ち、値は引数で渡す", async () => {
    const fake = fakeWith(true, true);
    expect(await claimPrepRun(fake, "prep-1")).toBe("first");
    expect(fake.calls[0]).toEqual({ kind: "begin", database: ADMIN_DATABASE });
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
    const executes = fake.calls.filter((c) => c.kind === "execute");
    for (const c of executes) {
      expect(c.transactionId).toBe("tx-1");
      expect(c.database).toBe(ADMIN_DATABASE);
      expect(c.sql).not.toContain("prep-1");
    }
    expect(executes.flatMap((c) => c.params ?? [])).toEqual(
      expect.arrayContaining([
        { name: "prep_id", value: "prep-1" },
        { name: "retention_days", value: PREP_RUN_RETENTION_DAYS },
      ]),
    );
    expect(PREP_RUN_RETENTION_DAYS).toBe(7);
  });

  it("表が無ければ鎖を取ってから見直し、鎖の下で作ってから記す", async () => {
    const fake = fakeWith(false, true);
    expect(await claimPrepRun(fake, "prep-1")).toBe("first");
    const s = fake.statements();
    expect(s[0]).toContain("to_regclass");
    expect(s[1]).toContain("pg_advisory_xact_lock(hashtext('nd-prep:schema'))");
    expect(s[2]).toContain("pg_catalog.pg_class");
    const schema = s.findIndex((x) => x.includes("CREATE SCHEMA IF NOT EXISTS nd_prep"));
    const table = s.findIndex((x) => x.includes("CREATE TABLE IF NOT EXISTS nd_prep.prep_runs"));
    const insert = s.findIndex((x) => x.includes("ON CONFLICT (prep_id) DO NOTHING RETURNING prep_id"));
    expect(schema).toBe(3);
    expect(schema).toBeLessThan(table);
    expect(table).toBeLessThan(insert);
  });

  it("表があれば鎖を取らず、作る文を打たない", async () => {
    const fake = fakeWith(true, true);
    await claimPrepRun(fake, "prep-1");
    expect(fake.statements()[0]).toContain("to_regclass");
    expect(fake.statements().some((x) => x.includes("pg_advisory_xact_lock"))).toBe(false);
    expect(fake.statements().some((x) => x.includes("CREATE"))).toBe(false);
  });

  it("鎖の前に無かった表が鎖の後の見直しで有れば、作る文を打たない", async () => {
    const fake = fakeWith(true, true);
    let looks = 0;
    const respond = fake.respond;
    fake.respond = (sql, params) => {
      if (sql.includes("AS present")) return [{ present: ++looks > 1 }];
      return respond(sql, params);
    };
    expect(await claimPrepRun(fake, "prep-1")).toBe("first");
    expect(looks).toBe(2);
    expect(fake.statements().some((x) => x.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(fake.statements().some((x) => x.includes("CREATE"))).toBe(false);
  });

  it("残す日数は int に決めて make_interval へ渡す（Data API は整数を bigint で渡す）", async () => {
    const fake = fakeWith(true, true);
    await claimPrepRun(fake, "prep-1");
    expect(fake.statements().find((x) => x.includes("DELETE"))).toContain("make_interval(days => CAST(:retention_days AS int))");
  });

  it("行を返さなければ duplicate", async () => {
    expect(await claimPrepRun(fakeWith(true, false), "prep-1")).toBe("duplicate");
  });

  it("途中の文が投げたら rollback して投げ、commit を呼ばない", async () => {
    const fake = fakeWith(true, true);
    const failure = new Error("boom");
    fake.failOn = (c) => (c.kind === "execute" && c.sql.includes("INSERT") ? failure : undefined);
    await expect(claimPrepRun(fake, "prep-1")).rejects.toBe(failure);
    expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    expect(fake.calls.some((c) => c.kind === "commit")).toBe(false);
  });

  it("rollback も投げたら、元の失敗を投げる", async () => {
    const fake = fakeWith(true, true);
    const failure = new Error("boom");
    fake.failOn = (c) => {
      if (c.kind === "execute" && c.sql.includes("INSERT")) return failure;
      if (c.kind === "rollback") return new Error("rollback failed");
      return undefined;
    };
    await expect(claimPrepRun(fake, "prep-1")).rejects.toBe(failure);
  });

  it("commit が投げたら（確定したかが分からない）そのまま投げる", async () => {
    const fake = fakeWith(true, true);
    const failure = new Error("commit lost");
    fake.failOn = (c) => (c.kind === "commit" ? failure : undefined);
    await expect(claimPrepRun(fake, "prep-1")).rejects.toBe(failure);
  });

  it("begin が投げたら何も打たずに投げる", async () => {
    const fake = fakeWith(true, true);
    const failure = new Error("unavailable");
    fake.failOn = (c) => (c.kind === "begin" ? failure : undefined);
    await expect(claimPrepRun(fake, "prep-1")).rejects.toBe(failure);
    expect(fake.calls).toHaveLength(1);
  });

  it("空の用意の ID を受けない", async () => {
    const fake = fakeWith(true, true);
    await expect(claimPrepRun(fake, "")).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("claimPrepRun のトランザクションの境（作り物の SqlExecutor）", () => {
  for (const [present, inserted] of [[true, true], [false, true], [true, false]] as const) {
    describe(`表が${present ? "有る" : "無い"}・${inserted ? "first" : "duplicate"}`, () => {
      itKeepsTransactionBoundary(
        (fake) => claimPrepRun(fake, "prep-1"),
        () => {
          const fake = new FakeSqlExecutor();
          fake.respond = (sql) => {
            if (sql.includes("AS present")) return [{ present }];
            if (sql.includes("RETURNING")) return inserted ? [{ prep_id: "prep-1" }] : [];
            return [];
          };
          return fake;
        },
        1,
      );
    });
  }
});
