import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CollectRequest } from "@nd-factory/contracts/machine-endpoint";
import { acceptsProtocol, CHANNEL_PROTOCOL, channelHello, INSTRUCTION_JOBS, RPC_ERROR, SESSION_JOBS, type SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import type { RuntimeContainerManifest } from "@nd-factory/core/runtime-manifest";
import { z } from "zod";
import { COLLECT_TIMEOUT_MS, type CollectPart, parseCollected, RELAY_ROOT } from "./collect.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { RUNTIME_STATE_ROOT, RUNTIME_STATE_VOLUME } from "./container-state.ts";
import type { DockerOperationDeps } from "./docker-operations/area.ts";
import { createExecStreams } from "./docker-operations/streams.ts";
import { operationName, runDockerOperation } from "./docker-operations.ts";
import type { EditorExec } from "./editor.ts";
import type { RuntimeLog } from "./logs.ts";
import { createRpcPeer, type RpcPeer, RpcRefusal, RpcUnanswered } from "./rpc-peer.ts";
import { LABEL, type LocalOperate, RELAY_VOLUME } from "./session-containers.ts";
import type { JobPart } from "./session-jobs.ts";
import type { InstructionPart } from "./session-manager/entrusted.ts";
import { createStatusReads } from "./session-status.ts";
import { writeFileAtomic } from "./state.ts";
import { sha256Hex } from "./tail.ts";

// 本体の側の、nd ランタイムのコンテナの世話（docs/nd-factory/runtime-split.md）。コンテナを作り、確かめた配布物を入れて通り道を開き、
// 名乗りと最初の仕事を確かめてから、会話の収集とセッションの仕事（session-jobs.ts）を任せて収集コンテナを消す。動かなければ、前のコンテナの部分か、
// 本体の中の前の実装（本体から打つ `docker exec`）へ戻す。Docker のソケット・端末キー・ホストのパスはコンテナに渡さない

export const RUNTIME_CONTAINER = "nd-runtime";
const ROLE = "runtime";
const PART_FILE = "nd-runtime-container.mjs";
const PREVIOUS_FILE = "nd-runtime-container.previous.mjs";
const PART_RECORD_FILE = "runtime-container.json";
const PART_DIR = "/opt/nd-runtime";
const PART_TARGET = `${PART_DIR}/${PART_FILE}`;

const DOCKER_SHORT_MS = 30_000;
/** コンテナを作る（イメージを取る）のを待つ長さ */
const CREATE_MS = 15 * 60_000;
const HELLO_MS = 30_000;
/** 最初の仕事を待つ長さ */
const FIRST_JOB_MS = 5 * 60_000;
/** セッションの仕事 1 つを待つ長さ。中で打つコマンドは、それぞれの上限で先に終わる */
const SESSION_JOB_MS = 10 * 60_000;
/** 指示 1 つを待つ長さ。組み立てや引継ぎを含み、終わりは相手の答えか通り道が切れることで分かるので、長くする */
const INSTRUCTION_MS = 24 * 60 * 60_000;
/** 通り道が開くのを、異常とみなさずに待つ長さ（コンテナを作り、最初の仕事を終えるまで） */
const OPENING_MAX_MS = CREATE_MS + FIRST_JOB_MS;
/** 仕事が時間切れになった相手が、生きているかを確かめるときに待つ長さ */
const ALIVE_MS = 30_000;
/** 続けてこの回数失敗したら戻す */
const FAILURES_MAX = 3;
/** 前の実装へ戻してから、もう一度開くまで待つ長さ。失敗が続くたびに次の長さにし、最後の長さより延ばさない */
const REOPEN_WAITS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** 通り道がこの長さより長く開いていたら、続けて失敗した数を 0 に戻す */
const STEADY_MS = 10 * 60_000;
/** 断った頼みが続けてこの回数を超えたら、通り道を閉じてコンテナを作り直す */
const REFUSALS_MAX = 10;

const part = z.strictObject({ version: z.string(), sha256: z.string(), protocol: z.int() });
export const partRecord = z.strictObject({
  /** 置いてあるコンテナの部分 */
  current: part.nullable(),
  /** 今のものが動くと確かめるまで残す、1 つ前のコンテナの部分 */
  previous: part.nullable(),
  /** 今のものを置いたときの本体の版 */
  body: z.string(),
  /** 動かずに戻した配布物の SHA-256。同じものは置き直さない */
  failed: z.string().nullable(),
  /** 収集コンテナを置き換えた */
  replaced: z.boolean(),
});
type PartRecord = z.infer<typeof partRecord>;

export type RuntimeContainerDeps = Pick<DockerOperationDeps, "maskOf" | "loginContainers" | "devContainers" | "sessionParts" | "openShell" | "stream"> & {
  dir: string;
  machineId: string;
  /** 本体の版 */
  version: string;
  /** コンテナのイメージ（同梱の Node.js と同じ版。要約値で固定する）。束ねていなければ無く、コンテナを作らない */
  image: string | undefined;
  /** コンテナを起こす判定（予備タンク）を通した実行器 */
  docker: CommandRunner;
  /** `docker exec -i` を打ち、標準入出力を開く */
  exec: (args: readonly string[]) => Promise<EditorExec>;
  /** 今、コンテナを起こしてよいか（予備タンクを確かめてあり、PC を休ませていない） */
  startable: () => Promise<boolean>;
  /** 通り道を閉じると、利用者が使っているもの（開いているターミナルなど）が切れるか。真の間は、動いているコンテナの部分を新しいものに替えない */
  inUse: () => boolean;
  /** nd ランタイムが作った収集コンテナを消す・作り直す */
  removeCollector: () => Promise<void>;
  restoreCollector: () => Promise<void>;
  now: () => number;
  /** 本体の取り決めの版（テストが差し替える） */
  protocol?: number;
  log: RuntimeLog;
};

export type RuntimeContainer = CollectPart & JobPart & {
  /** 指示の処理を任せる口 */
  readonly instructions: InstructionPart;
  /** 通り道が開いていなければ開く。ハートビートのたびに呼ぶ。待たなくてよい */
  keep(): Promise<void>;
  /** 本体の版に合うコンテナの部分をまだ置いていないか */
  stale(): boolean;
  /** 配っているコンテナの部分を置く。`auto` は自動の更新がオンか */
  update(offered: RuntimeContainerManifest | undefined, auto: boolean, download: (sha256: string) => Promise<Uint8Array>): Promise<void>;
  /** 本体の中の仕事の実装のために、Docker の決めた操作を行う。通り道は使わない */
  operate: LocalOperate;
  close(): void;
};

/** `jobs` は、コンテナの部分が名乗った、行える仕事の名前 */
type Channel = { sha256: string; jobs: ReadonlySet<string>; peer: RpcPeer; exec: EditorExec; /** 頼まれて行っている Docker の操作が、すべて終わるまで待つ */ quiet: () => Promise<void> };

async function readRecord(dir: string): Promise<PartRecord | null> {
  try {
    return partRecord.parse(JSON.parse(await readFile(join(dir, PART_RECORD_FILE), "utf8")));
  } catch {
    // まだ無いか壊れている。次の更新の受け渡しで置き直す
    return null;
  }
}

/** 形の合わなかった項目の名前を残す数 */
const FIELDS_MAX = 10;
const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/i;
/** 形の合わなかった項目の名前（`queue.items.*.name`。全体の形が違えば `(root)`）。並びの番号と、名前の形でないもの（Map のキーの clone の場所など）は `*` にして、値を残さない */
function wrongFieldsOf(error: z.ZodError): string[] {
  const nameOf = (path: readonly PropertyKey[]): string => path.map((key) => (typeof key === "string" && FIELD_NAME.test(key) ? key : "*")).join(".") || "(root)";
  const names = error.issues.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys.map((key) => nameOf([...issue.path, key])) : [nameOf(issue.path)]));
  return [...new Set(names)].slice(0, FIELDS_MAX);
}

