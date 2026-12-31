import type { ApprovalRequest, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { describe, expect, it } from "vitest";
import { containersHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { inputResultsCreate } from "../../src/modules/local/inputs.ts";
import { wantedResumes } from "../../src/modules/local/session-containers/message-resumes.ts";
import { human, INC, MCH, OWNER, SES, uuid, world } from "./world.ts";

// 人の回答での、止まっているセッションの再開（#3834）

const ME = human(OWNER);
const AGENT = { ...ME, developer: { kind: "connected" } } as typeof ME;
const TALK = { machine_id: MCH, container_id: SES, session_id: "organizer-1" };
const OWNED = { machineId: MCH, userId: OWNER };
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const DIGEST = "a".repeat(64);
const QUESTION = `${"0123456789abcdef".repeat(2)}-1767000000000`;
const MATERIAL: ApprovalRequest["material"] = { summary: "要求", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };

/** 承認を 1 件待たせたセッション */
async function asked(session: Partial<SessionContainerRow> = {}) {
  const w = world({ encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  const machine = (over: Partial<MachineRow> = {}) => w.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: w.clock.iso(), ...over });
  const talk = (over: object = {}) => w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, ...TALK, name: "acme-organizer", role: "organizer", started_at: LONG_AGO, files: {}, next_seq: 0, open_questions: [QUESTION], expire_at: Math.floor(w.now.ms / 1000) + 90 * 86_400, ...over }));
  machine();
  w.session({ created_at: LONG_AGO });
  talk();
  expect(await w.requestApproval({ container_id: SES, repository: "acme/web", issue: 12, pr: null, step: "approve_requirement", what: "絞り込みを作ってよいか", digest: DIGEST, material: MATERIAL })).toBe("recorded");
  const id = String((await w.read(ME, "approvals.list", { state: "waiting" })).items[0]?.["approval_id"]);
  w.session({ created_at: LONG_AGO, ...session });
  const row = () => w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` }) as unknown as SessionContainerRow;
  const approval = () => w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${id}`)!;
  const answer = async (who = ME) => {
    w.now.ms += 1_000;
    expect(await w.call(who, "approvals.answer", { approval_id: id, version: approval()["version"], material_digest: DIGEST, answer: "approved" })).toMatchObject({ ok: true });
  };
  const operate = async (kind: "stop" | "resume") => {
    w.now.ms += 1_000;
    expect(await w.call(ME, `session_containers.${kind}`, { machine_id: MCH, session_id: SES }, false)).toMatchObject({ ok: true });
  };
  const wanted = (isActual = true) => wantedResumes({}, { db: w.db, clock: w.clock }, OWNED, isActual);
  const beat = (state: "running" | "stopped") => containersHeartbeat(w.db, OWNED, [{ session_id: SES, state }], w.now.ms, undefined, undefined, () => wanted());
  /** 止まった知らせを受けた後の、エンドポイントと同じ順の処理 */
  const report = async (kind: "running" | "stopped") => {
    await sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: row().generation, kind } as SessionReport], w.now.ms);
    if (kind === "stopped") await w.answersOnStop([SES]);
    return await wanted(false);
  };
  /** 実行が答えを受け取り、もう待っていないと知らせる */
  const passed = () => w.waits([{ container_id: SES, repository: "acme/web", digests: [] }]);
  const listed = async () => (await w.read(ME, "session_containers.list", {})).items[0];
  /** 会話へ残した、仕組みが組んだ文 */
  const told = () => w.table.rows("local").flatMap((r) => (r["origin"] === "ask_conversation" ? [(r["answers"] as string[])[0]!] : []));
  return { ...w, machine, talk, row, approval, answer, operate, beat, report, passed, listed, told };
}

const RESUMING = { state: "resuming", instruction: "start" };
const STOPPED = { state: "stopped", instruction: null };

