import { readFile } from "node:fs/promises";
import { cpus as readCpus } from "node:os";
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { createCommandRunner } from "./command.ts";

// 「ステータス」パネルの、PC 全体の CPU の稼働率・空きメモリ・Swap（docs/nd-factory/detail/machine-status.md の「測り方」）。
// Linux と WSL2 は /proc/meminfo、macOS は vm_stat と sysctl を読む。os.freemem() は、すぐ空けられる分を数えないので使わない

type Cpu = NonNullable<MachineStatus["cpu"]>;
export type MemoryLoad = { readonly memory: NonNullable<MachineStatus["memory"]>; readonly swap: NonNullable<MachineStatus["swap"]> };

export type MachineLoad = {
  /** 前に読んだときからの CPU の稼働率。前が無いか古ければ、少し空けて 2 回読む */
  cpu(): Promise<Cpu>;
  memory(): Promise<MemoryLoad["memory"]>;
  swap(): Promise<MemoryLoad["swap"]>;
};

type MachineLoadDeps = {
  readonly platform: string;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  /** テストは差し替える（既定は `os.cpus`） */
  readonly cpus?: () => readonly { readonly times: Readonly<Record<string, number>> }[];
  /** テストは差し替える（既定は `/proc/meminfo` を読む） */
  readonly meminfo?: () => Promise<string>;
  /** テストは差し替える（既定は macOS のコマンドを打つ） */
  readonly mac?: (command: "vm_stat" | "sysctl", args: readonly string[]) => Promise<string>;
};

/** 前に読んだ CPU の累計が無いとき、2 回目を読むまで空ける長さ */
const CPU_GAP_MS = 500;
/** 前に読んだ累計を使う長さ。パネルを閉じていた間の平均を、今の稼働率として出さない */
const CPU_KEEP_MS = 60_000;
const MAC_TIMEOUT_MS = 5_000;
const KIB = 1024;
const MIB = 1024 ** 2;

/** 正規表現の 1 つ目のかっこの数。無ければ投げる */
const numberIn = (text: string, pattern: RegExp): number => {
  const found = pattern.exec(text)?.[1];
  if (found === undefined) throw new Error("数を読めない");
  return Number(found);
};

/** `/proc/meminfo` の値（KiB）を、バイトの空きと使用量にする */
export const memoryLoadOf = ({ available, total, swapFree, swapTotal }: Readonly<Record<"available" | "total" | "swapFree" | "swapTotal", number>>): MemoryLoad => ({
  memory: { available_bytes: available * KIB, total_bytes: total * KIB },
  swap: { used_bytes: Math.max(0, swapTotal - swapFree) * KIB, total_bytes: swapTotal * KIB },
});

function parseMeminfo(text: string): MemoryLoad {
  const of = (name: string): number => numberIn(text, new RegExp(`^${name}:\\s+(\\d+) kB$`, "m"));
  return memoryLoadOf({ available: of("MemAvailable"), total: of("MemTotal"), swapFree: of("SwapFree"), swapTotal: of("SwapTotal") });
}

/** macOS の空き。使っていないページと、すぐ空けられるもの（ファイルの写しと、消してよいページ）を足す */
function parseVmStat(text: string, totalBytes: number): MemoryLoad["memory"] {
  const pages = (name: string): number => numberIn(text, new RegExp(`^${name}:\\s+(\\d+)\\.?$`, "m"));
  const available = (pages("Pages free") + pages("File-backed pages") + pages("Pages purgeable")) * numberIn(text, /page size of (\d+) bytes/);
  return { available_bytes: Math.min(available, totalBytes), total_bytes: totalBytes };
}

/** `total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)` */
function parseSwapUsage(text: string): MemoryLoad["swap"] {
  const of = (name: string): number => Math.round(numberIn(text, new RegExp(`${name} = ([\\d.]+)M`)) * MIB);
  return { used_bytes: of("used"), total_bytes: of("total") };
}

async function runMac(command: string, args: readonly string[]): Promise<string> {
  const { code, stdout } = await createCommandRunner(command, { ...process.env, LC_ALL: "C" })(args, { timeoutMs: MAC_TIMEOUT_MS });
  if (code !== 0) throw new Error(`${command} が失敗した`);
  return stdout;
}

export function createMachineLoad({ platform, now, wait, cpus = readCpus, meminfo = async () => await readFile("/proc/meminfo", "utf8"), mac = runMac }: MachineLoadDeps): MachineLoad {
  type Ticks = { readonly atMs: number; readonly idle: number; readonly total: number; readonly cores: number };
  let last: Ticks | null = null;
  const readTicks = (): Ticks => {
    const times = cpus().map((cpu) => cpu.times);
    const total = times.reduce((sum, one) => sum + Object.values(one).reduce((a, b) => a + b, 0), 0);
    return { atMs: now(), idle: times.reduce((sum, one) => sum + (one["idle"] ?? 0), 0), total, cores: times.length };
  };
  /** 比べる相手。前に読んだものが使えなければ、今読んで少し空ける */
  const baseTicks = async (): Promise<Ticks> => {
    const age = last === null ? null : now() - last.atMs;
    if (last !== null && age !== null && age > 0 && age <= CPU_KEEP_MS) return last;
    const first = readTicks();
    await wait(CPU_GAP_MS);
    return first;
  };
  const isMac = platform === "darwin";

  return {
    cpu: async () => {
      const before = await baseTicks();
      const after = readTicks();
      last = after;
      const total = after.total - before.total;
      if (total <= 0) throw new Error("CPU の累計が進んでいない");
      const used = 100 * (1 - (after.idle - before.idle) / total);
      return { used_percent: Math.min(100, Math.max(0, Math.round(used * 10) / 10)), cores: after.cores };
    },
    memory: async () => (isMac ? parseVmStat(await mac("vm_stat", []), numberIn(await mac("sysctl", ["-n", "hw.memsize"]), /^(\d+)\s*$/)) : parseMeminfo(await meminfo()).memory),
    swap: async () => (isMac ? parseSwapUsage(await mac("sysctl", ["-n", "vm.swapusage"])) : parseMeminfo(await meminfo()).swap),
  };
}
