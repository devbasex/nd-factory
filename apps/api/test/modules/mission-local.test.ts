import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Principal } from "@nd-factory/core/auth";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { firstMessagesHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { readEditors } from "../../src/modules/local/editors.ts";
import { closeLoginLinks } from "../../src/modules/local/relay-links.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { delegation, human, MCH, MEMBER, MEMBER_MCH, OWNER, PRJ, refusal, SES, TEAM } from "./world.ts";
import { AI, DEV, FROM, ME, ORIGIN, QUESTION, setupSessions, THEIRS, WORKING } from "./mission-world.ts";

// ミッションの証明で呼ぶ、セッションと手元のマシンの操作（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）。
// SES が証明を持つミッションのセッション、DEV が同じ持ち主の開発のセッション

const setup = setupSessions;
type At = Awaited<ReturnType<typeof setup>>;
const on = (session_id: string, over: object = {}) => ({ machine_id: MCH, session_id, ...over });

describe("本人と同じに通る操作", () => {
  // アカウントグループを分けていることは、本人にだけ見せる（account-groups.test.ts の「一覧に出すアカウントグループ」）
  it("読み出し session_containers.list は、使っているアカウントグループを除いて、本人と同じ中身を返す", async () => {
    const at = await setup();
    const mine = await at.read(ME, "session_containers.list", {});
    expect(mine.items.length).toBeGreaterThan(0);
    expect((await at.read(AI, "session_containers.list", {})).items).toEqual(mine.items.map(({ account_group: _own, ...row }) => row));
  });

  it.each([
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
    // 文を添えない開始は、送り元が分からなくても通す（docs/nd-factory/work-teams.md の「保存する形と操作」）
    const start = (over: object) => at.call(AI, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...over });
    expect(await start({ first_message: "README を直してください" })).toEqual(refusal(404, "not_found"));
    expect(await start({})).toMatchObject({ ok: true });
  });

  it("始めたセッションの最初の文にも、送り元の印が付く。1 回だけ送る", async () => {
    const at = await setup();
    const made = await at.call(AI, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", first_message: "README を直してください" });
    const session_id = String(made.item["session_id"]) as Id<"ses">;
    // 始めた人は、証明の持ち主である（#3288）
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${session_id}` })).toMatchObject({ started_by: OWNER });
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

describe("元のミッション", () => {
  // 範囲に「自分の手元のマシン」を選び、このプロジェクトの一覧を読める委任
  const DELEGATED = { ...delegation(OWNER), scope: { projectIds: [PRJ], operations: "manage", localMachines: true } } as Principal;
  const create = async (at: At, who: Principal, over: object = {}) => String((await at.call(who, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...over })).item["session_id"]);
  const listed = async (at: At, who: Principal, session_id: string) => (await at.read(who, "session_containers.list", {})).items.find((row) => row["session_id"] === session_id);

  it("ミッションの証明で始めたセッションの一覧で、本人にだけ、証明が指すセッションの ID を返す", async () => {
    const at = await setup();
    const made = await create(at, AI);
    expect(await listed(at, ME, made)).toMatchObject({ mission_session_id: SES });
  });

  it("委任とミッションのセッションの AI には、元のミッションが無いときと同じ応答を返し、同じチームのほかの人にはセッションも返さない", async () => {
    const at = await setup();
    const [made, plain] = [await create(at, AI, { name: "sample" }), await create(at, ME, { name: "sample" })];
    for (const who of [DELEGATED, AI]) {
      const [row, without] = [await listed(at, who, made), await listed(at, who, plain)];
      expect(row).toBeDefined();
      expect(row).toEqual({ ...without, session_id: made, short_id: row!["short_id"] });
      expect(JSON.stringify(row)).not.toContain(SES);
    }
    expect(JSON.stringify(await at.read(human(MEMBER), "session_containers.list", {}))).not.toMatch(new RegExp(`${made}|${SES}|mission_session_id`));
  });

  it("本人が始めたセッションには、元のミッションが無い", async () => {
    const at = await setup();
    expect(await listed(at, ME, await create(at, ME))).not.toHaveProperty("mission_session_id");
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