/** 仕事が失敗した理由の種類 */
function failureReasonOf(error: unknown): "refused" | "wrong_shape" | "timed_out" | "closed" {
  if (error instanceof RpcRefusal) return "refused";
  return error instanceof RpcUnanswered ? error.reason : "wrong_shape";
}

/** `docker run` の引数。渡すのは会話の受け渡しと、コンテナの部分の状態のボリュームだけで、ネットワークを持たない */
const createArgs = (machineId: string, image: string): string[] => [
  ...["run", "--detach", "--init", "--name", RUNTIME_CONTAINER, "--label", `${LABEL}.machine=${machineId}`, "--label", `${LABEL}.role=${ROLE}`],
  ...["--restart", "no", "--network", "none", "--security-opt", "no-new-privileges", "--mount", `type=volume,src=${RELAY_VOLUME},dst=${RELAY_ROOT}`],
  ...["--mount", `type=volume,src=${RUNTIME_STATE_VOLUME},dst=${RUNTIME_STATE_ROOT}`],
  ...[image, "sh", "-c", `chmod 1777 ${RELAY_ROOT} && exec sleep infinity`],
];

const EMPTY_RECORD: PartRecord = { current: null, previous: null, body: "", failed: null, replaced: false };

/** nd ランタイムのコンテナを作る・起こす・消す */
function createContainerCare({ docker, machineId }: Pick<RuntimeContainerDeps, "docker" | "machineId">) {
  /** 次に開く前に、コンテナを作り直す */
  let rebuild = false;
  const run = async (args: readonly string[], timeoutMs = DOCKER_SHORT_MS): Promise<CommandResult> => await docker(args, { timeoutMs });
  const must = async (args: readonly string[], timeoutMs?: number): Promise<void> => {
    if ((await run(args, timeoutMs)).code !== 0) throw new Error(`docker ${args[0]}`);
  };

  /** 今あるコンテナ。無ければ null。Docker を使えなければ投げる */
  const inspect = async (): Promise<{ mine: boolean; running: boolean; from: string | undefined; stateful: boolean } | null> => {
    const format = `{{.State.Running}} {{index .Config.Labels "${LABEL}.machine"}} {{index .Config.Labels "${LABEL}.role"}} {{.Config.Image}} {{range .Mounts}}{{if eq .Name "${RUNTIME_STATE_VOLUME}"}}stateful{{end}}{{end}}`;
    const found = await run(["container", "inspect", "--format", format, RUNTIME_CONTAINER]);
    if (found.code !== 0 && !/no such (object|container)/i.test(found.stderr)) throw new Error("docker inspect");
    if (found.code !== 0) return null;
    const [running, machine, role, from, stateful] = found.stdout.trim().split(" ");
    return { mine: machine === machineId && role === ROLE, running: running === "true", from, stateful: stateful === "stateful" };
  };

  return {
    must,
    inspect,
    rebuildNext: (): void => {
      rebuild = true;
    },
    /** 自分のコンテナを動いている形にそろえる。イメージが違うか、状態のボリュームの無い前の形なら作り直す。ほかの登録のコンテナが同じ名前を使っていれば偽。Docker を使えなければ投げる */
    prepare: async (image: string): Promise<boolean> => {
      const found = await inspect();
      if (found !== null) {
        if (!found.mine) return false;
        if (!rebuild && found.from === image && found.stateful) {
          if (!found.running) await must(["start", RUNTIME_CONTAINER]);
          return true;
        }
      }
      // ラベルを付けて作り、切り離すときに自分のものとして消せるようにする。もうあれば何も変わらない
      await must(["volume", "create", "--label", `${LABEL}.machine=${machineId}`, "--label", `${LABEL}.role=${ROLE}`, RUNTIME_STATE_VOLUME]);
      if (found !== null) await must(["rm", "--force", RUNTIME_CONTAINER]);
      await must(createArgs(machineId, image), CREATE_MS);
      rebuild = false;
      return true;
    },
    remove: async (): Promise<void> => {
      await run(["rm", "--force", RUNTIME_CONTAINER]).catch(() => null);
    },
  };
}
type ContainerCare = ReturnType<typeof createContainerCare>;

