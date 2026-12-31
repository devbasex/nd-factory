import { writeRow } from "@nd-factory/contracts/row-codec";
import { conversationColumn, machineMarkCodec, sessionMarkCodec } from "@nd-factory/contracts/rows/local/change-marks";
import { dispatch } from "@nd-factory/core/dispatch";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { NOW } from "./machine-harness.ts";
import { DAY, isoOf, loginOf, meterOf, pullRequest, realWorld, RUNNING, seedApprovals, seedInputs, seedQueues, seedSessions, sesOf } from "./read-units-harness.ts";
import { BEAT_MS, pcOf } from "./short-heartbeat-harness.ts";
import { INC, MCH, MCH2, OWNER, T0, world } from "./world.ts";

// 変化が無い 1 時間の読み取り単位の上限（docs/nd-factory/change-marks.md の「変化が無いときの 1 時間」、#3579）。
// ページが送る操作は apps/web/test/idle-hour.test.tsx がフロントを 1 時間動かして数え、fixtures/idle-hours.json と照らす。ここでは、その一覧を API の処理に流す

type Sent = { readonly operation: string; readonly items: readonly object[]; readonly count: number };
const HOURS = JSON.parse(readFileSync(new URL("../../../../packages/contracts/test/fixtures/idle-hours.json", import.meta.url), "utf8")) as Readonly<Record<string, readonly Sent[]>>;

/** 検証環境の実測に近いデータに、変わらない印を足す */
async function idleWorld() {
  const w = realWorld({ pullRequest });
  await seedApprovals(w);
  seedInputs(w, 50);
  seedQueues(w);
  const base = { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER } as const;
  for (const machine_id of [MCH, MCH2]) {
    const talks = machine_id === MCH ? Array.from({ length: RUNNING }, (_, n) => [conversationColumn(sesOf(n)), 1]) : [];
    w.table.seed("local", { ...writeRow(machineMarkCodec, { ...base, machine_id, machines: 1, containers: 1, status: 1, queues: 1, approvals: 1, asks: 1, last_heartbeat_at: isoOf(T0) }), ...Object.fromEntries(talks) });
  }
  w.table.seed("local", writeRow(sessionMarkCodec, { ...base, machine_id: MCH, container_id: sesOf(0), talk: 1, usage: 1, inputs: 1, cards: 1 }));
  return w;
}

// 見込みは、会話を開いたページが 16,830 単位、ほかのページが 11,580 単位
it.each([
  ["会話を開いたページ", "conversation", 18_000],
  ["会話を開いていないページ", "other", 13_000],
])("変化が無い 1 時間に%sが読む量は、上限に収まる", async (_name, page, limit) => {
  const w = await idleWorld();
  const deps = { ...w.deps, auth: loginOf(w) };
  const meter = meterOf(w.db);
  const read = async ({ operation, items }: Sent): Promise<number> => {
    const before = meter.units;
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: "header.claims.signature", items: [...items], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    // 断られた要求は少ししか読まないので、合計に混ぜない
    expect(result, operation).toMatchObject({ kind: "items", items: items.map(() => ({ ok: true })) });
    return meter.units - before;
  };
  let total = 0;
  for (const sent of HOURS[page]!) total += (await read(sent)) * sent.count;
  expect(total).toBeGreaterThan(0);
  expect(total).toBeLessThanOrEqual(limit);
}, 30_000);

// 見込みは 11,719 単位。だれもトグルを切り替えていないときの値で数える
it("変化が無い 1 時間に、見ている間の PC 1 台が状態を送るために読む量は、上限に収まる", async () => {
  const w = world();
  // コンテナの行は、PC の報告を受けて分けた形へ移った後の形にする
  seedSessions(w.table, { machine_id: MCH, now: NOW, incarnation: INC }, 22, 0, true);
  seedInputs(w, 110, 110);
  const live = Array.from({ length: RUNNING }, (_, n) => sesOf(n));
  const sessions = live.map((container_id) => ({ container_id, session_id: "talk-0", name: "acme", role: "organizer", started_at: isoOf(NOW - DAY), state: { kind: "working", at: isoOf(NOW) } }));
  const pc = await pcOf(w, { report: { sessions, containers: { state: "ready", sessions: live.map((session_id) => ({ session_id, state: "running" })) } } });
  await pc.quiet();
  let total = 0;
  for (let sent = 0; sent < 3_600_000 / BEAT_MS; sent += 1) {
    expect((await pc.beat()).status).toBe(200);
    total += pc.read().units;
  }
  expect(total).toBeLessThanOrEqual(12_000);
}, 120_000);
