import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CollectRequest } from "@nd-factory/contracts/machine-endpoint";
import { acceptsProtocol, CHANNEL_PROTOCOL, channelHello, RPC_ERROR, SESSION_JOBS, type SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import type { RuntimeContainerManifest } from "@nd-factory/core/runtime-manifest";
import { z } from "zod";
import { COLLECT_TIMEOUT_MS, type CollectPart, parseCollected, RELAY_ROOT } from "./collect.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import type { DockerOperationDeps } from "./docker-operations/area.ts";
import { createExecStreams } from "./docker-operations/streams.ts";
import { operationName, runDockerOperation } from "./docker-operations.ts";
import type { EditorExec } from "./editor.ts";
import type { RuntimeLog } from "./logs.ts";
import { createRpcPeer, type RpcPeer, RpcRefusal } from "./rpc-peer.ts";
import { LABEL, type LocalOperate, RELAY_VOLUME } from "./session-containers.ts";
import type { JobPart } from "./session-jobs.ts";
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
/** 通り道が開くのを、異常とみなさずに待つ長さ（コンテナを作り、最初の仕事を終えるまで） */
const OPENING_MAX_MS = CREATE_MS + FIRST_JOB_MS;
/** この長さの間に、この回数失敗したら戻す。前の実装へ戻したら、この長さの後にもう一度試す */
const FAILURE_WINDOW_MS = 60 * 60_000;
const FAILURES_MAX = 3;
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

export type RuntimeContainerDeps = Pick<DockerOperationDeps, "maskOf" | "loginContainers" | "devContainers" | "sessionParts" | "openShell"> & {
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
type Channel = { sha256: string; jobs: ReadonlySet<string>; peer: RpcPeer; exec: EditorExec };

async function readRecord(dir: string): Promise<PartRecord | null> {
  try {
    return partRecord.parse(JSON.parse(await readFile(join(dir, PART_RECORD_FILE), "utf8")));
  } catch {
    // まだ無いか壊れている。次の更新の受け渡しで置き直す
    return null;
  }
}

/** `docker run` の引数。渡すのは名前つきボリューム nd-relay だけで、ネットワークを持たない */
const createArgs = (machineId: string, image: string): string[] => [
  ...["run", "--detach", "--init", "--name", RUNTIME_CONTAINER, "--label", `${LABEL}.machine=${machineId}`, "--label", `${LABEL}.role=${ROLE}`],
  ...["--restart", "no", "--network", "none", "--security-opt", "no-new-privileges", "--mount", `type=volume,src=${RELAY_VOLUME},dst=${RELAY_ROOT}`],
  ...[image, "sh", "-c", `chmod 1777 ${RELAY_ROOT} && exec sleep infinity`],
];

export async function createRuntimeContainer(deps: RuntimeContainerDeps): Promise<RuntimeContainer> {
  const { dir, docker, log, protocol = CHANNEL_PROTOCOL } = deps;
  let record: PartRecord = (await readRecord(dir)) ?? { current: null, previous: null, body: "", failed: null, replaced: false };
  let channel: Channel | null = null;
  let failures: number[] = [];
  /** 前の実装へ戻して、次に試すまで待っている */
  let resting = false;
  /** 次に開く前に、コンテナを作り直す */
  let rebuild = false;
  let keeping: Promise<void> | null = null;
  /** 通り道が開くのを待ち始めた時刻。まだ試していないか、開いていれば null */
  let openingSince: number | null = null;
  /** 最後に開いた後か起動の後に、開けなかったか切れた */
  let broken = false;
  let stopped = false;
  const statuses = createStatusReads();
  const operationDeps = (signal: AbortSignal): DockerOperationDeps => {
    const { machineId, maskOf, loginContainers, devContainers, sessionParts, openShell } = deps;
    return { docker, machineId, maskOf, statuses, loginContainers, devContainers, sessionParts, openShell, streams: createExecStreams(deps.exec, signal), signal };
  };
  /** 本体の中の仕事の実装が使う決めた操作を、止めるときに終える */
  const ending = new AbortController();
  const localDeps = operationDeps(ending.signal);

  const save = async (change: Partial<PartRecord>): Promise<void> => {
    record = { ...record, ...change };
    await writeFileAtomic(join(dir, PART_RECORD_FILE), `${JSON.stringify(record)}\n`, 0o600);
  };
  const run = async (args: readonly string[], timeoutMs = DOCKER_SHORT_MS): Promise<CommandResult> => await docker(args, { timeoutMs });
  const must = async (args: readonly string[], timeoutMs?: number): Promise<void> => {
    if ((await run(args, timeoutMs)).code !== 0) throw new Error(`docker ${args[0]}`);
  };
  const fail = (reason: string): void => {
    failures = [...failures.filter((at) => deps.now() - at < FAILURE_WINDOW_MS), deps.now()];
    rebuild = true;
    broken = true;
    log("runtime_container_failed", { reason });
  };
  const closeChannel = (): void => {
    const closing = channel;
    channel = null;
    closing?.peer.close();
    closing?.exec.kill();
  };

  /** 自分のコンテナを動いている形にそろえる。ほかの登録のコンテナが同じ名前を使っていれば偽。Docker を使えなければ投げる */
  const prepare = async (image: string): Promise<boolean> => {
    const format = `{{.State.Running}} {{index .Config.Labels "${LABEL}.machine"}} {{index .Config.Labels "${LABEL}.role"}} {{.Config.Image}}`;
    const found = await run(["container", "inspect", "--format", format, RUNTIME_CONTAINER]);
    if (found.code !== 0 && !/no such (object|container)/i.test(found.stderr)) throw new Error("docker inspect");
    if (found.code === 0) {
      const [running, machine, role, from] = found.stdout.trim().split(" ");
      if (machine !== deps.machineId || role !== ROLE) return false;
      if (!rebuild && from === image) {
        if (running !== "true") await must(["start", RUNTIME_CONTAINER]);
        return true;
      }
      await must(["rm", "--force", RUNTIME_CONTAINER]);
    }
    await must(createArgs(deps.machineId, image), CREATE_MS);
    rebuild = false;
    return true;
  };

  /** コンテナの部分から来る頼みの受け口。名乗りの前は、名乗りだけを受ける */
  const receiver = (expected: string, greeted: (jobs: ReadonlySet<string>) => void, close: () => void, signal: AbortSignal) => {
    const operations = operationDeps(signal);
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
        const result = await runDockerOperation(operations, params);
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
  };

  /** 確かめた配布物を入れて通り道を開き、名乗りと最初の仕事を確かめる。できなければ投げる */
  const connect = async (sha256: string): Promise<Channel> => {
    await must(["exec", RUNTIME_CONTAINER, "mkdir", "-p", PART_DIR]);
    await must(["cp", join(dir, PART_FILE), `${RUNTIME_CONTAINER}:${PART_TARGET}`]);
    const exec = await deps.exec(["exec", "-i", RUNTIME_CONTAINER, "node", PART_TARGET, "agent"]);
    let greeted: (jobs: ReadonlySet<string>) => void = () => undefined;
    const greeting = new Promise<ReadonlySet<string>>((resolve) => {
      greeted = resolve;
    });
    const closing = new AbortController();
    const peer: RpcPeer = createRpcPeer(exec.stream, exec.stream, receiver(sha256, (jobs) => greeted(jobs), () => peer.close(), closing.signal));
    void peer.closed.then(() => closing.abort());
    const timer = setTimeout(() => peer.close(), HELLO_MS);
    try {
      const jobs = await Promise.race([greeting, peer.closed.then(() => Promise.reject(new Error("名乗る前に閉じました")))]);
      clearTimeout(timer);
      const first: CollectRequest = { op: "collect", cursors: [], max_bytes: 1 };
      parseCollected(first, await peer.request("collect", first, FIRST_JOB_MS));
      return { sha256, jobs, peer, exec };
    } catch (error) {
      clearTimeout(timer);
      peer.close();
      exec.kill();
      throw error;
    }
  };

  /** 失敗が続いた。1 つ前のコンテナの部分があればそれへ、無ければ本体の中の前の実装へ戻す */
  const giveUp = async (failed: string): Promise<void> => {
    const previous = record.previous === null ? null : await readFile(join(dir, PREVIOUS_FILE)).catch(() => null);
    if (previous !== null) {
      await writeFileAtomic(join(dir, PART_FILE), previous, 0o600);
      await save({ current: record.previous, previous: null, failed });
      failures = [];
      log("runtime_container_rolled_back", { version: record.current?.version ?? "" });
      return;
    }
    resting = true;
    log("runtime_container_stopped", { reason: "failed_repeatedly" });
    // 失敗を数えるのは自分のコンテナだと確かめた後だけなので、ほかの登録のものは消さない
    await run(["rm", "--force", RUNTIME_CONTAINER]).catch(() => null);
    if (!record.replaced) return;
    await save({ replaced: false });
    await deps.restoreCollector();
  };

  const open = async (image: string): Promise<void> => {
    const { current } = record;
    if (channel === null) openingSince ??= deps.now();
    if (current === null || !(await deps.startable())) return;
    if (channel !== null && (channel.sha256 === current.sha256 || deps.inUse())) return;
    closeChannel();
    openingSince ??= deps.now();
    if (failures.filter((at) => deps.now() - at < FAILURE_WINDOW_MS).length >= FAILURES_MAX) {
      if (!resting) await giveUp(current.sha256);
      return;
    }
    resting = false;
    if (sha256Hex(await readFile(join(dir, PART_FILE)).catch(() => "")) !== current.sha256) {
      // 途中で切れたか書き換えられた。動かさず、次の更新の受け渡しで取り直す
      await save({ current: null });
      return;
    }
    // Docker を使えない・まだ起こせないのは、コンテナの部分の失敗に数えない
    const ready = await prepare(image).catch(() => null);
    if (ready !== true) {
      log("runtime_container_not_ready", { reason: ready === null ? "docker" : "name_taken" });
      return;
    }
    let opened: Channel;
    try {
      opened = await connect(current.sha256);
    } catch {
      fail("not_opened");
      return;
    }
    // 開いている間に止められた
    if (stopped) {
      opened.peer.close();
      opened.exec.kill();
      return;
    }
    channel = opened;
    openingSince = null;
    broken = false;
    void opened.peer.closed.then(() => {
      if (channel !== opened) return;
      channel = null;
      opened.exec.kill();
      fail("closed");
    });
    log("runtime_container_opened", { version: current.version });
    await save({ replaced: true });
    // 開いている間に次のものが置かれていれば、1 つ前のもの（今動いているもの）を残す
    if (record.current?.sha256 === current.sha256) {
      await save({ previous: null });
      await rm(join(dir, PREVIOUS_FILE), { force: true });
    }
    await deps.removeCollector();
  };

  return {
    open: () => channel !== null,
    replaced: () => record.replaced,
    opening: () => record.replaced && channel === null && !broken && (openingSince === null || deps.now() - openingSince < OPENING_MAX_MS),
    collect: async (request) => {
      const { peer } = channel ?? {};
      if (peer === undefined) throw new Error("通り道が開いていません");
      try {
        return await peer.request("collect", request, COLLECT_TIMEOUT_MS);
      } catch (error) {
        // 断られたのでなければ、応えない通り道を閉じて開き直す
        if (!(error instanceof RpcRefusal)) peer.close();
        throw error;
      }
    },
    works: (name) => channel?.jobs.has(name) === true,
    work: async (name, params) => {
      const { peer } = channel ?? {};
      if (peer === undefined) throw new Error("通り道が開いていません");
      try {
        return SESSION_JOBS[name].result.parse(await peer.request(name, z.encode(SESSION_JOBS[name].params as z.ZodType, params), SESSION_JOB_MS)) as SessionJobResult<typeof name>;
      } catch (error) {
        // 仕事を行えないコンテナの部分は、通り道を閉じて数え、続けば前の実装へ戻す。もう閉じていれば、数え終えている
        if (channel?.peer === peer) {
          log("runtime_container_job_failed", { job: name });
          peer.close();
        }
        throw error;
      }
    },
    keep: () => {
      if (deps.image === undefined || stopped) return Promise.resolve();
      keeping ??= open(deps.image)
        .catch(() => log("runtime_container_not_ready", { reason: "error" }))
        .finally(() => {
          keeping = null;
        });
      return keeping;
    },
    stale: () => record.current === null || record.body !== deps.version,
    update: async (offered, auto, download) => {
      if (offered === undefined || offered.sha256 === record.failed || !acceptsProtocol(offered.protocol, protocol)) return;
      const { current } = record;
      if (offered.sha256 === current?.sha256) {
        if (record.body !== deps.version) await save({ body: deps.version });
        return;
      }
      // 自動の更新がオフなら、まだ無いときと、持ち主が本体を更新したときだけ替える
      if (!auto && current !== null && record.body === deps.version) return;
      const content = await download(offered.sha256).catch(() => null);
      if (content === null || sha256Hex(content) !== offered.sha256) {
        log("runtime_container_not_updated", { version: offered.version, reason: content === null ? "fetch_failed" : "digest_mismatch" });
        return;
      }
      // 今のものがまだ動くと確かめ終えていなければ、確かめてある 1 つ前のものを残す
      const previous = record.previous ?? current;
      if (current !== null && record.previous === null) await writeFileAtomic(join(dir, PREVIOUS_FILE), await readFile(join(dir, PART_FILE)), 0o600);
      await writeFileAtomic(join(dir, PART_FILE), content, 0o600);
      await save({ current: { version: offered.version, sha256: offered.sha256, protocol: offered.protocol }, previous, body: deps.version });
      failures = [];
      log("runtime_container_updated", { version: offered.version });
    },
    operate: async (operation, watch) => await runDockerOperation({ ...localDeps, ...watch }, operation),
    close: () => {
      stopped = true;
      ending.abort();
      closeChannel();
    },
  };
}