/** 続けて失敗した数と、前の実装へ戻した後に開き直すまでの待ち */
function createFailureCount(inspect: ContainerCare["inspect"], now: () => number) {
  /** 続けて失敗した数 */
  let failures = 0;
  /** まだ数えていない失敗。Docker か PC の再起動で切れたのかを、次に開く前に見分けてから数える */
  let uncounted: "not_opened" | "closed" | null = null;
  /** 前の実装へ戻した後、この時刻までは開かない */
  let retryAt = 0;

  /**
   * まだ数えていない失敗を数える。数えたら真。通り道が切れたときにコンテナごと止まっているか、Docker が応えなければ、Docker か PC の
   * 再起動とみなして数えない（コンテナは `--restart no` なので、Docker が起き直しても止まったまま残る）
   */
  const count = async (): Promise<boolean> => {
    const reason = uncounted;
    if (reason === null) return false;
    uncounted = null;
    const found = await inspect().catch(() => undefined);
    if (found === undefined || found?.mine === false) return false;
    if (reason === "closed" && found?.running !== true) return false;
    failures += 1;
    return true;
  };

  return {
    note: (reason: "not_opened" | "closed"): void => {
      uncounted = reason;
    },
    /** 新しく数えた失敗で、戻す回数に達したか */
    reachedMax: async (): Promise<boolean> => (await count()) && failures >= FAILURES_MAX,
    /** 通り道が長く開いていた */
    steady: (): void => {
      failures = 0;
    },
    reset: (): void => {
      [failures, uncounted, retryAt] = [0, null, 0];
    },
    /** 次に開くまでの間隔を延ばす */
    postpone: (): void => {
      retryAt = now() + REOPEN_WAITS_MS[Math.min(failures - FAILURES_MAX, REOPEN_WAITS_MS.length - 1)]!;
    },
    waiting: (): boolean => now() < retryAt,
  };
}
type FailureCount = ReturnType<typeof createFailureCount>;

