import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { readDockerMemory } from "../concurrency.ts";
import { SIDECAR_DOCKER_CONFIG, SIDECAR_DOCKER_CONFIG_LABEL, SIDECAR_DOCKER_CONFIG_PATH, SIDECAR_DOCKER_CONFIG_VERSION, SIDECAR_IMAGE } from "../session-image.ts";
import { LABEL, LONG_MS, missionBranchOf, SessionFailure, sessionNames, sidecarMemory, START_MS, textOf, volume, WORK } from "../session-containers.ts";
import { NARROW_INNER_USER, needsNarrowIds, placeNarrowIds } from "../sidecar-ids.ts";
import type { ManagerDeps, Names, SessionHost } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { SecretPlacer } from "./secrets.ts";

// Docker のサイドカー（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）。起こし、メモリの上限を合わせ、メモリ不足の強制終了を数える

/** サイドカーの cgroup（v2）の出来事の数。`oom_kill` が、メモリ不足で強制終了されたプロセスの数 */
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";
/** サイドカーの Docker が応えるまでに試す回数（1 秒おき） */
const SIDECAR_TRIES = 60;
/** セッションの利用者（イメージの USER）。作業場所の持ち主 */
const SESSION_USER = "node";
/** `docker create` と `docker update` に渡すメモリの上限。スワップは、メモリと同じ量を足す */
export const memoryArgs = (memory: number): string[] => ["--memory", String(memory), "--memory-swap", String(memory * 2)];

/** サイドカーを作る `docker` の引数 */
export const sidecarArgs = (names: Names, labels: readonly string[], dockerMemory: number | null): string[] => [
  "create",
  "--name",
  names.sidecar,
  ...labels,
  "--label",
  `${SIDECAR_DOCKER_CONFIG_LABEL}=${SIDECAR_DOCKER_CONFIG_VERSION}`,
  // テストが localhost のポートにつなげるよう、セッションのコンテナとネットワークを共有する
  "--network",
  `container:${names.container}`,
  // 特権の無い Docker に要る緩め（サイドカーだけに掛ける）
  ...["seccomp", "apparmor", "systempaths"].flatMap((name) => ["--security-opt", `${name}=unconfined`]),
  "--device",
  "/dev/net/tun",
  // 中の cgroup は使えないので、外から全体に掛ける
  ...memoryArgs(sidecarMemory(dockerMemory)),
  ...volume(names.work, WORK),
  ...volume(names.images, "/home/rootless/.local/share/docker"),
  SIDECAR_IMAGE,
  "dockerd",
  `--host=unix://${WORK}/.nd/run/docker.sock`,
  `--config-file=${SIDECAR_DOCKER_CONFIG_PATH}`,
];

