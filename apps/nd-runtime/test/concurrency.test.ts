import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { allot, applyLimit, type ContainerLoad, limitsOf, loadOf, machineDefault, readDockerMemory } from "../src/concurrency.ts";

// 同時実行の上限（#628。runner.md の「同時実行の上限」）。コンテナごととマシン全体の 2 段で、実行中だけを数える

const GIB = 1024 ** 3;
const load = (id: string, running: number | null, waiting: number, over: Partial<ContainerLoad> = {}): ContainerLoad => ({ id, running, waiting, limit: null, planned: true, ...over });
const total = (limits: ReadonlyMap<string, number>): number => [...limits.values()].reduce((a, b) => a + b, 0);
const none = new Map<string, number>();

/** 割り当てのとおりに、各コンテナが待ちから新しく始めた後の実行中の数 */
const startedTo = (loads: readonly ContainerLoad[], limits: ReadonlyMap<string, number>): Map<string, number> =>
  new Map(loads.map((l) => [l.id, Math.max(l.running ?? 0, Math.min(limits.get(l.id) ?? 0, (l.running ?? 0) + l.waiting))]));

describe("マシン全体の既定", () => {
  it("メモリの量から決まり、20 を超えず、1 を下回らない", () => {
    expect(machineDefault(8 * GIB)).toBe(4);
    expect(machineDefault(7.7 * GIB)).toBe(4);
    expect(machineDefault(16 * GIB)).toBe(12);
    expect(machineDefault(24 * GIB)).toBe(20);
    expect(machineDefault(64 * GIB)).toBe(20);
    expect(machineDefault(4 * GIB)).toBe(1);
    expect(machineDefault(2 * GIB)).toBe(1);
    // 読めなければ 20
    expect(machineDefault(null)).toBe(20);
    expect(machineDefault(0)).toBe(20);
  });

  it("フロントで決めた値は、メモリから決める既定より優先する。決めていなければコンテナごとは 5", () => {
    expect(limitsOf({ container: null, machine: null }, 8 * GIB)).toEqual({ container: 5, machine: 4 });
    expect(limitsOf({ container: 3, machine: 30 }, 8 * GIB)).toEqual({ container: 3, machine: 30 });
  });
});