/** 置いてあるコンテナの部分と、その記録。`onReplaced` は、置いてあるものを替えた後に呼ぶ */
async function createPartStore({ dir, version, protocol, log }: Pick<RuntimeContainerDeps, "dir" | "version" | "log"> & { protocol: number }, onReplaced: () => void) {
  let record: PartRecord = (await readRecord(dir)) ?? EMPTY_RECORD;
  const save = async (change: Partial<PartRecord>): Promise<void> => {
    record = { ...record, ...change };
    await writeFileAtomic(join(dir, PART_RECORD_FILE), `${JSON.stringify(record)}\n`, 0o600);
  };
  return {
    record: (): PartRecord => record,
    save,
    intact: async (sha256: string): Promise<boolean> => sha256Hex(await readFile(join(dir, PART_FILE)).catch(() => "")) === sha256,
    /** 今のものが動くと確かめたので、1 つ前のものを消す */
    dropPrevious: async (): Promise<void> => {
      await save({ previous: null });
      await rm(join(dir, PREVIOUS_FILE), { force: true });
    },
    /** 1 つ前のコンテナの部分へ戻す。無ければ偽 */
    rollBack: async (failed: string): Promise<boolean> => {
      const previous = record.previous === null ? null : await readFile(join(dir, PREVIOUS_FILE)).catch(() => null);
      if (previous === null) return false;
      await writeFileAtomic(join(dir, PART_FILE), previous, 0o600);
      await save({ current: record.previous, previous: null, failed });
      onReplaced();
      log("runtime_container_rolled_back", { version: record.current?.version ?? "" });
      return true;
    },
    stale: (): boolean => record.current === null || record.body !== version,
    update: (async (offered, auto, download) => {
      if (offered === undefined || offered.sha256 === record.failed || !acceptsProtocol(offered.protocol, protocol)) return;
      const { current } = record;
      if (offered.sha256 === current?.sha256) {
        if (record.body !== version) await save({ body: version });
        return;
      }
      // 自動の更新がオフなら、まだ無いときと、持ち主が本体を更新したときだけ替える
      if (!auto && current !== null && record.body === version) return;
      const content = await download(offered.sha256).catch(() => null);
      if (content === null || sha256Hex(content) !== offered.sha256) {
        log("runtime_container_not_updated", { version: offered.version, reason: content === null ? "fetch_failed" : "digest_mismatch" });
        return;
      }
      // 今のものがまだ動くと確かめ終えていなければ、確かめてある 1 つ前のものを残す
      const previous = record.previous ?? current;
      if (current !== null && record.previous === null) await writeFileAtomic(join(dir, PREVIOUS_FILE), await readFile(join(dir, PART_FILE)), 0o600);
      await writeFileAtomic(join(dir, PART_FILE), content, 0o600);
      await save({ current: { version: offered.version, sha256: offered.sha256, protocol: offered.protocol }, previous, body: version });
      onReplaced();
      log("runtime_container_updated", { version: offered.version });
    }) satisfies RuntimeContainer["update"],
  };
}
type PartStore = Awaited<ReturnType<typeof createPartStore>>;

