import type { ApprovalRequest, HeartbeatContainers, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type MachineRow, type SessionContainerRow, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { describe, expect, it } from "vitest";
import { removeImages } from "../../src/modules/local/input-images.ts";
import { containersHeartbeat, sessionInstructions, sessionNumberLists, sessionReportsCreate, sessionSecretsWanted, sessionsResume } from "../../src/modules/local/containers.ts";
import { hasInputs, inputResultsCreate, inputsList } from "../../src/modules/local/inputs.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { fakeImageStore } from "./image-store-fake.ts";
import { bodyOf, fakeConnections, heartbeatBody, INCARNATION, MCH as ENDPOINT_MCH, newEnv, OWNER as ENDPOINT_OWNER, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, mission, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// セッションの一時停止（#1847。docs/nd-factory/session-pause.md）の、API の側

const ME = human(OWNER);
const TARGET = { machine_id: MCH, session_id: SES };
const TALK = { machine_id: MCH, container_id: SES, session_id: "organizer-1" };
const AT = "2026-12-01T00:00:00.000Z";
const QUESTION = `${"0123456789abcdef".repeat(2)}-1767000000000`;
const DAY_MS = 86_400_000;
const flagRow = (on: boolean) => writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_pause", on, updated_at: AT });

function setup({ isOn = true, features = ["pause", "editor", "continue_run", "terminal"], session = {} }: { isOn?: boolean; features?: string[]; session?: Partial<SessionContainerRow> } = {}) {
  const images = fakeImageStore(() => w.now.ms);
  const w = world({ images: images.store, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }), editors: { store: fakeEditorStore(), relay: fakeConnections(), relayUrl: "wss://relay.example.com/acme-test-ws" } });
  const setFlag = (on: boolean) => w.table.seed("saas", flagRow(on));
  if (isOn) setFlag(true);
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: features });
  w.session(session);
  w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, ...TALK, name: "acme-organizer", role: "organizer", started_at: AT, files: {}, next_seq: 0, state: { kind: "working", at: AT }, open_questions: [QUESTION], expire_at: Math.floor(w.now.ms / 1000) + 60 * 86_400 }));
  const operate = (kind: string, item: object = {}, who: Parameters<typeof w.call>[0] = ME) => w.call(who, `session_containers.${kind}`, { ...TARGET, ...item }, false);
  const row = () => w.table.rows("local").find((r) => r["sk"] === `CONTAINER#${SES}` && r["pk"] === `MACHINE#${MCH}`) as unknown as SessionContainerRow;
  const listed = async (who: Parameters<typeof w.read>[0] = ME) => (await w.read(who, "session_containers.list", {})).items[0];
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const instructions = async (withPauses = true) => (await sessionInstructions(w.db, machineRow(), { withPauses, withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, nowMs: w.now.ms })).instructions;
  const report = (over: object) => sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: row().generation, ...over } as SessionReport], w.now.ms);
  const beat = (state?: NonNullable<HeartbeatContainers["sessions"]>[number]["state"]) => containersHeartbeat(w.db, { machineId: MCH, userId: OWNER }, state === undefined ? [] : [{ session_id: SES, state }], w.now.ms);
  const say = (text: string) => w.call(ME, "local_inputs.create", { ...TALK, question_id: null, answers: [text] });
  const interrupt = () => w.call(ME, "local_inputs.interrupt", TALK);
  // nd ランタイムへ渡る入力
  const given = async () => (await inputsList(w.db, MCH, { messages: true, interrupts: true, origins: true }, w.now.ms))?.inputs ?? [];
  const pause = async () => {
    expect(await operate("pause")).toMatchObject({ ok: true, item: { state: "pausing" } });
    expect(await report({ kind: "paused" })).toEqual(["recorded"]);
  };
  const unpause = async () => {
    expect(await operate("unpause")).toMatchObject({ ok: true, item: { state: "unpausing" } });
    expect(await report({ kind: "running" })).toEqual(["recorded"]);
  };
  return { ...w, images, setFlag, operate, row, listed, machineRow, instructions, report, beat, say, interrupt, given, pause, unpause };
}

