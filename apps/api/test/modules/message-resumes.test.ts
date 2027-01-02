import type { InputResult, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { containersHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { hasInputs, inputResultsCreate, inputsList } from "../../src/modules/local/inputs.ts";
import { askConversationWrites } from "../../src/modules/local/queue-asks.ts";
import { wantedResumes } from "../../src/modules/local/session-containers/message-resumes.ts";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { fakeImageStore } from "./image-store-fake.ts";
import { bodyOf, heartbeatBody, newEnv, NOW, send, serverNonceOf } from "./machine-harness.ts";
import { human, INC, MCH, mission, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// 人が会話へ送った文での再開と、文を待たせている理由・渡せなかった理由（#3599。issues/3599/design.md）

const ME = human(OWNER);
const TALK = { machine_id: MCH, container_id: SES, session_id: "organizer-1" };
const OWNED = { machineId: MCH, userId: OWNER };
const DAY_MS = 86_400_000;
const QUESTION = `${"0123456789abcdef".repeat(2)}-1767000000000`;
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const GONE = `sec_${uuid(0x77)}`;

type Session = Partial<SessionContainerRow>;

function setup(session: Session = {}, startMs?: number) {
  const w = world({ images: fakeImageStore(() => w.now.ms).store, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  if (startMs !== undefined) w.now.ms = startMs;
  const machine = (over: Partial<MachineRow> = {}) => w.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: w.clock.iso(), ...over });
  machine();
  w.session(session);
  w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, ...TALK, name: "acme-organizer", role: "organizer", started_at: LONG_AGO, files: {}, next_seq: 0, expire_at: Math.floor(w.now.ms / 1000) + 90 * 86_400 }));
  const key = { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` };
  const row = () => w.table.row("local", key) as unknown as SessionContainerRow;
  const say = async (text = "続けて", who: Parameters<typeof w.call>[0] = ME): Promise<string> => {
    const sent = await w.call(who, "local_inputs.create", { ...TALK, question_id: null, answers: [text] });
    expect(sent).toMatchObject({ ok: true });
    return sent.item["input_id"] as string;
  };
  /** 開いている問いに答える */
  const answer = async (): Promise<string> => {
    const session = w.table.rows("local").find((stored) => stored["name"] === "acme-organizer")!;
    w.table.seed("local", { ...session, open_questions: [QUESTION] } as never);
    const sent = await w.call(ME, "local_inputs.create", { ...TALK, question_id: QUESTION, answers: ["はい"] });
    expect(sent).toMatchObject({ ok: true });
    return sent.item["input_id"] as string;
  };
  /** 仕組みが組んだ文 */
  const tell = (text: string) => writeAtomically(w.db, askConversationWrites({ machineId: MCH, conversation: TALK as never, text, clock: w.clock }));
  const withdraw = (input_id: string) => w.call(ME, "local_inputs.withdraw", { machine_id: MCH, input_id }, false);
  const operate = (kind: "stop" | "resume") => w.call(ME, `session_containers.${kind}`, { machine_id: MCH, session_id: SES }, false);
  const inputs = async () => (await w.read(ME, "local_inputs.list", TALK)).items;
  const given = async () => (await inputsList(w.db, MCH, { messages: true, origins: true }, w.now.ms))?.inputs ?? [];
  const wanted = (isActual = true) => wantedResumes({}, { db: w.db, clock: w.clock }, OWNED, isActual);
  const report = async (over: object) => {
    await sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: row().generation, ...over } as SessionReport], w.now.ms);
    return await wanted(false);
  };
  const beat = (state: "running" | "stopped" | "paused") => containersHeartbeat(w.db, OWNED, [{ session_id: SES, state }], w.now.ms, undefined, undefined, () => wanted());
  const result = async (over: Omit<InputResult, "input_id"> & { input_id: string }) => {
    const recorded = await inputResultsCreate(w.db, MCH, { results: [over] }, w.now.ms);
    if (recorded !== null && recorded.writes.length > 0) expect(await writeAtomically(w.db, recorded.writes)).toMatchObject({ ok: true });
    if (recorded?.hasStopped === true) await wanted(false);
    return recorded?.results[0];
  };
  /** Claude Code だけが終わったと知らせる */
  const ended = (input_id: string) => result({ input_id, state: "pending", held: { result: "held", reason: "session_stopped", next: "unblock" } } as never);
  return { ...w, machine, row, say, answer, tell, withdraw, operate, inputs, given, wanted, report, beat, result, ended };
}

const held = (reason: string, next = "unblock") => ({ result: "held", reason, next });

describe("止まっているセッションへの、人の文での再開", () => {
  it.each([
    ["停止中", { state: "stopped" }],
    ["失敗して止まっている", { state: "failed", step: "claude", problem: { code: "claude_failed", text: "" } }],
  ] as const)("%sなら、文と再開の指示を一緒に残し、始まれば渡る", async (_name, session) => {
    const at = setup(session as Session);
    const input_id = await at.say();
    expect(at.row()).toMatchObject({ state: "resuming", instruction: "start", generation: 2, problem: null });
    expect(await at.inputs()).toMatchObject([{ input_id, state: "pending", held: held("session_resuming", "wait") }]);
    await at.report({ kind: "running" });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
    expect(await at.given()).toMatchObject([{ input_id, state: "pending" }]);
  });

  it("仕組みが組んだ文と別のセッションから届いた文と、返事の要らない知らせでは再開せず、「再開すると渡します」に当たる理由で待たせる", async () => {
    const at = setup({ state: "stopped", short_id: 1 });
    await at.tell("CI の失敗に対処してください");
    await at.tell("知らせだけで、返事は要りません。CI が通りました");
    await at.say("進めて", mission(OWNER));
    expect(at.row()).toMatchObject({ state: "stopped", instruction: null });
    expect(at.row()).not.toHaveProperty("resume_wanted_at");
    expect((await at.inputs()).map((input) => input["held"])).toEqual([held("session_stopped"), held("session_stopped"), held("session_stopped")]);
    // 送った側の一覧にも出る
    expect((await at.read(ME, "session_messages.list", { machine_id: MCH, session_id: SES })).items).toMatchObject([{ state: "pending", held: held("session_stopped") }]);
  });

  it.each(["pausing", "paused", "unpausing", "resuming", "deleting"] as const)("%s のセッションには、再開の指示も印も残さず、一時停止の理由はフロントに任せる", async (state) => {
    const at = setup({ state });
    await at.say();
    expect(at.row()).toMatchObject({ state, generation: 1 });
    expect(at.row()).not.toHaveProperty("resume_wanted_at");
    if (state !== "resuming") expect((await at.inputs())[0]).not.toHaveProperty("held");
  });

  it("動いているセッションへの文では、何も指示しない", async () => {
    const at = setup();
    await at.say();
    expect(at.row()).toMatchObject({ state: "running", instruction: null, version: 1 });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
  });

  it("別の PC へ移す準備の途中では、移すのを取りやめさせない", async () => {
    const at = setup({ state: "stopped", moving_to: `mch_${uuid(2)}` as never });
    await at.say();
    expect(at.row()).toMatchObject({ state: "stopped", moving_to: `mch_${uuid(2)}`, instruction: null });
  });
});

describe("すぐには再開できないとき", () => {
  it("止める途中に送った文は、止まった知らせを受けてから再開する", async () => {
    const at = setup();
    await at.operate("stop");
    await at.say();
    expect(at.row()).toMatchObject({ state: "stopping", instruction: "stop" });
    expect(await at.inputs()).toMatchObject([{ held: held("session_resuming", "wait") }]);
    expect(await at.report({ kind: "stopped" })).toBe(true);
    expect(at.row()).toMatchObject({ state: "resuming", instruction: "start" });
    expect(at.row()).not.toHaveProperty("resume_wanted_at");
  });

  it("「停止」より前に送って待っている文だけでは再開しない。後の文を取り下げても、前の文では再開しない", async () => {
    const at = setup();
    await at.say("前の文");
    at.now.ms += 1_000;
    await at.operate("stop");
    expect(await at.report({ kind: "stopped" })).toBe(false);
    expect(at.row()).toMatchObject({ state: "stopped" });
    at.machine({ last_heartbeat_at: LONG_AGO });
    at.now.ms += 1_000;
    const later = await at.say("後の文");
    expect(at.row()).toHaveProperty("resume_wanted_at");
    await at.withdraw(later);
    at.machine();
    await at.beat("stopped");
    expect(at.row()).toMatchObject({ state: "stopped", instruction: null });
    expect(at.row()).not.toHaveProperty("resume_wanted_at");
  });

  it("再開を求めた後に「停止」を押すと、印を消して再開しない", async () => {
    const stopping = setup();
    await stopping.operate("stop");
    await stopping.say();
    await stopping.operate("stop");
    expect(await stopping.report({ kind: "stopped" })).toBe(false);
    expect(stopping.row()).toMatchObject({ state: "stopped" });

    const away = setup({ state: "stopped" });
    away.machine({ last_heartbeat_at: LONG_AGO });
    await away.say();
    await away.operate("stop");
    away.machine();
    await away.beat("stopped");
    expect(away.row()).toMatchObject({ state: "stopped", instruction: null });
  });

  it("先の文を取り下げても、後の文が待っていれば再開する", async () => {
    const at = setup({ state: "stopped" });
    at.machine({ last_heartbeat_at: LONG_AGO });
    const first = await at.say("先の文");
    at.now.ms += 1_000;
    await at.say("後の文");
    await at.withdraw(first);
    at.machine();
    expect(await at.beat("stopped")).toBe(true);
    expect(at.row()).toMatchObject({ state: "resuming" });
  });

  it.each([
    ["停止中", "stopped"],
    ["動いているとされていて、戻ると止まっていた", "running"],
  ] as const)("PC がつながっていない間に送った文は、戻ってから再開する（%s）。つながらない間は理由を出さず、フロントに任せる", async (_name, state) => {
    const at = setup({ state });
    at.machine({ last_heartbeat_at: LONG_AGO });
    await at.say();
    expect(at.row()).toMatchObject({ state, instruction: null, resume_wanted_at: at.clock.iso() });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
    at.machine();
    expect(await at.beat("stopped")).toBe(true);
    expect(at.row()).toMatchObject({ state: "resuming", instruction: "start" });
  });

  it.each([
    ["止める途中", {}],
    ["PC がつながっていない間（停止中）", { state: "stopped" }],
    ["PC がつながっていない間（動いているとされている）", { state: "running" }],
  ] as const)("処理の間に時計が進んでも、送った当の文で再開する（%s）", async (name, session) => {
    const at = setup(session);
    if (name === "止める途中") await at.operate("stop");
    else at.machine({ last_heartbeat_at: LONG_AGO });
    // 本番と同じに、読むたびに進む時計
    let ms = at.now.ms;
    Object.defineProperty(at.now, "ms", { get: () => (ms += 5) });
    await at.say();
    expect(at.row().resume_wanted_at).toBe((await at.inputs())[0]?.["created_at"]);
    at.machine();
    expect(name === "止める途中" ? await at.report({ kind: "stopped" }) : await at.beat("stopped")).toBe(true);
    expect(at.row()).toMatchObject({ state: "resuming", instruction: "start" });
  });

  it("PC が戻ったとき動いていれば、印だけを消して文を渡す。一時停止中でも再開しない", async () => {
    for (const state of ["running", "paused"] as const) {
      const at = setup();
      at.machine({ last_heartbeat_at: LONG_AGO });
      await at.say();
      at.machine();
      // コンテナの状態をまだ聞けていない回では、決めない
      expect(await at.wanted(false)).toBe(false);
      expect(at.row()).toHaveProperty("resume_wanted_at");
      await at.beat(state);
      expect(at.row()).toMatchObject({ state, instruction: null });
      expect(at.row()).not.toHaveProperty("resume_wanted_at");
      expect(await at.given()).toHaveLength(state === "running" ? 1 : 0);
    }
  });

  it("休ませている PC でも同じに待ち、戻してから再開する", async () => {
    const at = setup({ state: "stopped" });
    at.machine({ stop_wanted: { order: { kind: "rest", order_id: uuid(7), force: false }, at: LONG_AGO } });
    await at.say();
    expect(at.row()).toMatchObject({ state: "stopped", problem: null });
    expect(await at.beat("stopped")).toBe(false);
    expect(at.row()).toHaveProperty("resume_wanted_at");
    at.machine();
    expect(await at.beat("stopped")).toBe(true);
  });
});

describe("再開で渡すシークレット", () => {
  const add = async (at: ReturnType<typeof setup>, name: string) => (await at.call(ME, "secrets.create", { holder: "team", team_id: TEAM, project_ids: [PRJ], name, kind: "env", delivery: "always", description: "見本の用途", value: "example-value-1" })).item["secret_id"] as string;

  it("前に渡した組をそのまま渡し、止まっている間に足した「いつも渡す」ものは足さない", async () => {
    const at = setup();
    const before = await add(at, "ACME_BEFORE");
    at.session({ state: "stopped", secret_ids: [before as never] });
    await add(at, "ACME_AFTER");
    await at.say();
    expect(at.row()).toMatchObject({ state: "resuming", secret_ids: [before] });
  });

  it("組の 1 つでも渡せなければ再開せず、resume_refused で待たせる。「再開」で選び直すと渡る", async () => {
    const at = setup();
    const left = await add(at, "ACME_LEFT");
    at.session({ state: "stopped", secret_ids: [left, GONE] as never });
    await at.say();
    expect(at.row()).toMatchObject({ state: "stopped", instruction: null, secret_ids: [left, GONE], problem: { code: "resume_refused", text: "state_mismatch" } });
    expect(await at.inputs()).toMatchObject([{ state: "pending", held: held("resume_refused") }]);
    // 断られた後は、ハートビートのたびには試さない
    expect(await at.beat("stopped")).toBe(false);
    expect(await at.operate("resume")).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await at.inputs()).toMatchObject([{ held: held("session_resuming", "wait") }]);
  });

  it("断られていても、人が書いたものではない文は session_stopped で待つ", async () => {
    const at = setup({ state: "stopped", problem: { code: "resume_refused", text: "team_not_enabled" } });
    await at.tell("対処してください");
    expect(await at.inputs()).toMatchObject([{ held: held("session_stopped") }]);
  });

  it("ミッションのセッションは、「再開」を押したときと同じ行になる（止まっている間に本人のアカウントへ足したものも渡る）", async () => {
    const seen: unknown[] = [];
    for (const way of ["message", "button"] as const) {
      const at = setup({ state: "stopped", consultation: { theme_id: `thm_${uuid(1)}`, web: false, mission: true } as never, account_secrets_seen: "0".repeat(64) });
      at.machine({ runtime_features: ["consultation", "consultation_diff"] });
      expect(await at.call(ME, "secrets.create", { holder: "user", project_ids: [PRJ], name: "ACME_MINE", kind: "env", delivery: "always", description: "見本の用途", value: "example-value-1" })).toMatchObject({ ok: true });
      if (way === "message") await at.say();
      else await at.operate("resume");
      expect(at.row()).toMatchObject({ state: "resuming", secret_ids: [] });
      expect(at.row().account_secrets_seen).not.toBe("0".repeat(64));
      // ストレージが空くのを待つことになったとき、文での再開だけが自動で続く（#4254）
      expect(at.row().start_automatic).toBe(way === "message" ? true : undefined);
      const { account_secrets_seen: _digest, start_automatic: _automatic, ...same } = at.row();
      seen.push(same);
    }
    expect(seen[0]).toEqual(seen[1]);
  });
});

describe("コンテナは動いているが Claude Code だけが終わったセッション", () => {
  const start = async (session: Session = {}) => {
    const at = setup({ created_at: LONG_AGO, ...session });
    const input_id = await at.say();
    at.now.ms += 5_000;
    return { at, input_id };
  };

  it("終わったと知らされたら、待っている人の文で始め直す。始めた直後にまた終わっても、同じ文では始め直さない", async () => {
    const { at, input_id } = await start();
    expect(await at.ended(input_id)).toBe("recorded");
    expect(at.row()).toMatchObject({ state: "resuming", instruction: "start", generation: 2 });
    await at.report({ kind: "running" });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
    at.now.ms += 5_000;
    await at.ended(input_id);
    expect(at.row()).toMatchObject({ state: "running", instruction: null, generation: 2 });
    expect(await at.inputs()).toMatchObject([{ held: held("session_stopped") }]);
    // 新しい文を送れば、もう一度始める
    at.now.ms += 5_000;
    await at.say("もう一度");
    expect(at.row()).toMatchObject({ state: "resuming", generation: 3 });
  });

  it("人が書いたものではない文だけなら始め直さず、「再開」で始められる", async () => {
    const at = setup({ created_at: LONG_AGO });
    await at.tell("対処してください");
    const [input] = await at.given();
    at.now.ms += 5_000;
    await at.ended(input!.input_id);
    expect(at.row()).toMatchObject({ state: "running", instruction: null });
    expect(await at.inputs()).toMatchObject([{ held: held("session_stopped") }]);
    expect(await at.operate("resume")).toMatchObject({ ok: true, item: { state: "resuming" } });
  });

  it("照らしで断られたら、resume_refused で待たせる", async () => {
    const { at, input_id } = await start({ secret_ids: [GONE] as never });
    await at.ended(input_id);
    expect(at.row()).toMatchObject({ state: "running", instruction: null, problem: { code: "resume_refused" } });
    expect(await at.inputs()).toMatchObject([{ held: held("resume_refused") }]);
  });
});

describe("nd ランタイムが知らせる、待たせている理由と渡せなかった理由", () => {
  it("理由を残して一覧で返し、理由の無い知らせで消す。渡し始めた文を戻すときにも付けられる", async () => {
    const at = setup();
    const input_id = await at.say();
    expect(await at.result({ input_id, state: "pending", held: held("terminal_draft") } as never)).toBe("recorded");
    expect(await at.inputs()).toMatchObject([{ state: "pending", held: held("terminal_draft") }]);
    await at.result({ input_id, state: "pending", held: held("terminal_choice") } as never);
    expect(await at.inputs()).toMatchObject([{ held: held("terminal_choice") }]);
    await at.result({ input_id, state: "pending" });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
    await at.result({ input_id, state: "claimed" });
    await at.result({ input_id, state: "pending", held: held("conversation_waking", "wait") } as never);
    expect(await at.inputs()).toMatchObject([{ state: "pending", held: held("conversation_waking", "wait") }]);
    await at.result({ input_id, state: "claimed" });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
  });

  it("問いへの答えにも、待たせている理由と、問いが閉じて渡せなかった理由を返す（#3560）", async () => {
    const at = setup();
    const input_id = await at.answer();
    expect(await at.result({ input_id, state: "pending", held: held("terminal_draft") } as never)).toBe("recorded");
    expect(await at.inputs()).toMatchObject([{ state: "pending", held: held("terminal_draft") }]);
    await at.result({ input_id, state: "claimed" });
    expect((await at.inputs())[0]).not.toHaveProperty("held");
    // 渡し始めた後に書きかけが始まれば、渡す前に戻る
    await at.result({ input_id, state: "pending", held: held("terminal_draft") } as never);
    expect(await at.inputs()).toMatchObject([{ state: "pending", held: held("terminal_draft") }]);
    await at.result({ input_id, state: "failed", failure: "not_delivered", cause: "question_closed" });
    const [failed] = await at.inputs();
    expect(failed).toMatchObject({ state: "failed", failure: "not_delivered", cause: "question_closed" });
    expect(failed).not.toHaveProperty("held");
  });

  it("API が決める理由と、決めていない理由は受けない", async () => {
    const at = setup();
    const input_id = await at.say();
    for (const over of [{ held: held("resume_refused") }, { held: held("acme") }, { held: { ...held("terminal_draft"), text: "書きかけの文" } }, { cause: "wait_expired" }]) {
      expect(await inputResultsCreate(at.db, MCH, { results: [{ input_id, state: "pending", ...over }] }, at.now.ms)).toBeNull();
    }
  });

  it.each(["wake_no_response", "terminal_unreadable", "no_terminal", "conversation_replaced"] as const)("渡せなかった理由 %s を返す", async (cause) => {
    const at = setup();
    const input_id = await at.say();
    await at.result({ input_id, state: "failed", failure: "not_delivered", cause });
    expect(await at.inputs()).toMatchObject([{ state: "failed", failure: "not_delivered", cause }]);
  });

  it("理由を付けない前の版の結果は、今のとおりに受ける", async () => {
    const at = setup();
    const input_id = await at.say();
    await at.result({ input_id, state: "failed", failure: "not_delivered" });
    const [input] = await at.inputs();
    expect(input).toMatchObject({ state: "failed", failure: "not_delivered" });
    expect(input).not.toHaveProperty("cause");
  });
});

describe("渡す期限を過ぎた文", () => {
  it("人の文は「渡せなかった」（wait_expired）として 7 日残り、その後に会話が動いても渡らない", async () => {
    const at = setup({ state: "stopped", problem: null });
    at.machine({ last_heartbeat_at: LONG_AGO });
    const input_id = await at.say();
    at.now.ms += DAY_MS;
    expect(await at.inputs()).toMatchObject([{ input_id, state: "failed", failure: "not_delivered", cause: "wait_expired" }]);
    at.machine();
    await at.beat("stopped");
    expect(at.row()).toMatchObject({ state: "stopped", instruction: null });
    at.session({ state: "running" });
    expect(await at.given()).toEqual([]);
    expect(await hasInputs(at.db, MCH, at.now.ms)).toBe(false);
    expect(await at.result({ input_id, state: "claimed" })).toBe("closed");
    at.now.ms += 7 * DAY_MS;
    expect(await at.inputs()).toEqual([]);
  });

  it.each([
    ["問いへの答え", (at: ReturnType<typeof setup>) => at.answer()],
    ["命令の文", (at: ReturnType<typeof setup>) => at.say("/clear")],
  ])("書きかけの文を待ったまま期限を過ぎた%sも「渡せなかった」として返し、その後は渡さない（#3560）", async (_, send) => {
    const at = setup();
    const input_id = await send(at);
    await at.result({ input_id, state: "pending", held: held("terminal_draft") } as never);
    at.now.ms += DAY_MS - 1_000;
    expect(await at.inputs()).toMatchObject([{ state: "pending" }]);
    at.now.ms += 1_000;
    const [expired] = await at.inputs();
    expect(expired).toMatchObject({ input_id, state: "failed", failure: "not_delivered", cause: "wait_expired" });
    expect(expired).not.toHaveProperty("held");
    expect(await at.given()).toEqual([]);
    expect(await at.result({ input_id, state: "claimed" })).toBe("closed");
  });

  it("渡し終えた答えは、長く残さない（#3560）", async () => {
    const at = setup();
    const input_id = await at.answer();
    await at.result({ input_id, state: "claimed" });
    await at.result({ input_id, state: "delivered" });
    at.now.ms += DAY_MS;
    expect(await at.inputs()).toEqual([]);
  });

  it("期限切れの文は、フロントから消せる", async () => {
    const at = setup();
    const input_id = await at.say();
    at.now.ms += DAY_MS;
    expect(await at.withdraw(input_id)).toMatchObject({ ok: true });
    expect(await at.inputs()).toEqual([]);
  });

  it("渡し終えた文は長く残さず、仕組みが組んだ文は今のとおり 24 時間で消える", async () => {
    const at = setup();
    const input_id = await at.say();
    await at.tell("対処してください");
    await at.result({ input_id, state: "claimed" });
    await at.result({ input_id, state: "delivered" });
    expect(await at.inputs()).toHaveLength(2);
    at.now.ms += DAY_MS;
    expect(await at.inputs()).toEqual([]);
  });

  it("一時停止中のセッションへの文の期限は 30 日で、過ぎると wait_expired になる", async () => {
    const at = setup({ state: "paused" });
    await at.say();
    at.now.ms += 29 * DAY_MS;
    expect(await at.inputs()).toMatchObject([{ state: "pending" }]);
    at.now.ms += DAY_MS;
    expect(await at.inputs()).toMatchObject([{ state: "failed", cause: "wait_expired" }]);
  });
});

describe("nd ランタイムの要求の経路", () => {
  const RESULTS = "/v1/machine/local_input_results/create";
  const REPORTS = "/v1/machine/session_reports/create";

  /** 行を写した、本物の経路。session は、写す前のセッションの行 */
  async function wired(prepare: (at: ReturnType<typeof setup>) => Promise<unknown>, session: Session = {}) {
    const at = setup(session, NOW - 60_000);
    await prepare(at);
    const e = await newEnv();
    for (const table of ["teams", "projects"] as const) for (const row of at.table.rows(table)) e.table.seed(table, row);
    for (const row of at.table.rows("local")) if (String(row["pk"]).startsWith("MACHINE#")) e.table.seed("local", row);
    const row = () => e.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` }) as unknown as SessionContainerRow;
    const first = await send(e, { body: heartbeatBody({ containers: { state: "ready", sessions: [{ session_id: SES, state: session.state === "stopped" ? "stopped" : "running" }] } }, e.key) });
    const post = async (path: string, body: unknown) => await send(e, { path, token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first), body });
    return { at, row, first: bodyOf(first), post };
  }

  it("ハートビートで、再開を求めた印のあるセッションに指示を出し、指示があることを返す", async () => {
    const away = async (at: ReturnType<typeof setup>) => {
      at.machine({ last_heartbeat_at: LONG_AGO });
      await at.say();
    };
    const { row, first } = await wired(away, { state: "stopped" });
    expect(row()).toMatchObject({ state: "resuming", instruction: "start" });
    expect(first).toMatchObject({ has_session_instructions: true });
  });

  it("止まった知らせと、Claude Code が終わった知らせを受けた要求の中で、指示を出す", async () => {
    const stopping = await wired(async (at) => {
      await at.operate("stop");
      await at.say();
    });
    expect((await stopping.post(REPORTS, { reports: [{ session_id: SES, generation: stopping.row().generation, kind: "stopped" }] })).statusCode).toBe(200);
    expect(stopping.row()).toMatchObject({ state: "resuming", instruction: "start" });

    let input_id = "";
    const ended = await wired(async (at) => void (input_id = await at.say()), { created_at: LONG_AGO });
    expect((await ended.post(RESULTS, { results: [{ input_id, state: "pending", held: held("session_stopped") }] })).statusCode).toBe(200);
    expect(ended.row()).toMatchObject({ state: "resuming", instruction: "start" });
  });
});