type Receiving = {
  operations: DockerOperationDeps;
  /** 入れた配布物の SHA-256 */
  expected: string;
  /** 本体の取り決めの版 */
  protocol: number;
  greeted: (jobs: ReadonlySet<string>) => void;
  close: () => void;
  log: RuntimeLog;
  /** 行っている途中の操作 */
  running: Set<Promise<unknown>>;
};

/** コンテナの部分から来る頼みの受け口。名乗りの前は、名乗りだけを受ける */
function receiver({ operations, expected, protocol, greeted, close, log, running }: Receiving) {
  let known = false;
  let refusals = 0;
  const greet = (params: unknown): unknown => {
    const hello = channelHello.safeParse(params).data;
    if (hello === undefined || hello.sha256 !== expected || !acceptsProtocol(hello.protocol, protocol)) {
      close();
      throw new RpcRefusal(RPC_ERROR.invalidParams, "名乗りが、本体の入れたものと違います");
    }
    known = true;
    greeted(new Set(hello.jobs));
    return { protocol };
  };
  return async (method: string, params: unknown): Promise<unknown> => {
    if (!known && method === "hello") return greet(params);
    try {
      if (!known || method !== "docker") throw new RpcRefusal(RPC_ERROR.methodNotFound, "知らない頼みです");
      const operation = runDockerOperation(operations, params);
      running.add(operation);
      const result = await operation.finally(() => running.delete(operation));
      refusals = 0;
      return result;
    } catch (error) {
      if (error instanceof RpcRefusal) {
        refusals += 1;
        // 引数は残さない
        log("runtime_container_refused", { operation: operationName(params) });
        if (refusals > REFUSALS_MAX) close();
      }
      throw error;
    }
  };
}

type Connecting = Pick<RuntimeContainerDeps, "dir" | "exec" | "log"> & { protocol: number; must: ContainerCare["must"]; operationDeps: (signal: AbortSignal) => DockerOperationDeps };