describe("一時停止と再開の操作", () => {
  it("動いているセッションに pause を、一時停止中のセッションに unpause を指示し、知らせで paused・running になる", async () => {
    const at = setup();
    expect(await at.operate("pause")).toEqual(expect.objectContaining({ ok: true, item: { session_id: SES, state: "pausing" } }));
    expect(await at.instructions()).toMatchObject([{ session_id: SES, generation: 2, kind: "pause" }]);
    const pausedAt = new Date(at.now.ms).toISOString();
    expect(await at.listed()).toMatchObject({ state: "pausing", paused_at: pausedAt });

    at.now.ms += 2_000;
    expect(await at.report({ kind: "paused" })).toEqual(["recorded"]);
    expect(await at.listed()).toMatchObject({ state: "paused", step: null, problem: null, paused_at: pausedAt });
    expect(await at.instructions()).toEqual([]);

    expect(await at.operate("unpause")).toMatchObject({ ok: true, item: { state: "unpausing" } });
    expect(await at.instructions()).toMatchObject([{ generation: 3, kind: "unpause" }]);
    expect(await at.report({ kind: "running" })).toEqual(["recorded"]);
    expect(await at.listed()).toMatchObject({ state: "running", problem: null });
    expect(await at.listed()).not.toHaveProperty("paused_at");
  });

  it("同じ指示の 2 回目は何も書かず、受けない状態と指示の途中は state_mismatch で断る", async () => {
    const at = setup();
    await at.operate("pause");
    expect(await at.operate("pause")).toMatchObject({ ok: true, item: { state: "pausing" } });
    expect(at.row().generation).toBe(2);
    expect(await at.operate("unpause")).toEqual(refusal(409, "state_mismatch"));
    await at.report({ kind: "paused" });
    expect(await at.operate("pause")).toMatchObject({ ok: true, item: { state: "paused" } });
    expect(at.row().generation).toBe(2);
    for (const state of ["preparing", "resuming", "stopping", "stopped", "failed", "deleting"] as const) {
      const other = setup({ session: { state } });
      expect(await other.operate("pause")).toEqual(refusal(409, "state_mismatch"));
      expect(await other.operate("unpause")).toEqual(refusal(409, "state_mismatch"));
    }
    // 続きの実行を始める指示の途中に凍らせると、その知らせを受けられなくなる
    expect(await setup({ session: { instruction: "run" } }).operate("pause")).toEqual(refusal(409, "state_mismatch"));
  });

  it("持ち主本人のログインのほか（委任・ほかの人・ミッションの証明）は断る", async () => {
    const at = setup();
    for (const who of [delegation(OWNER), mission(OWNER)]) expect(await at.operate("pause", {}, who)).toMatchObject({ status: 403 });
    expect(await at.operate("pause", {}, human(`usr_${uuid(99)}` as typeof OWNER))).toMatchObject({ ok: false, status: 404 });
    expect(at.row().state).toBe("running");
  });

  it("トグルの既定は Off で、Off の間は feature_disabled、pause を知らせない nd ランタイムには runtime_outdated で断り、どちらにも指示を渡さない", async () => {
    const off = setup({ isOn: false });
    expect(await off.operate("pause")).toEqual(refusal(404, "feature_disabled"));
    expect(await off.operate("unpause")).toEqual(refusal(404, "feature_disabled"));
    const old = setup({ features: ["editor"] });
    expect(await old.operate("pause")).toEqual(refusal(409, "runtime_outdated"));
    for (const at of [off, old]) expect(at.row()).toMatchObject({ state: "running", generation: 1, instruction: null });
    // 指示を残した後に、扱えない版へ戻ったかトグルを Off にした
    const later = setup();
    await later.operate("pause");
    expect(await later.instructions(false)).toEqual([]);
    expect(await later.instructions(true)).toHaveLength(1);
  });

  it("一覧の pausable は、トグルが On・nd ランタイムが扱える・動いていて指示の途中でない・本人が読む、のすべてがそろうときだけ付く", async () => {
    expect(await setup().listed()).toMatchObject({ pausable: true });
    const agent = delegation(OWNER) as Extract<ReturnType<typeof delegation>, { kind: "delegation" }>;
    const shared = await setup().listed({ ...agent, scope: { ...agent.scope, localMachines: true } });
    expect(shared).toMatchObject({ state: "running" });
    expect(shared).not.toHaveProperty("pausable");
    for (const options of [{ isOn: false }, { features: ["editor"] }, { session: { state: "stopped" } }, { session: { state: "paused" } }, { session: { instruction: "run" } }] as const) expect(await setup(options as Parameters<typeof setup>[0]).listed()).not.toHaveProperty("pausable");
  });

  it("一覧の pause_outdated は、一時停止できない理由が nd ランタイムの版だけのときに付く（#3656）", async () => {
    const old = { features: ["editor"] };
    expect(await setup(old).listed()).toMatchObject({ pause_outdated: true });
    for (const options of [{}, { ...old, isOn: false }, { ...old, session: { state: "stopped" } }, { ...old, session: { instruction: "run" } }] as const) expect(await setup(options as Parameters<typeof setup>[0]).listed()).not.toHaveProperty("pause_outdated");
  });

  it("失敗したら前の形へ戻り、理由を残す。次の指示で消える", async () => {
    const at = setup();
    await at.operate("pause");
    await at.report({ kind: "failed", step: "container", problem: { code: "pause_failed", text: "cannot pause" } });
    expect(await at.listed()).toMatchObject({ state: "running", step: null, problem: { code: "pause_failed", text: "cannot pause" }, pausable: true });
    await at.pause();
    expect(await at.listed()).toMatchObject({ state: "paused", problem: null });
    await at.operate("unpause");
    await at.report({ kind: "failed", step: "container", problem: { code: "storage_reserving", text: "" } });
    expect(await at.listed()).toMatchObject({ state: "paused", problem: { code: "storage_reserving", text: "" } });
    await at.unpause();
  });

  it("待機モードの印・渡した組・延長の待ちと答えは、一時停止と再開をまたいで残る", async () => {
    const wait = { wait_id: "ab".repeat(32), until: "2027-01-01T00:00:00.000Z" };
    const kept = { standby_at: AT, live_secrets: true, secrets_placed: { revision: 0, secret_ids: [] }, project_image: { code: "timed_out", text: "" }, context_extension: { ...wait, answered: { answer_id: uuid(5), answer: "extend" }, result: null } } as unknown as Partial<SessionContainerRow>;
    const at = setup({ session: kept });
    await at.pause();
    expect(at.row()).toMatchObject(kept);
    await at.unpause();
    expect(at.row()).toMatchObject(kept);
  });
});

