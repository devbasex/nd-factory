import { OPERATIONS } from "@nd-factory/contracts/operations";
import { TABLES } from "@nd-factory/contracts/tables";
import type { Principal } from "@nd-factory/core/auth";
import { authorize } from "@nd-factory/core/authorize";
import { type Id, newId } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { countRowVersions } from "../../src/entries/census.ts";
import { migrateTable } from "../../src/entries/migrate.ts";
import { releaseSeatsOf } from "../../src/modules/teams/delete.ts";
import { createSeatsOf } from "../../src/modules/teams/seats-of.ts";
import { remainingOf } from "../../src/modules/users/move.ts";
import { CHILD, seedKidsRows } from "./kids-rows.ts";
import { delegation, human, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, TEAM, world } from "./world.ts";

// 前の版が書いた、チャイルドモードの印・子ども・同意の行と、子どもの作品のプロジェクトが残る表。
// チームを消すところは teams-delete.test.ts が確かめる

const ME = human(OWNER);
const TEAM_KEY = { pk: `TEAM#${TEAM}`, sk: "TEAM" };

function setup() {
  const w = world();
  seedKidsRows(w.table, TEAM, OWNER);
  const WORK = newId("prj", w.clock);
  const WORK_KEY = { pk: `PROJECT#${WORK}`, sk: "PROJECT" };
  w.project(WORK, TEAM, { name: "work" });
  w.table.seed("projects", { ...w.table.row("projects", WORK_KEY)!, child_user_id: CHILD });
  const listed = async (who: Principal) => (await w.read(who, "projects.list", {})).items.map((p) => p["project_id"]).sort();
  return { ...w, WORK, WORK_KEY, listed };
}

describe("チャイルドモードの印と子どもの行が残るチーム", () => {
  it("一覧と 1 件が読め、どちらにも child_mode は載らない", async () => {
    const w = setup();
    const mine = (await w.read(ME, "teams.list", {})).items.find((team) => team["team_id"] === TEAM);
    expect(mine).toMatchObject({ my_role: "owner" });
    expect(mine).not.toHaveProperty("child_mode");
    const got = await w.read(ME, "teams.get", { team_id: TEAM });
    expect(got).toMatchObject({ ok: true, item: { team_id: TEAM } });
    expect(got.item).not.toHaveProperty("child_mode");
  });

  it("名前を変えられ、書き換えた行から印は消える", async () => {
    const w = setup();
    const version = w.table.row("teams", TEAM_KEY)!["version"];
    expect(await w.read(ME, "teams.update", { team_id: TEAM, name: "acme-new", version })).toMatchObject({ ok: true });
    expect(w.table.row("teams", TEAM_KEY)).toMatchObject({ name: "acme-new" });
    expect(w.table.row("teams", TEAM_KEY)).not.toHaveProperty("child_mode");
  });
});

describe("child_user_id が残るプロジェクト", () => {
  it("持ち主とメンバーの一覧に載り、ほかのチームの人には無いものと同じ 404 になる", async () => {
    const w = setup();
    const all = [PRJ, w.WORK].sort();
    expect(await w.listed(ME)).toEqual(all);
    expect(await w.listed(human(MEMBER))).toEqual(all);
    expect(await w.listed(human(OUTSIDER))).toEqual([OTHER_PRJ]);
    expect(await w.read(human(OUTSIDER), "projects.get", { project_id: w.WORK })).toMatchObject(refusal(404, "not_found"));
  });

  it("持ち主が名前を変え、永久にアーカイブできる", async () => {
    const w = setup();
    const version = () => w.table.row("projects", w.WORK_KEY)!["version"];
    expect(await w.read(ME, "projects.update", { project_id: w.WORK, name: "renamed", version: version() })).toMatchObject({ ok: true });
    expect(w.table.row("projects", w.WORK_KEY)).toMatchObject({ name: "renamed" });
    expect(await w.read(ME, "projects.archive", { project_id: w.WORK, version: version() })).toMatchObject({ ok: true });
    expect(await w.listed(ME)).toEqual([PRJ]);
  });
});

