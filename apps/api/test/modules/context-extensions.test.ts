import { heartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { contextExtensionAnswers, contextExtensionsHeartbeat } from "../../src/modules/local/context-extensions.ts";
import { bodyOf, fakeConnections, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, NOW, OWNER as ENDPOINT_OWNER, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 会話の量の上限の延長の待ちと答え（#2333。docs/nd-factory/context-extension.md の「渡す値の形」）

const AT = "2026-12-01T00:00:00.000Z";
const WAIT_MS = 180_000;
const session = SES as Id<"ses">;
const WAIT = { wait_id: "a1".repeat(32), until: new Date(T0 + WAIT_MS).toISOString() };
const NEXT_WAIT = { wait_id: "b2".repeat(32), until: new Date(T0 + 2 * WAIT_MS).toISOString() };
const flagRow = (on: boolean) => writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "context_extension", on, updated_at: AT });
type Who = Parameters<ReturnType<typeof world>["read"]>[0];
type Wait = typeof WAIT;

const setup = ({ isOn = true } = {}) => {
  const connections = fakeConnections();
  const w = world({ connections });
  w.table.seed("saas", flagRow(isOn));
  w.machine(MCH, OWNER, { containers: "ready" });
  w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn=", connected_at: AT, expire_at: Math.floor(T0 / 1000) + 7200 }));
  w.session();
  const report = (wait: Wait | null, session_id = session) => contextExtensionsHeartbeat(w.db, MCH, [{ session_id, wait }], [], w.now.ms);
  const settle = (answer_id: string, result: "extended" | "declined" | "late", wait_id = WAIT.wait_id) => contextExtensionsHeartbeat(w.db, MCH, [], [{ session_id: session, wait_id, answer_id, result }], w.now.ms);
  const handed = () => contextExtensionAnswers(w.db, MCH, w.now.ms);
  const answer = (value: "extend" | "decline", who: Who = human(OWNER), wait_id = WAIT.wait_id) => w.read(who, "session_context_extensions.answer", { machine_id: MCH, session_id: SES, wait_id, answer: value });
  const shown = async (who: Who = human(OWNER)) => (await w.read(who, "session_containers.list", {})).items.find((row) => row["session_id"] === SES)?.["context_extension"];
  return { ...w, connections, report, settle, handed, answer, shown };
};