describe("ハートビートの実際の状態との照らし", () => {
  it("凍ったコンテナは一時停止中のまま保ち、行が動いていれば一時停止中に、戻っていれば動いている状態に合わせる", async () => {
    const at = setup({ session: { name: "ログインの改善", short_id: 1 } });
    await at.pause();
    const before = at.row();
    at.now.ms += 60_000;
    await at.beat("paused");
    expect(at.row()).toEqual(before);
    await at.beat("running");
    expect(at.row()).toMatchObject({ state: "running", unpaused_at: new Date(at.now.ms).toISOString() });
    await at.beat("paused");
    expect(at.row()).toMatchObject({ state: "paused", paused_at: new Date(at.now.ms).toISOString() });
  });

  it("一時停止の指示の途中は、ハートビートの状態で書き換えない", async () => {
    const at = setup();
    await at.operate("pause");
    await at.beat("paused");
    expect(at.row()).toMatchObject({ state: "pausing", instruction: "pause" });
  });

  it("一時停止中に PC が再起動してコンテナが止まったら停止中になり、自動では再開せず、「再開」で始められる", async () => {
    const at = setup();
    await at.pause();
    await at.beat("stopped");
    expect(await at.listed()).toMatchObject({ state: "stopped", problem: null });
    expect(await sessionsResume({}, { db: at.db, clock: at.clock }, { machineId: MCH, userId: OWNER }, [SES])).toEqual({ settled: [SES], started: false });
    expect(at.row().state).toBe("stopped");
    expect(await at.operate("resume")).toMatchObject({ ok: true, item: { state: "resuming" } });
  });

  it("コンテナが消えていたら失敗にし、止める前に凍った所から戻せなかった失敗は、理由を残して一時停止中に戻す", async () => {
    const gone = setup();
    await gone.pause();
    await gone.beat();
    expect(gone.row()).toMatchObject({ state: "failed", problem: { code: "container_missing" } });
    const at = setup();
    await at.pause();
    await at.operate("stop", { force: true });
    await at.report({ kind: "failed", step: "stop", problem: { code: "storage_reserving", text: "" } });
    await at.beat("paused");
    expect(at.row()).toMatchObject({ state: "paused", problem: { code: "storage_reserving" } });
  });
});