describe("子どもの行だけが残る利用者", () => {
  it("索引に子どもの行が載っていても席は 0 件で、プロジェクトとチームの一覧は空で返る", async () => {
    const w = setup();
    const candidates = await w.db.queryIndex("teams", "user-seats", { partition: { column: "user_id", value: CHILD } }, {});
    expect(candidates.items).toHaveLength(1);
    expect(await createSeatsOf(w.db)(CHILD)).toEqual([]);
    expect(await w.listed(human(CHILD))).toEqual([]);
    expect(await w.read(human(CHILD), "teams.list", {})).toMatchObject({ ok: true, items: [] });
  });

  it("退会とログインの移しも、子どもの行を席として数えない", async () => {
    const w = setup();
    expect(await releaseSeatsOf(w.db, CHILD)).toEqual([]);
    expect(await remainingOf(w.db, CHILD, { idp: "google", subject: "none" })).not.toContain("teams");
    expect(await remainingOf(w.db, MEMBER, { idp: "google", subject: "none" })).toContain("teams");
  });

  it("どの操作の認可も、行の無いふつうの利用者と同じになる", async () => {
    const w = setup();
    const NEWCOMER = newId("usr", w.clock);
    const items = [{ project_id: w.WORK }, { project_id: PRJ }, { project_id: OTHER_PRJ }, { team_id: TEAM }, { team_id: OTHER_TEAM }, {}];
    const scoped = (user: Id<"usr">): Principal => ({ ...delegation(user), scope: { projectIds: [w.WORK, PRJ], operations: "manage" } }) as Principal;
    for (const principalOf of [human, mission, scoped]) {
      for (const op of OPERATIONS) {
        const decided = await authorize(principalOf(CHILD), op, items, w.deps.scope);
        expect(decided, op.name).toEqual(await authorize(principalOf(NEWCOMER), op, items, w.deps.scope));
      }
    }
    expect(await w.read(human(CHILD), "projects.get", { project_id: w.WORK })).toMatchObject(refusal(404, "not_found"));
  });

  it("席の行もあれば、その席の役割のメンバーとして 1 件だけ数える", async () => {
    const w = setup();
    w.seat(TEAM, CHILD, "member");
    expect(await createSeatsOf(w.db)(CHILD)).toEqual([{ teamId: TEAM, role: "member" }]);
  });
});

describe("表の全体を読む処理", () => {
  const KIDS_SK = /^(CHILD|CONSENT|CHILD_CONSENT)#/;
  const run = (w: ReturnType<typeof setup>) => ({ db: w.db, clock: w.clock, log: w.log, remainingMs: () => 60_000, tables: TABLES });
  const kidsRows = (w: ReturnType<typeof setup>) => w.table.rows("teams").filter((r) => KIDS_SK.test(String(r["sk"])));

  it("行を移す処理は、子どもと同意の行を種類の分からない行として数え、書き換えも消しもせずに最後まで進む", async () => {
    const w = setup();
    const before = structuredClone(kidsRows(w));
    expect(before).toHaveLength(3);
    const out = await migrateTable({ purpose: "teams", cursor: null }, run(w));
    expect(out).toMatchObject({ done: true, cursor: null, refused: 3, refusedByReason: { row_kind_unknown: 3 } });
    expect(kidsRows(w)).toEqual(before);
  });

  it("行を数える処理は、子どもと同意の行を種類の分からない行として数え、何も書かずに最後まで進む", async () => {
    const w = setup();
    const before = structuredClone(w.table.rows("teams"));
    const out = await countRowVersions({ purpose: "teams", cursor: null }, run(w));
    expect(out).toEqual({ done: true, cursor: null, counts: { team: { "1": 2 }, seat: { "1": 3 }, row_kind_unknown: { "1": 3 } } });
    expect(w.table.rows("teams")).toEqual(before);
  });
});