describe("延長の待ちに答える", () => {
  it.each([
    ["extend", "extended"],
    ["decline", "declined"],
    ["extend", "late"],
  ] as const)("%s をマシンへ渡し、マシンが記した結果 %s を一覧で返す", async (value, result) => {
    const at = setup();
    await at.report(WAIT);
    expect(await at.shown()).toEqual({ ...WAIT, answer: null, result: null });
    expect(await at.handed()).toEqual([]);

    expect(await at.answer(value)).toEqual({ ok: true, item: { session_id: SES, wait_id: WAIT.wait_id, answer: value } });
    expect(at.connections.posted.map(({ connectionId }) => connectionId)).toEqual(["conn="]);
    const [given] = await at.handed();
    expect(given).toMatchObject({ session_id: SES, wait_id: WAIT.wait_id, answer: value });
    // 結果を受けるまで、同じ答えを渡し続ける
    expect(await at.handed()).toEqual([given]);

    await at.settle(given!.answer_id, result);
    expect(await at.shown()).toEqual({ ...WAIT, answer: value, result });
    expect(await at.handed()).toEqual([]);
  });

  it("期限の後の答えは延長にならず、期限が過ぎたことを返す", async () => {
    const at = setup();
    await at.report(WAIT);
    at.now.ms = T0 + WAIT_MS;
    expect(await at.answer("extend")).toEqual(refusal(409, "extension_expired"));
    expect(await at.handed()).toEqual([]);
    expect(await at.shown()).toBeUndefined();
  });

  it("期限の直前の答えは受ける", async () => {
    const at = setup();
    await at.report(WAIT);
    at.now.ms = T0 + WAIT_MS - 1;
    expect(await at.answer("extend")).toMatchObject({ ok: true });
  });

  it("1 つの端末で答えると、ほかの端末が読む一覧でも答え済みになり、違う答えは断る", async () => {
    const at = setup();
    await at.report(WAIT);
    const other = { ...human(OWNER), sessionId: "session-2" } as Who;
    await at.answer("extend");
    expect(await at.shown(other)).toEqual({ ...WAIT, answer: "extend", result: null });
    expect(await at.answer("decline", other)).toEqual(refusal(409, "extension_answered"));
    // 同じ答えの 2 回目は、受けたものとして返し、答えを増やさない
    const before = await at.handed();
    expect(await at.answer("extend", other)).toMatchObject({ ok: true, item: { answer: "extend" } });
    expect(await at.handed()).toEqual(before);
  });

  it("2 つの端末が同時に違う答えを送っても、通るのは 1 つだけ", async () => {
    const at = setup();
    await at.report(WAIT);
    const results = await Promise.all([at.answer("extend"), at.answer("decline")]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.find(({ ok }) => !ok)).toEqual(refusal(409, "extension_answered"));
    expect(await at.handed()).toHaveLength(1);
  });

  it("答えられるのは持ち主本人だけで、ほかの人は 404、委任は 403 で断り、待ちも見せない", async () => {
    const at = setup();
    await at.report(WAIT);
    expect(await at.answer("extend", human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.answer("extend", delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.shown(human(MEMBER))).toBeUndefined();
    expect(await at.shown(delegation(OWNER))).toBeUndefined();
    expect(await at.shown()).toEqual({ ...WAIT, answer: null, result: null });
  });

  it("今の待ちと違う ID・待ちの無いセッション・動いていないセッションへの答えは state_mismatch で断る", async () => {
    const at = setup();
    expect(await at.answer("extend")).toEqual(refusal(409, "state_mismatch"));
    await at.report(NEXT_WAIT);
    expect(await at.answer("extend")).toEqual(refusal(409, "state_mismatch"));
    at.session({ state: "stopped", context_extension: { ...WAIT, answered: null, result: null } });
    expect(await at.answer("extend")).toEqual(refusal(409, "state_mismatch"));
    expect(await at.shown()).toBeUndefined();
  });

  it("どの待ちに何と答えたかを、操作の記録に残す", async () => {
    const at = setup();
    await at.report(WAIT);
    await at.answer("decline");
    expect(at.table.rows("audit").filter((row) => row["context_extension"] !== undefined)).toMatchObject([
      { operation: "session_context_extensions.answer", target_ids: [MCH, SES], context_extension: { wait_id: WAIT.wait_id, answer: "decline" }, result: { outcome: "ok" } },
    ]);
  });
});

describe("待ちの入れ替わりと終わり", () => {
  it("答えの無い待ちは、終わりの知らせで消える", async () => {
    const at = setup();
    await at.report(WAIT);
    await at.report(null);
    expect(await at.shown()).toBeUndefined();
  });

  it("同じ待ちが届き直しても答えを保ち、終わりの知らせの後も期限の 60 秒後まで返す", async () => {
    const at = setup();
    await at.report(WAIT);
    await at.answer("extend");
    await at.report(WAIT);
    await at.report(null);
    at.now.ms = T0 + WAIT_MS + 59_999;
    expect(await at.shown()).toMatchObject({ answer: "extend" });
    expect(await at.handed()).toHaveLength(1);
    at.now.ms += 1;
    expect(await at.shown()).toBeUndefined();
    expect(await at.handed()).toEqual([]);
  });

  it("新しい待ちに置き換わると、前の待ちの答えも、遅れて届いた前の結果も当てない", async () => {
    const at = setup();
    await at.report(WAIT);
    await at.answer("extend");
    const [given] = await at.handed();
    await at.report(NEXT_WAIT);
    await at.settle(given!.answer_id, "extended");
    expect(await at.shown()).toEqual({ ...NEXT_WAIT, answer: null, result: null });
    expect(await at.handed()).toEqual([]);
  });

  it("停止を選ぶと待ちを消し、前の会話の待ちを残さない", async () => {
    const at = setup();
    await at.report(WAIT);
    await at.read(human(OWNER), "session_containers.stop", { machine_id: MCH, session_id: SES });
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` })).not.toHaveProperty("context_extension");
  });
});

describe("待ちを受けない場面", () => {
  it("待ちはセッションの ID だけで指し、このマシンに無いセッションの待ちは残さない", async () => {
    const at = setup();
    const before = at.table.rows("local");
    await at.report(WAIT, `ses_${uuid(0x99)}` as Id<"ses">);
    expect(at.table.rows("local")).toEqual(before);
  });

  it.each(["butler", "worker", "referee"])("役 %s の会話の待ちは、ハートビートの形が断る", (role) => {
    const parsed = (report: object) => heartbeatRequest.safeParse(heartbeatBody({ context_extensions: [report] })).success;
    expect(parsed({ session_id: SES, wait: WAIT })).toBe(true);
    expect(parsed({ session_id: SES, role, wait: WAIT })).toBe(false);
    // 会話の ID では指せない
    expect(parsed({ session_id: uuid(0x77), wait: WAIT })).toBe(false);
  });

  it("トグルが Off の間は、行に待ちがあっても一覧に出さず、答えを 404 で断る", async () => {
    const at = setup({ isOn: false });
    await at.report(WAIT);
    expect(await at.shown()).toBeUndefined();
    expect(await at.answer("extend")).toEqual(refusal(404, "feature_disabled"));
    expect(await at.handed()).toEqual([]);
  });
});

describe("ハートビートと始める指示での受け渡し", () => {
  const until = new Date(NOW + WAIT_MS).toISOString();
  const key = { pk: `MACHINE#${ENDPOINT_MCH}`, sk: `CONTAINER#${SES}` };
  const start = async ({ isOn = true, features = "context_extension", row = {} }: { isOn?: boolean; features?: string; row?: Partial<SessionContainerRow> } = {}) => {
    const e = await newEnv();
    e.table.seed("saas", flagRow(isOn));
    e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: ENDPOINT_OWNER, role: "owner", added_at: AT }));
    let { token, nonce } = await register(e);
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: session, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...row }));
    const post = async (path: string, body: unknown) => {
      const response = await send(e, { path, body, token, nonce, features, version: "2026.1224.1200" });
      expect([response.statusCode, response.body]).toEqual([200, expect.any(String)]);
      token = String(bodyOf(response)["token"] ?? token);
      nonce = response.headers["DPoP-Nonce"] ?? nonce;
      return bodyOf(response);
    };
    const beat = (over: Record<string, unknown> = {}) => post("/v1/machine/heartbeats/create", heartbeatBody(over));
    const held = () => e.table.row("local", key)?.["context_extension"] as SessionContainerRow["context_extension"];
    const instructions = async () => (await post("/v1/machine/session_instructions/list", { teams: true, secrets: true }))["instructions"];
    return { e, beat, held, instructions };
  };
  const wait = { wait_id: WAIT.wait_id, until };
  const answered = { ...wait, answered: { answer_id: uuid(0x44), answer: "extend" as const }, result: null };
  const outcome = { session_id: SES, wait_id: wait.wait_id, answer_id: uuid(0x44), result: "extended" };

  it("待ちを行に残し、答えを応答に載せ、結果を受けたら載せない", async () => {
    const waiting = await start();
    expect(await waiting.beat({ context_extensions: [{ session_id: SES, wait }] })).not.toHaveProperty("context_extension_answers");
    expect(waiting.held()).toEqual({ ...wait, answered: null, result: null });

    const at = await start({ row: { context_extension: answered } });
    expect((await at.beat())["context_extension_answers"]).toEqual([{ session_id: SES, wait_id: wait.wait_id, ...answered.answered }]);
    expect(await at.beat({ context_extension_results: [outcome] })).not.toHaveProperty("context_extension_answers");
    expect(at.held()).toEqual({ ...answered, result: "extended" });
  });

  it("一時停止の間は答えを渡さず、結果は受ける", async () => {
    const at = await start({ row: { context_extension: answered } });
    expect(await at.beat({ paused: true })).not.toHaveProperty("context_extension_answers");
    await at.beat({ paused: true, context_extension_results: [outcome] });
    expect(at.held()).toMatchObject({ result: "extended" });
  });

  it.each([
    ["トグルが Off", { isOn: false }],
    ["前の版の nd ランタイム", { features: "editor" }],
  ])("%s の間は、待ちを受けず、答えも渡さない", async (_name, options) => {
    const waiting = await start(options);
    await waiting.beat({ context_extensions: [{ session_id: SES, wait }] });
    expect(waiting.held()).toBeUndefined();
    const at = await start({ ...options, row: { context_extension: answered } });
    expect(await at.beat()).not.toHaveProperty("context_extension_answers");
  });

  it("始める指示に名乗りの印を付けるのは、トグルが On で、扱える nd ランタイムにだけ", async () => {
    const row = { state: "resuming", step: "claude", instruction: "start" } as const;
    expect(await (await start({ row })).instructions()).toMatchObject([{ kind: "start", context_extension: true }]);
    for (const options of [{ isOn: false }, { features: "editor" }]) {
      const instructions = (await (await start({ row, ...options })).instructions()) as object[];
      expect(instructions).toHaveLength(1);
      expect(instructions[0]).not.toHaveProperty("context_extension");
    }
  });
});
