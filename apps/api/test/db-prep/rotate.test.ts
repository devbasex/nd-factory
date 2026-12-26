import { escapeLiteral } from "pg";
import { describe, expect, it } from "vitest";
import { type TerminateOptions, rotateRole, terminateRoleConnections } from "../../src/db-prep/rotate.ts";
import { ADMIN_DATABASE, type Row, type SqlExecutor } from "../../src/db-prep/sql-executor.ts";
import { FakeSqlExecutor, type SqlCall } from "./fake-sql-executor.ts";
import { itKeepsTransactionBoundary } from "./transaction-boundary.ts";

// 作り物の値だけを使う
const PROJECT = { projectId: "prj_acme_a", database: "acme_db_aaaaaaaa", role: "acme_role_aaaaaaaa" };
const PASSWORD = "acme-Rotated-0123456789abcdefghijklmnopqrstu";
// 手順の文の長さの上限（Data API の文の長さの上限を確かめていないため、十分小さく縛る）
const STATEMENT_LIMIT = 4 * 1024;

function allText(calls: SqlCall[]): string[] {
  return calls.flatMap((c) => (c.kind === "execute" ? [c.sql, ...(c.params ?? []).map((p) => String(p.value))] : []));
}

function executes(fake: FakeSqlExecutor): Array<Extract<SqlCall, { kind: "execute" }>> {
  return fake.calls.flatMap((c) => (c.kind === "execute" ? [c] : []));
}

// 作り物の DB の状態。文を見て答えを返す
type FakeState = {
  tablePresent?: boolean;
  // 記した番号の行。undefined なら行が無い
  recorded?: { recorded: number; cutoff_recorded: boolean } | undefined;
  // 残りの読みが、呼ばれるたびに返す数。尽きたら最後の数を返し続ける
  remaining?: number[];
  // 切りの文が返す、シグナルを送った数
  signalled?: number;
  // 切りの文が呼ばれたときに走らせる（時計を進めるなど）
  onSignal?: () => void;
  // 仮想の取引番号の鎖を持つ pid の読みが、呼ばれるたびに返す値。尽きたら最後の値を返し続ける（既定は空）
  holders?: string[];
  // 起動の途中と見た pid のうち、まだ pg_stat_activity に載っていないもの。渡された :starting の pid から選ぶ（既定はどれも載った）
  stillStarting?: (starting: string[]) => string[];
  // サーバーの認証の時間切れ（秒。既定 60）
  authTimeoutS?: unknown;
};

function fakeDb(state: FakeState = {}): FakeSqlExecutor {
  const fake = new FakeSqlExecutor();
  let reads = 0;
  let holderReads = 0;
  fake.respond = (sql, params): Row[] => {
    if (sql.includes("AS present")) return [{ present: state.tablePresent ?? true }];
    if (sql.includes("AS recorded")) return state.recorded ? [state.recorded] : [];
    if (sql.includes("AS signalled")) {
      state.onSignal?.();
      return [{ signalled: state.signalled ?? 0 }];
    }
    if (sql.includes("AS holders")) {
      const seq = state.holders ?? [""];
      const h = seq[Math.min(holderReads, seq.length - 1)];
      holderReads += 1;
      return [{ holders: h ?? "" }];
    }
    if (sql.includes("AS remaining")) {
      const seq = state.remaining ?? [0];
      const n = seq[Math.min(reads, seq.length - 1)];
      reads += 1;
      const raw = String(params?.find((p) => p.name === "starting")?.value ?? "");
      const given = raw === "" ? [] : raw.split(",");
      return [{ remaining: n ?? 0, starting: (state.stillStarting?.(given) ?? []).join(",") }];
    }
    if (sql.includes("AS auth_timeout_s")) return [{ auth_timeout_s: "authTimeoutS" in state ? (state.authTimeoutS as Row[string]) : 60 }];
    if (sql.includes("AS cleared")) return [{ cleared: 1 }];
    if (sql.includes("AS locked")) return [{ locked: 1 }];
    return [];
  };
  return fake;
}

