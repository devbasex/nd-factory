// @vitest-environment node
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { describe, expect, it } from "vitest";
import { type CpuHigh, cpuHighAfter, isStatusStale, type StatusPart, warningsOf } from "../src/screens/status/status-judgement.ts";
import type { StatusView } from "../src/screens/status/status-timing.ts";

// 「ステータス」パネルの、注意にする条件と古さの境（docs/nd-factory/detail/machine-status.md の「注意と古さ」）

const T0 = Date.parse("2026-01-02T00:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();
const QUIET = { memory: null, swap: null } as const;

/** [秒, 稼働率] の順に受けた後の、CPU が注意か */
function isCpuWarned(samples: readonly (readonly [number, number | null])[]): boolean {
  const high = samples.reduce<CpuHigh>((before, [seconds, percent]) => cpuHighAfter(before, { measured_at: at(seconds), cpu: percent === null ? null : { used_percent: percent, cores: 8 } }), null);
  return warningsOf(QUIET, high).cpu;
}

describe("注意にする条件", () => {
  it.each([
    ["85% が 60 秒続いた", [[0, 85], [30, 90], [60, 85]], true],
    ["59 秒しか続いていない", [[0, 85], [30, 90], [59, 85]], false],
    ["84.9% が混ざった", [[0, 95], [30, 84.9], [60, 95]], false],
    ["途中で測れなかった", [[0, 95], [30, null], [60, 95]], false],
    ["今は下がった", [[0, 95], [30, 95], [60, 95], [70, 10]], false],
    ["間が 60 秒を超えて空いた", [[0, 95], [61, 95]], false],
    ["1 回だけ", [[0, 100]], false],
  ] as const)("CPU: %s", (_name, samples, expected) => {
    expect(isCpuWarned(samples)).toBe(expected);
  });

  const memory = (available: number) => ({ available_bytes: available, total_bytes: 1_000 });
  const swap = (used: number, total = 1_000) => ({ used_bytes: used, total_bytes: total });
  it.each([
    ["空きメモリが 10% ちょうど", memory(100), swap(1_000), { memory: false, swap: false }],
    ["空きメモリが 10% 未満で、Swap は 80% 未満", memory(99), swap(799), { memory: true, swap: false }],
    ["空きメモリが 10% 未満で、Swap が 80%", memory(99), swap(800), { memory: true, swap: true }],
    ["Swap を持たない", memory(99), swap(0, 0), { memory: true, swap: false }],
    ["測れなかった", null, null, { memory: false, swap: false }],
    ["空きメモリだけを測れなかった", null, swap(1_000), { memory: false, swap: false }],
  ] as const)("メモリと Swap: %s", (_name, mem, swp, expected) => {
    expect(warningsOf({ memory: mem, swap: swp }, null)).toEqual({ ...expected, cpu: false, dockerMemory: false, dockerSwap: false });
    expect(warningsOf({ ...QUIET, docker: { memory: mem, swap: swp } }, null)).toEqual({ cpu: false, memory: false, swap: false, dockerMemory: expected.memory, dockerSwap: expected.swap });
  });

  it("Swap は、もう片方の所の空きメモリが少なくても注意にしない", () => {
    const status: Pick<MachineStatus, "memory" | "swap" | "docker"> = { memory: memory(99), swap: swap(0), docker: { memory: memory(500), swap: swap(900) } };
    expect(warningsOf(status, null)).toMatchObject({ memory: true, swap: false, dockerMemory: false, dockerSwap: false });
  });
});

describe("古い値", () => {
  const LIMITS: readonly (readonly [StatusPart, StatusView, number])[] = [
    ["light", "active", 1],
    ["light", "visible", 35],
    ["storage", "active", 15],
    ["storage", "visible", 15],
    ["heavy", "active", 90],
    ["heavy", "visible", 90],
  ];
  it.each(LIMITS)("%s は、%s なら %i 分を過ぎてから古い", (part, view, minutes) => {
    const isStaleAfter = (seconds: number) => isStatusStale(part, at(0), { online: true, view, now: T0 + seconds * 1_000 });
    expect([isStaleAfter(minutes * 60 - 1), isStaleAfter(minutes * 60), isStaleAfter(minutes * 60 + 1)]).toEqual([false, false, true]);
  });

  it.each(["light", "storage", "heavy"] as const)("つながっていない所有PC の %s は、測ったばかりでも古い", (part) => {
    expect(isStatusStale(part, at(0), { online: false, view: "active", now: T0 })).toBe(true);
  });
});