/** 確かめた配布物を入れて通り道を開き、名乗りと最初の仕事を確かめる。できなければ投げる */
async function connect(deps: Connecting, sha256: string): Promise<Channel> {
  const { dir, must, protocol, log } = deps;
  await must(["exec", RUNTIME_CONTAINER, "mkdir", "-p", PART_DIR]);
  await must(["cp", join(dir, PART_FILE), `${RUNTIME_CONTAINER}:${PART_TARGET}`]);
  const exec = await deps.exec(["exec", "-i", RUNTIME_CONTAINER, "node", PART_TARGET, "agent"]);
  let greeted: (jobs: ReadonlySet<string>) => void = () => undefined;
  const greeting = new Promise<ReadonlySet<string>>((resolve) => {
    greeted = resolve;
  });
  const closing = new AbortController();
  const running = new Set<Promise<unknown>>();
  const receive = receiver({ operations: deps.operationDeps(closing.signal), expected: sha256, protocol, greeted: (jobs) => greeted(jobs), close: () => peer.close(), log, running });
  const peer: RpcPeer = createRpcPeer(exec.stream, exec.stream, receive);
  void peer.closed.then(() => closing.abort());
  const timer = setTimeout(() => peer.close(), HELLO_MS);
  try {
    const jobs = await Promise.race([greeting, peer.closed.then(() => Promise.reject(new Error("名乗る前に閉じました")))]);
    clearTimeout(timer);
    const first: CollectRequest = { op: "collect", cursors: [], max_bytes: 1 };
    parseCollected(first, await peer.request("collect", first, FIRST_JOB_MS));
    return { sha256, jobs, peer, exec, quiet: async () => void (await Promise.allSettled(running)) };
  } catch (error) {
    clearTimeout(timer);
    peer.close();
    exec.kill();
    throw error;
  }
}

type ChannelDeps = Pick<RuntimeContainerDeps, "startable" | "inUse" | "removeCollector" | "restoreCollector" | "now" | "log"> & {
  care: ContainerCare;
  failures: FailureCount;
  parts: PartStore;
  connect: (sha256: string) => Promise<Channel>;
};

/** 失敗が続いた。1 つ前のコンテナの部分があればそれへ、無ければ本体の中の前の実装へ戻す */
async function giveUp({ care, failures, parts, log, restoreCollector }: ChannelDeps, failed: string): Promise<void> {
  if (await parts.rollBack(failed)) return;
  failures.postpone();
  log("runtime_container_stopped", { reason: "failed_repeatedly" });
  // 失敗を数えるのは自分のコンテナだと確かめた後だけなので、ほかの登録のものは消さない
  await care.remove();
  if (!parts.record().replaced) return;
  await parts.save({ replaced: false });
  await restoreCollector();
}

const shut = ({ peer, exec }: Channel): void => {
  peer.close();
  exec.kill();
};

