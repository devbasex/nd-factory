import type { CommandResult, CommandRunner } from "./command.ts";
import type { LogWriter } from "./logs.ts";
import { containerImage, sessionNames } from "./session-containers.ts";
import { BUILD_CACHE_MAX, SIDECAR_IMAGE } from "./session-image.ts";
import { needsNarrowIds, placeNarrowIds } from "./sidecar-ids.ts";
import type { StorageStage } from "@nd-factory/contracts/rows/local";

// 判断の要らない片付けと、段階に応じた抑制と停止（#1761。設計は docs/nd-factory/disk-space.md の「溜まる元を絞る」「消し方」「段階と動き」）。
// 消すのは、セッションの Docker のサイドカーの中のビルドキャッシュと、止まっていて Issue の閉じたテスト用コンテナ（NDF がラベル `ndf.issue` を付けたもの）だけである。
// ボリューム・ラベルの無いコンテナ・自分のマシンのラベルの無いものには触れない。止まっているセッションは起こさず、データのボリュームだけを持つ一時のサイドカーで片付ける。
// AI は使わず、サーバーにも頼らない

const LABEL = "dev.nd-factory";
const HOUR_MS = 60 * 60_000;
/** 平常の片付けの間隔 */
const CLEAN_EVERY_MS = HOUR_MS;
/** 注意以上で、サイドカーのビルドキャッシュを減らす量（平常は上限の BUILD_CACHE_MAX まで） */
const BUILD_CACHE_TIGHT = "2GB";
/** NDF がテスト用コンテナに付けるラベル（ai-plugins#6751 の docker_shim）。Issue の番号と、記録の保存先（Issue のリポジトリの作業場所の中） */
const ISSUE_LABEL = "ndf.issue";
const RECORDS_LABEL = "ndf.records";
/** サイドカーの Docker の口。動いているサイドカーは作業場所の中に置く（session-manager/sidecar.ts の ensureSidecar） */
const SIDECAR_SOCKET = "unix:///work/.nd/run/docker.sock";
/** 一時のサイドカーの Docker の口。作業場所をマウントしないので、コンテナの中に置く */
const CLEANUP_SOCKET = "unix:///tmp/nd-cleanup.sock";
/** 一時のサイドカーのデータの置き場（本物のサイドカーと同じ） */
const SIDECAR_DATA = "/home/rootless/.local/share/docker";
const WORK = "/work";
const GH_CONFIG = `${WORK}/.nd/home/.config/gh`;
/** 一時のサイドカーの Docker が応えるまでに試す回数（1 秒おき） */
const CLEANUP_TRIES = 60;
const SHORT_MS = 60_000;
const PRUNE_MS = 10 * 60_000;
/** release が戻ってから本物のサイドカーが起き終わるまでの上限（session-manager/sidecar.ts の ensureSidecar の `docker start` の待ちの上限と同じ長さ） */
const RESUMING_MS = 60_000;
/** Issue の状態を読む。閉じていれば CLOSED を出す。読めなければ 0 でない終了コード */
const ISSUE_STATE = 'cd "$1" && exec gh issue view "$2" --json state --jq .state';

/** 一時のサイドカーの名前 */
export const cleanupSidecarName = (sessionId: string, machineId: string): string => `${sessionNames(sessionId, machineId).sidecar}-cleanup`;

/**
 * 段階に応じたマシン全体の同時実行の上限（disk-space.md の「段階と動き」）。抑制は半分（切り上げ）、停止は 0。
 * 0 を渡しても、割り振り（concurrency.ts の allot）は動いている実行を止めないので、上限は「今動いている数」に固定され、新しい着手だけが止まる
 */
export function storageCap(stage: StorageStage | null, machine: number): number {
  if (stage === "throttle") return Math.ceil(machine / 2);
  if (stage === "stop") return 0;
  return machine;
}

/** 新しいセッションと再開を止める段階か */
export const startsStopped = (stage: StorageStage | null): boolean => stage === "stop";

const STAGE_RANK: Readonly<Record<StorageStage, number>> = { normal: 0, attention: 1, throttle: 2, stop: 3 };

