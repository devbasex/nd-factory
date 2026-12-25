import type { HeartbeatQueue } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { createOpeningKey, sealCode } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { firstMessagesHeartbeat, queuesHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { contextExtensionsHeartbeat } from "../../src/modules/local/context-extensions.ts";
import { buildDevContainersWrite } from "../../src/modules/local/dev-containers.ts";
import { type EditorAccess, readEditors } from "../../src/modules/local/editors.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { closeLoginLinks } from "../../src/modules/local/relay-links.ts";
import { authReportsCreate } from "../../src/modules/local/ndf-auths.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { fakeConnections } from "./machine-harness.ts";
import { human, id, INC, MCH, MEMBER, MEMBER_MCH, mission, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// ミッションの証明で呼ぶ、セッションと手元のマシンの操作（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）。
// SES が証明を持つミッションのセッション、DEV が同じ持ち主の開発のセッション

const DEV = `ses_${uuid(0x52)}` as const;
const THEIRS = `ses_${uuid(0x53)}` as const;
const WORK = id("prj", 0x20);
const AI = mission(OWNER);
const ME = human(OWNER);
const AT = "2026-12-01T00:00:00.000Z";
const ORIGIN = "https://app.example.com";
const WAIT = "a1".repeat(32);
const DOCKER = "a".repeat(64);
const QUESTION = `${"b".repeat(32)}-1`;
const MISSION_ROW = { theme_id: `thm_${uuid(1)}`, web: true, mission: true } as const;
const WORKING = { changes: 0, commits: 1, stashes: 0, unknown: false };
const FROM = { session_id: SES, short_id: 1, request_id: expect.any(String) };
const DEFINITION: NdfSettingDefinition = { key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "repo"], pending: false, settable: true, rule: { type: "integer", minimum: 1 } };
const QUEUE: HeartbeatQueue["queue"] = {
  status_version: "1",
  state: "running",
  concurrency: 2,
  running: 0,
  items: [
    ...["#11", "#12"].map((name, k) => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: null, position: k + 1, waits: [{ kind: "slot", issues: [] }] })),
    { kind: "release", repo: "web", name: "patch", result: "stuck", reason: "衝突した", title: null, position: null, waits: null },
  ],
  runs: [{ repo: "-", issue: 567, result: "lost", step: "merge", reason: null, pr: 9, usd: 1, started_at: null, updated_at: AT, steps: null }],
  order: true,
} as HeartbeatQueue["queue"];

const setup = async () => {
  const github = { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp;
  const access: EditorAccess = { store: fakeEditorStore(), relay: fakeConnections(), relayUrl: "wss://relay.example.com/acme-test-ws" };
  const w = world({ github, editors: access, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "context_extension", on: true, updated_at: AT }));
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT, work_project_id: WORK }));
  for (const [machineId, userId] of [[MCH, OWNER], [MEMBER_MCH, MEMBER]] as const) w.machine(machineId, userId, { containers: "ready", runtime_version: "2026.1216.2230", runtime_features: ["editor", "repository_settings", "consultation", "consultation_diff", "mission", "account_secrets", "continue_run"] });
  w.session({ project_id: WORK, repository: "acme/ndf-home", short_id: 1, consultation: MISSION_ROW });
  w.session({ session_id: DEV, short_id: 2, live_secrets: true });
  w.session({ machine_id: MEMBER_MCH, session_id: THEIRS, short_id: 1 });
  const converse = (container_id: string, open_questions: string[] = []) =>
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id, session_id: "organizer-1", name: "", role: "organizer", started_at: AT, files: {}, next_seq: 1, open_questions, expire_at: Math.floor(w.now.ms / 1000) + 86_400 } as never));
  converse(SES);
  converse(DEV, [QUESTION]);
  await queuesHeartbeat(w.db, MCH, [{ session_id: DEV as Id<"ses">, queue: QUEUE }], w.now.ms);
  await contextExtensionsHeartbeat(w.db, MCH, [{ session_id: DEV as Id<"ses">, wait: { wait_id: WAIT, until: new Date(w.now.ms + 180_000).toISOString() } }], [], w.now.ms);
  await writeAtomically(w.db, [buildDevContainersWrite(MCH, [{ docker_container_id: DOCKER, name: "dev-1", source: { kind: "compose", name: "web" }, state: "not_installed" }], w.now.ms)]);
  await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.4.2", definitions_digest: DOCKER, problem: null, values: [], unknown: [], read_at: AT }, definitions: [DEFINITION] }, w.now.ms);
  const say = (item: object, who = AI) => w.call(who, "local_inputs.create", { machine_id: MCH, container_id: DEV, session_id: "organizer-1", question_id: null, answers: ["#12 を次に流してください"], ...item });
  const inputs = () => readInputs(w.db, MCH, w.now.ms);
  const secret = async (place: object) => String((await w.call(ME, "secrets.create", { ...place, name: "SAMPLE_TOKEN", kind: "env", value: "example-value", delivery: "always", description: "見本の用途" })).item["secret_id"]);
  return { ...w, access, converse, say, inputs, secret };
};
type At = Awaited<ReturnType<typeof setup>>;
const on = (session_id: string, over: object = {}) => ({ machine_id: MCH, session_id, ...over });

