import { describe, expect, it } from "vitest";
import { seedKidsRows } from "./kids-rows.ts";
import { human, OWNER, TEAM, world } from "./world.ts";

// 前の版が書いたチャイルドモードの印・子ども・同意の行が残るチーム（docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」）。
// 消すところは teams-delete.test.ts が確かめる

const ME = human(OWNER);
const TEAM_KEY = { pk: `TEAM#${TEAM}`, sk: "TEAM" };

function setup() {
  const w = world();
  seedKidsRows(w.table, TEAM, OWNER);
  return w;
}

describe("前の版が書いたチャイルドモードと子どもの行が残るチーム", () => {
  it("一覧と 1 件が読め、どちらにも child_mode は載らない", async () => {
    const w = setup();
    const mine = (await w.read(ME, "teams.list", {})).items.find((team) => team["team_id"] === TEAM);
    expect(mine).toMatchObject({ my_role: "owner" });
    expect(mine).not.toHaveProperty("child_mode");
    const got = await w.read(ME, "teams.get", { team_id: TEAM });
    expect(got).toMatchObject({ ok: true, item: { team_id: TEAM } });
    expect(got.item).not.toHaveProperty("child_mode");
  });

  it("名前を変えられ、行の印は残る", async () => {
    const w = setup();
    const version = w.table.row("teams", TEAM_KEY)!["version"];
    expect(await w.read(ME, "teams.update", { team_id: TEAM, name: "acme-new", version })).toMatchObject({ ok: true });
    expect(w.table.row("teams", TEAM_KEY)).toMatchObject({ name: "acme-new", child_mode: true });
  });
});
