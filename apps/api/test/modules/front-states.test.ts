import { queueDigest, statusDigest } from "@nd-factory/contracts/front-states";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { localSessionCodec, type SessionQueue, sessionQueueCodec } from "@nd-factory/contracts/rows/local";
import { describe, expect, it, vi } from "vitest";
import { FULL_QUEUE, FULL_STATUS } from "../../../../packages/contracts/test/fixtures/front-states.ts";
import { pcOf } from "./short-heartbeat-harness.ts";
import { INC, MCH, SES, world } from "./world.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）のうち、セッションと会話の状態・計画と実行。
// nd ランタイムと同じ形のハートビートを 1 分ごとに送り、サーバーの行だけを変えて確かめる

const MINUTE = 60_000;
const TALK = "talk-1";
const INPUT_ID = "inp_01935b4e-7c2a-7d10-8f3e-000000000001";
const PK = `MACHINE#${MCH}`;
const QUEUE_KEY = { pk: PK, sk: `QUEUE#${SES}` };
const STATUS_KEY = { pk: PK, sk: `STATUS#${SES}#${TALK}` };
// 続けて 2 回の照らし（30 分）に、ハートビートの間隔の分を足した長さ
const FOUND_WITHIN = 31;

type Rec = { readonly record_id: string; readonly target: string; readonly found: number; readonly fixed: number; readonly asked: number };
type Fix = { readonly kind: string };
type Body = { readonly front_fixes_wanted?: readonly Fix[]; readonly front_records?: readonly Rec[] };

/** セッションが 1 つ動き、会話の状態と計画を送り終えた PC */
async function pc({ isOn = true, queue = FULL_QUEUE, status = FULL_STATUS }: { readonly isOn?: boolean; readonly queue?: SessionQueue; readonly status?: LocalSessionStatus } = {}) {
  const w = world();
  w.session();
  const at = await pcOf(w, { features: ["front_check"], report: { containers: { state: "ready", sessions: [{ session_id: SES, state: "running" }] } } });
  at.flag("front_check", isOn);
  const digests = { version: 1, statuses: [{ container_id: SES, session_id: TALK, digest: statusDigest(status) }], queues: [{ session_id: SES, digest: queueDigest(queue) }] };
  const report = { front_unsettled: { inputs: [], answers: [] }, front_digests: digests };
  const sent = {
    state: { statuses: [{ container_id: SES, session_id: TALK, status, read_at: new Date(w.now.ms).toISOString() }] },
    queue: { queues: [{ session_id: SES, queue }] },
  };
  let taken: string[] = [];
  const beat = async (over: object = {}): Promise<Body> => {
    const reply = await at.beat({ ...report, ...over, ...(taken.length === 0 ? {} : { front_records_taken: taken }) }, MINUTE);
    expect(reply.status).toBe(200);
    taken = ((reply.body as Body).front_records ?? []).map(({ record_id }) => record_id);
    return reply.body as Body;
  };
  const minutes = async (count: number, over: object = {}): Promise<Body[]> => {
    const bodies: Body[] = [];
    for (let n = 0; n < count; n += 1) bodies.push(await beat(over));
    return bodies;
  };
  await beat({ ...sent.state, ...sent.queue });
  const row = (key: typeof QUEUE_KEY) => w.table.row("local", key)!;
  /** サーバーの行だけがずれる */
  const drift = {
    state: () => w.table.seed("local", { ...row(STATUS_KEY), status: { ...FULL_STATUS, effort: "low" } }),
    queue: () => w.table.seed("local", { ...row(QUEUE_KEY), queue: { ...(row(QUEUE_KEY)["queue"] as object), running: 9 } }),
  };
  const watch = () => w.table.row("local", { pk: PK, sk: "FRONTCHECK" });
  return { ...at, w, sent, digests, beat, minutes, row, drift, watch };
}
const recordsOf = (bodies: readonly Body[]) => bodies.flatMap(({ front_records = [] }) => front_records);
const fixesOf = (bodies: readonly Body[]) => bodies.flatMap(({ front_fixes_wanted = [] }) => front_fixes_wanted);
const sumOf = (bodies: readonly Body[], kind: "found" | "fixed") => recordsOf(bodies).reduce((sum, record) => sum + record[kind], 0);

/** オーガナイザーの会話を置く */
const organizer = (w: ReturnType<typeof world>, over: object = {}) =>
  w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "organizer", role: "organizer", started_at: new Date(w.now.ms).toISOString(), files: {}, next_seq: 0, expire_at: Math.floor(w.now.ms / 1000) + 90 * 86_400, ...over } as never));

const DRIFTS = [
  { name: "会話の状態", key: "state", target: "session" },
  { name: "計画と実行", key: "queue", target: "queue" },
] as const;