describe("一時停止中のほかの操作", () => {
  it.each([
    ["stop", {}, "stop", "stopping"],
    ["stop", { force: true }, "stop", "stopping"],
    ["delete", {}, "delete", "deleting"],
    ["restart", {}, "stop", "stopping"],
  ] as const)("%s（%o）を受け、指示を渡す", async (operation, item, kind, state) => {
    const at = setup();
    await at.pause();
    expect(await at.operate(operation, item)).toMatchObject({ ok: true, item: { state } });
    expect(await at.instructions(false)).toMatchObject([{ kind }]);
  });

  it("一時停止の途中と再開の途中でも、停止できる", async () => {
    for (const state of ["pausing", "unpausing"] as const) expect(await setup({ session: { state } }).operate("stop")).toMatchObject({ ok: true, item: { state: "stopping" } });
  });

  it("再起動は、止まった知らせを受けたら再開を指示する", async () => {
    const at = setup();
    await at.pause();
    await at.operate("restart");
    await sessionReportsCreate(at.db, MCH, [{ session_id: SES, generation: at.row().generation, kind: "stopped" } as SessionReport], at.now.ms, undefined, { userId: OWNER, clock: at.clock, audit: () => { throw new Error("使わない"); } });
    expect(at.row()).toMatchObject({ state: "resuming", instruction: "start" });
  });

  it("続きの実行とエディターは session_paused で断り、ターミナルは動いていないとして断る", async () => {
    const at = setup();
    at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "terminal_panel", on: true, updated_at: AT }));
    await at.pause();
    expect(await at.call(ME, "session_runs.continue", { ...TARGET, issue: 12, updated_at: AT }, false)).toEqual(refusal(409, "session_paused"));
    expect(await at.call(ME, "session_editors.open", TARGET, false)).toEqual(refusal(409, "session_paused"));
    expect(await at.call(ME, "session_terminals.open", TARGET, false)).toEqual(refusal(409, "session_not_running"));
  });
});