describe("割り当て", () => {
  it("複数のコンテナの合計が、新しく始める分ではマシン全体の上限を超えない", () => {
    const loads = [load("a", 0, 10), load("b", 2, 10), load("c", 1, 10), load("d", 0, 0)];
    const { limits } = allot(loads, { container: 5, machine: 8 }, none, null);
    expect(total(limits)).toBe(8);
    expect([...startedTo(loads, limits).values()].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(8);
    for (const value of limits.values()) expect(value).toBeLessThanOrEqual(5);
    // スロットが余っていても、コンテナごとの上限と待っている数を超えては渡さない
    const roomy = allot([load("a", 1, 2), load("b", 0, 9)], { container: 5, machine: 20 }, none, null);
    expect(Object.fromEntries(roomy.limits)).toEqual({ a: 3, b: 5 });
  });

  it("承認待ちと失敗は数えない。実行中の数だけを使う", () => {
    const queue = {
      status_version: "1",
      state: "running",
      concurrency: 5,
      running: 1,
      items: [
        { kind: "issue", repo: "web", name: "#1", result: "running", reason: null, title: null, position: null, waits: null },
        { kind: "issue", repo: "web", name: "#2", result: "waiting_approval", reason: null, title: null, position: null, waits: null },
        { kind: "issue", repo: "web", name: "#3", result: "failed", reason: null, title: null, position: null, waits: null },
        { kind: "issue", repo: "web", name: "#4", result: "queued", reason: null, title: null, position: 1, waits: null },
      ],
      runs: [],
    } as SessionQueue;
    expect(loadOf("a", queue)).toEqual({ id: "a", running: 1, waiting: 1, limit: 5, planned: true });
    // キューの無い版は、ndf run の実行中を数え、上限を渡さない
    const plain = { ...queue, state: null, concurrency: null, running: null, items: [], runs: [{ repo: "web", issue: 9, result: "running", step: null, reason: null, pr: null, usd: 0, started_at: null, updated_at: "2026-01-02T00:00:00.000Z", steps: null }] } as SessionQueue;
    expect(loadOf("b", plain)).toEqual({ id: "b", running: 1, waiting: 0, limit: null, planned: false });
    const { limits } = allot([loadOf("a", queue), loadOf("b", plain)], { container: 5, machine: 3 }, none, null);
    expect(Object.fromEntries(limits)).toEqual({ a: 2, b: 1 });
  });

  it("復活による超過を許し、その間は新しく始めない", () => {
    // a は再開で 7 件が動いている。コンテナごと 5・マシン全体 8 を超えても、上限は実行中の数にして止めない
    const loads = [load("a", 7, 3), load("b", 2, 4)];
    const { limits } = allot(loads, { container: 5, machine: 8 }, none, null);
    expect(Object.fromEntries(limits)).toEqual({ a: 7, b: 2 });
    expect(startedTo(loads, limits)).toEqual(new Map([["a", 7], ["b", 2]]));
    // 超過が解けたら、また渡す
    const after = allot([load("a", 4, 3), load("b", 2, 4)], { container: 5, machine: 8 }, none, null);
    expect(total(after.limits)).toBe(8);
  });

  it("待っているコンテナに、空きが順に回る", () => {
    const loads = [load("a", 2, 5), load("b", 2, 5), load("c", 2, 5)];
    const limits = { container: 5, machine: 7 };
    // 空きは 1 つ。前に渡した次のコンテナへ渡す
    const first = allot(loads, limits, none, null);
    expect(Object.fromEntries(first.limits)).toEqual({ a: 3, b: 2, c: 2 });
    const second = allot(loads, limits, none, first.last);
    expect(Object.fromEntries(second.limits)).toEqual({ a: 2, b: 3, c: 2 });
    const third = allot(loads, limits, none, second.last);
    expect(Object.fromEntries(third.limits)).toEqual({ a: 2, b: 2, c: 3 });
    const fourth = allot(loads, limits, none, third.last);
    expect(Object.fromEntries(fourth.limits)).toEqual({ a: 3, b: 2, c: 2 });
    // 空きが多ければ、1 つずつ順に配って偏らせない
    const even = allot([load("a", 0, 9), load("b", 0, 9), load("c", 0, 9)], { container: 5, machine: 10 }, none, null);
    expect([...even.limits.values()].sort()).toEqual([3, 3, 4]);
  });

  it("nd ランタイムを起こし直しても、数え直して正しい", () => {
    const loads = [load("a", 2, 3, { limit: 4 }), load("b", 1, 6, { limit: 3 }), load("c", null, 0, { limit: 3 })];
    const limits = { container: 5, machine: 10 };
    const before = allot(loads, limits, new Map([["a", 4], ["b", 3], ["c", 3]]), "b");
    // 起こし直すと覚えていた割り当ては消える。読めたコンテナは実行中の数から、読めないコンテナはキューの上限から数え直す
    const after = allot(loads, limits, none, null);
    expect(total(after.limits)).toBe(total(before.limits));
    expect(total(after.limits)).toBeLessThanOrEqual(10);
    expect(after.limits.get("c")).toBe(3);
    // 読めないコンテナは、前に渡した数だけ使っているとみなし、変えない
    expect(allot(loads, limits, new Map([["c", 5]]), null).limits.get("c")).toBe(5);
    expect(allot([load("c", null, 0)], limits, none, null).limits.get("c")).toBe(5);
  });
});

describe("コマンド", () => {
  it("Docker が使えるメモリを読み、読めなければ null", async () => {
    const calls: (readonly string[])[] = [];
    const docker = (stdout: string, code = 0): CommandRunner => async (args) => (calls.push(args), { code, stdout, stderr: "" });
    expect(await readDockerMemory(docker("8589934592\n"))).toBe(8 * GIB);
    expect(calls[0]).toEqual(["info", "--format", "{{.MemTotal}}"]);
    expect(await readDockerMemory(docker("", 1))).toBeNull();
    expect(await readDockerMemory(docker("x"))).toBeNull();
    expect(await readDockerMemory(async () => Promise.reject(new Error("ENOENT")))).toBeNull();
  });

  it("スーパーバイザーが居るときだけ、上限を引数で渡す", async () => {
    const calls: (readonly string[])[] = [];
    const docker = (code: number): CommandRunner => async (args) => (calls.push(args), { code, stdout: "", stderr: "" });
    expect(await applyLimit(docker(0), "nd-abc", 3, "supervisor")).toBe("applied");
    const args = calls[0]!;
    expect(args.slice(0, 4)).toEqual(["exec", "nd-abc", "sh", "-c"]);
    expect(args[4]).toContain('"$2" --concurrency "$1" --detach');
    expect(args[4]).toContain(".metrics.runner != null");
    expect(args.slice(5)).toEqual(["sh", "3", "supervisor"]);
    expect(await applyLimit(docker(3), "nd-abc", 3, "supervisor")).toBe("no_runner");
    expect(await applyLimit(docker(1), "nd-abc", 3, "supervisor")).toBe("failed");
  });
});
