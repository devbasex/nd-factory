import { writeRow } from "@nd-factory/contracts/row-codec";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { human, id, INC, MCH, mission, OTHER_TEAM, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// ミッションのセッションがコネクタに使うチーム（#4196）。OWNER は TEAM と TEAM_B に席を持ち、OTHER_TEAM には持たない

const ME = human(OWNER);
const AI = mission(OWNER);
const AT = "2026-12-01T00:00:00.000Z";
const WORK = id("prj", 0x20);
const TEAM_B = id("team", 0x2b);

function setup({ on = true }: { on?: boolean } = {}) {
  const w = world();
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "connectors", on, updated_at: AT }));
  w.seat(TEAM_B, OWNER, "member");
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT, work_project_id: WORK }));
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: ["consultation", "consultation_diff", "mission"] });
  const startMission = (item: object = {}, who: Principal = ME) => w.call(who, "consultations.create", { project_id: WORK, machine_id: MCH, ...item });
  const sessions = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("CONTAINER#")) as unknown as SessionContainerRow[];
  const rowOf = (made: { readonly item: Record<string, unknown> }) => sessions().find((row) => row.session_id === made.item["session_id"]);
  return { ...w, startMission, sessions, rowOf };
}

describe("ミッションのセッションのコネクタに使うチーム", () => {
  it.each([true, false])("選ばずに始められ、「なし」になる（トグルが %s）", async (on) => {
    const w = setup({ on });
    const row = w.rowOf(await w.startMission());
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("connector_team_id");
  });

  it("本人のチームを選ぶと、そのチームがセッションに残る。ミッションのプロジェクトのチームは変わらない", async () => {
    const w = setup();
    expect(w.rowOf(await w.startMission({ connector_team_id: TEAM_B }))).toMatchObject({ connector_team_id: TEAM_B, team_id: TEAM });
  });

  it("席を持たないチームと無いチームを指すと、同じ 404 になり、セッションができない", async () => {
    const w = setup();
    for (const connector_team_id of [OTHER_TEAM, id("team", 0x99)]) expect(await w.startMission({ connector_team_id })).toEqual(refusal(404, "not_found"));
    expect(w.sessions()).toEqual([]);
  });

  it("トグル connectors が Off の間にチームを指すと断り、セッションができない", async () => {
    const w = setup({ on: false });
    expect(await w.startMission({ connector_team_id: TEAM_B })).toEqual(refusal(404, "feature_disabled"));
    expect(w.sessions()).toEqual([]);
  });

  it("テーマの相談では受けず、セッションができない", async () => {
    const w = setup();
    expect(await w.startMission({ connector_team_id: TEAM_B, theme_id: `thm_${uuid(2)}` })).toEqual(refusal(409, "state_mismatch"));
    expect(w.sessions()).toEqual([]);
  });
});

describe("チーム B を選んだミッションの AI が始めるセッション", () => {
  const inTeamB = () => {
    const w = setup();
    w.session({ project_id: WORK, repository: "acme/ndf-home", consultation: { theme_id: `thm_${uuid(1)}`, mission: true } as never, connector_team_id: TEAM_B });
    return w;
  };

  it("チーム A のプロジェクトのセッションのチームは A で、B は引き継がれない", async () => {
    const w = inTeamB();
    const row = w.rowOf(await w.call(AI, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" }));
    expect(row).toMatchObject({ team_id: TEAM, mission_session_id: SES });
    expect(row).not.toHaveProperty("connector_team_id");
  });

  it("別のミッションのセッションも、選ばなければ「なし」になる", async () => {
    const w = inTeamB();
    const row = w.rowOf(await w.startMission({}, AI));
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("connector_team_id");
  });
});