describe("一時停止の間に待たせるもの", () => {
  it("送った文と問いへの答えを受け取り、一時停止の途中から再開まで渡さず、再開したら渡す。1 日を超えても消えない", async () => {
    const at = setup();
    // 一時停止の前に送って、まだ渡っていない文
    expect(await at.say("前の文")).toMatchObject({ ok: true });
    await at.operate("pause");
    expect(await at.given()).toEqual([]);
    await at.report({ kind: "paused" });
    expect(await at.call(ME, "local_inputs.create", { ...TALK, question_id: QUESTION, answers: ["はい"] })).toMatchObject({ ok: true });
    at.now.ms += 5 * DAY_MS;
    expect(await at.given()).toEqual([]);
    expect(await hasInputs(at.db, MCH, at.now.ms)).toBe(false);
    // フロントには、渡す前のまま見える
    expect((await at.read(ME, "local_inputs.list", TALK)).items).toMatchObject([{ answers: ["前の文"], state: "pending" }, { answers: ["はい"], state: "pending" }]);
    at.machine(MCH, OWNER, { containers: "ready", runtime_features: ["pause"], last_heartbeat_at: new Date(at.now.ms).toISOString() });
    await at.operate("unpause");
    expect(await at.given()).toEqual([]);
    await at.report({ kind: "running" });
    expect((await at.given()).map(({ answers }) => answers)).toEqual([["前の文"], ["はい"]]);
    expect(await hasInputs(at.db, MCH, at.now.ms)).toBe(true);
  });

  it("応答の停止は、一時停止していた間を渡す長さに数えず、再開したら渡す。動いていた長さが過ぎたら渡さない", async () => {
    const at = setup();
    expect(await at.interrupt()).toMatchObject({ ok: true });
    at.now.ms += 30_000;
    await at.pause();
    expect(await at.interrupt()).toMatchObject({ ok: true });
    at.now.ms += 3_600_000;
    expect((await at.read(ME, "local_inputs.list", TALK)).items.map(({ state }) => state)).toEqual(["pending", "pending"]);
    await at.unpause();
    expect(await at.given()).toHaveLength(2);
    // 1 つめは一時停止の前に 30 秒動いているので、再開から 61 秒で過ぎる
    at.now.ms += 61_000;
    expect(await at.given()).toHaveLength(1);
    at.now.ms += 30_000;
    expect(await at.given()).toEqual([]);
  });

  it("承認の回答を受け取り、一時停止の間は渡さず知らせもせず、再開したら渡す", async () => {
    const at = setup();
    const digest = "a".repeat(64);
    const waiting = [{ container_id: SES, repository: "acme/web", digests: [digest] }];
    const request: ApprovalRequest = { container_id: SES, repository: "acme/web", issue: 12, pr: null, step: "approve_requirement", what: "絞り込みを作ってよいか", digest, material: { summary: "要求", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] } };
    expect(await at.requestApproval(request)).toBe("recorded");
    const [approval] = (await at.read(ME, "approvals.list", { state: "waiting" })).items;
    await at.pause();
    const version = at.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(approval?.["approval_id"])}`)?.["version"];
    expect(await at.call(ME, "approvals.answer", { approval_id: approval?.["approval_id"], version, material_digest: digest, answer: "approved" })).toMatchObject({ ok: true });
    // 一時停止中は、待っている承認をコンテナから読めない
    expect(await at.waits([], [SES])).toEqual({});
    expect(await at.answers()).toEqual([]);
    await at.unpause();
    expect(await at.waits(waiting)).toEqual({ has_approval_answers: true });
    expect(await at.answers()).toMatchObject([{ kind: "approval", container_id: SES, word: "approved" }]);
  });

  // 停止中の回答（#3677）。止めている途中と再開の途中も、コンテナで打てないので渡さない
  const DIGEST = "a".repeat(64);
  const WAITING = [{ container_id: SES, repository: "acme/web", digests: [DIGEST] }];
  /** 承認の依頼を 1 件作り、答える口と行を返す */
  async function asked() {
    const at = setup();
    const material: ApprovalRequest["material"] = { summary: "要求", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };
    expect(await at.requestApproval({ container_id: SES, repository: "acme/web", issue: 12, pr: null, step: "approve_requirement", what: "絞り込みを作ってよいか", digest: DIGEST, material })).toBe("recorded");
    const id = String((await at.read(ME, "approvals.list", { state: "waiting" })).items[0]?.["approval_id"]);
    const approval = () => at.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${id}`)!;
    const answer = () => at.call(ME, "approvals.answer", { approval_id: id, version: approval()["version"], material_digest: DIGEST, answer: "approved" });
    const resume = async () => {
      expect(await at.operate("resume")).toMatchObject({ ok: true, item: { state: "resuming" } });
      expect([await at.waits([], [SES]), await at.answers()]).toEqual([{}, []]);
      expect(await at.report({ kind: "running" })).toEqual(["recorded"]);
    };
    return { ...at, approval, answer, resume };
  }

  it("停止中も承認に答えられ、再開するまで渡さず、再開した後に 1 回だけ渡す", async () => {
    const at = await asked();
    await at.operate("stop");
    await at.beat("stopped");
    expect(await at.waits([], [SES])).toEqual({});
    expect(await at.answer()).toMatchObject({ ok: true });
    expect([await at.waits([], [SES]), await at.answers()]).toEqual([{}, []]);
    await at.resume();
    expect(await at.waits(WAITING)).toEqual({ has_approval_answers: true });
    expect(await at.answers()).toMatchObject([{ kind: "approval", container_id: SES, word: "approved" }]);
    // 実行が受け取って待たなくなったら、もう渡さない
    expect(await at.waits([{ ...WAITING[0]!, digests: [] }])).toEqual({});
    expect([await at.answers(), at.approval()["delivery"]]).toEqual([[], "delivered"]);
  });

  it("渡している間にセッションが止まって打てなかった答えは、待ちへ戻さず、再開した後に同じ答えを渡す", async () => {
    const at = await asked();
    expect(await at.answer()).toMatchObject({ ok: true });
    const [given] = await at.answers();
    await at.operate("stop");
    await at.beat("stopped");
    expect(await at.answerFailed({ answer_id: given!.answer_id, container_id: SES, repository: "acme/web", issue: 12, digest: DIGEST, state: "failed", reason: "launch_failed", text: null })).toBe("recorded");
    expect(at.approval()).toMatchObject({ state: "answered", delivery: "pending" });
    await at.resume();
    expect(await at.answers()).toMatchObject([{ answer_id: given!.answer_id, word: "approved" }]);
  });

  it("シークレットを受け取って行に残し、一時停止の間は届けず、再開したら届ける", async () => {
    const at = setup({ session: { live_secrets: true } });
    const made = await at.call(ME, "secrets.create", { holder: "user", project_ids: [PRJ], name: "ACME_TOKEN", kind: "env", delivery: "ask", description: "見本の用途", value: "sample-value-1234" });
    const secretId = made.item["secret_id"];
    await at.pause();
    expect(await at.call(ME, "session_secrets.give", { ...TARGET, secret_ids: [secretId] }, false)).toMatchObject({ ok: true, item: { state: "paused" } });
    expect(at.row().secret_ids).toEqual([secretId]);
    expect(await sessionSecretsWanted(at.db, { row: at.machineRow() }, at.now.ms)).toEqual([]);
    await at.unpause();
    expect(await sessionSecretsWanted(at.db, { row: at.machineRow() }, at.now.ms)).toEqual([{ session_id: SES, generation: at.row().generation, revision: 1 }]);
  });
});

