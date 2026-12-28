import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageLogSender, logLineOf } from "../src/storage-log.ts";

// サーバーへ送る推移の行（#1763。docs/nd-factory/disk-space.md の「切断の間とつながり直した後」）

const MIN = 60_000;
const T0 = Date.parse("2026-12-21T12:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-storage-log-"));
  await mkdir(join(root, "storage"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const file = (date: string) => join(root, "storage", `storage-${date}.jsonl`);
const append = async (date: string, ...rows: object[]) => await appendFile(file(date), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
const sample = (ms: number, offline: boolean) => ({ type: "sample", at: at(ms), stage: "stop", ...(offline ? { offline: true } : {}), kind: "docker_engine_linux", free_bytes: 2_000_000_000, total_bytes: 500_000_000_000 });

describe("logLineOf", () => {
  it("届かない間の空きと出来事だけを送る行にし、つながっている間の空き・内訳・読めない行は送らない", () => {
    expect(logLineOf(JSON.stringify(sample(T0, true)))).toEqual({ type: "sample", at: at(T0), free_bytes: 2_000_000_000, total_bytes: 500_000_000_000, stage: "stop" });
    expect(logLineOf(JSON.stringify(sample(T0, false)))).toBeNull();
    expect(logLineOf(JSON.stringify({ type: "breakdown", at: at(T0), items: [] }))).toBeNull();
    expect(logLineOf(JSON.stringify({ type: "cleaned", at: at(T0), sessions: 2, test_containers: 3, failed: 0 }))).toEqual({ type: "cleaned", at: at(T0), sessions: 2, test_containers: 3, failed: 0 });
    expect(logLineOf('{"type":"sample","at":')).toBeNull();
  });
});

describe("createStorageLogSender", () => {
  it("初めて動くときは前からある記録を送らず、その後に書いた行を、サーバーが受けるまで送り直す", async () => {
    await append("2026-12-21", sample(T0 - 60 * MIN, true));
    let clock = T0;
    const sender = createStorageLogSender({ dir: root, now: () => clock });
    expect(await sender.next()).toBeNull();
    await append("2026-12-21", sample(T0 + MIN, true), sample(T0 + 2 * MIN, false), { type: "asleep", at: at(T0 + 3 * MIN), from: at(T0 + 2 * MIN) });
    clock = T0 + 4 * MIN;
    const first = await sender.next();
    expect(first?.lines.map((l) => l.type)).toEqual(["sample", "asleep"]);
    // 受けたと返らなければ、同じ行をもう一度送る
    expect((await sender.next())?.lines).toEqual(first?.lines);
    await sender.seen(first!.cursor);
    expect(await sender.next()).toBeNull();
    // 起こし直しても、送り終えた所から続ける
    await append("2026-12-21", { type: "cleaned", at: at(T0 + 5 * MIN), sessions: 1, test_containers: 0, failed: 0 });
    expect((await createStorageLogSender({ dir: root, now: () => clock }).next())?.lines.map((l) => l.type)).toEqual(["cleaned"]);
  });

  it("1 回に送る行に上限を設け、多ければ何回かに分ける", async () => {
    const sender = createStorageLogSender({ dir: root, now: () => T0 });
    await sender.next();
    await append("2026-12-21", ...Array.from({ length: 350 }, (_, k) => sample(T0 + k * 1000, true)));
    const first = await sender.next();
    expect(first?.lines).toHaveLength(300);
    await sender.seen(first!.cursor);
    expect((await sender.next())?.lines).toHaveLength(50);
  });

  it("日をまたいだら、前の日の残りを送ってから、0 時 10 分を過ぎて次の日のファイルへ移る", async () => {
    const late = Date.parse("2026-12-21T23:50:00.000Z");
    let clock = late;
    const sender = createStorageLogSender({ dir: root, now: () => clock });
    await sender.next();
    await append("2026-12-21", sample(late + MIN, true));
    await append("2026-12-22", sample(late + 12 * MIN, true));
    clock = late + 15 * MIN;
    const batch = await sender.next();
    expect(batch?.lines.map((l) => l.at)).toEqual([at(late + MIN)]);
    clock = late + 21 * MIN;
    expect((await sender.next())?.lines.map((l) => l.at)).toEqual([at(late + MIN), at(late + 12 * MIN)]);
  });
});
