import type { HeartbeatQueue } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { queuesHeartbeat } from "../../src/modules/local/containers.ts";
import { delegation, human, id, INC, MCH, MCH2, MEMBER, mission, OWNER, PRJ, refusal, TEAM, world } from "./world.ts";

// 最初の 1 件の案内の行と、first_guides.get・first_guides.update（docs/nd-factory/first-guide.md と docs/nd-factory/detail/users-and-teams.md の「最初の 1 件の案内の行」）。
// 振り分けと本物のハンドラーを、偽の表の上で動かす

const ME = human(OWNER);
const WORK = id("prj", 0x20);
const CREATED = "2026-12-10T03:04:05.000Z";
const LATER = "2026-12-10T05:00:00.000Z";
const FRESH = { closed: false, task: null, seen_at: null, created_at: CREATED };

type Run = HeartbeatQueue["queue"]["runs"][number];
const run = (issue: number, over: Partial<Run> = {}): Run => ({ repo: "web", github: "acme/web", issue, title: `作業 ${issue}`, result: "running", step: "implement", reason: null, pr: null, usd: 0, started_at: "2026-12-10T04:00:00.000Z", updated_at: "2026-12-10T04:00:00.000Z", steps: null, ...over });
const queueOf = (runs: Run[]): HeartbeatQueue["queue"] => ({ status_version: "1", state: "running", concurrency: 2, running: 1, items: [], runs });

function setup() {
  const github = { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp;
  const w = world({ github });
  for (const machine of [MCH, MCH2]) w.machine(machine, OWNER, { containers: "ready", runtime_version: "0.20.0", runtime_features: ["consultation", "consultation_diff", "mission"] });
  // ミッションのセッションを始める、仕事のリポジトリのプロジェクト
  const row = { schema_version: 1, version: 1, incarnation: INC } as const;
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { ...row, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: CREATED }));
  w.table.seed("users", writeRow(userCodec, { ...row, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: CREATED, work_project_id: WORK }));
  const start = async (machine_id: Id<"mch"> = MCH) => {
    const created = await w.call(ME, "session_containers.create", { project_id: PRJ, machine_id, repository: "acme/web" });
    expect(created).toMatchObject({ ok: true });
    return created.item["session_id"] as Id<"ses">;
  };
  const guideOf = async (who: Principal = ME) => (await w.read(who, "first_guides.get", {})).item["guide"] as Record<string, unknown> | null;
  const update = (item: object, who: Principal = ME) => w.read(who, "first_guides.update", item);
  const rows = () => w.table.rows("users").filter((row) => row["sk"] === "FIRST_GUIDE");
  // 案内ができる前から使っていた人の形にする
  const forget = () => w.table.remove("users", { pk: `USER#${OWNER}`, sk: "FIRST_GUIDE" });
  // nd ランタイムが、そのセッションのキューを送る。マシンの API の関数に許した表と操作だけを使う
  const send = (session_id: Id<"ses">, runs: Run[], db: Db = w.db) => queuesHeartbeat(grantedDb(db), MCH, [{ session_id, queue: queueOf(runs) }], w.now.ms);
  return { ...w, start, guideOf, update, rows, forget, send };
}

describe("案内の行を作る条件", () => {
  it("プロジェクトのセッションを初めて始めたときに 1 行を作り、2 つ目のセッションでは変えない", async () => {
    const { guideOf, now, rows, start } = setup();
    expect(await guideOf()).toBeNull();
    await start();
    expect(await guideOf()).toEqual(FRESH);
    const before = rows();
    now.ms += 1_000;
    await start();
    expect(rows()).toEqual(before);
  });

  it.each([
    ["同じマシン", MCH],
    ["別のマシン", MCH2],
  ])("%sにプロジェクトのセッションがある人には作らない", async (_name, machine) => {
    const { forget, rows, start } = setup();
    await start();
    forget();
    await start(machine);
    expect(rows()).toEqual([]);
  });

  it("ミッションのセッションでは作らず、その後に初めて始めたプロジェクトのセッションで作る", async () => {
    const { call, guideOf, start } = setup();
    expect(await call(ME, "consultations.create", { project_id: WORK, machine_id: MCH })).toMatchObject({ ok: true });
    expect(await guideOf()).toBeNull();
    await start();
    expect(await guideOf()).toEqual(FRESH);
  });
});

