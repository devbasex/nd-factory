import { writeRow } from "@nd-factory/contracts/row-codec";
import { assignmentCodec } from "@nd-factory/contracts/rows/projects";
import { TABLES } from "@nd-factory/contracts/tables";
import { cond } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import type { Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { createMigrateHandler, markArchivedProjects, MIGRATE_RESERVE_MS, type MigrateDeps } from "../../src/entries/migrate.ts";
import { purgeArchivedProjects, type ScheduledDeps } from "../../src/entries/scheduled-fn.ts";
import { human, id, INC, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, TEAM, uuid, world } from "./world.ts";

// 永久にアーカイブしたプロジェクトの片付け（docs/nd-factory/detail/database.md）。アーカイブの操作・前にアーカイブした分の移行・定期ジョブを、偽の表の上でつなぐ

const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;
const markKey = (projectId: string) => ({ pk: `PROJECT#${projectId}`, sk: "PURGE_PROJECT" });
const approvalOf = (n: number) => `apr_${uuid(n)}`;

function purgeWorld() {
  const w = world();
  const records: Record<string, unknown>[] = [];
  const log = createLogger({ request_id: "scheduled", fn: "scheduled-fn", endpoint: "scheduled" }, (line) => records.push(JSON.parse(line) as Record<string, unknown>));
  // スパースインデックス purge-pending は、鍵と射影の列だけを持つ（アーカイブの時刻は載らない）
  const db: Db = {
    ...w.table.db,
    async queryIndex(table, index, keyCond, opts) {
      w.table.setIndex(table, index, w.table.rows(table).filter((r) => r["purge_pending"] !== undefined).map((r) => ({ pk: r["pk"], sk: r["sk"], purge_pending: r["purge_pending"] })));
      return w.table.db.queryIndex(table, index, keyCond, opts);
    },
  };
  const purge = (over: Partial<ScheduledDeps> = {}) => purgeArchivedProjects({ db, clock: w.clock, log, remainingMs: () => 60_000, ...over } as ScheduledDeps);
  const migration = (over: Partial<MigrateDeps> = {}): MigrateDeps => ({ db: w.table.db, clock: w.clock, log, remainingMs: () => 60_000, tables: TABLES, ...over });
  const archive = (projectId = PRJ, person = OWNER) => w.read(human(person), "projects.archive", { project_id: projectId, version: Number(w.table.row("projects", { pk: `PROJECT#${projectId}`, sk: "PROJECT" })?.["version"]) });
  // 承認の依頼・答え・承認資料・引き当て。片付けは鍵だけで消すので、中身は持たない
  const approvals = (projectId: string, ...numbers: number[]) => {
    for (const approval of numbers.map(approvalOf)) {
      const keys = [[`PROJECT#${projectId}`, `APPROVAL#${approval}`], [`PROJECT#${projectId}`, `APPROVAL#${approval}#ANSWER#${uuid(1)}`], [`APPROVAL#${approval}`, "REF"], [`APPROVAL#${approval}`, "MATERIAL#00"]] as const;
      for (const [pk, sk] of keys) w.table.seed("decisions", { pk, sk, schema_version: 1 });
    }
  };
  const assigned = (projectId: string, at: string, teamId?: string) =>
    w.table.seed("projects", writeRow(assignmentCodec, { schema_version: 1, incarnation: INC, assign_id: uuid(7), project_id: projectId, ...(teamId === undefined ? {} : { team_id: teamId }), confirmed_by: OWNER, confirmed_at: at } as never));
  // プロジェクトに残る行（表 projects と decisions の区切りと、削除待ちの行）
  const left = (projectId: string) => (["projects", "decisions", "local"] as const).flatMap((t) => w.table.rows(t).filter((r) => r["pk"] === `PROJECT#${projectId}`).map((r) => `${t}/${String(r["sk"])}`));
  const approvalRows = () => w.table.rows("decisions").filter((r) => String(r["pk"]).startsWith("APPROVAL#")).map((r) => r["pk"]);
  return { ...w, indexed: db, records, purge, migration, archive, approvals, assigned, left, approvalRows };
}

describe("永久にアーカイブしたプロジェクトの片付け（#3347）", () => {
  it("アーカイブが、割り当ての履歴と同じ時刻で削除待ちの行を足す", async () => {
    const w = purgeWorld();
    expect(await w.archive()).toMatchObject({ ok: true });
    const history = w.table.rows("projects").find((r) => String(r["sk"]).startsWith("ASSIGN#"));
    expect(w.table.row("local", markKey(PRJ))).toMatchObject({ project_id: PRJ, archived_at: history?.["confirmed_at"], purge_pending: "1" });
  });

  it("アーカイブから 1 年の前には何も消さず、過ぎたらそのプロジェクトだけを消す。使っているプロジェクトの行と承認は残る", async () => {
    const w = purgeWorld();
    w.approvals(PRJ, 1, 2);
    w.approvals(OTHER_PRJ, 3);
    const inUse = w.left(OTHER_PRJ);
    await w.archive();
    const archived = w.left(PRJ);

    w.now.ms += YEAR_MS - 1;
    expect(await w.purge()).toEqual({ pulled: 1, done: 0, left: 0, overdue: 0 });
    expect(w.left(PRJ)).toEqual(archived);
    expect(w.approvalRows()).toHaveLength(6);

    w.now.ms += 1;
    expect(await w.purge()).toEqual({ pulled: 1, done: 1, left: 0, overdue: 0 });
    expect(w.left(PRJ)).toEqual([]);
    expect(w.left(OTHER_PRJ)).toEqual(inUse);
    expect(w.approvalRows()).toEqual([`APPROVAL#${approvalOf(3)}`, `APPROVAL#${approvalOf(3)}`]);
  });

  it("どの書き込みで落ちても、次の回が続きから消し終える", async () => {
    const seeded = async () => {
      const w = purgeWorld();
      // 1 回に読む 25 行を超える数にして、頁の間で落ちる場合も通す
      w.approvals(PRJ, ...Array.from({ length: 15 }, (_, n) => n + 1));
      await w.archive();
      w.now.ms += YEAR_MS;
      return w;
    };
    const full = await seeded();
    const before = full.table.transactions.length;
    await full.purge();
    const writes = full.table.transactions.length - before;
    expect(writes).toBeGreaterThan(15);
    for (let failAt = 1; failAt <= writes; failAt += 1) {
      const w = await seeded();
      let count = 0;
      const broken: Db = {
        ...w.indexed,
        async transactWrite(items) {
          count += 1;
          if (count >= failAt) throw Object.assign(new Error("Service unavailable"), { name: "InternalServerError" });
          return w.indexed.transactWrite(items);
        },
      };
      expect(await w.purge({ db: broken }), `${failAt} 回目`).toMatchObject({ done: 0, left: 1 });
      expect(w.table.row("local", markKey(PRJ)), `${failAt} 回目`).toBeDefined();
      expect(await w.purge(), `${failAt} 回目`).toMatchObject({ done: 1, left: 0 });
      expect([...w.left(PRJ), ...w.approvalRows()], `${failAt} 回目`).toEqual([]);
    }
  });

  it("残り時間が足りなければ、消さずに次の回へ回す", async () => {
    const w = purgeWorld();
    w.approvals(PRJ, 1);
    await w.archive();
    const archived = w.left(PRJ);
    w.now.ms += YEAR_MS;
    expect(await w.purge({ remainingMs: () => 29_000 })).toEqual({ pulled: 1, done: 0, left: 1, overdue: 0 });
    expect(w.left(PRJ)).toEqual(archived);
  });

  it("1 つのプロジェクトの失敗で、ほかの片付けを止めない。1 日を超えて残れば error に出す", async () => {
    const w = purgeWorld();
    w.approvals(PRJ, 1);
    w.approvals(OTHER_PRJ, 2);
    await w.archive();
    await w.archive(OTHER_PRJ, OUTSIDER);
    // 先に取りかかる方を失敗させる
    const [first, second] = [PRJ, OTHER_PRJ].sort() as [string, string];
    const broken: Db = {
      ...w.indexed,
      async transactWrite(items) {
        if (items.some((i) => i.key.pk === `PROJECT#${first}`)) throw Object.assign(new Error("Service unavailable"), { name: "InternalServerError" });
        return w.indexed.transactWrite(items);
      },
    };
    w.now.ms += YEAR_MS + DAY_MS + 1;
    expect(await w.purge({ db: broken })).toEqual({ pulled: 2, done: 1, left: 1, overdue: 1 });
    expect(w.left(first)).not.toEqual([]);
    expect(w.left(second)).toEqual([]);
    expect(w.records.filter((r) => r["level"] === "warn" || r["level"] === "error").map((r) => [r["level"], r["failures"]])).toEqual([["warn", ["WriteUnavailableError"]], ["error", ["WriteUnavailableError"]]]);
  });

  it("割り当てのあるプロジェクトと、時刻を読めない削除待ちの行のプロジェクトは消さない", async () => {
    const w = purgeWorld();
    w.approvals(PRJ, 1);
    w.approvals(OTHER_PRJ, 2);
    w.table.seed("local", { ...markKey(PRJ), schema_version: 1, incarnation: INC, project_id: PRJ, archived_at: "2020-01-01T00:00:00.000Z", purge_pending: "1" });
    await w.archive(OTHER_PRJ, OUTSIDER);
    w.table.seed("local", { ...w.table.row("local", markKey(OTHER_PRJ)), archived_at: "broken" } as never);
    const before = [w.left(PRJ), w.left(OTHER_PRJ)];
    w.now.ms += 2 * YEAR_MS;
    expect(await w.purge()).toMatchObject({ done: 0, left: 2 });
    expect([w.left(PRJ), w.left(OTHER_PRJ)]).toEqual(before);
  });
});

describe("前にアーカイブしたプロジェクトへ、削除待ちの行を足す移行（#3347）", () => {
  const ARCHIVED_AT = "2026-03-04T05:06:07.000Z";
  // 削除待ちの行を足す前の版でアーカイブした形にする
  async function archivedBefore() {
    const w = purgeWorld();
    await w.archive();
    for (const row of w.table.rows("projects").filter((r) => String(r["sk"]).startsWith("ASSIGN#"))) await w.table.db.transactWrite([{ table: "projects", op: "delete", key: { pk: String(row["pk"]), sk: String(row["sk"]) }, condition: cond.exists("pk"), onConflict: "fail" }]);
    await w.table.db.transactWrite([{ table: "local", op: "delete", key: markKey(PRJ), condition: cond.exists("pk"), onConflict: "fail" }]);
    w.assigned(PRJ, "2026-01-02T03:04:05.000Z", TEAM);
    w.assigned(PRJ, ARCHIVED_AT);
    w.assigned(OTHER_PRJ, "2026-01-02T03:04:05.000Z", OTHER_TEAM);
    return w;
  }
  const marks = (w: ReturnType<typeof purgeWorld>) => w.table.rows("local").filter((r) => r["sk"] === "PURGE_PROJECT").map((r) => [r["project_id"], r["archived_at"]]);

  it("スケジュールの起動が、アーカイブした時の時刻で 1 回だけ足す。使っているプロジェクトには足さない", async () => {
    const w = await archivedBefore();
    const handler = createMigrateHandler({ ...w.migration(), stableReads: Number.POSITIVE_INFINITY, reinvoke: async () => undefined });
    const run = () => handler({ purpose: "saas", migrate_id: "0b6e3c2a-5d4f-4a1b-9c8d-7e6f5a4b3c2d", cursor: null, refused: 0, refusedByReason: {} }, { getRemainingTimeInMillis: () => 60_000 } as Context);
    await run();
    expect(marks(w)).toEqual([[PRJ, ARCHIVED_AT]]);
    const written = w.table.transactions.length;
    await run();
    expect(w.table.transactions).toHaveLength(written);
  });

  it("もう削除待ちの行があれば変えない", async () => {
    const w = purgeWorld();
    await w.archive();
    const before = marks(w);
    await markArchivedProjects(w.migration());
    expect(marks(w)).toEqual(before);
  });

  it("走査が時間内に終わらないか、読めない割り当ての行があれば、終えた印を書かず、次の回がやり直す", async () => {
    const w = await archivedBefore();
    await markArchivedProjects(w.migration({ remainingMs: () => MIGRATE_RESERVE_MS }));
    expect(marks(w)).toEqual([]);
    const broken = { pk: `PROJECT#${id("prj", 99)}`, sk: "ASSIGN#broken", schema_version: 1 };
    w.table.seed("projects", broken);
    await markArchivedProjects(w.migration());
    expect(marks(w)).toEqual([[PRJ, ARCHIVED_AT]]);
    expect(w.table.rows("saas")).toEqual([]);
    expect(w.records.filter((r) => r["level"] === "error").map((r) => r["result"])).toEqual(["scan_incomplete", "row_unreadable"]);
    await w.table.db.transactWrite([{ table: "projects", op: "delete", key: { pk: broken.pk, sk: broken.sk }, condition: cond.exists("pk"), onConflict: "fail" }]);
    await markArchivedProjects(w.migration());
    expect(w.table.rows("saas").map((r) => r["sk"])).toEqual(["MARK#archived_projects"]);
  });
});