describe("止まっているセッションの依頼への回答", () => {
  it.each([
    ["停止中", { state: "stopped" }],
    ["失敗して止まっている", { state: "failed", step: "claude", problem: { code: "claude_failed", text: "" } }],
  ] as const)("%sなら、答えと再開の指示を一緒に残し、始まれば 1 回だけ渡る", async (_name, session) => {
    const at = await asked(session as Partial<SessionContainerRow>);
    await at.answer();
    expect(at.row()).toMatchObject({ ...RESUMING, problem: null });
    expect(await at.answers()).toEqual([]);
    await at.report("running");
    expect(await at.answers()).toMatchObject([{ container_id: SES, word: "approved" }]);
    await at.passed();
    expect([await at.answers(), at.approval()["delivery"]]).toEqual([[], "delivered"]);
    expect(at.row()).toMatchObject({ state: "running" });
  });

  it("Claude Code だけが終わっていれば、始め直す。動いていれば何も指示しない", async () => {
    const ended = await asked();
    ended.talk({ state: { kind: "ended", at: ended.clock.iso() } });
    await ended.answer();
    expect(ended.row()).toMatchObject(RESUMING);

    const live = await asked();
    await live.answer();
    expect(live.row()).toMatchObject({ state: "running", instruction: null, version: 1 });
    expect(live.told()).toEqual([]);
  });

  it("再開した会話へ、答えた作業を始め、聞き直さないよう伝える文を 1 回だけ送る", async () => {
    const at = await asked({ state: "stopped" });
    await at.answer();
    expect(at.told()).toHaveLength(1);
    expect(at.told()[0]).toMatch(/答えた作業のうちまだ始めていないものを始める.*聞き直さない/u);
  });

  it("開発者モードの接続の AI が答えたものでは、再開も印も残さない", async () => {
    for (const session of [{ state: "stopped" }, { state: "stopping", instruction: "stop" }] as const) {
      const at = await asked(session);
      await at.answer(AGENT);
      expect(at.row()).toMatchObject({ ...session, version: 1 });
      expect(await at.listed()).not.toHaveProperty("resume_wanted");
    }
  });

  it.each([
    ["別の PC へ移す準備の途中", { state: "stopped", moving_to: `mch_${uuid(2)}` }],
    ["削除の途中", { state: "deleting", instruction: "delete" }],
    ["一時停止中", { state: "paused" }],
  ] as const)("%sでは再開しない", async (_name, session) => {
    const at = await asked(session as Partial<SessionContainerRow>);
    await at.answer();
    expect(at.row()).toMatchObject({ ...session, version: 1 });
  });

  it("照らしで断られたら、停止中のまま理由を残し、ハートビートのたびには試さない", async () => {
    const at = await asked({ state: "stopped", secret_ids: [`sec_${uuid(0x77)}`] as never });
    await at.answer();
    expect(at.row()).toMatchObject({ ...STOPPED, problem: { code: "resume_refused", text: "state_mismatch" } });
    expect(await at.beat("stopped")).toBe(false);
    expect(await at.listed()).not.toHaveProperty("resume_wanted");
  });
});