describe("first_guides.get と first_guides.update", () => {
  it("閉じる・開き直す・結果を見たことを残し、2 回送っても結果も行も変わらない", async () => {
    const { guideOf, now, rows, start, update } = setup();
    await start();
    // 1 回ごとに 1 分進み、3 つ目が LATER になる
    now.ms = Date.parse(LATER) - 2 * 60_000;
    for (const [item, want] of [
      [{ closed: true }, { ...FRESH, closed: true }],
      [{ closed: false }, FRESH],
      [{ seen: true }, { ...FRESH, seen_at: LATER }],
    ] as const) {
      expect(await update(item)).toEqual({ ok: true, item: { guide: want } });
      const once = rows();
      now.ms += 60_000;
      expect(await update(item)).toEqual({ ok: true, item: { guide: want } });
      expect(rows()).toEqual(once);
      expect(await guideOf()).toEqual(want);
    }
  });

  it("別の人には本人の行を返さず、別の人が書いても本人の行は変わらない", async () => {
    const { guideOf, rows, start, update } = setup();
    await start();
    const before = rows();
    expect(await guideOf(human(MEMBER))).toBeNull();
    for (const item of [{ closed: true }, { seen: true }]) expect(await update(item, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(rows()).toEqual(before);
  });

  it.each([
    ["空", {}],
    ["ほかの人の ID", { closed: true, user_id: OWNER }],
    ["見ていないことにする値", { seen: false }],
  ])("%sを渡すと、書かずに 400 で断る", async (_name, item) => {
    const { rows, start, update } = setup();
    await start();
    const before = rows();
    expect(await update(item)).toMatchObject({ ok: false, status: 400 });
    expect(rows()).toEqual(before);
  });

  it("本人のミッションの AI は読めて、手元のマシンを範囲に持たない委任には、行が無いときと同じに返す", async () => {
    const { guideOf, start, update } = setup();
    await start();
    expect(await guideOf(mission(OWNER))).toEqual(FRESH);
    expect(await guideOf(delegation(OWNER))).toBeNull();
    expect(await update({ closed: true }, delegation(OWNER))).toEqual(refusal(404, "not_found"));
  });
});

describe("任せた 1 件", () => {
  const TASK = { project_id: PRJ, repository: "acme/web", number: 12, tracker: null, pr: null, started_at: "2026-12-10T04:00:00.000Z", finished_at: null };
  const DONE = { ...TASK, pr: 15, finished_at: "2026-12-10T04:30:00.000Z" };
  const finished = run(12, { result: "done", pr: 15, updated_at: DONE.finished_at });

  it("最初に始まった実行の Issue を残し、終わると終わった時刻と Pull Request を残す", async () => {
    const { guideOf, send, start } = setup();
    const ses = await start();
    await send(ses, [run(11, { result: "queued", started_at: null }), run(13, { started_at: "2026-12-10T04:10:00.000Z" }), run(12)]);
    expect((await guideOf())?.["task"]).toEqual(TASK);
    await send(ses, [finished]);
    expect((await guideOf())?.["task"]).toEqual(DONE);
  });

  it("2 件目の実行が始まっても終わっても変わらず、実行の記録がキューから消えた後も残る", async () => {
    const { guideOf, send, start } = setup();
    const ses = await start();
    await send(ses, [run(12)]);
    await send(ses, [run(12), run(13, { result: "done", pr: 16 })]);
    expect((await guideOf())?.["task"]).toEqual(TASK);
    await send(ses, [finished]);
    for (const runs of [[finished, run(13)], [run(13, { result: "done", pr: 16 })], [run(12, { updated_at: LATER, result: "done", pr: 20 })], []]) {
      await send(ses, runs);
      expect((await guideOf())?.["task"]).toEqual(DONE);
    }
  });

  it("閉じていても残し、閉じたことと結果を見たことは消さない", async () => {
    const { guideOf, send, start, update } = setup();
    const ses = await start();
    await update({ closed: true });
    await send(ses, [finished]);
    await update({ seen: true });
    expect(await guideOf()).toEqual({ ...FRESH, closed: true, seen_at: CREATED, task: DONE });
  });

  it("本人が閉じる書き込みと重なっても、閉じたことと任せた 1 件の両方を残す", async () => {
    const { db, guideOf, send, start, update } = setup();
    const ses = await start();
    let closes = 1;
    // 案内の行を読んだ後、書く前に、本人が閉じる
    const overlapped: Db = {
      ...db,
      writeOne: async (item) => {
        if (item.table === "users" && closes-- > 0) await update({ closed: true });
        return db.writeOne(item);
      },
    };
    await send(ses, [run(12)], overlapped);
    expect(await guideOf()).toEqual({ ...FRESH, closed: true, task: TASK });
  });

  it.each<[string, Partial<Run>, string | null]>([
    ["止まった実行は、終わったと残さない", { result: "stopped" }, null],
    ["知らない状態の実行は、終わったと残さない", { result: "someday" }, null],
    ["止まった実行も、Issue が閉じたか Pull Request がマージされていれば、終わったと残す", { result: "stopped", settled: true }, LATER],
    ["元の Issue が開いたままでも、終わった実行は終わったと残す", { result: "partial" }, LATER],
  ])("%s", async (_name, over, finished_at) => {
    const { guideOf, send, start } = setup();
    await send(await start(), [run(12, { ...over, updated_at: LATER })]);
    expect((await guideOf())?.["task"]).toEqual({ ...TASK, finished_at });
  });

  it("始める前に閉じていた Issue と、リポジトリの分からない実行は、任せた 1 件にしない", async () => {
    const { guideOf, send, start } = setup();
    const { github: _unread, ...unknown } = run(14, { repo: "tools" });
    await send(await start(), [run(12, { result: "skipped_closed" }), unknown]);
    expect(await guideOf()).toEqual(FRESH);
  });

  it("案内の行が無い人には、実行が始まっても作らない", async () => {
    const { forget, rows, send, start } = setup();
    const ses = await start();
    forget();
    await send(ses, [run(12)]);
    expect(rows()).toEqual([]);
  });
});