/** サイドカー */
export function createSidecars(deps: ManagerDeps, host: SessionHost, { writeFileAs }: ContainerFiles, { masked }: Pick<SecretPlacer, "masked">) {
  const { docker, machineId, signal, wait } = deps;
  const { run, must, launch, labels, inspectContainer, ensureVolume, oneOff, pullLatest } = host;
  /** サイドカーのメモリの上限を今の値に合わせたセッション */
  const memoryFitted = new Set<string>();
  /** 最後に数えた、サイドカーのメモリ不足の強制終了の数 */
  const memoryKills = new Map<string, number>();
  let checkingSidecars = false;

  /** 作業場所を、サイドカーの中の 1000 番の利用者にも書けるようにする。前の版のイメージから作ったコンテナにも効くよう、今のイメージの一時のコンテナで打つ */
  const shareWork = async (tag: string, work: string, narrow: boolean): Promise<void> => {
    const shared = await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(work, WORK)], ["share", ...(narrow ? [NARROW_INNER_USER] : [])]), START_MS);
    // ACL の無いファイルシステムなど。中の 0 番の利用者では今までどおり書けるので、続ける
    if (shared.code !== 0) deps.onProblem("session_work_not_shared");
  };

  /** 今あるサイドカーのメモリの上限を、作り直さずに合わせる。Docker が使えるメモリを読めなければ変えない（上げた上限を、動いている間に 4 GB へ戻さない） */
  const fitSidecarMemory = async (sidecar: string, sessionId: string, current: number, dockerMemory: number | null): Promise<void> => {
    if (dockerMemory === null) return;
    const memory = sidecarMemory(dockerMemory);
    if (current === memory || (await run(["update", ...memoryArgs(memory), sidecar])).code === 0) memoryFitted.add(sessionId);
    else deps.onProblem("session_sidecar_memory_not_updated");
  };

  const countMemoryKills = async (sidecar: string, sessionId: string): Promise<void> => {
    const result = await run(["exec", sidecar, "cat", MEMORY_EVENTS]);
    const found = result.code === 0 ? /^oom_kill (\d+)$/m.exec(result.stdout)?.[1] : undefined;
    if (found === undefined) return;
    const total = Number(found);
    // nd ランタイムを起こし直した後の最初の回は、前に知らせた分かが分からないので、数えるだけにする
    const before = memoryKills.get(sessionId) ?? total;
    memoryKills.set(sessionId, total);
    if (total > before) deps.onOutOfMemory(sessionId, total - before, total);
  };

  const checkSidecar = async (sessionId: string): Promise<void> => {
    const { sidecar } = sessionNames(sessionId, machineId);
    if (!memoryFitted.has(sessionId)) {
      const found = await inspectContainer(sidecar, sessionId);
      if (found !== null) await fitSidecarMemory(sidecar, sessionId, found.memory, await readDockerMemory(docker, signal));
    }
    await countMemoryKills(sidecar, sessionId);
  };

  const ensureSidecar = async (names: Names, sessionId: string, narrow: boolean): Promise<void> => {
    const latest = await pullLatest(SIDECAR_IMAGE, "session_sidecar_image_not_pulled");
    let found = await inspectContainer(names.sidecar, sessionId);
    // 止まっているサイドカーが前のイメージか、ビルドキャッシュの上限の設定の前に作ったものなら、作り直す。中で取ったイメージは別のボリューム（names.images）にあるので残る
    if (found !== null && !found.running && ((latest !== null && found.image !== latest) || found.dockerConfig !== SIDECAR_DOCKER_CONFIG_VERSION)) {
      await must("container_failed", ["rm", names.sidecar]);
      found = null;
    }
    const dockerMemory = await readDockerMemory(docker, signal);
    if (found !== null) await fitSidecarMemory(names.sidecar, sessionId, found.memory, dockerMemory);
    else {
      await ensureVolume(names.images, sessionId);
      const made = await launch(sidecarArgs(names, labels(sessionId, "docker"), dockerMemory), LONG_MS);
      if (made.code !== 0) throw new SessionFailure("container_failed", textOf(made));
    }
    if (found?.running !== true) {
      // 設定は作業場所に置くので、起こすたびに置き直す（セッションの中から変えられても、次の起動で戻る）
      // 置き場（/work/.nd/run）はセッションの利用者のものなので、その利用者で置く
      const placed = await writeFileAs(SESSION_USER, names.container, SIDECAR_DOCKER_CONFIG_PATH, SIDECAR_DOCKER_CONFIG);
      if (placed?.code !== 0) throw new SessionFailure("container_failed", placed === null ? "" : textOf(placed));
      const ids = narrow ? await placeNarrowIds(run, names.sidecar) : null;
      if (ids !== null && ids.code !== 0) throw new SessionFailure("container_failed", textOf(ids));
      await deps.beforeSidecar?.(sessionId);
      await must("container_failed", ["start", names.sidecar]);
      // 強制終了の数は、起動のたびに 0 から始まる
      memoryKills.set(sessionId, 0);
    }
    for (let tries = 0; (await run(["exec", names.container, "docker", "version"])).code !== 0; tries += 1) {
      // 起動に失敗して終わったサイドカーは、待っても応えない
      if (tries >= SIDECAR_TRIES || (await inspectContainer(names.sidecar, sessionId))?.running !== true) throw new SessionFailure("container_failed", textOf(await run(["logs", "--tail", "20", names.sidecar])));
      await wait(1_000);
    }
  };

  /**
   * サイドカーを起こす。ミッションのセッションは Docker を使わない会話もできるので、起こせなければ理由を返して Docker の無いまま始める。
   * Docker を使うリポジトリの開発のセッションは、失敗にする
   */
  const startSidecar = async (i: SessionInstruction, names: Names, tag: string): Promise<string | undefined> => {
    try {
      const narrow = await needsNarrowIds(run, tag);
      await shareWork(tag, names.work, narrow);
      await ensureSidecar(names, i.session_id, narrow);
      return undefined;
    } catch (error) {
      if (missionBranchOf(i) === null || !(error instanceof SessionFailure) || error.code !== "container_failed") throw error;
      deps.onProblem("session_sidecar_not_started");
      // 応えないサイドカーを残さない。次に始めるときに作り直す
      await run(["rm", "--force", names.sidecar]);
      return masked(i.session_id, error.text);
    }
  };

  const checkSidecars = async (): Promise<void> => {
    if (checkingSidecars) return;
    checkingSidecars = true;
    const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=docker`, "--filter", "status=running", "--format", `{{.Label "${LABEL}.session"}}`]).catch(() => null);
    const sessions = result?.code === 0 ? result.stdout.split("\n").filter((line) => line !== "") : [];
    for (const sessionId of sessions) {
      await checkSidecar(sessionId).catch(() => {
        if (signal?.aborted !== true) deps.onProblem("session_sidecar_not_checked");
      });
    }
    checkingSidecars = false;
  };

  return { startSidecar, checkSidecars };
}
export type Sidecars = ReturnType<typeof createSidecars>;