/** 片付けの側が受け取るセッションの状態。一覧を取った時点のものなので、触る直前に sessionActivity で読み直す */
export type SessionState = { readonly session_id: string; readonly state: "running" | "stopped" | "paused" };

type ContainerActivity = "running" | "stopped" | "paused";

/** コンテナの状態。凍ったコンテナは Docker の `State.Running` が真のままなので、`State.Paused` も読む。無いか読めなければ null */
async function containerActivity(docker: CommandRunner, name: string): Promise<ContainerActivity | null> {
  const result = await docker(["container", "inspect", "--format", "{{.State.Running}} {{.State.Paused}}", name], { timeoutMs: SHORT_MS }).catch(() => null);
  if (result?.code !== 0) return null;
  const [running, paused] = result.stdout.trim().split(" ");
  if (paused === "true") return "paused";
  if (running === "true") return "running";
  return running === "false" ? "stopped" : null;
}

type SessionActivity = {
  /** セッションのコンテナとサイドカーのどちらかが凍っているか。セッションのコンテナを読めず、凍っていないと言えなければ null */
  readonly paused: boolean | null;
  readonly container: ContainerActivity | null;
  /** サイドカーが無いセッションでは null */
  readonly sidecar: ContainerActivity | null;
};

/** セッションの今の状態。凍らせる順（セッションのコンテナが先。session-pause.md の「止める順と戻す順」）に読むので、読む間に凍り始めても、サイドカーが凍っていれば分かる */
export async function sessionActivity(docker: CommandRunner, sessionId: string, machineId: string): Promise<SessionActivity> {
  const names = sessionNames(sessionId, machineId);
  const container = await containerActivity(docker, names.container);
  const sidecar = await containerActivity(docker, names.sidecar);
  const paused = container === "paused" || sidecar === "paused" || (container === null ? null : false);
  return { paused, container, sidecar };
}

/** 片付けの途中でセッションが一時停止した。失敗として数えず、そのセッションの片付けをやめる */
class SessionPaused extends Error {}

export type StorageCleanerDeps = {
  docker: CommandRunner;
  machineId: string;
  now: () => number;
  /** このマシンのセッション（ラベルで探したもの）。止まっているものも含む */
  sessions: () => Promise<readonly SessionState[]>;
  /** 片付けの結果は info、片付けられないものは warn で残す。量・名前・Issue の番号だけを書く */
  logger: Pick<LogWriter, "info" | "warn">;
  /** 待ち（テストは差し替える） */
  wait?: (ms: number) => Promise<void>;
  /** ローカル検証環境の、作り直せるものの片付け。`isTight` は段階が注意以上か。消せないものがあれば偽を返す（local-env/cleanup.ts） */
  cleanLocalEnvs?: (isTight: boolean) => Promise<boolean>;
  /** 1 回の片付けの結果（片付けたセッション・消したテスト用コンテナ・片付けられなかった数）。推移の記録の出来事に残す（disk-space.md の「切断の間とつながり直した後」） */
  onCleaned?: (summary: { readonly sessions: number; readonly test_containers: number; readonly failed: number }) => void;
};

export type StorageCleaner = {
  /** 片付けの時刻が来ているか、段階が前の片付けより悪くなっていれば片付ける。前の回が終わっていなければ何もしない */
  tick(stage: StorageStage | null): Promise<void>;
  /** そのセッションの一時のサイドカーを止め、起動の途中なら終わりを待って消す。本物のサイドカーを起こす前に呼ぶ（同じボリュームを 2 つの Docker が使わないため） */
  release(sessionId: string): Promise<void>;
};

/** 片付け中のセッション。`released` は片付けをやめる印、`settled` は一時のサイドカーを作る・消す操作の終わり（release はこれを待ってから消す） */
type Borrow = { released: boolean; settled: Promise<unknown> };

type Inner = (args: readonly string[], timeoutMs?: number) => Promise<CommandResult>;