// 差し替えた時計。sleep は待った分だけ時計を進める
function fakeClock(start = 0): { now: () => number; sleeps: number[]; set(t: number): void; options(o?: TerminateOptions): TerminateOptions } {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleeps,
    set(v) {
      t = v;
    },
    options(o = {}) {
      return {
        now: () => t,
        sleep: async (ms) => {
          sleeps.push(ms);
          t += ms;
        },
        ...o,
      };
    },
  };
}

describe("名前と番号の形の照らし", () => {
  it("形に合わない役割の名前・番号・空のプロジェクトの ID・印字できないパスワードなら SQL を打たずに投げる", async () => {
    const runs: Array<(s: SqlExecutor) => Promise<unknown>> = [
      (s) => rotateRole(s, { ...PROJECT, role: "acme role", password: PASSWORD, seq: 1 }),
      (s) => rotateRole(s, { ...PROJECT, projectId: "", password: PASSWORD, seq: 1 }),
      (s) => rotateRole(s, { ...PROJECT, password: PASSWORD, seq: 0 }),
      (s) => rotateRole(s, { ...PROJECT, password: PASSWORD, seq: 1.5 }),
      (s) => rotateRole(s, { ...PROJECT, password: "acme\u0000pw", seq: 1 }),
      (s) => terminateRoleConnections(s, "Acme-Role", 1),
      (s) => terminateRoleConnections(s, PROJECT.role, 0),
    ];
    for (const run of runs) {
      const fake = fakeDb();
      await expect(run(fake)).rejects.toThrow();
      expect(fake.calls).toHaveLength(0);
    }
  });

  it("例外の文に渡された名前を入れない", async () => {
    const err = await terminateRoleConnections(fakeDb(), "Acme-Secret-Role", 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("Acme-Secret-Role");
  });
});

describe("rotateRole（作り物の SqlExecutor）", () => {
  it("記した番号が n より小さければ、管理のデータベースの 1 つのトランザクションで、鎖を取ってからパスワードと番号を書く", async () => {
    const fake = fakeDb({ recorded: { recorded: 2, cutoff_recorded: true } });
    expect(await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 3 })).toEqual({ kind: "applied", recorded: 3 });
    expect(fake.calls[0]).toEqual({ kind: "begin", database: ADMIN_DATABASE });
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
    const ex = executes(fake);
    for (const c of ex) {
      expect(c.transactionId).toBe("tx-1");
      expect(c.database).toBe(ADMIN_DATABASE);
    }
    expect(ex[0]!.sql).toContain("pg_advisory_xact_lock(hashtext('nd-rotate:' ||");
    expect(ex[0]!.params).toEqual([{ name: "role_name", value: PROJECT.role }]);
    const s = fake.statements();
    const read = s.findIndex((x) => x.includes("AS recorded"));
    // 検証子は引数で渡してトランザクションの中だけの設定に置き、DO の中で ALTER ROLE を打つ。検証子は文の本文に無い
    const stage = s.findIndex((x) => x.includes("set_config('nd_prep.role_verifier', CAST(:verifier AS text), true)"));
    const alter = s.findIndex((x) => x.startsWith("DO $nd_role_password$") && x.includes("'ALTER ROLE %I WITH PASSWORD %L'"));
    const write = s.findIndex((x) => x.includes("INSERT INTO nd_prep.rotation_seq"));
    expect(read).toBeGreaterThan(0);
    expect(stage).toBeGreaterThan(read);
    expect(alter).toBe(stage + 1);
    expect(ex[stage]!.params).toEqual([{ name: "verifier", value: expect.stringMatching(/^SCRAM-SHA-256\$4096:/) }]);
    expect(s[alter]).toContain(escapeLiteral(PROJECT.role));
    for (const x of s) expect(x).not.toContain("SCRAM-SHA-256$");
    expect(write).toBeGreaterThan(read);
    // 書くと境の時刻を空へ戻す
    expect(s[write]).toContain("old_conn_cutoff = NULL");
    expect(ex[write]!.params).toEqual(expect.arrayContaining([{ name: "seq", value: 3 }]));
  });

  it("行が無ければ（初めての差し替え）書く", async () => {
    const fake = fakeDb({ recorded: undefined });
    expect(await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 1 })).toEqual({ kind: "applied", recorded: 1 });
    expect(fake.statements().some((x) => x.includes("ALTER ROLE %I"))).toBe(true);
  });

  it("記した番号 = n なら書かずに superseded_equal", async () => {
    const fake = fakeDb({ recorded: { recorded: 3, cutoff_recorded: false } });
    expect(await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 3 })).toEqual({ kind: "superseded_equal", recorded: 3 });
    expect(fake.statements().some((x) => x.includes("ALTER ROLE %I") || x.includes("INSERT") || x.includes("UPDATE"))).toBe(false);
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
  });

  it("記した番号 > n なら何も変えずに superseded_greater と記した番号", async () => {
    const fake = fakeDb({ recorded: { recorded: 4, cutoff_recorded: true } });
    expect(await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 3 })).toEqual({ kind: "superseded_greater", recorded: 4 });
    expect(fake.statements().some((x) => x.includes("ALTER ROLE %I") || x.includes("INSERT") || x.includes("UPDATE"))).toBe(false);
  });

  it("表が無ければ、差し替えの鎖の後にスキーマの鎖を取り、カタログを読み直してから作る", async () => {
    const fake = fakeDb({ tablePresent: false });
    await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 1 });
    const s = fake.statements();
    const rotateLock = s.findIndex((x) => x.includes("nd-rotate:"));
    const schemaLock = s.findIndex((x) => x.includes("hashtext('nd-prep:schema')"));
    const create = s.findIndex((x) => x.includes("CREATE TABLE nd_prep.rotation_seq"));
    expect(rotateLock).toBe(0);
    expect(schemaLock).toBeGreaterThan(rotateLock);
    expect(create).toBeGreaterThan(schemaLock);
    // 鎖の後の見直しは控えを通さずカタログを読む
    const afterLock = s.slice(schemaLock).filter((x) => x.includes("AS present"));
    expect(afterLock.length).toBeGreaterThan(0);
    expect(afterLock.every((x) => x.includes("pg_catalog.pg_class") || x.includes("pg_catalog.pg_namespace"))).toBe(true);
    expect(s).toContain("REVOKE ALL ON nd_prep.rotation_seq FROM PUBLIC");
    expect(s).toContain("REVOKE ALL ON SCHEMA nd_prep FROM PUBLIC");
  });

  it("表があれば作る文とスキーマの鎖を打たない", async () => {
    const fake = fakeDb({ tablePresent: true });
    await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 1 });
    expect(fake.statements().some((x) => x.includes("CREATE") || x.includes("nd-prep:schema"))).toBe(false);
  });

  it("文と引数のどれにもパスワードの平文が現れない", async () => {
    const fake = fakeDb({ tablePresent: false });
    await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 1 });
    for (const t of allText(fake.calls)) expect(t).not.toContain(PASSWORD);
  });

  it("途中の文が投げたら rollback して投げ、commit を呼ばない。rollback も投げたら元の失敗を投げる", async () => {
    for (const rollbackFails of [false, true]) {
      const fake = fakeDb();
      const failure = new Error("boom");
      fake.failOn = (c) => {
        if (c.kind === "execute" && c.sql.includes("ALTER ROLE %I")) return failure;
        if (rollbackFails && c.kind === "rollback") return new Error("rollback failed");
        return undefined;
      };
      await expect(rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 1 })).rejects.toBe(failure);
      expect(fake.calls.some((c) => c.kind === "commit")).toBe(false);
      expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    }
  });

  it("パスワードの変更の禁止（rds.restrict_password_commands）の実効値が無効か読めなければ、番号を読む前に何も書かずに投げる。番号 = n の呼び直しも同じ", async () => {
    for (const value of ["off", "0", 1, "maybe"]) {
      for (const recorded of [{ recorded: 2, cutoff_recorded: true }, { recorded: 3, cutoff_recorded: true }]) {
        const fake = fakeDb({ recorded });
        const base = fake.respond;
        fake.respond = (sql, params) => (sql.includes("AS restrict_password") ? [{ restrict_password: value }] : base(sql, params));
        await expect(rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 3 })).rejects.toThrow("rds.restrict_password_commands");
        const s = fake.statements();
        expect(s[0]).toContain("nd-rotate:");
        expect(s[1]).toContain("current_setting('rds.restrict_password_commands', true)");
        expect(s).toHaveLength(2);
        expect(fake.calls.some((c) => c.kind === "commit")).toBe(false);
      }
    }
  });

  it("パスワードの変更の禁止の実効値が有効か、設定が無い（Aurora の外）なら差し替えへ進む", async () => {
    for (const row of [{ restrict_password: "on" }, { restrict_password: null }]) {
      const fake = fakeDb({ recorded: { recorded: 2, cutoff_recorded: true } });
      const base = fake.respond;
      fake.respond = (sql, params) => (sql.includes("AS restrict_password") && !sql.includes("log_parameter_max_length") ? [row] : base(sql, params));
      expect(await rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 3 })).toEqual({ kind: "applied", recorded: 3 });
    }
  });

  it("記した番号の行が読めない形なら書かずに投げる", async () => {
    const fake = fakeDb();
    fake.respond = (sql) => (sql.includes("AS recorded") ? [{ recorded: "3", cutoff_recorded: true }] : sql.includes("AS present") ? [{ present: true }] : []);
    await expect(rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 4 })).rejects.toThrow();
    expect(fake.statements().some((x) => x.includes("ALTER ROLE %I"))).toBe(false);
  });
});

