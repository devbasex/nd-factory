import { PLUGINS_MAX } from "@nd-factory/contracts/plugins";
import { type SessionContainerRow, sessionContainerWriterOf } from "@nd-factory/contracts/rows/local";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { pluginCodec, type PluginRow, type PluginScope } from "@nd-factory/contracts/rows/users";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { bodyOf, heartbeatBody, MCH, newEnv, OWNER, send, serverNonceOf } from "./machine-harness.ts";
import { INC, OTHER_PRJ, OTHER_TEAM, OUTSIDER, PRJ, TEAM, uuid } from "./world.ts";

// ハートビートの session_plugins と、置いたプラグインの報告（docs/nd-factory/plugins.md の「1 つを置くまで」「委任の範囲」「API と記録」）。
// 選択を書く操作はまだ無いので、行を直に置く

const AT = "2026-12-01T00:00:00.000Z";
const BASE = { schema_version: 1, version: 1, incarnation: INC } as const;
const SHA = "a".repeat(40);
const LATER_PRJ = `prj_${uuid(0x33)}` as Id<"prj">;
const ses = (n: number) => `ses_${uuid(n)}` as Id<"ses">;
const ALL: PluginScope = { kind: "all", excluded_project_ids: [] };
const only = (...project_ids: Id<"prj">[]): PluginScope => ({ kind: "selected", project_ids });
const given = (name: string) => ({ name, repository: "acme/skills", path: `skills/${name}`, commit_sha: SHA });

async function setup({ on = true }: { on?: boolean } = {}) {
  const e = await newEnv();
  e.table.seed("saas", writeRow(globalFlagCodec, { ...BASE, name: "plugins", on, updated_at: AT }));
  const project = (project_id: Id<"prj">, team_id: Id<"team"> = TEAM) =>
    e.table.seed("projects", writeRow(projectCodec, { ...BASE, project_id, name: "acme-web", current_team_id: team_id, running_sprints: 0, gh_token_generation: 0, created_at: AT }));
  const seat = (team_id: Id<"team">) => e.table.seed("teams", writeRow(seatCodec, { ...BASE, team_id, user_id: OWNER, role: "owner", added_at: AT }));
  const session = (n: number, project_id: Id<"prj">, over: Partial<SessionContainerRow> = {}) =>
    e.table.seed("local", writeRow(sessionContainerWriterOf(over), { ...BASE, machine_id: MCH, session_id: ses(n), project_id, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...over }));
  let count = 0;
  const plugin = (name: string, scope: PluginScope, over: Partial<PluginRow> = {}) =>
    e.table.seed("users", writeRow(pluginCodec, { ...BASE, plugin_id: `plg_${uuid((count += 1))}`, user_id: OWNER, name, kind: "skill", source: "github", repository: "acme/skills", path: `skills/${name}`, commit_sha: SHA, contents: [], enabled: true, scope, added_via: { channel: "mcp", agent: true }, created_at: AT, ...over }));
  seat(TEAM);
  project(PRJ);
  project(OTHER_PRJ);
  session(1, PRJ);
  session(2, OTHER_PRJ);
  const beat = async (over: Record<string, unknown> = {}) => {
    const response = await send(e, { body: heartbeatBody(over, e.key) });
    expect(response.statusCode).toBe(200);
    return bodyOf(response);
  };
  return { e, project, session, plugin, beat, listed: async () => (await beat())["session_plugins"] };
}