describe("停止の指示の後の回答", () => {
  it("止める途中に答えたら、止まった後に再開する", async () => {
    const at = await asked();
    await at.operate("stop");
    await at.answer();
    expect(at.row()).toMatchObject({ state: "stopping" });
    expect(await at.listed()).toMatchObject({ resume_wanted: true });
    expect(await at.report("stopped")).toBe(true);
    expect(at.row()).toMatchObject(RESUMING);
    expect(await at.listed()).not.toHaveProperty("resume_wanted");
    expect(at.told()).toHaveLength(1);
  });

  it("停止の指示より前に答えていても、渡ったのが後なら再開する。次に止めたときは繰り返さない", async () => {
    const at = await asked();
    await at.answer();
    expect(await at.answers()).toHaveLength(1);
    await at.operate("stop");
    await at.passed();
    expect(await at.report("stopped")).toBe(true);
    expect(at.row()).toMatchObject(RESUMING);
    await at.report("running");
    await at.operate("stop");
    expect(await at.report("stopped")).toBe(false);
    expect(at.row()).toMatchObject(STOPPED);
  });

  it("渡し始めたまま、届いたかを確かめる前に止まっても、再開する", async () => {
    const at = await asked();
    await at.answer();
    await at.answers();
    await at.operate("stop");
    expect(await at.report("stopped")).toBe(true);
    expect(at.row()).toMatchObject(RESUMING);
  });

  it("停止の指示より前に渡り終えていた回答では、再開しない", async () => {
    const at = await asked();
    await at.answer();
    await at.answers();
    await at.passed();
    await at.operate("stop");
    expect(await at.report("stopped")).toBe(false);
    expect(at.row()).toMatchObject(STOPPED);
  });

  it("AI が代わりに答えたものは、停止の指示の後に渡っても再開しない", async () => {
    const at = await asked();
    await at.answer(AGENT);
    await at.answers();
    await at.operate("stop");
    await at.passed();
    expect(await at.report("stopped")).toBe(false);
  });

  it("答えた後にもう一度「停止」を押したら、答えが後から渡っても再開しない", async () => {
    const marked = await asked();
    await marked.operate("stop");
    await marked.answer();
    await marked.operate("stop");
    expect(await marked.report("stopped")).toBe(false);
    expect(marked.row()).toMatchObject(STOPPED);

    const late = await asked();
    await late.answer();
    await late.answers();
    await late.operate("stop");
    await late.operate("stop");
    await late.passed();
    expect(await late.report("stopped")).toBe(false);
    expect(late.row()).toMatchObject(STOPPED);
  });
});

describe("PC がつながっていないか休止中の回答", () => {
  it.each([
    ["つながっていない", { last_heartbeat_at: LONG_AGO }],
    ["休止中", { stop_wanted: { order: { kind: "rest", order_id: uuid(7), force: false }, at: LONG_AGO } }],
  ] as const)("%s間は覚えておき、つながった後に再開する", async (_name, over) => {
    const at = await asked({ state: "stopped" });
    at.machine(over as Partial<MachineRow>);
    await at.answer();
    expect(at.row()).toMatchObject(STOPPED);
    expect(await at.listed()).toMatchObject({ resume_wanted: true });
    at.machine();
    expect(await at.beat("stopped")).toBe(true);
    expect(at.row()).toMatchObject(RESUMING);
  });
});

describe("会話の中の問いへの答え", () => {
  const reply = async (at: Awaited<ReturnType<typeof asked>>, who = ME) => {
    const sent = await at.call(who, "local_inputs.create", { ...TALK, question_id: QUESTION, answers: ["はい"] });
    expect(sent).toMatchObject({ ok: true });
    return sent.item["input_id"] as string;
  };
  const deliver = async (at: Awaited<ReturnType<typeof asked>>, input_id: string) => {
    for (const state of ["claimed", "delivered"] as const) {
      const recorded = await inputResultsCreate(at.db, MCH, { results: [{ input_id, state }] }, at.now.ms);
      expect(await writeAtomically(at.db, recorded!.writes)).toMatchObject({ ok: true });
    }
  };

  it.each([
    ["人", ME, true],
    ["AI", AGENT, false],
  ] as const)("停止の指示の後に渡った%sの答えで、再開するかを決める", async (_name, who, resumes) => {
    const at = await asked();
    const input_id = await reply(at, who);
    await at.operate("stop");
    await deliver(at, input_id);
    expect(await at.report("stopped")).toBe(resumes);
    expect(at.row()).toMatchObject(resumes ? RESUMING : STOPPED);
  });

  it("停止の指示より前に渡っていた答えでは、再開しない", async () => {
    const at = await asked();
    await deliver(at, await reply(at));
    await at.operate("stop");
    expect(await at.report("stopped")).toBe(false);
  });
});