describe("terminateRoleConnections（作り物の SqlExecutor）", () => {
  const current = { recorded: 3, cutoff_recorded: true };

  it("管理のデータベースの 1 つのトランザクションで、差し替えと同じ鎖を取ってから打つ", async () => {
    const fake = fakeDb({ recorded: current });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 0 });
    expect(fake.calls[0]).toEqual({ kind: "begin", database: ADMIN_DATABASE });
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
    const ex = executes(fake);
    expect(ex[0]!.sql).toContain("pg_advisory_xact_lock(hashtext('nd-rotate:' ||");
    for (const c of ex) {
      expect(c.transactionId).toBe("tx-1");
      expect(c.database).toBe(ADMIN_DATABASE);
      expect(c.sql).not.toContain(PROJECT.role);
    }
  });

  it("残りが 0 なら、whileLocked を鎖を持ったまま確定の前に 1 回打つ", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1, 0] });
    const at: number[] = [];
    const result = await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options({ whileLocked: async () => void at.push(fake.calls.length) }));
    expect(result).toEqual({ kind: "done", remaining: 0 });
    expect(at).toHaveLength(1);
    // 打った時はまだ確定も巻き戻しもしていない。その次が確定
    expect(fake.calls.slice(0, at[0]).some((c) => c.kind === "commit" || c.kind === "rollback")).toBe(false);
    expect(fake.calls.slice(at[0]).map((c) => c.kind)).toEqual(["commit"]);
  });

  it("残りが 1 以上か記した番号が n より大きければ、whileLocked を打たない", async () => {
    for (const state of [{ recorded: current, remaining: [1] }, { recorded: { recorded: 4, cutoff_recorded: true } }]) {
      const fake = fakeDb(state);
      let called = false;
      await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options({ whileLocked: async () => void (called = true) }));
      expect(called).toBe(false);
    }
  });

  it("whileLocked が投げたら巻き戻して、その例外を投げる", async () => {
    const fake = fakeDb({ recorded: current });
    const failure = new Error("移せない");
    await expect(
      terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options({ whileLocked: async () => Promise.reject(failure) })),
    ).rejects.toBe(failure);
    expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    expect(fake.calls.some((c) => c.kind === "commit")).toBe(false);
  });

  it("記した番号が n より大きければ何も切らず、境の時刻も記さずに superseded_greater", async () => {
    const fake = fakeDb({ recorded: { recorded: 4, cutoff_recorded: false } });
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options())).toEqual({ kind: "superseded_greater", recorded: 4 });
    const s = fake.statements();
    expect(s.some((x) => x.includes("pg_terminate_backend") || x.includes("UPDATE") || x.includes("pg_stat_activity"))).toBe(false);
  });

  it("行が無いか記した番号が n より小さければ、何も切らずに投げる", async () => {
    for (const recorded of [undefined, { recorded: 2, cutoff_recorded: false }]) {
      const fake = fakeDb({ recorded });
      await expect(terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options())).rejects.toThrow();
      expect(fake.statements().some((x) => x.includes("pg_terminate_backend"))).toBe(false);
      expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    }
  });

  it("境の時刻が空なら、番号 n の行に切りの前に記す", async () => {
    const fake = fakeDb({ recorded: { recorded: 3, cutoff_recorded: false } });
    await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options());
    const ex = executes(fake);
    const update = ex.findIndex((c) => c.sql.includes("SET old_conn_cutoff = clock_timestamp()"));
    const signal = ex.findIndex((c) => c.sql.includes("pg_terminate_backend"));
    expect(update).toBeGreaterThan(0);
    expect(signal).toBeGreaterThan(update);
    expect(ex[update]!.sql).toContain("old_conn_cutoff IS NULL");
    expect(ex[update]!.params).toEqual(expect.arrayContaining([{ name: "seq", value: 3 }, { name: "role_name", value: PROJECT.role }]));
  });

  it("境の時刻が記されていれば記し直さない", async () => {
    const fake = fakeDb({ recorded: current });
    await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options());
    expect(fake.statements().some((x) => x.includes("UPDATE"))).toBe(false);
  });

  it("一覧を読む前と、残りの読みの直前ごとに pg_stat_clear_snapshot() を打つ", async () => {
    const fake = fakeDb({ recorded: current, remaining: [2, 1, 0] });
    await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options());
    const s = fake.statements();
    const signal = s.findIndex((x) => x.includes("pg_terminate_backend"));
    expect(s[signal - 1]).toContain("pg_stat_clear_snapshot()");
    const reads = s.flatMap((x, i) => (x.includes("AS remaining") ? [i] : []));
    expect(reads).toHaveLength(3);
    for (const i of reads) expect(s[i - 1]).toContain("pg_stat_clear_snapshot()");
  });

  it("切りの文は pg_terminate_backend(pid, 0) を読みごとに 1 回で、接続の数（1 本・10 本）で呼ぶ回数が変わらない", async () => {
    const counts: number[] = [];
    for (const signalled of [1, 10]) {
      const fake = fakeDb({ recorded: current, signalled, remaining: [signalled, 0] });
      await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options());
      const signals = fake.statements().filter((x) => x.includes("pg_terminate_backend"));
      // 最初の切りと、1 回の待ちの後の切り
      expect(signals).toHaveLength(2);
      expect(signals[0]).toContain("pg_terminate_backend(s.pid, 0)");
      // 境の時刻より前に始まったその役割の接続だけ
      expect(signals[0]).toContain("s.backend_start < r.old_conn_cutoff");
      counts.push(fake.calls.length);
    }
    expect(counts[0]).toBe(counts[1]);
  });

  it("起動の途中の接続（鎖を持ち pg_stat_activity に無い pid）が残る間は 0 を返さず、残りに数える", async () => {
    // 最初の読みで 101・102 が鎖を持ち、101 は載っている。102 は 3 回目の読みまでに鎖を放す
    const fake = fakeDb({
      recorded: current,
      holders: ["101,102", "102", "200"],
      stillStarting: (given) => given.filter((pid) => pid === "102"),
    });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ pollMs: 500 }))).toEqual({ kind: "done", remaining: 0 });
    expect(clock.sleeps).toEqual([500, 500]);
    const ex = executes(fake);
    const reads = ex.filter((c) => c.sql.includes("AS remaining")).map((c) => c.params?.find((p) => p.name === "starting")?.value);
    // 後から鎖を取った 200 は足さない（確定の後に起動した接続は新しい検証子を読む）
    expect(reads).toEqual(["101,102", "102", ""]);
    // 鎖の読みは、残りの読みの前の写しを捨てるより前に打つ
    const s = fake.statements();
    for (const [i, x] of s.entries()) {
      if (x.includes("AS remaining")) {
        expect(s[i - 1]).toContain("pg_stat_clear_snapshot()");
        expect(s[i - 2]).toContain("AS holders");
      }
    }
  });

  it("鎖を持つ pid の読みは、今のデータベースの接続の権限で pid を外さない（起動の時の照らしの結果は観測できない）", async () => {
    const fake = fakeDb({ recorded: current });
    await terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options());
    const read = executes(fake).find((c) => c.sql.includes("AS holders"));
    expect(read?.sql).not.toContain("has_database_privilege");
    expect(read?.sql).not.toContain("datallowconn");
    expect(read?.params).toBeUndefined();
  });

  it("起動の途中の接続が残る間だけ、期限を認証の時間切れ＋余裕まで延ばし、そこでも残ればその数を残りに足して返す", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1], holders: ["101,102"], stillStarting: (given) => given, authTimeoutS: 30 });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 3 });
    // 期限の 15 秒ではなく、認証の時間切れ 30 秒＋余裕 2 秒
    expect(clock.now()).toBe(32_000);
    expect(fake.statements().filter((x) => x.includes("AS auth_timeout_s"))).toHaveLength(1);
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
  });

  it("ほかの役割の認証が期限を過ぎて止まっていても、時間切れで終われば、対象の役割の残り 0 で返す", async () => {
    // 102 はほかのプロジェクトの認証の途中。20 秒でサーバーに切られて鎖を放す（載らない）
    const clock = fakeClock();
    const fake = fakeDb({
      recorded: current,
      holders: ["102"],
      stillStarting: (given) => (clock.now() < 20_000 ? given : []),
    });
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 0 });
    expect(clock.now()).toBe(20_000);
  });

  it("延ばす上限は startingWaitCapMs で切り詰める", async () => {
    const fake = fakeDb({ recorded: current, holders: ["101"], stillStarting: (given) => given, authTimeoutS: 600 });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ startingWaitCapMs: 40_000 }))).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(40_000);
  });

  it("起動の途中の接続がいなければ、残りが期限まで 0 にならなくても認証の時間切れを読まずに期限で返す", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1] });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(15_000);
    expect(fake.statements().some((x) => x.includes("AS auth_timeout_s"))).toBe(false);
  });

  it("期限の後に起動の途中の接続が古い接続として載っても、余裕の内で切って読み直してから返す", async () => {
    // 101 は期限の後の 16 秒の切りの後・読みの前に認証を終えて載り、次の切りで終わる
    const clock = fakeClock();
    let state: "starting" | "visible" | "gone" = "starting";
    const fake = fakeDb({ recorded: current, holders: ["101"], stillStarting: (given) => (state === "starting" ? given : []) });
    const inner = fake.respond;
    fake.respond = (sql, params) => {
      if (sql.includes("AS signalled") && state === "visible") state = "gone";
      if (sql.includes("AS remaining")) {
        if (state === "starting" && clock.now() >= 16_000) state = "visible";
        const [row] = inner(sql, params);
        return [{ ...row, remaining: state === "visible" ? 1 : 0 }];
      }
      return inner(sql, params);
    };
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 0 });
    expect(clock.now()).toBe(16_500);
  });

  it("延ばした所の近くで追う対象の一部が古い接続として載り、ほかが起動の途中で残っても、余裕の内で切って読み直す", async () => {
    // 認証の時間切れ 30 秒で延ばす所は 32 秒。101 は 32 秒の読みで古い接続として載り、次の切りで終わる。
    // 102 はほかのプロジェクトの認証の途中で、33 秒にサーバーに切られて鎖を放す
    const clock = fakeClock();
    let state: "starting" | "visible" | "gone" = "starting";
    const fake = fakeDb({
      recorded: current,
      holders: ["101,102"],
      authTimeoutS: 30,
      stillStarting: (given) => given.filter((pid) => (pid === "101" ? state === "starting" : clock.now() < 33_000)),
    });
    const inner = fake.respond;
    fake.respond = (sql, params) => {
      if (sql.includes("AS signalled") && state === "visible") state = "gone";
      if (sql.includes("AS remaining")) {
        if (state === "starting" && clock.now() >= 32_000) state = "visible";
        const [row] = inner(sql, params);
        return [{ ...row, remaining: state === "visible" ? 1 : 0 }];
      }
      return inner(sql, params);
    };
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 0 });
    expect(clock.now()).toBe(33_000);
  });

  it("認証の時間切れが読めない形なら投げて巻き戻す", async () => {
    for (const authTimeoutS of [null, "60", 0, 1.5]) {
      const fake = fakeDb({ recorded: current, holders: ["101"], stillStarting: (given) => given, authTimeoutS });
      await expect(terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options())).rejects.toThrow();
      expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    }
  });

  it("鎖を持つ pid と起動の途中の pid が読めない形なら投げて巻き戻す", async () => {
    for (const bad of [{ holders: null }, { holders: "1,x" }]) {
      const fake = fakeDb({ recorded: current });
      const inner = fake.respond;
      fake.respond = (sql, params) => (sql.includes("AS holders") ? [bad] : inner(sql, params));
      await expect(terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options())).rejects.toThrow();
      expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
    }
    const fake = fakeDb({ recorded: current });
    const inner = fake.respond;
    fake.respond = (sql, params) => (sql.includes("AS remaining") ? [{ remaining: 0, starting: null }] : inner(sql, params));
    await expect(terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options())).rejects.toThrow();
    expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
  });

  it("1 回目の読み直しが 1、2 回目が 0 なら 0 を返す。待ちは pollMs", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1, 0] });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ pollMs: 500 }))).toEqual({ kind: "done", remaining: 0 });
    expect(clock.sleeps).toEqual([500]);
  });

  it("読みが 1 のまま期限の 15 秒を過ぎれば最後の読みの 1 を返し、期限の後に次の読みを打たない。待ちは pollMs と期限までの残りの小さい方", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1] });
    const clock = fakeClock(1_000);
    // 既定の期限 15,000。間隔 400 で 37 回待つと 14,800 進み、残りの 200 で切り詰める
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ pollMs: 400 }))).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(16_000);
    expect(clock.sleeps.slice(0, -1).every((ms) => ms === 400)).toBe(true);
    expect(clock.sleeps.at(-1)).toBe(200);
    // 読みは待ちの数より 1 回多い（最初の読みと、各待ちの後の読み）
    const reads = fake.statements().filter((x) => x.includes("AS remaining"));
    expect(reads).toHaveLength(clock.sleeps.length + 1);
    expect(fake.calls.at(-1)).toEqual({ kind: "commit", transactionId: "tx-1" });
  });

  it("切りの文が戻るまでに時計が期限の後へ進んでも、残りを 1 回読んでから、その数を返す", async () => {
    for (const [left, expected] of [
      [0, 0],
      [2, 2],
    ] as const) {
      const clock = fakeClock();
      const fake = fakeDb({ recorded: current, remaining: [left], onSignal: () => clock.set(20_000) });
      expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: expected });
      expect(fake.statements().filter((x) => x.includes("AS remaining"))).toHaveLength(1);
      expect(clock.sleeps).toEqual([]);
    }
  });

  it("残りの数が読めない形なら投げて巻き戻す", async () => {
    const fake = fakeDb({ recorded: current });
    const inner = fake.respond;
    fake.respond = (sql, params) => (sql.includes("AS remaining") ? [{ remaining: null }] : inner(sql, params));
    await expect(terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options())).rejects.toThrow();
    expect(fake.calls.at(-1)).toEqual({ kind: "rollback", transactionId: "tx-1" });
  });
});