describe("ハートビートの session_plugins", () => {
  it("フィーチャートグル plugins が Off の間は、選択があっても項目ごと載せない", async () => {
    const at = await setup({ on: false });
    at.plugin("release-notes", ALL);
    expect(await at.beat()).not.toHaveProperty("session_plugins");
  });

  it("「すべて」のものは、外したプロジェクトのほかの全部のセッションに、名前・リポジトリ・パス・SHA を載せる", async () => {
    const at = await setup();
    at.plugin("release-notes", ALL);
    at.plugin("style", { kind: "all", excluded_project_ids: [PRJ] });
    expect(await at.listed()).toEqual([
      { session_id: ses(1), plugins: [given("release-notes")] },
      { session_id: ses(2), plugins: [given("release-notes"), given("style")] },
    ]);
  });

  it("上限で切ったセッションにだけ、載せなかった残りの数を付ける（#4027）", async () => {
    const at = await setup();
    for (let n = 0; n < PLUGINS_MAX; n += 1) at.plugin(`skill-${n}`, ALL);
    for (let n = 0; n < 2; n += 1) at.plugin(`extra-${n}`, only(PRJ));
    const listed = (await at.listed()) as { plugins: unknown[]; plugins_remaining?: number }[];
    expect(listed.map(({ plugins, plugins_remaining }) => [plugins.length, plugins_remaining])).toEqual([[PLUGINS_MAX, 2], [PLUGINS_MAX, undefined]]);
  });

  it("アカウントグループの違うセッションにも、同じものを載せる", async () => {
    const at = await setup();
    at.plugin("release-notes", ALL);
    at.session(3, PRJ, { account_group: `acg_${uuid(0xfa01)}` });
    expect(await at.listed()).toEqual([1, 2, 3].map((n) => ({ session_id: ses(n), plugins: [given("release-notes")] })));
  });

  it("中身の一覧を持つ行は、その一覧も載せる。持たない前の版の行は、今までの項目だけで載せる", async () => {
    const at = await setup();
    const manifest = JSON.stringify({ name: "course", skills: ["./learn"] });
    at.plugin("course", only(PRJ), { kind: "plugin", manifest });
    at.plugin("release-notes", only(PRJ));
    expect(await at.listed()).toEqual([{ session_id: ses(1), plugins: [{ ...given("course"), manifest }, given("release-notes")] }]);
  });

  it("「選んだものだけ」のものは、並べていないプロジェクトと、後から作ったプロジェクトのセッションに載せない", async () => {
    const at = await setup();
    at.plugin("release-notes", only(PRJ));
    at.project(LATER_PRJ);
    at.session(3, LATER_PRJ);
    expect(await at.listed()).toEqual([{ session_id: ses(1), plugins: [given("release-notes")] }]);
  });

  it("「すべて」のものは、後から作ったプロジェクトのセッションにも載せる", async () => {
    const at = await setup();
    at.plugin("release-notes", ALL);
    at.project(LATER_PRJ);
    at.session(3, LATER_PRJ);
    expect(await at.listed()).toContainEqual({ session_id: ses(3), plugins: [given("release-notes")] });
  });

  it.each<[string, (at: Awaited<ReturnType<typeof setup>>) => void]>([
    ["無効のもの", (at) => at.plugin("release-notes", ALL, { enabled: false })],
    ["並びが空の「選んだものだけ」", (at) => at.plugin("release-notes", only())],
    ["ndf という名前のもの", (at) => at.plugin("ndf", ALL)],
    ["nd-factory が渡すプラグインの名前のもの", (at) => at.plugin("nd-factory", ALL)],
    ["ほかの人の選択", (at) => at.plugin("release-notes", ALL, { user_id: OUTSIDER })],
  ])("載せない: %s。項目は空の並びにして、前に置いたものを消させる", async (_name, seed) => {
    const at = await setup();
    seed(at);
    expect(await at.listed()).toEqual([]);
  });

  it.each<[string, (at: Awaited<ReturnType<typeof setup>>) => void]>([
    ["止まっているセッション", (at) => at.session(2, OTHER_PRJ, { state: "stopped" })],
    ["持ち主の席が無いチームのセッション", (at) => at.session(2, OTHER_PRJ, { team_id: OTHER_TEAM })],
    ["セッションの後でほかのチームへ移ったプロジェクト", (at) => at.project(OTHER_PRJ, OTHER_TEAM)],
  ])("載せない: %s", async (_name, seed) => {
    const at = await setup();
    at.plugin("release-notes", ALL);
    seed(at);
    expect(await at.listed()).toEqual([{ session_id: ses(1), plugins: [given("release-notes")] }]);
  });

  it("選択を読めないときは、項目ごと省き、ほかの項目は返す", async () => {
    const at = await setup();
    at.plugin("release-notes", ALL);
    at.e.table.seed("users", { pk: `USER#${OWNER}`, sk: `PLUGIN#plg_${uuid(0x99)}`, schema_version: 1 });
    const body = await at.beat();
    expect(body).not.toHaveProperty("session_plugins");
    expect(body).toHaveProperty("session_projects");
  });

  it("一時停止の間は載せない", async () => {
    const at = await setup();
    at.plugin("release-notes", ALL);
    expect(await at.beat({ paused: true })).not.toHaveProperty("session_plugins");
  });
});

