import { sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { readableSessions } from "../../src/modules/local/containers.ts";
import { bodyOf, heartbeatBody, MCH, newEnv, OWNER, send } from "./machine-harness.ts";
import { INC, MCH2, MEMBER, OTHER_PRJ, OTHER_TEAM, PRJ, TEAM, uuid } from "./world.ts";

// ハートビートの readable_sessions（docs/nd-factory/stopped-session-reading.md の「読んでよい相手」）

const AT = "2026-12-01T00:00:00.000Z";
const BASE = { schema_version: 1, version: 1, incarnation: INC } as const;
const ses = (n: number) => `ses_${uuid(n)}` as Id<"ses">;
const READER = 1;
const TARGET = 2;

// 読む側（1）と、条件をすべて満たす相手（2）を置く。target で、相手の行だけを変える
async function setup(target: Partial<SessionContainerRow> = {}, reader: Partial<SessionContainerRow> = {}) {
  const e = await newEnv();
  const project = (project_id: Id<"prj">, team_id: Id<"team"> = TEAM) =>
    e.table.seed("projects", writeRow(projectCodec, { ...BASE, project_id, name: "acme-web", current_team_id: team_id, running_sprints: 0, gh_token_generation: 0, created_at: AT }));
  const session = (n: number, over: Partial<SessionContainerRow> = {}) =>
    e.table.seed("local", writeRow(sessionContainerCodec, { ...BASE, machine_id: MCH, session_id: ses(n), short_id: n, started_by: OWNER, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...over }));
  e.table.seed("teams", writeRow(seatCodec, { ...BASE, team_id: TEAM, user_id: OWNER, role: "owner", added_at: AT }));
  project(PRJ);
  project(OTHER_PRJ);
  session(READER, reader);
  session(TARGET, target);
  const beat = async (features = "stopped_session_reading", over: Record<string, unknown> = {}) => {
    const response = await send(e, { version: "2026.1226.100", features, body: heartbeatBody(over, e.key) });
    expect(response.statusCode).toBe(200);
    return bodyOf(response);
  };
  // 読む側が読んでよい相手。読む側が載っていなければ undefined
  const readable = async () => ((await beat())["readable_sessions"] as { session_id: string; sessions: unknown[] }[]).find((one) => one.session_id === ses(READER))?.sessions;
  return { e, project, beat, readable };
}

const LISTED = [{ session_id: ses(TARGET), short_id: TARGET }];

describe("ハートビートの readable_sessions", () => {
  it("動いているセッションごとに、同じプロジェクトで同じ人が始めたほかのセッションの、ID と短いセッション ID の組を載せる", async () => {
    const at = await setup();
    expect((await at.beat())["readable_sessions"]).toEqual([
      { session_id: ses(READER), sessions: LISTED },
      { session_id: ses(TARGET), sessions: [{ session_id: ses(READER), short_id: READER }] },
    ]);
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["始められなかったもの", { state: "failed", step: "claude" }],
    ["準備の途中のもの", { state: "preparing", step: "claude", instruction: "start" }],
    ["停止中のもの", { state: "stopped" }],
  ])("載せる: %s", async (_name, target) => {
    expect(await (await setup(target)).readable()).toEqual(LISTED);
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["ほかのプロジェクトのもの", { project_id: OTHER_PRJ }],
    ["同じプロジェクトの、ほかの人が始めたもの", { started_by: MEMBER }],
    ["別の PC のもの", { machine_id: MCH2 }],
    ["削除の途中のもの", { state: "deleting", instruction: "delete" }],
    ["移動済みのもの", { state: "moved", moved_to: MCH2 }],
    ["移す準備中のもの", { state: "stopped", moving_to: MCH2 }],
    ["持ち主の席が無いチームのもの", { state: "failed", team_id: OTHER_TEAM }],
  ])("存在しない番号と同じく、載せない: %s", async (_name, target) => {
    expect(await (await setup(target)).readable()).toEqual([]);
  });

  it("プロジェクトは行のチームにあっても、持ち主の席が無ければ、始められなかったものも載せない", async () => {
    const at = await setup({ project_id: OTHER_PRJ, team_id: OTHER_TEAM, state: "failed" }, { project_id: OTHER_PRJ, team_id: OTHER_TEAM });
    at.project(OTHER_PRJ, OTHER_TEAM);
    // ハートビートは席の無いチームのセッションを先に止めるので、一覧を作る所だけを呼ぶ
    expect(await readableSessions(at.e.deps.db, { machineId: MCH, userId: OWNER })).toEqual([]);
  });

  it("プロジェクトがほかのチームへ移ったら、どちらも載せない", async () => {
    const at = await setup();
    at.project(PRJ, OTHER_TEAM);
    expect((await at.beat())["readable_sessions"]).toEqual([]);
  });

  it("始めた人の無い前からの行は、その PC の持ち主が始めたものとして扱う", async () => {
    expect(await (await setup({ started_by: undefined })).readable()).toEqual(LISTED);
    expect(await (await setup({ started_by: undefined }, { started_by: MEMBER })).readable()).toEqual([]);
  });

  it("読めると知らせていない nd ランタイムへの応答と、一時停止の間の応答には、項目ごと載せない", async () => {
    expect(await (await setup()).beat("editor")).not.toHaveProperty("readable_sessions");
    expect(await (await setup()).beat("stopped_session_reading", { paused: true })).not.toHaveProperty("readable_sessions");
  });
});