/** 通り道を開く・閉じる・開き直す */
function createChannelKeeper(deps: ChannelDeps) {
  const { care, failures, parts, log } = deps;
  let channel: Channel | null = null;
  /** 通り道が開くのを待ち始めた時刻。まだ試していないか、開いていれば null */
  let openingSince: number | null = null;
  /** 最後に開いた後か起動の後に、開けなかったか切れた */
  let broken = false;
  let stopped = false;

  const fail = (reason: "not_opened" | "closed"): void => {
    failures.note(reason);
    care.rebuildNext();
    broken = true;
    log("runtime_container_failed", { reason });
  };
  const closeChannel = (): void => {
    const closing = channel;
    channel = null;
    if (closing !== null) shut(closing);
  };

  /** 開いた通り道に仕事を任せ、収集コンテナを消す */
  const adopt = async (opened: Channel, version: string): Promise<void> => {
    channel = opened;
    const openedAt = deps.now();
    openingSince = null;
    broken = false;
    void opened.peer.closed.then(() => {
      if (channel !== opened) return;
      channel = null;
      opened.exec.kill();
      if (deps.now() - openedAt >= STEADY_MS) failures.steady();
      fail("closed");
    });
    log("runtime_container_opened", { version });
    await parts.save({ replaced: true });
    // 開いている間に次のものが置かれていれば、1 つ前のもの（今動いているもの）を残す
    if (parts.record().current?.sha256 === opened.sha256) await parts.dropPrevious();
    await deps.removeCollector();
  };

  /** コンテナをそろえて通り道を開く */
  const start = async (image: string, { sha256, version }: NonNullable<PartRecord["current"]>): Promise<void> => {
    // Docker を使えない・まだ起こせないのは、コンテナの部分の失敗に数えない
    const ready = await care.prepare(image).catch(() => null);
    if (ready !== true) {
      log("runtime_container_not_ready", { reason: ready === null ? "docker" : "name_taken" });
      return;
    }
    let opened: Channel;
    try {
      opened = await deps.connect(sha256);
    } catch {
      fail("not_opened");
      return;
    }
    // 開いている間に止められた
    if (stopped) {
      shut(opened);
      return;
    }
    await adopt(opened, version);
  };

  return {
    channel: (): Channel | null => channel,
    stopped: (): boolean => stopped,
    opening: (): boolean => channel === null && !broken && (openingSince === null || deps.now() - openingSince < OPENING_MAX_MS),
    open: async (image: string): Promise<void> => {
      const { current } = parts.record();
      if (channel === null) openingSince ??= deps.now();
      if (current === null || !(await deps.startable())) return;
      if (channel !== null && (channel.sha256 === current.sha256 || deps.inUse())) return;
      closeChannel();
      openingSince ??= deps.now();
      if (await failures.reachedMax()) {
        await giveUp(deps, current.sha256);
        return;
      }
      if (failures.waiting()) return;
      if (!(await parts.intact(current.sha256))) {
        // 途中で切れたか書き換えられた。動かさず、次の更新の受け渡しで取り直す
        await parts.save({ current: null });
        return;
      }
      await start(image, current);
    },
    close: (): void => {
      stopped = true;
      closeChannel();
    },
  };
}

/** 相手が生きているかを軽い頼みで確かめ、答えなければ通り道を閉じる。どの版のコンテナの部分も、知らない頼みをすぐに断るので、断りも答えとみなす */
async function closeIfDead(peer: RpcPeer): Promise<void> {
  try {
    await peer.request("ping", {}, ALIVE_MS);
  } catch (error) {
    if (!(error instanceof RpcRefusal)) peer.close();
  }
}

/** 仕事を 1 つ頼む。失敗したら、理由の種類を記録して投げる。1 つの仕事の失敗では通り道を閉じず、相手が応えないときだけ閉じる */
async function ask<T>(peer: RpcPeer | undefined, log: RuntimeLog, job: string, request: (peer: RpcPeer) => Promise<T>): Promise<T> {
  if (peer === undefined) throw new RpcUnanswered("closed");
  try {
    return await request(peer);
  } catch (error) {
    const reason = failureReasonOf(error);
    // 収集の応答は、形の合わなかった所を `cause` に持つ
    const shape = error instanceof Error && error.cause instanceof z.ZodError ? error.cause : error;
    log("runtime_container_job_failed", { job, reason, ...(shape instanceof z.ZodError ? { fields: wrongFieldsOf(shape) } : {}) });
    // 頼んだ側はすぐに本体の中の実装へ移れるよう、確かめ終わるのを待たせない
    if (reason === "timed_out") void closeIfDead(peer);
    throw error;
  }
}