describe("本人と同じに通る操作", () => {
  const login = async (at: At) => String((await at.call(ME, "ndf_auth_logins.create", { machine_id: MCH, kind: "claude", name: "main" })).item["login_id"]);
  const change = { machine_id: MCH, scope: "pc", key: DEFINITION.key, value: "3", expected: null };
  const stop = (at: At) => at.session({ session_id: DEV, short_id: 2, state: "stopped" });
  // 操作・要素の作り方・冪等の鍵を持つか
  const CASES: [string, (at: At) => object | Promise<object>, boolean?][] = [
    ["session_containers.create", () => ({ project_id: PRJ, machine_id: MCH, repository: "acme/web" }), true],
    ["session_containers.stop", () => on(DEV)],
    ["session_containers.resume", (at) => (stop(at), on(DEV))],
    ["session_containers.restart", () => on(DEV)],
    ["session_containers.rename", () => on(DEV, { name: "直し" })],
    ["session_containers.delete", () => on(DEV)],
    ["session_runs.continue", () => on(DEV, { issue: 567, updated_at: AT })],
    ["session_runs.dismiss", () => on(DEV, { issue: 567, updated_at: AT })],
    ["session_queue_items.dismiss", () => on(DEV, { repo: "web", name: "patch", reason: "衝突した" })],
    ["session_queue_order.update", () => on(DEV, { repo: "web", names: ["#12", "#11"] })],
    ["session_context_extensions.answer", () => on(DEV, { wait_id: WAIT, answer: "extend" })],
    ["consultations.create", () => ({ project_id: WORK, machine_id: MCH, web: false }), true],
    ["local_inputs.interrupt", () => on("organizer-1", { container_id: DEV }), true],
    ["local_inputs.withdraw", async (at) => ({ machine_id: MCH, input_id: (await at.say({}, ME)).item["input_id"] })],
    ["dev_containers.update", () => ({ machine_id: MCH, docker_container_id: DOCKER, show: true })],
    ["ndf_auths.update", () => ({ machine_id: MCH, kind: "claude", name: "sub", unused: true })],
    ["ndf_auths.delete", () => ({ machine_id: MCH, kind: "claude", name: "main" }), true],
    ["ndf_auth_logins.create", () => ({ machine_id: MCH, kind: "claude", name: "main" }), true],
    ["ndf_auth_logins.cancel", async (at) => ({ machine_id: MCH, login_id: await login(at) })],
    [
      "ndf_auth_logins.code",
      async (at) => {
        const login_id = await login(at);
        const { publicKey } = await createOpeningKey();
        await authReportsCreate(at.db, MCH, { reports: [{ login_id, kind: "waiting", url: "https://claude.example.com/oauth", user_code: null, public_key: publicKey }] }, at.now.ms);
        return { machine_id: MCH, login_id, sealed: await sealCode(publicKey, "example-code") };
      },
    ],
    ["ndf_setting_changes.create", () => change, true],
    ["ndf_setting_changes.withdraw", async (at) => ({ machine_id: MCH, change_id: (await at.call(ME, "ndf_setting_changes.create", change)).item["change_id"] })],
    ["ndf_setting_pulls.create", () => ({ project_id: PRJ, machine_id: MCH, place: DEV, changes: [{ key: DEFINITION.key, value: "3", expected: null }] }), true],
    ["session_secrets.give", async (at) => on(DEV, { secret_ids: [await at.secret({ holder: "project", project_id: PRJ })] })],
    ["session_editors.open", () => on(SES)],
  ];
  it.each(CASES)("%s", async (operation, itemOf, keyed = false) => {
    const at = await setup();
    expect(await at.call(AI, operation, await itemOf(at), keyed)).toMatchObject({ ok: true });
  });

  it.each([
    ["session_containers.list", {}],
    ["session_queues.list", on(DEV)],
    ["local_sessions.list", {}],
    ["local_inputs.list", on("organizer-1", { container_id: DEV })],
    ["session_messages.list", on(SES)],
    ["dev_containers.list", { machine_id: MCH }],
    ["ndf_settings.list", { machine_id: MCH, place: "pc" }],
    ["session_secrets.list", { project_id: PRJ, repository: "acme/web" }],
  ])("読み出し %s は、本人と同じ中身を返す", async (operation, item) => {
    const at = await setup();
    await at.secret({ holder: "user", project_ids: [PRJ] });
    await at.say({});
    const mine = await at.read(ME, operation, item);
    expect(mine.items.length).toBeGreaterThan(0);
    expect(await at.read(AI, operation, item)).toEqual(mine);
  });

  it.each(["ndf_auths.get", "ndf_setting_changes.get"])("読み出し %s は、本人と同じ中身を返す", async (operation) => {
    const at = await setup();
    const mine = await at.read(ME, operation, { machine_id: MCH });
    expect(mine.ok).toBe(true);
    expect(await at.read(AI, operation, { machine_id: MCH })).toEqual(mine);
  });

  it("ほかの人のセッションは、閉じる操作でも、無いときと同じ 404 になる", async () => {
    const at = await setup();
    at.session({ machine_id: MEMBER_MCH, session_id: THEIRS, short_id: 1, unsaved: WORKING });
    for (const operation of ["session_editors.open", "session_containers.delete", "session_containers.stop"]) {
      expect(await at.call(AI, operation, { machine_id: MEMBER_MCH, session_id: THEIRS }, false)).toEqual(refusal(404, "not_found"));
    }
  });
});