describe("置いたプラグインの報告", () => {
  const records = (at: Awaited<ReturnType<typeof setup>>) => at.e.table.rows("audit").filter((row) => row["placed_plugins"] !== undefined);

  it("どのセッションに、どの名前のどの SHA を置いたかを、持ち主だけが読む区切りの操作の記録に残す", async () => {
    const at = await setup();
    const placed_plugins = [{ session_id: ses(1), plugins: [{ name: "release-notes", commit_sha: SHA }] }, { session_id: ses(2), plugins: [] }];
    await at.beat({ placed_plugins });
    expect(records(at)).toMatchObject([{ pk: `USER#${OWNER}`, operation: "machine.heartbeats.create", channel: "machine", at: expect.any(String), actor: { kind: "machine", user_id: OWNER }, placed_plugins }]);
  });

  it("報告の無い回は、操作の記録に行を増やさない", async () => {
    const at = await setup();
    await at.beat();
    expect(at.e.table.rows("audit")).toEqual([]);
  });

  it("決まった形でない名前か、余分な項目を持つ報告は 400 で断り、記録に写さない", async () => {
    const at = await setup();
    for (const plugin of [{ name: "../x", commit_sha: SHA }, { name: "release-notes", commit_sha: SHA, token: "acme-secret-value" }]) {
      expect((await send(at.e, { body: heartbeatBody({ placed_plugins: [{ session_id: ses(1), plugins: [plugin] }] }, at.e.key) })).statusCode).toBe(400);
    }
    expect(JSON.stringify(at.e.table.rows("audit"))).not.toContain("acme-secret-value");
  });
});

describe("置けなかったプラグインの報告", () => {
  const saved = (at: Awaited<ReturnType<typeof setup>>) => at.e.table.rows("local").find((row) => row["sk"] === `MACHINE#${MCH}`)?.["unplaced_plugins"];
  const unplaced_plugins = [{ name: "release-notes", commit_sha: SHA, reason: "not_fetched", session_ids: [ses(1)] }];

  it("最後のハートビートの分だけをマシンの行に残し、一時停止の間も受ける。報告の欄の無いハートビートも受け付け、前の分を消す", async () => {
    const at = await setup();
    const first = await send(at.e, { body: heartbeatBody({ paused: true, unplaced_plugins }, at.e.key) });
    expect([first.statusCode, saved(at)]).toEqual([200, unplaced_plugins]);
    const next = await send(at.e, { body: heartbeatBody({}), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect([next.statusCode, saved(at)]).toEqual([200, null]);
    expect(bodyOf(next)).toHaveProperty("session_plugins");
  });

  it("上限で載せなかった残りの数をマシンの行に残し、載せない報告で消す（#4027）", async () => {
    const at = await setup();
    const rest = () => at.e.table.rows("local").find((row) => row["sk"] === `MACHINE#${MCH}`)?.["unplaced_plugins_remaining"];
    const unplaced_plugins_remaining = [{ session_id: ses(1), remaining: 3 }];
    const first = await send(at.e, { body: heartbeatBody({ unplaced_plugins, unplaced_plugins_remaining }, at.e.key) });
    expect([first.statusCode, rest()]).toEqual([200, unplaced_plugins_remaining]);
    const next = await send(at.e, { body: heartbeatBody({ unplaced_plugins }), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect([next.statusCode, rest(), saved(at)]).toEqual([200, null, unplaced_plugins]);
  });

  it("決まった種類でない理由か、余分な項目を持つ報告は 400 で断る", async () => {
    const at = await setup();
    for (const over of [{ reason: "acme-secret-value" }, { token: "acme-secret-value" }]) {
      expect((await send(at.e, { body: heartbeatBody({ unplaced_plugins: [{ ...unplaced_plugins[0], ...over }] }, at.e.key) })).statusCode).toBe(400);
    }
  });
});
