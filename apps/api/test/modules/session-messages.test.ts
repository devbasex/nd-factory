import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, machineCodec, type SessionContainerRow, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { describe, expect, it } from "vitest";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { sessionMessageCreate } from "../../src/modules/local/session-messages.ts";
import { bodyOf, changeMachine, fakeConnections, HEARTBEAT_PATH, heartbeatBody, INCARNATION, machineRowOf, makeKey, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";
import * as user from "./world.ts";

// セッションのオーガナイザーから、同じ持ち主の別のセッションのオーガナイザーへ送る文（docs/nd-factory/detail/session-messages.md）

const uuid = (n: number): string => `01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}`;
const ses = (n: number) => `ses_${uuid(n)}` as const;
const AT = new Date(NOW).toISOString();
const [MISSION, DEV, THEIRS] = [ses(1), ses(2), ses(3)];
const [MCH2, OTHER_MCH, OTHER] = [`mch_${uuid(2)}`, `mch_${uuid(3)}`, `usr_${uuid(2)}`] as const;
const TEAM = `team_${uuid(1)}` as const;
const TEXT = "#12 を次に流してください";
const CREATE = "/v1/machine/session_messages/create";
const LIST = "/v1/machine/local_inputs/list";
const RESULTS = "/v1/machine/local_input_results/create";
const GET = "/v1/machine/session_messages/get";

async function setup() {
  const connections = fakeConnections();
  const e = await newEnv({ local: { connections } });
  const container = (over: Partial<SessionContainerRow>) =>
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, session_id: DEV, project_id: `prj_${uuid(1)}`, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...over } as SessionContainerRow));
  const conversation = (machine_id: string, container_id: string, role: "organizer" | "butler" = "organizer") =>
    e.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id, container_id, session_id: `${role}-1`, name: "", role, started_at: AT, files: {}, next_seq: 1, expire_at: Math.floor(NOW / 1000) + 30 * 86_400 } as never));
  const machine = async (machine_id: string, user_id: string) => e.table.seed("local", writeRow(machineCodec, machineRowOf(await makeKey(), "other", { machine_id, user_id } as never)));
  for (const user_id of [OWNER, OTHER]) e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, team_id: TEAM, user_id, role: "member", added_at: AT } as never));
  await machine(MCH2, OWNER);
  await machine(OTHER_MCH, OTHER);
  const mission = { session_id: MISSION, short_id: 1, name: "相談", repository: "acme/ndf-home", consultation: { theme_id: `thm_${uuid(1)}`, web: true, mission: true } } as Partial<SessionContainerRow>;
  container(mission);
  conversation(MCH, MISSION);
  container({ session_id: DEV, short_id: 2, name: "開発" });
  conversation(MCH, DEV);
  container({ machine_id: OTHER_MCH as never, session_id: THEIRS, short_id: 3, name: "ほかの人" });
  conversation(OTHER_MCH, THEIRS);

  let { token, nonce } = await register(e);
  const step = async (path: string, body: unknown) => {
    const response = await send(e, { path, token, nonce, body });
    nonce = serverNonceOf(response) || nonce;
    const parsed = bodyOf(response);
    if (typeof parsed["token"] === "string") token = parsed["token"];
    return { status: response.statusCode, body: parsed };
  };
  const post = async (over: object = {}) => (await step(CREATE, { request_id: uuid(100), session_id: MISSION, to_short_id: 2, to_name: "開発", text: TEXT, ...over })).body["result"];
  const inputs = () => e.table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#"));
  return { e, connections, container, conversation, mission, step, post, inputs };
}

const refused = (reason: string) => ({ result: "refused", reason });

