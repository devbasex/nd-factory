import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { STATUS_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCountCodec } from "@nd-factory/contracts/rows/local";
import { machineMarkCodec, sessionMarkCodec } from "@nd-factory/contracts/rows/local/change-marks";
import { withMarks } from "@nd-factory/core/change-marks";
import { TRANSACT_MAX_ITEMS, type TransactItem } from "@nd-factory/core/conditional-write";
import { createHash } from "node:crypto";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, vi } from "vitest";
import { purgeMachine } from "../../src/entries/scheduled-fn.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { ANY } from "../../src/modules/machines/machine-form.ts";
import { bodyOf, type Env, heartbeatBody, machineRowNow, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";
import { human, INC, MCH as WORLD_MCH, OWNER as WORLD_OWNER, world } from "./world.ts";

// PC の要求が進める変化の印（docs/nd-factory/detail/database.md の「変化の印の行」「印を進める場所」）。
// フィーチャートグル change_marks によらず進むので、どのテストも切り替えない

const isoOf = (ms: number) => new Date(ms).toISOString();
const PK = `MACHINE#${MCH}`;
const markOf = (e: Env) => e.table.row("local", { pk: PK, sk: "MARK" });
// 印の行の、番号の列だけ
const numbersOf = (e: Env) => Object.fromEntries(Object.entries(markOf(e) ?? {}).filter(([column, value]) => typeof value === "number" && !["version", "schema_version"].includes(column)));

const talk = (container_id: string, at: number, over: object = {}) => ({ container_id, session_id: "talk-0", name: "acme の実装", role: "organizer", started_at: isoOf(NOW), open_questions: [], state: { kind: "working", at: isoOf(at) }, ...over });
const status = (container_id: string, percent: number) => ({ container_id, session_id: "talk-0", read_at: isoOf(NOW), status: { schema: 1, context: { used_percentage: percent } } });

/** 続けて要求を送る PC */
async function pc(first: object) {
  const e = await newEnv();
  let { token, nonce } = await register(e, first as Record<string, unknown>);
  const post = async (path: string, ms: number, body: object) => {
    e.clock.ms = NOW + ms;
    const response = await send(e, { path: `/v1/machine/${path}`, body, token, nonce });
    expect(response.statusCode).toBe(200);
    nonce = serverNonceOf(response) || nonce;
    token = String(bodyOf(response)["token"] ?? token);
    return bodyOf(response);
  };
  return { e, post, beat: (ms: number, over: object) => post("heartbeats/create", ms, heartbeatBody(over as Record<string, unknown>)) };
}

describe("ハートビートと変化の印", () => {
  const same = (ms: number, over: object = {}) => ({
    sessions: [talk("dev-0", NOW + ms)],
    statuses: [status("dev-0", 10)],
    places: [{ container_id: "dev-0", container_name: "acme-dev", state: "running", last_seen_at: isoOf(NOW + ms) }],
    containers: { state: "ready", sessions: [], free_memory_bytes: 1024 },
    ...over,
  });

  it("中身の同じハートビートでは、時刻だけが進み、番号は進まない", async () => {
    const { e, beat } = await pc(same(0));
    await beat(2_000, same(2_000));
    const before = numbersOf(e);
    expect(before).toMatchObject({ machines: expect.any(Number), status: 1, "s#dev-0": expect.any(Number) });
    // 60 秒を過ぎた回は、会話の行の確かめた時刻も書く
    for (const ms of [4_000, 70_000]) await beat(ms, same(ms));
    expect(numbersOf(e)).toEqual(before);
    expect(markOf(e)).toMatchObject({ user_id: OWNER, last_heartbeat_at: isoOf(NOW + 70_000) });
  });

  it("変わった中身に当たる番号だけが進み、止まった置き場の会話の番号は外れる", async () => {
    const { e, beat } = await pc(same(0));
    await beat(2_000, same(2_000));
    const before = numbersOf(e);
    await beat(4_000, same(4_000, { sessions: [talk("dev-0", NOW + 4_000, { state: { kind: "waiting", at: isoOf(NOW + 4_000) } })] }));
    const talked = numbersOf(e);
    expect(talked["s#dev-0"]).not.toBe(before["s#dev-0"]);
    expect({ ...talked, "s#dev-0": 0 }).toEqual({ ...before, "s#dev-0": 0 });

    await beat(6_000, same(6_000, { sessions: [], statuses: [status("dev-0", 20)], places: [] }));
    expect(numbersOf(e)).toMatchObject({ status: talked["status"]! as number + 1, machines: talked["machines"]! as number + 1 });
    expect(markOf(e)).not.toHaveProperty("s#dev-0");
  });

  it("会話と状態が上限の数まで変わっても、印の行を含めてどのトランザクションも 100 件を超えず、すべての行が書かれて番号が進む", async () => {
    const ids = Array.from({ length: 50 }, (_, n) => `dev-${n}`);
    const { e, beat } = await pc({});
    const sent = e.table.transactions.length;
    await beat(2_000, { sessions: ids.map((id) => talk(id, NOW)), statuses: ids.slice(0, STATUS_BATCH_MAX).map((id) => status(id, 10)) });
    const sizes = e.table.transactions.slice(sent).map((items) => withMarks(items).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRANSACT_MAX_ITEMS);
    for (const id of ids) {
      expect(e.table.row("local", { pk: PK, sk: `SESSION#${id}#talk-0` })).toBeDefined();
      expect(markOf(e)).toHaveProperty(`s#${id}`);
    }
    for (const id of ids.slice(0, STATUS_BATCH_MAX)) {
      expect(e.table.row("local", { pk: PK, sk: `STATUS#${id}#talk-0` })).toBeDefined();
      expect(e.table.row("local", { pk: PK, sk: `MARK#${id}` })).toMatchObject({ usage: 1 });
    }
  });

  // 現状固定（#3816）。会話と状態だけでは 1 つに収まるので、一緒に書く知らせの行を足して 2 つに分ける
  it("先に確定する分の条件が外れたら 409 にし、残りの分を書かず、PC の行を変えない", async () => {
    const ids = Array.from({ length: 50 }, (_, n) => `dev-${n}`);
    const e = await newEnv();
    const told = Array.from({ length: 20 }, (_, n): TransactItem => ({ table: "local", op: "delete", key: { pk: PK, sk: `TOLD#${n}` }, condition: ANY, onConflict: "fail" }));
    const approvals = { ...createApprovalMachineRoutes({ github: null }), malformedAsks: async () => ({ set: {}, writes: told }) };
    const report = heartbeatBody({ sessions: ids.map((id) => talk(id, NOW)), statuses: ids.slice(0, STATUS_BATCH_MAX).map((id) => status(id, 10)) });
    const { token, nonce } = await register(e, {});
    const before = machineRowNow(e);
    const conflict = new TransactionCanceledException({ $metadata: {}, message: "外れた", CancellationReasons: [{ Code: "ConditionalCheckFailed" }] });
    const write = vi.spyOn(e.deps.db, "transactWrite").mockRejectedValueOnce(conflict);
    const handler = createMachineHandler(e.deps, createLocalMachineRoutes(e.localDeps), approvals);
    const response = await send({ ...e, handler }, { path: "/v1/machine/heartbeats/create", body: report, token, nonce });
    expect(response.statusCode).toBe(409);
    expect(write).toHaveBeenCalledTimes(1);
    expect(machineRowNow(e)).toEqual(before);
  });
});

describe("会話の本文と変化の印", () => {
  const body = new TextEncoder().encode("acme");
  const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
  const chunk = (container_id: string) => ({ file_id: "0123456789abcdef-0", container_id, session_id: "talk-0", role: "organizer", offset: 0, length: body.length, sha256: sha(body), prev_tail_sha256: "", read_at: isoOf(NOW), body: Buffer.from(body).toString("base64") });

  it("本文が届いたセッションの talk だけが進み、印は会話の行と同じ期限で消える", async () => {
    const { e, post, beat } = await pc({ sessions: [talk("dev-0", NOW), talk("dev-1", NOW)] });
    await beat(2_000, { sessions: [talk("dev-0", NOW), talk("dev-1", NOW)] });
    const before = numbersOf(e);
    await post("local_messages/create", 3_000, { chunks: [chunk("dev-0")] });
    expect(e.table.row("local", { pk: PK, sk: "MARK#dev-0" })).toMatchObject({ talk: 1, user_id: OWNER, expire_at: e.table.row("local", { pk: PK, sk: "SESSION#dev-0#talk-0" })?.["expire_at"] });
    expect(e.table.row("local", { pk: PK, sk: "MARK#dev-1" })).toBeUndefined();
    expect(numbersOf(e)).toEqual(before);
  });

  it("上限の数の状態と一緒に届いても、印の行を含めて 100 件を超えず、すべての行と本文が書かれる", async () => {
    const ids = Array.from({ length: STATUS_BATCH_MAX }, (_, n) => `dev-${n}`);
    const { e, post } = await pc({});
    const sent = e.table.transactions.length;
    const { results } = await post("local_messages/create", 2_000, { chunks: [chunk("dev-0")], statuses: ids.map((id) => status(id, 10)) });
    expect(results).toMatchObject([{ result: "stored" }]);
    expect(Math.max(...e.table.transactions.slice(sent).map((items) => withMarks(items).length))).toBeLessThanOrEqual(TRANSACT_MAX_ITEMS);
    for (const id of ids) expect(e.table.row("local", { pk: PK, sk: `STATUS#${id}#talk-0` })).toBeDefined();
    expect(e.table.row("local", { pk: PK, sk: "MARK#dev-0" })).toMatchObject({ talk: 1, usage: 1 });
  });
});

it("PC の登録を外すと PC の印が消え、片付けの後にはセッションの印も残らない", async () => {
  const w = world();
  const common = { schema_version: 1, version: 1, incarnation: INC, machine_id: WORLD_MCH, user_id: WORLD_OWNER } as const;
  w.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: WORLD_OWNER, active: 1 }));
  w.table.seed("local", writeRow(machineMarkCodec, { ...common, machines: 3 }));
  w.table.seed("local", writeRow(sessionMarkCodec, { ...common, container_id: "dev-0", talk: 2, expire_at: Math.floor(NOW / 1_000) + 86_400 }));
  const marks = () => w.table.rows("local").filter(({ pk, sk }) => pk === `MACHINE#${WORLD_MCH}` && String(sk).startsWith("MARK")).map(({ sk }) => sk);
  expect(marks()).toEqual(["MARK", "MARK#dev-0"]);

  expect(await w.call(human(WORLD_OWNER), "machines.delete", { machine_id: WORLD_MCH, removal_kind: "no_longer_used" })).toMatchObject({ ok: true });
  expect(marks()).toEqual(["MARK#dev-0"]);

  const log = createLogger({ request_id: "scheduled", fn: "scheduled-fn", endpoint: "scheduled" }, () => {});
  // 片付けの後始末のうち、印にかかわらない外の部分は何もしない
  const nothing = async () => {};
  const deps = { db: w.db, clock: createClock(() => w.now.ms), log, closeApprovals: nothing, closeEditors: nothing, removeCarries: nothing, purgeLeftConsultations: nothing };
  expect(await purgeMachine(deps as unknown as Parameters<typeof purgeMachine>[0], WORLD_MCH, () => 60_000)).toBe("done");
  expect(marks()).toEqual([]);
});