describe("一時停止の間に待たせる文の画像", () => {
  const PNG = { type: "image/png", bytes: 1_234, sha256: "a".repeat(64) };
  const HELD = /^held\//;

  function withImages() {
    const at = setup({ features: ["pause", "images"] });
    /** 画像を置いて、置き場のキーと ID を返す */
    const upload = async () => {
      const made = await at.call(ME, "local_input_images.create", { ...TALK, images: [PNG] });
      const imageId = (made.item["images"] as { image_id: string }[])[0]!.image_id;
      at.images.put(`${MCH}/${imageId}`, PNG);
      return imageId;
    };
    const sayWith = async (text: string) => {
      const image = await upload();
      const made = await at.call(ME, "local_inputs.create", { ...TALK, question_id: null, answers: [text], images: [image] });
      expect(made).toMatchObject({ ok: true });
      return { image, inputId: String(made.item["input_id"]) };
    };
    const pass = (days: number) => {
      at.now.ms += days * DAY_MS;
      at.images.expire();
      at.machine(MCH, OWNER, { containers: "ready", runtime_features: ["pause", "images"], last_heartbeat_at: new Date(at.now.ms).toISOString() });
    };
    /** nd ランタイムへ渡る会話の文と、取り出し先から取れる画像の数 */
    const received = async () => {
      const { inputs } = (await inputsList(at.db, MCH, { messages: true, origins: true }, at.now.ms, at.images.store))!;
      return inputs.map(({ input_id, answers, images = [] }) => ({ input_id, answers, images: images.filter(({ url }) => at.images.objects.has(new URL(url).pathname.replace("/images/", ""))).length }));
    };
    /** 渡し始めて、渡した結果まで記す */
    const settle = async (inputId: string) => {
      for (const state of ["claimed", "delivered"] as const) {
        const recorded = (await inputResultsCreate(at.db, MCH, { results: [{ input_id: inputId, state }] }, at.now.ms))!;
        expect(recorded.results).toEqual(["recorded"]);
        await at.db.transactWrite(recorded.writes);
        await removeImages(at.images.store, recorded.ended);
      }
    };
    return { ...at, upload, sayWith, pass, received, settle, keys: () => [...at.images.objects.keys()] };
  }

  it("指示したときに残っていた文も、一時停止の間に送った文も、29 日の後の再開で画像ごと渡り、渡した後に画像が残らない", async () => {
    const at = withImages();
    const before = await at.sayWith("前の文");
    await at.pause();
    const during = await at.sayWith("間の文");
    at.pass(29);
    await at.unpause();
    expect(await at.received()).toEqual([{ input_id: before.inputId, answers: ["前の文"], images: 1 }]);
    await at.settle(before.inputId);
    expect(await at.received()).toEqual([{ input_id: during.inputId, answers: ["間の文"], images: 1 }]);
    await at.settle(during.inputId);
    expect(at.keys()).toEqual([]);
  });

  it("再開した後にもう一度一時停止すると、画像を残す日数も数え直す", async () => {
    const at = withImages();
    const { inputId } = await at.sayWith("前の文");
    await at.pause();
    at.pass(20);
    await at.unpause();
    await at.pause();
    at.pass(20);
    await at.unpause();
    expect(await at.received()).toEqual([{ input_id: inputId, answers: ["前の文"], images: 1 }]);
  });

  it("取り下げると、一時停止の間の写しも消える", async () => {
    const at = withImages();
    const { inputId } = await at.sayWith("前の文");
    await at.pause();
    expect(at.keys().some((key) => HELD.test(key))).toBe(true);
    expect(await at.call(ME, "local_inputs.withdraw", { machine_id: MCH, input_id: inputId }, false)).toMatchObject({ ok: true });
    expect(at.keys()).toEqual([]);
  });

  it("文を作らずに残った画像と、一時停止していない間の文の画像は写さず、1 日で消える", async () => {
    const at = withImages();
    await at.sayWith("動いている間の文");
    expect(at.keys().filter((key) => HELD.test(key))).toEqual([]);
    const other = withImages();
    await other.upload();
    await other.pause();
    await other.upload();
    other.pass(1.01);
    expect(other.keys()).toEqual([]);
  });

  it("写している間に渡し終えた文の写しは残さない", async () => {
    const at = withImages();
    const { inputId } = await at.sayWith("前の文");
    const { copy } = at.images.store;
    let isFirst = true;
    at.images.store.copy = async (...args) => {
      if (isFirst) {
        isFirst = false;
        await at.settle(inputId);
        at.images.put(args[0], PNG);
      }
      await copy(...args);
    };
    expect(await at.operate("pause")).toMatchObject({ ok: true });
    expect(at.keys()).toEqual([]);
  });

  it("画像を写せなければ、一時停止も文も受けない", async () => {
    const at = withImages();
    await at.sayWith("前の文");
    const { copy } = at.images.store;
    at.images.store.copy = () => Promise.reject(new Error("写せない"));
    await at.operate("pause").catch(() => null);
    expect(at.row().state).toBe("running");
    at.images.store.copy = copy;
    await at.pause();
    const image = await at.upload();
    at.images.store.copy = () => Promise.reject(new Error("写せない"));
    await at.call(ME, "local_inputs.create", { ...TALK, question_id: null, answers: ["間の文"], images: [image] }).catch(() => null);
    expect((await at.read(ME, "local_inputs.list", TALK)).items).toHaveLength(1);
  });
});