describe("別のセッションへ指示を送る", () => {
  it("ミッションのセッションから、番号と名前で指した動いているセッションのオーガナイザーへ、送り元の付いた文を 1 つ残す", async () => {
    const at = await setup();
    at.conversation(MCH, DEV, "butler");
    expect(await at.post()).toEqual({ result: "accepted", input_id: expect.stringMatching(/^inp_/) });
    expect(at.inputs()).toEqual([expect.objectContaining({ machine_id: MCH, container_id: DEV, session_id: "organizer-1", answers: [TEXT], origin: "session_message", from_session: { session_id: MISSION, short_id: 1, request_id: uuid(100) }, state: "pending" })]);
  });

  it("文を残すと、送り先のほか、送り元の会話の「送った文」も気づけるよう、両方のセッションの印の番号 inputs を進める（#3577）", async () => {
    const at = await setup();
    const inputsOf = (session: string) => at.e.table.row("local", { pk: `MACHINE#${MCH}`, sk: `MARK#${session}` })?.["inputs"];
    const before = [inputsOf(MISSION), inputsOf(DEV)];
    expect(await at.post()).toMatchObject({ result: "accepted" });
    expect([inputsOf(MISSION), inputsOf(DEV)]).not.toContain(undefined);
    expect(inputsOf(MISSION)).not.toBe(before[0]);
    expect(inputsOf(DEV)).not.toBe(before[1]);
  });

  it("開発のセッションからミッションのセッションへも、送り元の付いた文を送れる。問いへの答えにも命令にもならない（#2426）", async () => {
    const at = await setup();
    expect(await at.post({ session_id: DEV, to_short_id: 1, to_name: "相談", text: "はい" })).toMatchObject({ result: "accepted" });
    const [row] = at.inputs();
    expect(row).toMatchObject({ container_id: MISSION, question_id: null, answers: ["はい"], origin: "session_message", from_session: { session_id: DEV, short_id: 2 } });
    expect(row).not.toHaveProperty("command");
  });

  it("開発のセッションから、ほかの人のミッションのセッションへは送れない（#2426）", async () => {
    const at = await setup();
    at.container({ ...at.mission, machine_id: OTHER_MCH as never, session_id: THEIRS, short_id: 3, name: "ほかの人" });
    expect(await at.post({ session_id: DEV, to_short_id: 3, to_name: "ほかの人" })).toEqual(refused("not_found"));
    expect(at.inputs()).toEqual([]);
  });

  it("開発のセッションどうしでは送れない（#2426）", async () => {
    const at = await setup();
    at.container({ session_id: ses(4), short_id: 4, name: "別の開発" });
    at.conversation(MCH, ses(4));
    expect(await at.post({ session_id: DEV, to_short_id: 4, to_name: "別の開発" })).toEqual(refused("not_mission"));
    expect(at.inputs()).toEqual([]);
  });

  it("持ち主の別のマシンのセッションへも送れる", async () => {
    const at = await setup();
    at.container({ machine_id: MCH2 as never, session_id: ses(4), short_id: 4, name: "別の PC" });
    at.conversation(MCH2, ses(4));
    expect(await at.post({ to_short_id: 4, to_name: "別の PC" })).toMatchObject({ result: "accepted" });
    expect(at.inputs()).toMatchObject([{ machine_id: MCH2, container_id: ses(4) }]);
  });

  it("命令の形の文にも命令の印を付けず、問いの ID も付けない（承認と質問への答えにならない）", async () => {
    const at = await setup();
    await at.post({ text: "/compact" });
    const [row] = at.inputs();
    expect(row).toMatchObject({ question_id: null, answers: ["/compact"] });
    expect(row).not.toHaveProperty("command");
  });

  it.each([
    ["相談だがミッションでない", { consultation: { theme_id: `thm_${uuid(1)}`, web: true } }],
    ["開発のセッション", { consultation: undefined }],
    ["止まっているミッション", { state: "stopped" }],
  ])("送り元がミッションのセッションでないか動いていなければ、開発のセッションへは送れない: %s", async (_name, over) => {
    const at = await setup();
    at.container({ ...at.mission, ...over } as Partial<SessionContainerRow>);
    expect(await at.post()).toEqual(refused("not_mission"));
    expect(at.inputs()).toEqual([]);
  });

  it("ほかの人のセッションを送り元にできない", async () => {
    const at = await setup();
    at.container({ ...at.mission, machine_id: OTHER_MCH as never, session_id: THEIRS });
    expect(await at.post({ session_id: THEIRS })).toEqual(refused("not_mission"));
  });

  it("ほかの人のセッションの番号は、名前が合っていても、無い番号と同じ応答にする", async () => {
    const at = await setup();
    const theirs = await at.post({ to_short_id: 3, to_name: "ほかの人" });
    const missing = await at.post({ to_short_id: 99, to_name: "ほかの人" });
    expect(theirs).toEqual(refused("not_found"));
    expect(missing).toEqual(theirs);
    expect(at.inputs()).toEqual([]);
  });

  it("持ち主の席が無いチームのセッションは、無い番号と同じに断る", async () => {
    const at = await setup();
    at.container({ session_id: DEV, short_id: 2, name: "開発", team_id: `team_${uuid(9)}` });
    expect(await at.post()).toEqual(refused("not_found"));
  });

  it.each([
    ["stopped", 1],
    ["failed", 1],
    ["stopping", 1],
    ["resuming", 1],
    ["paused", 30],
  ] as const)("%s のセッションへの文は、始めずに %d 日の間待たせる（#3563）", async (state, days) => {
    const at = await setup();
    at.container({ session_id: DEV, short_id: 2, name: "開発", state });
    expect(await at.post()).toMatchObject({ result: "accepted" });
    expect(at.inputs()).toMatchObject([{ container_id: DEV, session_id: "organizer-1", state: "pending", deliver_by: Math.floor(NOW / 1000) + days * 86_400 }]);
    expect(at.e.table.rows("local").find((row) => row["sk"] === `CONTAINER#${DEV}`)).toMatchObject({ state, instruction: null, generation: 1 });
  });

  it("止まっている送り先でも、名前の違い・見えない相手・削除の途中は断る（#3563）", async () => {
    const at = await setup();
    at.container({ session_id: DEV, short_id: 2, name: "開発", state: "stopped" });
    expect(await at.post({ to_name: "前の名前" })).toEqual(refused("name_mismatch"));
    at.container({ machine_id: OTHER_MCH as never, session_id: THEIRS, short_id: 3, name: "ほかの人", state: "stopped" });
    const missing = await at.post({ to_short_id: 99, to_name: "ほかの人" });
    expect(missing).toEqual(refused("not_found"));
    expect(await at.post({ to_short_id: 3, to_name: "ほかの人" })).toEqual(missing);
    at.container({ session_id: DEV, short_id: 2, name: "開発", state: "deleting" });
    expect(await at.post()).toEqual(refused("not_running"));
    expect(at.inputs()).toEqual([]);
  });

  it("名前が違う・自分自身・オーガナイザーの会話が無い送り先へは送らない", async () => {
    const at = await setup();
    at.container({ session_id: ses(5), short_id: 5 });
    expect(await at.post({ to_name: "前の名前" })).toEqual(refused("name_mismatch"));
    expect(await at.post({ to_short_id: 1, to_name: "相談" })).toEqual(refused("same_session"));
    expect(await at.post({ to_short_id: 5, to_name: null })).toEqual(refused("no_organizer"));
    expect(at.inputs()).toEqual([]);
  });

  it("送り先がミッションのセッションで、ndf-home を private と確かめられなくても送れる（#2426）", async () => {
    const at = await setup();
    at.container({ ...at.mission, session_id: DEV, short_id: 2, name: "開発" });
    expect(await at.post()).toMatchObject({ result: "accepted" });
  });

  it.each([
    ["ndf-home のリポジトリの名前", "acme/ndf-home の memo を見て"],
    ["テーマの ID", `thm_${uuid(1)} の続き`],
    ["秘密の形", `鍵は ghp_${"a".repeat(36)} です`],
  ])("ndf-home の手掛かりと秘密の形のある文も断らない: %s（#2426）", async (_name, text) => {
    const at = await setup();
    expect(await at.post({ text })).toMatchObject({ result: "accepted" });
    expect(at.inputs()).toMatchObject([{ answers: [text] }]);
  });

  it("同じ依頼の送り直しは、送り先が止まった後でも前の文を返し、二重に残さない。別の依頼は別の文になる", async () => {
    const at = await setup();
    const first = await at.post();
    at.container({ session_id: DEV, short_id: 2, name: "開発", state: "stopped" });
    expect(first).toMatchObject({ result: "accepted" });
    expect(await at.post()).toEqual(first);
    expect(at.inputs()).toHaveLength(1);
    at.container({ session_id: DEV, short_id: 2, name: "開発" });
    await at.post({ request_id: uuid(101) });
    expect(at.inputs()).toHaveLength(2);
  });

  it("文を残した後に、送り先のマシンへ入力があると知らせる。断ったときは知らせない", async () => {
    const at = await setup();
    at.e.table.seed("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${MCH}`, schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: AT, expire_at: Math.floor(NOW / 1000) + 3600 });
    await at.post({ to_short_id: 99 });
    expect(at.connections.posted).toEqual([]);
    await at.post();
    expect(at.connections.posted.map(({ data }) => JSON.parse(data) as unknown)).toEqual([{ type: "input" }]);
  });

  it("操作の記録には送り元と送り先と結果だけを残し、文は残さない", async () => {
    const at = await setup();
    await at.post();
    await at.post({ to_short_id: 99, request_id: uuid(101) });
    const audits = at.e.table.rows("audit").filter((row) => row["operation"] === "machine.session_messages.create");
    expect(audits.map((row) => (row["result"] as { reasons: string[] }).reasons)).toEqual([[], ["not_found"]]);
    expect(audits[0]?.["target_ids"]).toEqual(expect.arrayContaining([MISSION, DEV]));
    expect(JSON.stringify(audits)).not.toContain(TEXT);
  });

  it("照合の後にマシンの行が変わっていれば 409 で、文を残さない", async () => {
    const at = await setup();
    at.e.afterMachineRead = () => changeMachine(at.e);
    const response = await at.step(CREATE, { request_id: uuid(100), session_id: MISSION, to_short_id: 2, to_name: "開発", text: TEXT });
    expect(response.status).toBe(409);
    expect(at.inputs()).toEqual([]);
  });
});

describe("マシンへの受け渡し", () => {
  it("読めると知らせた nd ランタイムにだけ、送り元の番号と渡す。知らせない版には渡さず、同じ会話の後の文は待たせない", async () => {
    const at = await setup();
    await at.post();
    const [row] = at.inputs();
    const later = "inp_ffffffff-ac96-774b-bcce-000000000001";
    const { from_session: _from, origin: _origin, ...plain } = row as Record<string, unknown>;
    at.e.table.seed("local", { ...plain, sk: `INPUT#${later}`, input_id: later, answers: ["人の文"] });
    const list = async (body: object) => (await at.step(LIST, { messages: true, origins: true, commands: true, ...body })).body["inputs"] as Record<string, unknown>[];

    expect((await list({})).map((input) => input["answers"])).toEqual([["人の文"]]);
    expect(at.inputs().map((input) => input["state"])).toEqual(["pending", "pending"]);
    expect(await list({ session_messages: true })).toEqual([{ input_id: row?.["input_id"], container_id: DEV, session_id: "organizer-1", question_id: null, answers: [TEXT], origin: "session_message", from_short_id: 1, state: "pending" }]);
  });

  it("マシンの経路には閉じる操作が無く、マシンの token で利用者の経路を呼んでも閉じられない", async () => {
    const at = await setup();
    await at.post();
    at.e.table.seed("local", { ...at.inputs()[0], state: "failed", failure: "not_delivered" } as never);
    const [row] = at.inputs();
    const item = { machine_id: MCH, input_id: row?.["input_id"] };
    expect((await at.step("/v1/machine/session_messages/dismiss", item)).status).toBe(404);
    expect((await at.step("/v1/session_messages/dismiss", { items: [item] })).status).toBeGreaterThanOrEqual(400);
    expect(at.inputs()).toEqual([row]);
  });
});

describe("渡らなかったことの知らせ（#3477）", () => {
  const report = async (at: Awaited<ReturnType<typeof setup>>, input_id: unknown, result: object) => (await at.step(RESULTS, { results: [{ input_id, ...result }] })).body["results"];
  const notices = (at: Awaited<ReturnType<typeof setup>>) => at.inputs().filter((row) => row["origin"] === "session_message_failed");
  const textOf = (row: Record<string, unknown> | undefined) => (row?.["answers"] as string[])[0];

  it.each([
    ["not_delivered", "送り直してよい", "二度渡る"],
    ["unconfirmed", "届いていないと確かめてから", "送り直してよい"],
  ])("%s の文は、送り元の会話へ、送り先の番号と送り直してよいかを 1 回だけ知らせる", async (failure, says, never) => {
    const at = await setup();
    await at.post();
    const sent = at.inputs()[0]?.["input_id"];
    expect(await report(at, sent, { state: "claimed" })).toEqual(["recorded"]);
    expect(notices(at)).toEqual([]);
    for (let time = 0; time < 2; time += 1) expect(await report(at, sent, { state: "failed", failure })).toEqual(["recorded"]);
    expect(notices(at)).toMatchObject([{ machine_id: MCH, container_id: MISSION, session_id: "organizer-1", question_id: null, state: "pending" }]);
    const [notice] = notices(at);
    expect(notice).not.toHaveProperty("from_session");
    for (const part of ["S2", uuid(100), says]) expect(textOf(notice)).toContain(part);
    expect(textOf(notice)).not.toContain(never);
    expect(textOf(notice)).not.toContain(TEXT);
  });

  it("文ごとに知らせる。理由の無い結果は、渡ったか分からないと知らせる", async () => {
    const at = await setup();
    await at.post();
    await at.post({ request_id: uuid(101) });
    const ids = at.inputs().map((row) => row["input_id"]);
    await at.step(RESULTS, { results: ids.map((input_id) => ({ input_id, state: "failed" })) });
    expect(notices(at).map((row) => [uuid(100), uuid(101)].filter((id) => textOf(row)?.includes(id)))).toEqual([[uuid(100)], [uuid(101)]]);
    expect(textOf(notices(at)[0])).toContain("渡ったか分かりません");
  });

  it("知らせ自身が渡らなくても、次の知らせを作らない", async () => {
    const at = await setup();
    await at.post();
    await report(at, at.inputs()[0]?.["input_id"], { state: "failed", failure: "not_delivered" });
    const count = at.inputs().length;
    expect(await report(at, notices(at)[0]?.["input_id"], { state: "failed", failure: "not_delivered" })).toEqual(["recorded"]);
    expect(at.inputs()).toHaveLength(count);
  });

  it("渡した文・取り下げた文・人の文では知らせない", async () => {
    const at = await setup();
    await at.post();
    await at.post({ request_id: uuid(101) });
    const [first, second] = at.inputs();
    const person = "inp_ffffffff-ac96-774b-bcce-000000000001";
    const { from_session: _from, origin: _origin, ...plain } = first as Record<string, unknown>;
    at.e.table.seed("local", { ...plain, sk: `INPUT#${person}`, input_id: person });
    await report(at, first?.["input_id"], { state: "claimed" });
    await report(at, first?.["input_id"], { state: "delivered" });
    await report(at, second?.["input_id"], { state: "withdrawn" });
    await report(at, person, { state: "failed", failure: "not_delivered" });
    expect(notices(at)).toEqual([]);
  });

  it("送り元が別のマシンにいて止まっていても、その会話へ残す。会話がもう無ければ残さず、結果は受ける", async () => {
    for (const hasConversation of [true, false]) {
      const at = await setup();
      const from = { session_id: ses(4), short_id: 4, request_id: uuid(100) };
      at.container({ machine_id: MCH2 as never, session_id: ses(4), short_id: 4, name: "別の PC", state: "stopped" });
      if (hasConversation) at.conversation(MCH2, ses(4));
      await at.post();
      const [row] = at.inputs();
      at.e.table.seed("local", { ...row, from_session: from } as never);
      expect(await report(at, row?.["input_id"], { state: "failed", failure: "not_delivered" })).toEqual(["recorded"]);
      expect(notices(at)).toMatchObject(hasConversation ? [{ machine_id: MCH2, container_id: ses(4) }] : []);
    }
  });

  it("読めると知らせた nd ランタイムにだけ渡し、知らせない版でも後の文は待たせない", async () => {
    const at = await setup();
    await at.post();
    await report(at, at.inputs()[0]?.["input_id"], { state: "failed", failure: "not_delivered" });
    const [notice] = notices(at);
    const later = "inp_ffffffff-ac96-774b-bcce-000000000001";
    const { origin: _origin, ...plain } = notice as Record<string, unknown>;
    at.e.table.seed("local", { ...plain, sk: `INPUT#${later}`, input_id: later, answers: ["人の文"] });
    const origins = async (body: object) => ((await at.step(LIST, { messages: true, origins: true, session_messages: true, ...body })).body["inputs"] as Record<string, unknown>[]).map((input) => input["origin"] ?? null);
    expect(await origins({})).toEqual([null]);
    expect(await origins({ message_failures: true })).toEqual(["session_message_failed"]);
    // コネクタの認証の結果の知らせ（#4297）も、読めると知らせた版にだけ渡す
    at.e.table.seed("local", { ...at.inputs().find((row) => row["origin"] === "session_message_failed")!, origin: "connector_auth" } as never);
    expect(await origins({ message_failures: true })).toEqual([null]);
    expect(await origins({ connector_auth: true })).toEqual(["connector_auth"]);
  });
});

describe("止まっている相手への文（#3563）", () => {
  const DAY_MS = 86_400_000;
  const dev = (state: "stopped" | "running") => ({ session_id: DEV, short_id: 2, name: "開発", state }) as Partial<SessionContainerRow>;
  const notices = (at: Awaited<ReturnType<typeof setup>>) => at.inputs().filter((row) => row["origin"] === "session_message_failed");
  const given = async (at: Awaited<ReturnType<typeof setup>>) => (await at.step(LIST, { messages: true, origins: true, session_messages: true })).body["inputs"] as Record<string, unknown>[];
  const beat = async (at: Awaited<ReturnType<typeof setup>>) => expect((await at.step(HEARTBEAT_PATH, heartbeatBody())).status).toBe(200);

  it("相手が戻った後に 1 回だけ渡り、渡した文の知らせは出ない", async () => {
    const at = await setup();
    at.container(dev("stopped"));
    await at.post();
    at.container(dev("running"));
    const [input] = await given(at);
    expect(input).toMatchObject({ container_id: DEV, session_id: "organizer-1", answers: [TEXT], state: "pending" });
    for (const state of ["claimed", "delivered"]) await at.step(RESULTS, { results: [{ input_id: input?.["input_id"], state }] });
    expect(await given(at)).toEqual([]);
    at.e.clock.ms += DAY_MS;
    await beat(at);
    expect(notices(at)).toEqual([]);
  });

  it("期限を過ぎたら、相手が戻っても渡さず、送り元の会話へ理由を 1 回だけ知らせる", async () => {
    const at = await setup();
    at.container(dev("stopped"));
    await at.post();
    at.e.clock.ms += DAY_MS - 1_000;
    await beat(at);
    expect(notices(at)).toEqual([]);
    // 探すのは 10 分の区切りごと
    for (const wait of [600_000, 600_000]) {
      at.e.clock.ms += wait;
      await beat(at);
      expect(notices(at)).toMatchObject([{ machine_id: MCH, container_id: MISSION, state: "pending" }]);
    }
    const text = (notices(at)[0]?.["answers"] as string[])[0];
    for (const part of ["S2", uuid(100), "渡す期限を過ぎて", "送り直してよい"]) expect(text).toContain(part);
    expect(text).not.toContain(TEXT);
    at.container(dev("running"));
    expect(await given(at)).toEqual([]);
    expect((await at.step(GET, { request_id: uuid(100), session_id: MISSION })).body["status"]).toBe("not_delivered");
  });

  it("相手の PC がつながっていなくても、送り元の PC のハートビートで知らせる。渡し始めた後に過ぎた文は、渡ったか分からないと知らせる", async () => {
    const at = await setup();
    at.container({ ...dev("stopped"), machine_id: MCH2 as never, session_id: ses(4), short_id: 4 });
    at.conversation(MCH2, ses(4));
    await at.post({ to_short_id: 4 });
    at.e.table.seed("local", { ...at.inputs()[0], state: "claimed" } as never);
    at.e.clock.ms += DAY_MS;
    await beat(at);
    expect(notices(at)).toMatchObject([{ machine_id: MCH, container_id: MISSION, answers: [expect.stringContaining("渡ったか分かりません")] }]);
    expect(at.inputs().find((row) => row["machine_id"] === MCH2)).toMatchObject({ state: "failed", failure: "unconfirmed" });
  });
});

describe("送った文が渡ったかの読み取り（#3477）", () => {
  const read = async (at: Awaited<ReturnType<typeof setup>>, over: object = {}) => (await at.step(GET, { request_id: uuid(100), session_id: MISSION, ...over })).body["status"];

  it.each([
    [{ state: "pending" }, "waiting"],
    [{ state: "claimed" }, "waiting"],
    [{ state: "delivered" }, "delivered"],
    [{ state: "failed", failure: "not_delivered" }, "not_delivered"],
    [{ state: "failed", failure: "unconfirmed" }, "unconfirmed"],
    [{ state: "failed" }, "unconfirmed"],
    [{ state: "withdrawn" }, "withdrawn"],
    // 渡ったか分からない文を送り先で消しても、渡っていないとは言い切れない
    [{ state: "withdrawn", failure: "unconfirmed" }, "unconfirmed"],
  ])("%j の文は %s と返す", async (over, status) => {
    const at = await setup();
    await at.post();
    at.e.table.seed("local", { ...at.inputs()[0], ...over } as never);
    expect(await read(at)).toBe(status);
  });

  it("ほかのセッションが送った文・ほかの人の送り元・無い文は、同じ応答になる", async () => {
    const at = await setup();
    await at.post();
    const body = async (over: object) => {
      const response = await at.step(GET, { request_id: uuid(100), session_id: MISSION, ...over });
      return [response.status, response.body["status"], Object.keys(response.body).toSorted()];
    };
    // 同じマシンの別のセッションは、送り先であっても読めない
    const others = await body({ session_id: DEV });
    // ほかの人のマシンのセッションを名乗っても、その文は読めない
    at.e.table.seed("local", { ...at.inputs()[0], pk: `MACHINE#${OTHER_MCH}`, machine_id: OTHER_MCH, from_session: { session_id: THEIRS, short_id: 3, request_id: uuid(102) } } as never);
    const theirs = await body({ session_id: THEIRS, request_id: uuid(102) });
    const missing = await body({ request_id: uuid(999) });
    expect(missing.slice(0, 2)).toEqual([200, "unknown"]);
    expect([others, theirs]).toEqual([missing, missing]);
    expect(await read(at)).toBe("waiting");
  });
});

describe("送り元の会話と送り先の会話での読み方・取り下げ・閉じる操作", () => {
  const [FROM, TO] = [`ses_${user.uuid(0x61)}`, `ses_${user.uuid(0x62)}`] as const;
  const request = (n: number, text: string) => ({ request_id: `01890a5d-ac96-474b-8cce-${String(n).padStart(12, "0")}`, session_id: FROM, to_short_id: 2, to_name: "開発", text });

  // 送り元は MCH のミッションのセッション、送り先は同じ持ち主の別のマシン MCH2 の開発のセッション
  function sentWorld() {
    const w = user.world();
    const at = new Date(user.T0).toISOString();
    w.session({ session_id: FROM, short_id: 1, name: "相談", repository: "acme/ndf-home", consultation: { theme_id: `thm_${user.uuid(0x71)}`, web: true, mission: true } });
    w.session({ machine_id: user.MCH2, session_id: TO, short_id: 2, name: "開発" });
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: user.INC, machine_id: user.MCH2, container_id: TO, session_id: "organizer-1", name: "", role: "organizer", started_at: at, files: {}, next_seq: 1, expire_at: Math.floor(user.T0 / 1000) + 86_400 } as never));
    const post = async (n: number, text: string) => {
      const { result, writes } = await sessionMessageCreate(w.db, { user_id: user.OWNER, machine_id: user.MCH } as MachineRow, request(n, text), w.clock as Clock);
      expect(result.result).toBe("accepted");
      await w.db.transactWrite(writes as never);
      w.now.ms += 1_000;
      return (result as { input_id: string }).input_id;
    };
    const sent = async (principal = user.human(user.OWNER), session_id: string = FROM) => (await w.read(principal, "session_messages.list", { machine_id: user.MCH, session_id })).items;
    const received = async () => (await w.read(user.human(user.OWNER), "local_inputs.list", { machine_id: user.MCH2, container_id: TO, session_id: "organizer-1" })).items;
    const withdraw = (input_id: string) => w.read(user.human(user.OWNER), "local_inputs.withdraw", { machine_id: user.MCH2, input_id });
    const move = (input_id: string, over: object) => {
      const row = w.table.rows("local").find((one) => one["input_id"] === input_id)!;
      w.table.seed("local", { ...row, ...over });
    };
    const dismiss = (input_id: string, principal = user.human(user.OWNER)) => w.read(principal, "session_messages.dismiss", { machine_id: user.MCH2, input_id });
    const rowOf = (input_id: string) => w.table.rows("local").find((one) => one["input_id"] === input_id)!;
    return { ...w, post, sent, received, withdraw, move, dismiss, rowOf };
  }

  it("送り元には全文・送り先・状態を送った順に返し、送り先の会話には全文と送り元の番号を返す", async () => {
    const w = sentWorld();
    const first = await w.post(1, `${TEXT}\n続きの行`);
    const second = await w.post(2, "次の指示");
    w.move(first, { state: "failed", failure: "not_delivered" });
    const place = { machine_id: user.MCH2, container_id: TO, session_id: "organizer-1", to: { short_id: 2, name: "開発" } };
    expect(await w.sent()).toEqual([
      { ...place, input_id: first, text: `${TEXT}\n続きの行`, state: "failed", failure: "not_delivered", dismissed: false, created_at: expect.any(String) },
      { ...place, input_id: second, text: "次の指示", state: "pending", dismissed: false, created_at: expect.any(String) },
    ]);
    expect(await w.received()).toMatchObject([{ input_id: first, answers: [`${TEXT}\n続きの行`], origin: "session_message", from_short_id: 1 }, { input_id: second, from_short_id: 1 }]);
  });

  it("送り元でないセッション・ほかの人・委任には、空を返す", async () => {
    const w = sentWorld();
    await w.post(1, TEXT);
    expect(await w.sent(user.human(user.OWNER), user.SES)).toEqual([]);
    expect(await w.sent(user.human(user.MEMBER))).toEqual([]);
    expect(await w.sent(user.delegation(user.OWNER))).toEqual([]);
  });

  it("送り先のチームの席が無くなったら、送り先の番号と名前を返さない", async () => {
    const w = sentWorld();
    await w.post(1, TEXT);
    await w.unseat(user.TEAM, user.OWNER);
    expect(await w.sent()).toMatchObject([{ text: TEXT, to: null }]);
  });

  it("渡す前の文は取り下げられ、両方の会話で取り下げた状態になる", async () => {
    const w = sentWorld();
    const input = await w.post(1, TEXT);
    expect(await w.withdraw(input)).toMatchObject({ ok: true });
    expect(await w.sent()).toMatchObject([{ state: "withdrawn" }]);
    expect(await w.received()).toMatchObject([{ state: "withdrawn" }]);
  });

  it.each(["claimed", "delivered"])("渡し始めた後（%s）の文は取り下げられない", async (state) => {
    const w = sentWorld();
    const input = await w.post(1, TEXT);
    w.move(input, { state });
    expect(await w.withdraw(input)).toMatchObject({ ok: false, status: 409, reason: "already_delivered" });
    expect(await w.sent()).toMatchObject([{ state }]);
  });

  it.each(["not_delivered", "unconfirmed", undefined])("渡せなかった文（%s）を閉じると、閉じた印だけが付き、行の期限と送り先の会話の表示は変わらない", async (failure) => {
    const w = sentWorld();
    const input = await w.post(1, TEXT);
    w.move(input, { state: "failed", ...(failure === undefined ? {} : { failure }) });
    const [row, received] = [w.rowOf(input), await w.received()];
    expect(await w.dismiss(input)).toMatchObject({ ok: true, item: { input_id: input } });
    expect(await w.sent()).toMatchObject([{ input_id: input, state: "failed", dismissed: true }]);
    expect(await w.received()).toEqual(received);
    expect(w.rowOf(input)).toEqual({ ...row, dismissed: true, version: Number(row["version"]) + 1 });
    // もう一度閉じても変わらない
    const closed = w.rowOf(input);
    expect(await w.dismiss(input)).toMatchObject({ ok: true });
    expect(w.rowOf(input)).toEqual(closed);
  });

  it.each(["pending", "claimed", "delivered", "withdrawn"])("渡せなかった文でなければ（%s）、閉じる操作を断り、文は変わらない", async (state) => {
    const w = sentWorld();
    const input = await w.post(1, TEXT);
    w.move(input, { state });
    const row = w.rowOf(input);
    expect(await w.dismiss(input)).toMatchObject({ ok: false, status: 409, reason: "state_mismatch" });
    expect(w.rowOf(input)).toEqual(row);
  });

  it("ほかの人・委任・ミッションの証明と、別のセッションから届いた文でない入力は、閉じられない", async () => {
    const w = sentWorld();
    const input = await w.post(1, TEXT);
    w.move(input, { state: "failed", failure: "not_delivered" });
    const row = w.rowOf(input);
    expect(await w.dismiss(input, user.human(user.MEMBER))).toMatchObject({ ok: false, status: 404 });
    for (const principal of [user.delegation(user.OWNER), user.mission(user.OWNER)]) expect(await w.dismiss(input, principal)).toMatchObject({ status: 403 });
    expect(w.rowOf(input)).toEqual(row);
    w.move(input, { from_session: undefined, origin: undefined });
    expect(await w.dismiss(input)).toMatchObject({ ok: false, status: 404, reason: "not_found" });
  });
});
