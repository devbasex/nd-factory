import type { NdfSupervisorName } from "@nd-factory/contracts/ndf-run";
import { CONTAINER_CONCURRENCY_DEFAULT, MACHINE_CONCURRENCY_DEFAULT, type SessionQueue } from "@nd-factory/contracts/rows/local";
import type { SessionJobParams, SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "./command.ts";
import { SESSION_ENV } from "./session-shell.ts";
import { storageCap } from "./storage-cleanup.ts";

// 同時実行の上限（docs/nd-factory/detail/runner.md の「同時実行の上限」。#628）。
// 上限は、コンテナごと（ふだん調整する値）とマシン全体（使いすぎを防ぐ安全弁）の 2 段。数えるのは実行中の `ndf run` だけで、
// 承認待ちと止まったものは数えない。nd ランタイムは、順番待ちの Issue があるコンテナに 1 つずつ順にスロットを渡し、各コンテナの `ndf supervisor` に数を伝える。
// 割り当ては覚えておかず、読むたびに各コンテナの `ndf supervisor --status` から数え直す（起こし直しても同じ結果になる）

const GIB = 1024 ** 3;
/** マシン全体の既定から引く、指示待ちのセッションと OS の分（GB） */
const MEMORY_RESERVE_GB = 4;
/** 1 回の `ndf supervisor` を待つ上限（ミリ秒） */
const APPLY_TIMEOUT_MS = 30_000;
/**
 * セッションのリポジトリで、スーパーバイザーが居るときだけ上限を渡す。居なければ渡さない（打つと `ndf supervisor` が起動して、Issue を流し始めてしまう）。
 * 確かめた直後にスーパーバイザーが止まると新しく起動するので、会話の Bash と同じ環境で打つ。
 * 動いているスーパーバイザーへは、止めずに次の読み直しから効く（NDF の `concurrency.json`。ai-plugins#5997）
 */
const APPLY = `cd "/work/$ND_RELAY_CONTAINER_NAME" || exit 1; ${SESSION_ENV}{ ndf --output-format=json "$2" --status | jq -e ".metrics.runner != null" > /dev/null || exit 3; } && exec ndf --output-format=json "$2" --concurrency "$1" --detach`;
/** スーパーバイザーが居ないときの終了コード */
const NO_RUNNER = 3;

/** 持ち主がフロントで決めた値。決めていない段は null（既定を使う） */
export type ConcurrencySettings = { readonly container: number | null; readonly machine: number | null };

/** 1 つのコンテナの、今回読めた数 */
export type ContainerLoad = {
  readonly id: string;
  /** 実行中の `ndf run` の数。今回読めなかったコンテナは null */
  readonly running: number | null;
  /** キューで順番待ち（スロットの空きを待つ）の Issue の数 */
  readonly waiting: number;
  /** スーパーバイザーが今使っている上限（`metrics.concurrency`）。知らなければ null */
  readonly limit: number | null;
  /** キューの計画があるか。無ければ上限を渡せないので、実行中の数だけを数える */
  readonly planned: boolean;
};

/**
 * マシン全体の既定。20 件で、メモリの少ないマシンでは「Docker が使えるメモリ（GB） − 4」まで下げる。1 より小さくしない。
 * メモリを読めなければ 20。GB は四捨五入する（8 GB の VM は Docker から 7.7 GiB ほどに見える）
 */
export function machineDefault(memoryBytes: number | null): number {
  if (memoryBytes === null || !Number.isFinite(memoryBytes) || memoryBytes <= 0) return MACHINE_CONCURRENCY_DEFAULT;
  return Math.max(1, Math.min(MACHINE_CONCURRENCY_DEFAULT, Math.round(memoryBytes / GIB) - MEMORY_RESERVE_GB));
}

/** 使う 2 段の上限。フロントで決めた値は、メモリから決める既定より優先する */
export function limitsOf(settings: ConcurrencySettings, memoryBytes: number | null): { container: number; machine: number } {
  return { container: settings.container ?? CONTAINER_CONCURRENCY_DEFAULT, machine: settings.machine ?? machineDefault(memoryBytes) };
}

/** 読めたキューから、そのコンテナの数を作る。実行中はキューの数を使い、キューの無い版では `ndf run` の実行中を数える */
export function loadOf(id: string, queue: SessionQueue | null): ContainerLoad {
  if (queue === null) return { id, running: null, waiting: 0, limit: null, planned: true };
  return {
    id,
    running: queue.running ?? queue.runs.filter((run) => run.result === "running").length,
    waiting: queue.items.filter((item) => item.kind === "issue" && item.result === "queued").length,
    limit: queue.concurrency,
    planned: queue.state !== null,
  };
}

export type Allotment = {
  /** コンテナごとに渡す上限。NDF は 1 より小さい上限を受けないので、1 以上にする */
  readonly limits: Map<string, number>;
  /** 最後にスロットを渡したコンテナ。次の回は、その次のコンテナから渡す */
  readonly last: string | null;
};

/**
 * 2 段の上限から、コンテナごとの上限を決める。
 * - 読めたコンテナは、実行中の数（キューの計画があれば最低 1）を持つ。上限より多く動いているもの（承認・回答・見回りで再開したもの）は止めず、その数を上限にして新しく始めさせない
 * - 読めなかったコンテナは、前に渡した数（知らなければキューの上限、それも無ければコンテナごとの上限）だけ使っているとみなし、変えない
 * - マシン全体の残りのスロットを、順番待ちの Issue のあるコンテナに 1 つずつ順に渡す。コンテナごとの上限と、待っている数を超えては渡さない。
 *   順は `last` の次のコンテナから始めるので、1 つのコンテナだけがスロットを取り続けない
 */
export function allot(loads: readonly ContainerLoad[], limits: { container: number; machine: number }, previous: ReadonlyMap<string, number>, last: string | null): Allotment {
  const sorted = [...loads].sort((a, b) => a.id.localeCompare(b.id));
  const result = new Map<string, number>();
  let used = 0;
  for (const load of sorted) {
    const given = load.running === null ? (previous.get(load.id) ?? load.limit ?? limits.container) : load.planned ? Math.max(1, load.running) : load.running;
    result.set(load.id, given);
    used += given;
  }
  let free = limits.machine - used;
  const start = last === null ? 0 : sorted.findIndex((load) => load.id.localeCompare(last) > 0);
  const order = start <= 0 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
  const wants = (load: ContainerLoad): boolean => {
    if (load.running === null || !load.planned) return false;
    const given = result.get(load.id)!;
    return given < limits.container && given < load.running + load.waiting;
  };
  let next = last;
  while (free > 0 && order.some(wants)) {
    for (const load of order) {
      if (free <= 0) break;
      if (!wants(load)) continue;
      result.set(load.id, result.get(load.id)! + 1);
      free -= 1;
      next = load.id;
    }
  }
  return { limits: result, last: next };
}

/** Docker が使えるメモリ（バイト）。macOS では VM に割り当てた分。読めなければ null。止める合図のほかでは投げない */
export async function readDockerMemory(docker: CommandRunner, signal?: AbortSignal): Promise<number | null> {
  try {
    const result = await docker(["info", "--format", "{{.MemTotal}}"], { timeoutMs: APPLY_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    const bytes = Number(result.stdout.trim());
    return result.code === 0 && Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** 上限の割り振り 1 回分を決める。ストレージの段階が抑制なら半分、停止なら今動いている数に固定する（disk-space.md の「段階と動き」） */
export function allotSlots({ settings, memory_bytes, storage_stage, loads, previous, last }: SessionJobParams<"allot_slots">): SessionJobResult<"allot_slots"> {
  const chosen = limitsOf(settings, memory_bytes);
  return allot(loads, { ...chosen, machine: storageCap(storage_stage, chosen.machine) }, previous, last);
}

/**
 * コンテナのスーパーバイザーに上限を伝える。`sh` は、コンテナの中で sh を打つ実行器。`command` は、キューを読めたときの `ndf supervisor` の名前。スーパーバイザーが居なければ伝えない（no_runner）。次の読み取りで、もう一度試す。
 * 止める合図のほかでは投げない
 */
export async function applyLimit(sh: CommandRunner, limit: number, command: NdfSupervisorName, signal?: AbortSignal): Promise<"applied" | "no_runner" | "failed"> {
  try {
    const result = await sh(["-c", APPLY, "sh", String(limit), command], { timeoutMs: APPLY_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    return result.code === 0 ? "applied" : result.code === NO_RUNNER ? "no_runner" : "failed";
  } catch {
    signal?.throwIfAborted();
    return "failed";
  }
}