/** 片付けの各段が使うもの */
type Tools = Pick<StorageCleanerDeps, "docker" | "machineId" | "logger"> & {
  readonly wait: (ms: number) => Promise<void>;
  /** PC の Docker で打つ。打てなければ null */
  readonly run: (args: readonly string[], timeoutMs?: number) => Promise<CommandResult | null>;
  readonly activityOf: (sessionId: string) => Promise<SessionActivity>;
};

/** 1 回の片付け。`tight` はビルドキャッシュを平常より減らすか */
type Round = { readonly tight: boolean; readonly result: { sessions: number; test_containers: number; failed: number } };

const toolsOf = ({ docker, machineId, logger, wait }: StorageCleanerDeps): Tools => ({
  docker,
  machineId,
  logger,
  wait: wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  run: async (args, timeoutMs = SHORT_MS) => await docker(args, { timeoutMs }).catch(() => null),
  activityOf: async (sessionId) => await sessionActivity(docker, sessionId, machineId),
});

/** 片付けられなかったものを数え、記録に残す */
const noteFailed = ({ logger }: Tools, { result }: Round, fields: { readonly session_id?: string; readonly target: string }): void => {
  result.failed += 1;
  logger.warn("storage_cleanup_failed", fields);
};

/** Issue が閉じているか。セッションの作業場所を読むだけでマウントし、そのセッションの gh のログインで読む。読めなければ閉じていないとみなす */
const issueClosed = async ({ docker, machineId, run }: Tools, sessionId: string, records: string, issue: string): Promise<boolean> => {
  const names = sessionNames(sessionId, machineId);
  const image = await containerImage(docker, names.container, SHORT_MS);
  if (image === null) return false;
  const result = await run([
    "run",
    "--rm",
    "--label",
    `${LABEL}.machine=${machineId}`,
    "--label",
    `${LABEL}.role=cleanup`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=volume,src=${names.work},dst=${WORK},readonly`,
    "--mount",
    `type=volume,src=${names.auth},dst=${GH_CONFIG},volume-subpath=gh,readonly`,
    "--env",
    `HOME=${WORK}/.nd/home`,
    "--env",
    "GH_NO_UPDATE_NOTIFIER=1",
    "--entrypoint",
    "sh",
    image,
    "-c",
    ISSUE_STATE,
    "sh",
    records,
    issue,
  ]);
  return result?.code === 0 && result.stdout.trim() === "CLOSED";
};

/** 止まっていて、ラベルの Issue が閉じているテスト用コンテナを消す。`rm` に --force を付けないので、消す直前に動き出したものは Docker が断る */
const removeClosedTests = async (tools: Tools, sessionId: string, inner: Inner): Promise<number> => {
  const listed = await inner(["ps", "--all", "--filter", `label=${ISSUE_LABEL}`, ...["exited", "created", "dead"].flatMap((s) => ["--filter", `status=${s}`]), "--format", `{{.ID}}\t{{.Label "${ISSUE_LABEL}"}}\t{{.Label "${RECORDS_LABEL}"}}`]);
  if (listed.code !== 0) return 0;
  const byIssue = new Map<string, { records: string; issue: string; ids: string[] }>();
  for (const line of listed.stdout.split("\n")) {
    const [id = "", issue = "", records = ""] = line.trim().split("\t");
    if (id === "" || !/^\d+$/.test(issue) || !records.startsWith("/")) continue;
    const key = `${records}\t${issue}`;
    byIssue.set(key, { records, issue, ids: [...(byIssue.get(key)?.ids ?? []), id] });
  }
  let removed = 0;
  for (const { records, issue, ids } of byIssue.values()) {
    if (!(await issueClosed(tools, sessionId, records, issue))) continue;
    for (const id of ids) if ((await inner(["rm", id])).code === 0) removed += 1;
  }
  return removed;
};

/** ビルドキャッシュを上限まで減らし、閉じた Issue のテスト用コンテナを消す */
const cleanInside = async (tools: Tools, sessionId: string, inner: Inner, round: Round): Promise<void> => {
  const pruned = await inner(["builder", "prune", "--force", "--max-used-space", round.tight ? BUILD_CACHE_TIGHT : BUILD_CACHE_MAX], PRUNE_MS);
  if (pruned.code !== 0) {
    noteFailed(tools, round, { session_id: sessionId, target: "build_cache" });
  }
  const removed = await removeClosedTests(tools, sessionId, inner);
  tools.logger.info("storage_cleaned", { session_id: sessionId, test_containers: removed });
  round.result.sessions += 1;
  round.result.test_containers += removed;
};

/** サイドカーの中の Docker。打つたびに、セッションが一時停止していないかを読む。打っている間に凍って失敗したものも、一時停止として扱う */
const innerOf = ({ run, activityOf }: Tools, sessionId: string, container: string, host: string): Inner => {
  const stopIfPaused = async (): Promise<void> => {
    if ((await activityOf(sessionId)).paused === true) throw new SessionPaused();
  };
  return async (args, timeoutMs = SHORT_MS) => {
    await stopIfPaused();
    const result = await run(["exec", container, "docker", "--host", host, ...args], timeoutMs);
    if (result?.code !== 0) await stopIfPaused();
    return result ?? { code: 1, stdout: "", stderr: "" };
  };
};

/** 一時のサイドカーを起こす。本物のサイドカーが動き出したか、セッションが一時停止したか、release が来ていれば、起こさずに `skipped` を返す */
const startCleanupSidecar = async ({ machineId, run, activityOf }: Tools, sessionId: string, mark: Borrow): Promise<CommandResult | "skipped" | null> => {
  const name = cleanupSidecarName(sessionId, machineId);
  /** 片付けの対象に選んだ後も、本物のサイドカーが止まったままで、セッションが一時停止していないか */
  const stillStopped = async (): Promise<boolean> => {
    const { paused, sidecar } = await activityOf(sessionId);
    return paused === false && sidecar === "stopped";
  };
  // 前の回に消し損ねたものがあれば消してから作る
  await run(["rm", "--force", name]);
  const narrow = await needsNarrowIds(run, SIDECAR_IMAGE);
  if (!(await stillStopped()) || mark.released) return "skipped";
  const started = await run(
    [
      // 番号の範囲は、起こす前に置く
      ...(narrow ? ["create"] : ["run", "--detach"]),
      "--rm",
      "--name",
      name,
      "--label",
      `${LABEL}.machine=${machineId}`,
      "--label",
      `${LABEL}.session=${sessionId}`,
      "--label",
      `${LABEL}.role=cleanup`,
      "--network",
      "none",
      ...["seccomp", "apparmor", "systempaths"].flatMap((option) => ["--security-opt", `${option}=unconfined`]),
      "--device",
      "/dev/net/tun",
      "--mount",
      `type=volume,src=${sessionNames(sessionId, machineId).images},dst=${SIDECAR_DATA}`,
      SIDECAR_IMAGE,
      "dockerd",
      `--host=${CLEANUP_SOCKET}`,
    ],
    PRUNE_MS,
  );
  if (!narrow || started?.code !== 0) return started;
  const placed = await placeNarrowIds(run, name);
  if (placed?.code !== 0) return placed;
  return (await stillStopped()) ? await run(["start", name]) : "skipped";
};

/** 止まっているサイドカーのデータのボリュームだけを持つ、ネットワークの無い一時のサイドカーで片付ける。セッションは起こさない */
const cleanStopped = async (tools: Tools, sessionId: string, mark: Borrow, round: Round): Promise<void> => {
  const name = cleanupSidecarName(sessionId, tools.machineId);
  try {
    const starting = startCleanupSidecar(tools, sessionId, mark);
    mark.settled = starting;
    const started = await starting;
    if (mark.released || started === "skipped") return;
    if (started === null || started.code !== 0) {
      noteFailed(tools, round, { session_id: sessionId, target: "cleanup_sidecar" });
      return;
    }
    const inner = innerOf(tools, sessionId, name, CLEANUP_SOCKET);
    for (let tries = 0; (await inner(["version"])).code !== 0; tries += 1) {
      if (mark.released) return;
      if (tries >= CLEANUP_TRIES) {
        noteFailed(tools, round, { session_id: sessionId, target: "cleanup_sidecar" });
        return;
      }
      await tools.wait(1_000);
    }
    if (!mark.released) await cleanInside(tools, sessionId, inner, round);
  } finally {
    // 解放済みなら release が消す
    if (!mark.released) {
      mark.settled = tools.run(["rm", "--force", name]);
      await mark.settled;
    }
  }
};

/** 判断の要らない片付けを、平常は 1 時間ごとに、段階が悪くなればすぐに行う */
export function createStorageCleaner(deps: StorageCleanerDeps): StorageCleaner {
  const tools = toolsOf(deps);
  const { machineId, run, activityOf } = tools;
  let running = false;
  let lastAtMs: number | null = null;
  let lastRank = 0;
  const borrowed = new Map<string, Borrow>();
  /** セッションごとの、最後に release が終わった時刻 */
  const releasedAtMs = new Map<string, number>();

  /** release が戻った後の、本物のサイドカーを起こしている途中かもしれない間か */
  const resuming = (sessionId: string): boolean => {
    const at = releasedAtMs.get(sessionId);
    return at !== undefined && deps.now() - at < RESUMING_MS;
  };

  const cleanSession = async (session: SessionState, round: Round): Promise<void> => {
    if (session.state === "paused") return;
    const sessionId = session.session_id;
    // サイドカーの状態を読む間に release が来ても分かるよう、読む前に印を置く
    const mark: Borrow = { released: false, settled: Promise.resolve() };
    borrowed.set(sessionId, mark);
    try {
      const { paused, sidecar } = await activityOf(sessionId);
      // 一時停止のセッションは、中を読めず、凍ったサイドカーがデータのボリュームを使っているので触らない。Docker を使わないセッション（サイドカーが無い）は、片付けるものが無い
      if (paused !== false || sidecar === null) return;
      if (sidecar === "running") await cleanInside(tools, sessionId, innerOf(tools, sessionId, sessionNames(sessionId, machineId).sidecar, SIDECAR_SOCKET), round);
      // サイドカーが止まっていて、起こす途中でもなければ、そのデータは使われていない。セッションが動いていても止まっていても、一時のサイドカーで片付ける
      else if (!mark.released && !resuming(sessionId)) await cleanStopped(tools, sessionId, mark, round);
    } catch (error) {
      if (!(error instanceof SessionPaused)) throw error;
    } finally {
      // release が一時のサイドカーを消し終えるまで、次の片付けに進まない
      await mark.settled;
      borrowed.delete(sessionId);
    }
  };

  return {
    tick: async (stage) => {
      const nowMs = deps.now();
      const rank = stage === null ? 0 : STAGE_RANK[stage];
      const worse = rank > lastRank;
      if (running || (!worse && lastAtMs !== null && nowMs - lastAtMs < CLEAN_EVERY_MS)) {
        // 良くなった段階は覚え、また悪くなったときにすぐ片付ける
        if (!running) lastRank = Math.min(lastRank, rank);
        return;
      }
      running = true;
      lastAtMs = nowMs;
      lastRank = rank;
      const round: Round = { tight: rank >= STAGE_RANK.attention, result: { sessions: 0, test_containers: 0, failed: 0 } };
      try {
        for (const session of await deps.sessions()) await cleanSession(session, round);
      } catch {
        noteFailed(tools, round, { target: "sessions" });
      }
      try {
        if ((await deps.cleanLocalEnvs?.(round.tight)) === false) noteFailed(tools, round, { target: "local_envs" });
      } catch {
        noteFailed(tools, round, { target: "local_envs" });
      } finally {
        running = false;
      }
      if (round.result.sessions > 0 || round.result.failed > 0) deps.onCleaned?.(round.result);
    },
    release: async (sessionId) => {
      const mark = borrowed.get(sessionId);
      if (mark !== undefined) {
        mark.released = true;
        // 作る途中の `docker run` には `rm` が効かないので、終わりを待ってから消す
        mark.settled = mark.settled.then(async () => await run(["rm", "--force", cleanupSidecarName(sessionId, machineId)]));
        await mark.settled;
      }
      releasedAtMs.set(sessionId, deps.now());
    },
  };
}