// 期限の計算と、起動の途中の pid の追跡の振る舞い（I-009 の前に固定する）
describe("terminateRoleConnections の期限と起動の途中の追跡（作り物の SqlExecutor）", () => {
  const current = { recorded: 3, cutoff_recorded: true };

  it("deadlineMs と pollMs を渡せば、その期限と間隔で待つ", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1] });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ deadlineMs: 3_000, pollMs: 1_000 }))).toEqual({ kind: "done", remaining: 1 });
    expect(clock.sleeps).toEqual([1_000, 1_000, 1_000]);
    expect(clock.now()).toBe(3_000);
  });

  it("startingWaitCapMs が期限より短くても、期限までは待つ（延ばす所は期限を縮めない）", async () => {
    const fake = fakeDb({ recorded: current, holders: ["101"], stillStarting: (given) => given, authTimeoutS: 60 });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ startingWaitCapMs: 5_000 }))).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(15_000);
  });

  it("延ばす所は切り始めの時刻から数え、最初の切りに掛かった時間を足さない", async () => {
    const clock = fakeClock();
    let first = true;
    const fake = fakeDb({
      recorded: current,
      holders: ["101"],
      stillStarting: (given) => given,
      authTimeoutS: 30,
      onSignal: () => {
        if (first) clock.set(5_000);
        first = false;
      },
    });
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(32_000);
  });

  it("追う対象がすべて外れた後は、延ばした所でなく、その時から余裕の 2 秒で返す", async () => {
    // 101 は 20 秒で載らずに終わる。載った古い接続 1 本は切れずに残る
    const clock = fakeClock();
    const fake = fakeDb({ recorded: current, remaining: [1], holders: ["101"], authTimeoutS: 30, stillStarting: (given) => (clock.now() < 20_000 ? given : []) });
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(22_000);
  });

  it("追う対象が減った後の余裕も startingWaitCapMs で切り詰める", async () => {
    const clock = fakeClock();
    const fake = fakeDb({ recorded: current, remaining: [1], holders: ["101"], authTimeoutS: 30, stillStarting: (given) => (clock.now() < 20_000 ? given : []) });
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ startingWaitCapMs: 21_000 }))).toEqual({ kind: "done", remaining: 1 });
    expect(clock.now()).toBe(21_000);
  });

  it("一度外れた pid が後の読みで鎖を持っていても、追う対象へ戻さない", async () => {
    const fake = fakeDb({ recorded: current, remaining: [1, 1, 0], holders: ["101", "", "101"], stillStarting: (given) => given });
    const clock = fakeClock();
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options({ pollMs: 500 }))).toEqual({ kind: "done", remaining: 0 });
    const reads = executes(fake)
      .filter((c) => c.sql.includes("AS remaining"))
      .map((c) => c.params?.find((p) => p.name === "starting")?.value);
    expect(reads).toEqual(["101", "", ""]);
    expect(clock.sleeps).toEqual([500, 500]);
  });

  it("認証の時間切れは、追う対象が最初に残った読みの後に 1 回だけ読み、待ちの後の切りは写しを捨ててから打つ", async () => {
    // 101 は 0 秒と 0.5 秒の読みで起動の途中、1 秒の読みで終わっている
    const clock = fakeClock();
    const fake = fakeDb({ recorded: current, remaining: [0], holders: ["101"], stillStarting: (given) => (clock.now() < 1_000 ? given : []) });
    expect(await terminateRoleConnections(fake, PROJECT.role, 3, clock.options())).toEqual({ kind: "done", remaining: 0 });
    const s = fake.statements();
    const auth = s.flatMap((x, i) => (x.includes("AS auth_timeout_s") ? [i] : []));
    expect(auth).toHaveLength(1);
    expect(s[auth[0]! - 1]).toContain("AS remaining");
    const signals = s.flatMap((x, i) => (x.includes("AS signalled") ? [i] : []));
    expect(signals).toHaveLength(3);
    for (const i of signals) expect(s[i - 1]).toContain("pg_stat_clear_snapshot()");
  });
});