describe("ミッションの証明で送る文", () => {
  it("人の文に見せる出所を付けても、送り元のセッションの印が付き、命令の印も持ち主の呼び名も付かない", async () => {
    const at = await setup();
    expect(await at.say({ answers: ["/clear"] })).toMatchObject({ ok: true });
    expect(await at.say({ origin: "ask_conversation" })).toMatchObject({ ok: true });
    const rows = await at.inputs();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ question_id: null, origin: "session_message", from_session: FROM });
      expect(row).not.toHaveProperty("command");
      expect(row).not.toHaveProperty("owner_name");
    }
  });

  it("開いている問いの ID を付けると 403 で、答えを残さず、その会話を開く URL が付く。本人は答えられる", async () => {
    const at = await setup();
    const answer = { question_id: QUESTION, answers: ["承認する"] };
    expect(await at.say(answer)).toEqual({ ...refusal(403, "human_only"), url: `${ORIGIN}/m/${MCH}/c/${DEV}/sessions/organizer-1` });
    expect(await at.inputs()).toEqual([]);
    expect(await at.say(answer, ME)).toMatchObject({ ok: true });
  });

  it("送り元のセッションがもう無ければ、印の無い文を残さずに断る", async () => {
    const at = await setup();
    await writeAtomically(at.db, [{ table: "local", op: "delete", key: { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" } as never]);
    expect(await at.say({})).toEqual(refusal(404, "not_found"));
    expect(await at.inputs()).toEqual([]);
  });

  it("始めたセッションの最初の文にも、送り元の印が付く。1 回だけ送る", async () => {
    const at = await setup();
    const made = await at.call(AI, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", first_message: "README を直してください" });
    const session_id = String(made.item["session_id"]) as Id<"ses">;
    await sessionReportsCreate(at.db, MCH, [{ session_id, generation: 1, kind: "running" }], at.now.ms);
    at.converse(session_id);
    const beat = () => firstMessagesHeartbeat(at.db, { machineId: MCH, userId: OWNER }, { clock: at.clock, audit: (targetIds) => machineAuditItem({ clock: at.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds }) });
    await beat();
    await beat();
    const rows = await at.inputs();
    expect(rows).toMatchObject([{ container_id: session_id, answers: ["README を直してください"], origin: "session_message", from_session: FROM }]);
    expect(rows[0]).not.toHaveProperty("owner_name");
  });
});

describe("エディターと端末", () => {
  it.each(["open", "close", "extend"])("開発のセッションの %s は 403 で、本人が押すページの URL が付く", async (verb) => {
    const at = await setup();
    const { editor_id } = (await at.call(ME, "session_editors.open", on(DEV), false)).item;
    const item = verb === "open" ? on(DEV) : on(DEV, { editor_id });
    expect(await at.call(AI, `session_editors.${verb}`, item, false)).toEqual({ ...refusal(403, "human_only"), url: `${ORIGIN}/sessions` });
    expect(await readEditors(at.db, MCH)).toMatchObject([{ editor_id }]);
  });

  it("ミッションのセッションのものは、開いて延ばして閉じられる。本人のサインアウトでは切れない", async () => {
    const at = await setup();
    const { editor_id } = (await at.call(AI, "session_editors.open", on(SES), false)).item;
    expect(await closeLoginLinks({ access: at.access, db: at.db, nowMs: at.now.ms }, OWNER, { cognitoSub: `sub-${OWNER}` })).toBe(0);
    expect(await at.call(AI, "session_editors.extend", on(SES, { editor_id }), false)).toMatchObject({ ok: true });
    expect(await at.call(AI, "session_editors.close", on(SES, { editor_id }), false)).toMatchObject({ ok: true });
    expect(await readEditors(at.db, MCH)).toEqual([]);
  });
});

describe("セッションの削除", () => {
  const CLOSED = { ...refusal(403, "human_only"), url: `${ORIGIN}/sessions` };
  const state = (at: At) => at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${DEV}` })?.["state"];

  it.each([
    ["push していないコミットがある", WORKING],
    ["調べられなかった", { changes: 0, commits: 0, stashes: 0, unknown: true }],
  ])("%s セッションは 403 で、消さずに、本人が押すページの URL が付く", async (_what, unsaved) => {
    const at = await setup();
    at.session({ session_id: DEV, short_id: 2, state: "stopped", unsaved });
    expect(await at.call(AI, "session_containers.delete", on(DEV), false)).toEqual(CLOSED);
    expect(state(at)).toBe("stopped");
  });

  it("失うことを確かめたと示した削除は、AI からは 403 になる。強制でも同じ", async () => {
    const at = await setup();
    for (const over of [{}, { force: true }]) expect(await at.call(AI, "session_containers.delete", on(DEV, { confirmed: WORKING, ...over }), false)).toEqual(CLOSED);
    expect(state(at)).toBe("running");
  });

  it("まだ数えていないセッションは、確かめの無い削除を指示し、作業が見つかれば消えず、次からは 403 になる", async () => {
    const at = await setup();
    expect(await at.call(AI, "session_containers.delete", on(DEV), false)).toMatchObject({ ok: true });
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${DEV}` })).toMatchObject({ state: "deleting", confirmed: null });
    await sessionReportsCreate(at.db, MCH, [{ session_id: DEV as Id<"ses">, generation: 2, kind: "unsaved", state: "running", unsaved: WORKING }], at.now.ms);
    expect(await at.call(AI, "session_containers.delete", on(DEV), false)).toEqual(CLOSED);
  });
});

describe("シークレットを渡す", () => {
  it.each([
    ["チーム", { holder: "team", team_id: TEAM, project_ids: [PRJ] }],
    ["プロジェクト", { holder: "project", project_id: PRJ }],
  ])("%sのシークレットは、ミッションのセッションへは渡せない", async (_what, place) => {
    const at = await setup();
    const given = on(SES, { secret_ids: [await at.secret(place)] });
    expect(await at.call(AI, "session_secrets.give", given, false)).toEqual(refusal(409, "state_mismatch"));
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` })).not.toHaveProperty("secret_ids");
  });
});