describe("nd ランタイムとの受け渡し", () => {
  it("一時停止の状態を読めない nd ランタイムへの短いセッション ID の一覧では、動いているとする", async () => {
    const at = setup({ session: { state: "paused", short_id: 1 } });
    at.machine(MCH2, OWNER, { containers: "ready", runtime_features: ["editor"] });
    const other = `ses_${uuid(77)}`;
    at.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH2, session_id: other, project_id: PRJ, team_id: TEAM, repository: "acme/Web", branch: null, short_id: 2, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT }));
    const seen = async () => (await sessionNumberLists(at.db, { machineId: MCH2, userId: OWNER }))[0]?.numbers.sessions.map(({ state }) => state);
    expect(await seen()).toEqual(["running"]);
    at.machine(MCH2, OWNER, { containers: "ready", runtime_features: ["pause"] });
    expect(await seen()).toEqual(["paused"]);
  });

  it("指示の受け取りの経路は、pause を知らせた nd ランタイムに、トグルが On のときだけ渡す", async () => {
    const asked = async (features: string, isOn: boolean) => {
      const e = await newEnv();
      if (isOn) e.table.seed("saas", flagRow(true));
      const listing = await send(e, { body: heartbeatBody({}, e.key), features });
      e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: ENDPOINT_MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "pausing", step: null, problem: null, unsaved: null, generation: 2, instruction: "pause", confirmed: null, created_at: AT, updated_at: AT }));
      const response = await send(e, { path: "/v1/machine/session_instructions/list", body: { teams: true }, token: String(bodyOf(listing)["token"]), nonce: serverNonceOf(listing), features });
      expect(response.statusCode).toBe(200);
      return (bodyOf(response)["instructions"] as { kind: string }[]).map(({ kind }) => kind);
    };
    expect(ENDPOINT_OWNER).toMatch(/^usr_/);
    expect(await asked("pause", true)).toEqual(["pause"]);
    expect(await asked("pause", false)).toEqual([]);
    expect(await asked("editor", true)).toEqual([]);
  });
});