describe("rotateRole のトランザクションの境（作り物の SqlExecutor）", () => {
  for (const state of [{}, { tablePresent: false }, { recorded: { recorded: 1, cutoff_recorded: true } }]) {
    describe(JSON.stringify(state), () => {
      itKeepsTransactionBoundary((fake) => rotateRole(fake, { ...PROJECT, password: PASSWORD, seq: 2 }), () => fakeDb(state), 1);
    });
  }
});

describe("terminateRoleConnections のトランザクションの境（作り物の SqlExecutor）", () => {
  for (const state of [{ recorded: { recorded: 3, cutoff_recorded: true } }, { recorded: { recorded: 3, cutoff_recorded: false } }, { recorded: { recorded: 4, cutoff_recorded: true } }]) {
    describe(JSON.stringify(state), () => {
      itKeepsTransactionBoundary((fake) => terminateRoleConnections(fake, PROJECT.role, 3, fakeClock().options()), () => fakeDb(state), 1);
    });
  }
});

describe("文の長さ", () => {
  it("rotateRole と terminateRoleConnections の文はどれも 4 KiB 未満", async () => {
    const rotate = fakeDb({ tablePresent: false });
    await rotateRole(rotate, { ...PROJECT, password: PASSWORD, seq: 1 });
    const terminate = fakeDb({ recorded: { recorded: 1, cutoff_recorded: false }, remaining: [1, 0] });
    await terminateRoleConnections(terminate, PROJECT.role, 1, fakeClock().options());
    for (const s of [...rotate.statements(), ...terminate.statements()]) {
      expect(new TextEncoder().encode(s).length).toBeLessThan(STATEMENT_LIMIT);
    }
  });
});