describe("食い違いを見つけ、直す", () => {
  it.each(DRIFTS)("$name の行がずれると 30 分のうちに見つけ、送り直させて、照らし直した回に直ったと残す", async ({ key, target }) => {
    const at = await pc();
    at.drift[key]();
    const bodies = await at.minutes(FOUND_WITHIN);
    expect(recordsOf(bodies)).toMatchObject([{ session_id: SES, target, reason: "differs", found: 1, fixed: 0 }]);
    expect(fixesOf(bodies)).toEqual([{ kind: key, session_id: SES }]);

    // 送り直しただけでは、直ったとしない
    const resent = await at.beat(at.sent[key]);
    expect(recordsOf([resent])).toEqual([]);
    const after = await at.minutes(15);
    expect(recordsOf(after)).toMatchObject([{ target, found: 0, fixed: 1 }]);
    expect(at.watch()?.["candidates"]).toBeUndefined();
  });

  it.each(DRIFTS)("$name の行が消えても見つける。送り直されなければ、2 回まで頼む", async ({ key, target }) => {
    const at = await pc();
    await at.w.db.transactWrite([{ table: "local", op: "delete", key: key === "state" ? STATUS_KEY : QUEUE_KEY, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
    const bodies = await at.minutes(90);
    // 直らなければ、頼む会話が無いので持ち主に知らせる
    expect(recordsOf(bodies)).toMatchObject([{ target, found: 1, fixed: 0, noticed: 0 }, { target, found: 0, fixed: 0, noticed: 1 }]);
    expect(fixesOf(bodies)).toEqual([{ kind: key, session_id: SES }, { kind: key, session_id: SES }]);
  });

  it("セッションの行が PC のコンテナの状態と違ったままだと見つけ、合うと直ったと残す", async () => {
    const at = await pc();
    const { transactWrite } = at.w.db;
    // 止まったことを、セッションの行に書けない
    const failing = vi.spyOn(at.w.db, "transactWrite").mockImplementation(async (items) => {
      if (items.some(({ key }) => key.sk === `CONTAINER#${SES}`)) throw new Error("acme");
      return await transactWrite(items);
    });
    const stopped = { containers: { state: "ready", sessions: [{ session_id: SES, state: "stopped" }] } };
    const bodies = await at.minutes(FOUND_WITHIN, stopped);
    expect(at.container(SES)["state"]).toBe("running");
    expect(recordsOf(bodies)).toMatchObject([{ target: "session", reason: "differs", found: 1 }]);
    // 実際のコンテナは止まっているので、直らなくても会話を始め直さず、持ち主に知らせる
    organizer(at.w, { state: { kind: "ended", at: new Date(at.w.now.ms).toISOString() } });
    await at.minutes(31, stopped);
    expect(at.container(SES)["generation"]).toBe(1);
    expect(at.w.table.rows("notices").filter(({ kind }) => kind === "front")).toHaveLength(1);
    failing.mockRestore();
    expect(sumOf(await at.minutes(16, stopped), "fixed")).toBe(1);
    expect(at.container(SES)["state"]).toBe("stopped");
  });

  it("直らなければ、両側の値を書いた文で会話へ頼む", async () => {
    const at = await pc();
    organizer(at.w);
    at.drift.queue();
    const bodies = await at.minutes(62);
    const asks = at.w.table.rows("local").filter(({ origin }) => origin === "ask_conversation") as unknown as { answers: string[] }[];
    expect(asks).toHaveLength(1);
    const digests = asks[0]!.answers[0]!.match(/要約値 [0-9a-f]+/g) ?? [];
    expect([digests.length, new Set(digests).size]).toEqual([2, 2]);
    expect(recordsOf(bodies).map(({ asked }) => asked)).toEqual([0, 1]);
  });

  it("一時停止中のセッションの計画も照らす", async () => {
    const at = await pc();
    const paused = { containers: { state: "ready", sessions: [{ session_id: SES, state: "paused" }] } };
    await at.beat(paused);
    at.drift.queue();
    expect(sumOf(await at.minutes(FOUND_WITHIN, paused), "found")).toBe(1);
  });
});

describe("食い違いと数えないもの", () => {
  it("すべての項目を持つ値も、送った値と行の値の要約値が同じになる", async () => {
    const at = await pc();
    expect(queueDigest(at.row(QUEUE_KEY)["queue"] as SessionQueue)).toBe(queueDigest(FULL_QUEUE));
    expect(statusDigest(at.row(STATUS_KEY)["status"] as LocalSessionStatus)).toBe(statusDigest(FULL_STATUS));
    const bodies = await at.minutes(60);
    expect([recordsOf(bodies), fixesOf(bodies), at.watch()?.["candidates"]]).toEqual([[], [], undefined]);
  });

  it("題を読めなかった計画に、API が前の題を残しても同じになる", async () => {
    const untitled = { ...FULL_QUEUE, items: FULL_QUEUE.items.map((item) => ({ ...item, title: null })), runs: FULL_QUEUE.runs.map(({ title: _title, ...run }) => run) };
    const at = await pc();
    const report = { front_digests: { ...at.digests, queues: [{ session_id: SES, digest: queueDigest(untitled) }] } };
    await at.beat({ ...report, queues: [{ session_id: SES, queue: untitled }] });
    expect(at.row(QUEUE_KEY)["queue"]).toMatchObject({ items: [{ title: "作業の題" }], runs: [{ title: "実行の題" }] });
    expect(sumOf(await at.minutes(FOUND_WITHIN, report), "found")).toBe(0);
  });

  it("要約値の作り方の版が違えば、値が違っても比べない", async () => {
    const at = await pc();
    at.drift.state();
    at.drift.queue();
    const bodies = await at.minutes(60, { front_digests: { ...at.digests, version: 2 } });
    expect([recordsOf(bodies), fixesOf(bodies), at.watch()?.["candidates"]]).toEqual([[], [], undefined]);
  });

  it("トグルが Off の間は、食い違っていても見つけた数に入れず、送り直しも頼まない", async () => {
    const at = await pc({ isOn: false });
    at.drift.state();
    at.drift.queue();
    const bodies = await at.minutes(60);
    expect([recordsOf(bodies), fixesOf(bodies), at.watch(), at.mark()["front_states_checked_at"]]).toEqual([[], [], undefined, undefined]);
  });

  it("要約値を送らない nd ランタイムでは数えず、送り直しも頼まない。文の照らしは、要約値があるときと同じ", async () => {
    const seen = async (over: object) => {
      const at = await pc();
      // 受け取ったと知らせる文の行が、結果の来た後になっている
      at.w.table.seed("local", { schema_version: 2, version: 1, incarnation: INC, pk: PK, sk: `INPUT#${INPUT_ID}`, machine_id: MCH, input_id: INPUT_ID, container_id: SES, session_id: TALK, question_id: null, answers: ["続けて"], state: "delivered", created_at: new Date(at.w.now.ms).toISOString(), expire_at: Math.floor(at.w.now.ms / 1000) + 86_400 });
      at.drift.queue();
      const bodies = await at.minutes(60, { front_unsettled: { inputs: [INPUT_ID], answers: [] }, ...over });
      return recordsOf(bodies).filter(({ found }) => found > 0).map(({ target, found }) => [target, found]);
    };
    expect(await seen({ front_digests: undefined })).toEqual([["talk", 1]]);
    expect(await seen({})).toEqual([["talk", 1], ["queue", 1]]);
  });

  it("結果整合の読みが古い値を返しても、強い整合で読み直して一致すれば数えない", async () => {
    const at = await pc();
    const { get } = at.w.db;
    const old = writeRow(sessionQueueCodec, { ...at.row(QUEUE_KEY), queue: { ...FULL_QUEUE, running: 0 } } as never);
    let stale = 0;
    vi.spyOn(at.w.db, "get").mockImplementation(async (table, key, consistent) => (key.sk === QUEUE_KEY.sk && !consistent ? ((stale += 1), old as never) : get(table, key, consistent)));
    expect(sumOf(await at.minutes(60), "found")).toBe(0);
    expect(stale).toBeGreaterThan(0);
  });

  it("見つけた後に会話が終わって比べる相手が無くなれば、直ったと数えずに外す", async () => {
    const at = await pc();
    at.drift.state();
    await at.minutes(FOUND_WITHIN);
    const bodies = await at.minutes(16, { front_digests: { ...at.digests, statuses: [] } });
    expect(sumOf(bodies, "fixed")).toBe(0);
    expect(at.watch()?.["candidates"]).toBeUndefined();
  });

  it.each(DRIFTS)("$name が上限で切られて載らなかった回は、無くなったとも直ったともせずに残し、載った回に直ったと数える", async ({ key }) => {
    const at = await pc();
    at.drift[key]();
    await at.minutes(FOUND_WITHIN);
    const cut = await at.minutes(16, { front_digests: { ...at.digests, statuses: [], queues: [], partial: true } });
    expect(sumOf(cut, "fixed")).toBe(0);
    expect(at.watch()?.["candidates"]).toHaveLength(1);
    await at.beat(at.sent[key]);
    expect(sumOf(await at.minutes(16), "fixed")).toBe(1);
  });
});