/** 指示の処理を任せる口。答えを受けられなければ通り道を閉じ、頼まれていた操作が終わってから返す。1 つの指示を、本体とコンテナの部分が同時に行わないためである */
function createInstructionPart(channel: () => Channel | null, opening: () => boolean, log: RuntimeLog): InstructionPart {
  const names = Object.keys(INSTRUCTION_JOBS);
  const able = (): Channel | null => {
    const found = channel();
    return found !== null && names.every((name) => found.jobs.has(name)) ? found : null;
  };
  const request = async <N extends keyof typeof INSTRUCTION_JOBS>({ peer }: Channel, name: N, params: z.output<(typeof INSTRUCTION_JOBS)[N]["params"]>, timeoutMs: number): Promise<void> =>
    await ask(peer, log, name, async (to) => void INSTRUCTION_JOBS[name].result.parse(await to.request(name, z.encode(INSTRUCTION_JOBS[name].params as z.ZodType, params), timeoutMs)));
  return {
    opening,
    announce: (instruction) => {
      const to = able();
      if (to !== null) void request(to, "announce_instruction", { instruction }, SESSION_JOB_MS).catch(() => undefined);
    },
    handle: async (instruction, enabledTeams) => {
      const to = able();
      if (to === null) return "not_taken";
      try {
        await request(to, "handle_instruction", { instruction, enabled_teams: [...enabledTeams] }, INSTRUCTION_MS);
        return "done";
      } catch (error) {
        // 引数の形で断られたなら、まだ何も始めていない
        if (error instanceof RpcRefusal && error.code !== RPC_ERROR.internal) return "not_taken";
        to.peer.close();
        await to.quiet();
        return "cut";
      }
    },
    settle: async (ended) => {
      const to = able();
      return to !== null && (await request(to, "settle_instructions", { ended: [...ended] }, SESSION_JOB_MS).then(() => true, () => false));
    },
  };
}

export async function createRuntimeContainer(deps: RuntimeContainerDeps): Promise<RuntimeContainer> {
  const { dir, log, protocol = CHANNEL_PROTOCOL } = deps;
  const statuses = createStatusReads();
  const operationDeps = (signal: AbortSignal): DockerOperationDeps => {
    const { docker, machineId, maskOf, loginContainers, devContainers, sessionParts, openShell, stream } = deps;
    return { docker, machineId, maskOf, statuses, loginContainers, devContainers, sessionParts, openShell, stream, streams: createExecStreams(deps.exec, signal), signal };
  };
  /** 本体の中の仕事の実装が使う決めた操作を、止めるときに終える */
  const ending = new AbortController();
  const localDeps = operationDeps(ending.signal);

  const care = createContainerCare(deps);
  const failures = createFailureCount(care.inspect, () => deps.now());
  const parts = await createPartStore({ dir, version: deps.version, protocol, log }, failures.reset);
  const connecting: Connecting = { dir, exec: deps.exec, log, protocol, must: care.must, operationDeps };
  const keeper = createChannelKeeper({ ...deps, care, failures, parts, connect: async (sha256) => await connect(connecting, sha256) });
  const peer = (): RpcPeer | undefined => keeper.channel()?.peer;
  const opening = (): boolean => parts.record().replaced && keeper.opening();
  let keeping: Promise<void> | null = null;

  return {
    open: () => keeper.channel() !== null,
    replaced: () => parts.record().replaced,
    opening,
    instructions: createInstructionPart(keeper.channel, opening, log),
    collect: async (request) => await ask(peer(), log, "collect", async (to) => parseCollected(request, await to.request("collect", request, COLLECT_TIMEOUT_MS))),
    works: (name) => keeper.channel()?.jobs.has(name) === true,
    work: async (name, params) =>
      await ask(peer(), log, name, async (to) => SESSION_JOBS[name].result.parse(await to.request(name, z.encode(SESSION_JOBS[name].params as z.ZodType, params), SESSION_JOB_MS)) as SessionJobResult<typeof name>),
    keep: () => {
      if (deps.image === undefined || keeper.stopped()) return Promise.resolve();
      keeping ??= keeper
        .open(deps.image)
        .catch(() => log("runtime_container_not_ready", { reason: "error" }))
        .finally(() => {
          keeping = null;
        });
      return keeping;
    },
    stale: parts.stale,
    update: parts.update,
    operate: async (operation, watch) => await runDockerOperation({ ...localDeps, ...watch }, operation),
    close: () => {
      ending.abort();
      keeper.close();
    },
  };
}
