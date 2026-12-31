import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import type { StatusView } from "./status-timing.ts";

// 「ステータス」パネルの、注意にする条件と、値が古いかの決め方（docs/nd-factory/detail/machine-status.md の「注意と古さ」）。
// ストレージの空きの注意は、測った値の段階をそのまま使うので、ここでは決めない

const CPU_HIGH_PERCENT = 85;
const CPU_HIGH_FOR_MS = 60_000;
/** 前の値からこれより長く空いたら、その間も高かったとはみなさない */
const CPU_GAP_MAX_MS = 60_000;
const MEMORY_LOW_PERCENT = 10;
const SWAP_HIGH_PERCENT = 80;

/** CPU が続けて高い間の、初めと最後に測った時刻（UNIX のミリ秒）。高くなければ null。@internal カード（#3838）がつなぐまで、テストだけが使う */
export type CpuHigh = { readonly since: number; readonly last: number } | null;

/** 値を受けるたびに、CPU が続けて高い間を延ばす。測れなかったときは途切れたとみなす。@internal カード（#3838）がつなぐまで、テストだけが使う */
export function cpuHighAfter(before: CpuHigh, { cpu, measured_at }: Pick<MachineStatus, "cpu" | "measured_at">): CpuHigh {
  if (cpu === null || cpu.used_percent < CPU_HIGH_PERCENT) return null;
  const at = Date.parse(measured_at);
  return before !== null && at - before.last <= CPU_GAP_MAX_MS ? { since: before.since, last: at } : { since: at, last: at };
}

type Memory = MachineStatus["memory"];
type Swap = MachineStatus["swap"];
const isMemoryLow = (memory: Memory): boolean => memory !== null && memory.available_bytes * 100 < memory.total_bytes * MEMORY_LOW_PERCENT;
// Swap は、いつもの作業でも多く使われる。同じ所の空きメモリも少ないときだけ注意にする
const isSwapHigh = (swap: Swap, memory: Memory): boolean => swap !== null && swap.total_bytes > 0 && swap.used_bytes * 100 >= swap.total_bytes * SWAP_HIGH_PERCENT && isMemoryLow(memory);

type StatusWarnings = Readonly<Record<"cpu" | "memory" | "swap" | "dockerMemory" | "dockerSwap", boolean>>;

/** 注意にする値。測れなかった値は注意にしない。@internal カード（#3838）がつなぐまで、テストだけが使う */
export function warningsOf({ memory, swap, docker }: Pick<MachineStatus, "memory" | "swap" | "docker">, cpuHigh: CpuHigh): StatusWarnings {
  const inDocker = docker ?? { memory: null, swap: null };
  return {
    cpu: cpuHigh !== null && cpuHigh.last - cpuHigh.since >= CPU_HIGH_FOR_MS,
    memory: isMemoryLow(memory),
    swap: isSwapHigh(swap, memory),
    dockerMemory: isMemoryLow(inDocker.memory),
    dockerSwap: isSwapHigh(inDocker.swap, inDocker.memory),
  };
}

/** 値の種類。light は頼むたびに測る値、storage はストレージの空き、heavy はコンテナと作業場所の大きさ。@internal カード（#3838）がつなぐまで、テストだけが使う */
export type StatusPart = "light" | "storage" | "heavy";
const MINUTE_MS = 60_000;
const LIGHT_STALE_MS: Readonly<Record<StatusView, number>> = { active: MINUTE_MS, visible: 35 * MINUTE_MS, hidden: 35 * MINUTE_MS };
const STALE_MS = { storage: 15 * MINUTE_MS, heavy: 90 * MINUTE_MS } as const;

/** 値が古いか。つながっていない所有PC の値は、測った時刻によらず古い。now は UNIX のミリ秒。@internal カード（#3838）がつなぐまで、テストだけが使う */
export function isStatusStale(part: StatusPart, measuredAt: string, { online, view, now }: { readonly online: boolean; readonly view: StatusView; readonly now: number }): boolean {
  return !online || now - Date.parse(measuredAt) > (part === "light" ? LIGHT_STALE_MS[view] : STALE_MS[part]);
}
