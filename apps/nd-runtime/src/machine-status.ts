import { idOf } from "@nd-factory/contracts/ids";
import { type MachineStatus, machineStatus } from "@nd-factory/contracts/machine-status";
import { type MachineStorage, SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { SESSION_USER } from "./docker-operations/area.ts";
import type { DockerEngine, EngineContainer } from "./docker-engine.ts";
import { failureNameOf, type RuntimeLog } from "./logs.ts";
import type { MachineLoad, MemoryLoad } from "./machine-load.ts";
import { COUNT_COMMAND, type Counted, parseCounts } from "./machine-roles.ts";
import { LABEL, SESSION_LABEL } from "./session-containers.ts";
import type { ContainerSizes } from "./storage.ts";
import type { WorkspaceSizes } from "./workspace-sizes.ts";

// 「ステータス」パネルに返す値を、頼まれたときだけ 1 回分測る（docs/nd-factory/detail/machine-status.md の「測り方」）。
// 1 つを測れなくても、ほかの値は返す。測れない欄は null にし、まだ測らない欄（A/B テストの状況）は省く

type SessionStatus = NonNullable<MachineStatus["sessions"]>[number];

type MachineStatusDeps = {
  readonly engine: DockerEngine;
  readonly load: MachineLoad;
  readonly platform: string;
  readonly machineId: string;
  /** 会話を集めるコンテナの名前。ラベルを持たない */
  readonly collectorName: string;
  /** ストレージの見張りが最後に測った値。ここでは測り直さない */
  readonly storage: () => MachineStorage | null;
  /** 最後の内訳での、セッションのコンテナの大きさ。測れなかったら null、まだ測っていなければ undefined */
  readonly containerSizes: (sessionId: string) => ContainerSizes | null | undefined;
  /** コンテナの中の大きさ。測り終わるのを待たず、最後に測った値を返す */
  readonly workspaceSizes: Pick<WorkspaceSizes, "of" | "refresh">;
  /** 最後に読んだ計画の、実行中の `ndf run` の数。分からなければ null */
  readonly runsOf: (sessionId: string) => number | null;
  readonly now: () => number;
  readonly log: RuntimeLog;
};

/** この間に測った値は、測り直さずに返す */
const REUSE_MS = 5_000;
/** 1 回の測定がこれより長くかかったら、次に頼むまでの間隔を延ばす */
const SLOW_MS = 1_000;
const NEXT_SECONDS = 10;
const NEXT_SLOW_SECONDS = 30;

type Failure = { readonly part: string; readonly reason: string; readonly session_id?: string };
/** 測る。測れなければ null にして、理由を残す */
type Attempt = <T>(part: string, read: () => Promise<T>, sessionId?: string) => Promise<T | null>;

type Held = { container: EngineContainer | null; attached: number };
/** セッションの ID ごとの、セッションのコンテナと、それに付くコンテナの数 */
type Grouped = { readonly sessions: ReadonlyMap<string, Held>; readonly other: { nd_factory: number; others: number; foreign_sessions: number } };

const sessionId = idOf("ses");

/** コンテナを、このマシンのセッションごとと、どのセッションにも付かないものに分ける */
function groupContainers(containers: readonly EngineContainer[], machineId: string, collectorName: string): Grouped {
  const sessions = new Map<string, Held>();
  const other = { nd_factory: 0, others: 0, foreign_sessions: 0 };
  for (const container of containers) {
    const { labels, names } = container;
    const owner = sessionId.safeParse(labels[SESSION_LABEL]);
    if (owner.success && labels[`${LABEL}.machine`] === machineId) {
      const held = sessions.get(owner.data) ?? { container: null, attached: 0 };
      if (labels[`${LABEL}.role`] === "session") held.container = container;
      else held.attached += 1;
      sessions.set(owner.data, held);
    } else if (names.includes(collectorName) || Object.keys(labels).some((label) => label.startsWith(`${LABEL}.`))) {
      other.nd_factory += 1;
      // 前の登録や、同じ Docker を使うほかの登録のセッションのもの。API が、委任に見せる数から除く
      if (labels[SESSION_LABEL] !== undefined) other.foreign_sessions += 1;
    } else other.others += 1;
  }
  return { sessions, other };
}

const otherContainers = ({ foreign_sessions, ...counts }: Grouped["other"]): MachineStatus["other_containers"] => ({ ...counts, ...(foreign_sessions > 0 ? { foreign_sessions } : {}) });

/** 役ごとの AI とプロセスを数える */
async function countRoles({ engine, runsOf }: MachineStatusDeps, session_id: string, container: EngineContainer): Promise<Counted> {
  const counted = parseCounts(await engine.output(container.id, { user: SESSION_USER, command: COUNT_COMMAND }));
  // NDF が起動の引数を変えると、見分けられずに 0 になる
  if (counted.roles.worker.processes === 0 && (runsOf(session_id) ?? 0) > 0) throw Object.assign(new Error("ワーカーを見分けられない"), { code: "worker_not_found" });
  return counted;
}

/** コンテナの数と、セッションごとの値 */
async function readContainers(deps: MachineStatusDeps, attempt: Attempt): Promise<Pick<MachineStatus, "docker" | "other_containers" | "sessions" | "sessions_remaining">> {
  const containers = await attempt("containers", deps.engine.containers);
  const grouped = containers === null ? null : groupContainers(containers, deps.machineId, deps.collectorName);
  const loads: MemoryLoad[] = [];
  const statusOf = async ([session_id, { container, attached }]: [string, Held]): Promise<SessionStatus> => {
    const isRunning = container?.running === true;
    const counted = isRunning ? await attempt("roles", async () => await countRoles(deps, session_id, container), session_id) : null;
    if (counted !== null && counted.load !== null) loads.push(counted.load);
    const sizes = deps.containerSizes(session_id);
    const inner = await deps.workspaceSizes.of(session_id, isRunning);
    return {
      session_id,
      running: isRunning,
      attached_containers: attached,
      ...(isRunning ? { roles: counted?.roles ?? null } : {}),
      ...(sizes === undefined ? {} : { container_sizes: sizes }),
      ...(inner === undefined ? {} : { workspace_sizes: inner }),
    };
  };
  const shown = grouped === null ? null : [...grouped.sessions].slice(0, SESSION_CONTAINERS_MAX);
  const sessions = shown === null ? null : await Promise.all(shown.map(statusOf));
  await deps.workspaceSizes.refresh((shown ?? []).flatMap(([session_id, { container }]) => (container?.running === true ? [{ session_id, container: container.id }] : [])));
  const remaining = (grouped?.sessions.size ?? 0) - (sessions?.length ?? 0);
  return {
    // macOS の Docker は仮想マシンの中で動き、コンテナが使えるのはその分である
    ...(deps.platform === "darwin" ? { docker: { memory: loads[0]?.memory ?? null, swap: loads[0]?.swap ?? null } } : {}),
    other_containers: grouped === null ? null : otherContainers(grouped.other),
    sessions,
    ...(remaining > 0 ? { sessions_remaining: remaining } : {}),
  };
}

/** 頼まれるたびに呼ぶ。測っている間と、測ってすぐの頼みには、同じ測定の結果を返す */
export function createMachineStatus(deps: MachineStatusDeps): () => Promise<MachineStatus> {
  const { load, now, log } = deps;
  let running: Promise<MachineStatus> | null = null;
  let last: { readonly atMs: number; readonly status: MachineStatus } | null = null;
  /** 前の回に測れなかった欄。続いている間は、ログに書き足さない */
  let failing: ReadonlySet<string> = new Set();

  const noteFailures = (failures: readonly Failure[]): void => {
    const keyOf = ({ part, session_id }: Failure): string => `${part} ${session_id ?? ""}`;
    for (const failure of failures) if (!failing.has(keyOf(failure))) log("machine_status_unmeasured", failure);
    failing = new Set(failures.map(keyOf));
  };

  const measure = async (): Promise<MachineStatus> => {
    const startedAtMs = now();
    const failures: Failure[] = [];
    const attempt: Attempt = async (part, read, session_id) => {
      try {
        return await read();
      } catch (error) {
        failures.push({ part, reason: failureNameOf(error), ...(session_id === undefined ? {} : { session_id }) });
        return null;
      }
    };
    const [cpu, memory, swap, containers] = await Promise.all([attempt("cpu", load.cpu), attempt("memory", load.memory), attempt("swap", load.swap), readContainers(deps, attempt)]);
    noteFailures(failures);
    const storage = deps.storage();
    const atMs = now();
    // 決めた形のほかのものが混ざっていれば、ここで投げて返さない
    const status = machineStatus.parse({
      measured_at: new Date(atMs).toISOString(),
      next_after_seconds: atMs - startedAtMs > SLOW_MS ? NEXT_SLOW_SECONDS : NEXT_SECONDS,
      cpu,
      memory,
      swap,
      storage: storage === null ? null : { stage: storage.stage, free_bytes: storage.free_bytes, total_bytes: storage.total_bytes, measured_at: storage.measured_at },
      ...containers,
    } satisfies MachineStatus);
    last = { atMs, status };
    return status;
  };

  return async () => {
    if (running !== null) return await running;
    const age = last === null ? null : now() - last.atMs;
    if (last !== null && age !== null && age >= 0 && age < REUSE_MS) return last.status;
    running = measure().finally(() => {
      running = null;
    });
    return await running;
  };
}
