import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { readDockerMemory } from "../concurrency.ts";
import { SIDECAR_DOCKER_CONFIG_VERSION, SIDECAR_IMAGE } from "../session-image.ts";
import { exitCodeOf, LABEL, missionBranchOf, SessionFailure, sessionNames, sidecarMemory, textOf } from "../session-containers.ts";
import { lacksDefaultIds } from "../sidecar-ids.ts";
import { commandResult, type ManagerDeps, type Names, type SessionHost } from "./host.ts";
import type { SecretPlacer } from "./secrets.ts";

// Docker のサイドカー（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）。起こし、メモリの上限を合わせ、メモリ不足の強制終了を数える

/** サイドカーの cgroup（v2）の出来事の数。`oom_kill` が、メモリ不足で強制終了されたプロセスの数 */
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";
/** サイドカーの Docker が応えるまでに試す回数（1 秒おき） */
const SIDECAR_TRIES = 60;
/** サイドカー */
export function createSidecars(deps: ManagerDeps, host: SessionHost, { masked }: Pick<SecretPlacer, "masked">) {
  const { docker, machineId, signal, wait } = deps;
  const { run, ask, operate, mustOperate, inspectContainer, imageId } = host;
  /** サイドカーのメモリの上限を今の値に合わせたセッション */
  const memoryFitted = new Set<string>();
  /** 最後に数えた、サイドカーのメモリ不足の強制終了の数 */
  const memoryKills = new Map<string, number>();
  let checkingSidecars = false;

  /** 作業場所を、サイドカーの中の 1000 番の利用者にも書けるようにする。前の版のイメージから作ったコンテナにも効くよう、今のイメージの一時のコンテナで打つ */
  const shareWork = async (sessionId: string, narrow: boolean): Promise<void> => {
    const shared = await operate({ name: "one_off_run", task: { kind: "share_work", session_id: sessionId, narrow_ids: narrow } });
    // ACL の無いファイルシステムなど。中の 0 番の利用者では今までどおり書けるので、続ける
    if (shared.code !== 0) deps.onProblem("session_work_not_shared", { session_id: sessionId, ...exitCodeOf(shared) });
  };

  /** 今あるサイドカーのメモリの上限を、作り直さずに合わせる。Docker が使えるメモリを読めなければ変えない（上げた上限を、動いている間に 4 GB へ戻さない） */
  const fitSidecarMemory = async (sessionId: string, current: number): Promise<void> => {
    const dockerMemory = await readDockerMemory(docker, signal);
    if (dockerMemory === null) return;
    const fitted = current === sidecarMemory(dockerMemory) || (await ask(commandResult.nullable(), { name: "sidecar_memory_fit", session_id: sessionId }))?.code;
    if (fitted === true || fitted === 0) memoryFitted.add(sessionId);
    else if (fitted !== undefined) deps.onProblem("session_sidecar_memory_not_updated", { session_id: sessionId, ...exitCodeOf({ code: fitted }) });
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
      if (found !== null) await fitSidecarMemory(sessionId, found.memory);
    }
    await countMemoryKills(sidecar, sessionId);
  };

  const ensureSidecar = async (names: Names, sessionId: string, narrow: boolean): Promise<void> => {
    const pulled = await operate({ name: "sidecar_image_pull" });
    if (pulled.code !== 0) deps.onProblem("session_sidecar_image_not_pulled", { session_id: sessionId, ...exitCodeOf(pulled) });
    const latest = await imageId(SIDECAR_IMAGE);
    let found = await inspectContainer(names.sidecar, sessionId);
    // 止まっているサイドカーが前のイメージか、ビルドキャッシュの上限の設定の前に作ったものなら、作り直す。中で取ったイメージは別のボリューム（names.images）にあるので残る
    if (found !== null && !found.running && ((latest !== null && found.image !== latest) || found.dockerConfig !== SIDECAR_DOCKER_CONFIG_VERSION)) {
      await mustOperate("container_failed", { name: "session_part_remove", session_id: sessionId, part: "sidecar" });
      found = null;
    }
    if (found !== null) await fitSidecarMemory(sessionId, found.memory);
    else await mustOperate("container_failed", { name: "sidecar_create", session_id: sessionId });
    if (found?.running !== true) {
      // 設定は作業場所に置くので、起こすたびに置き直す（セッションの中から変えられても、次の起動で戻る）
      await mustOperate("container_failed", { name: "sidecar_settings_place", session_id: sessionId, narrow_ids: narrow });
      await deps.beforeSidecar?.(sessionId);
      await mustOperate("container_failed", { name: "session_part_start", session_id: sessionId, part: "sidecar" });
      // 強制終了の数は、起動のたびに 0 から始まる
      memoryKills.set(sessionId, 0);
    }
    for (let tries = 0; ; tries += 1) {
      const answered = await run(["exec", names.container, "docker", "version"]);
      if (answered.code === 0) return;
      // 起動に失敗して終わったサイドカーは、待っても応えない
      if (tries >= SIDECAR_TRIES || (await inspectContainer(names.sidecar, sessionId))?.running !== true) throw new SessionFailure("container_failed", textOf(await run(["logs", "--tail", "20", names.sidecar])), answered.code);
      await wait(1_000);
    }
  };

  /**
   * サイドカーを起こす。ミッションのセッションは Docker を使わない会話もできるので、起こせなければ理由を返して Docker の無いまま始める。
   * Docker を使うリポジトリの開発のセッションは、失敗にする
   */
  const startSidecar = async (i: SessionInstruction, names: Names): Promise<string | undefined> => {
    try {
      const narrow = lacksDefaultIds(await operate({ name: "one_off_run", task: { kind: "id_range" } }));
      await shareWork(i.session_id, narrow);
      await ensureSidecar(names, i.session_id, narrow);
      return undefined;
    } catch (error) {
      if (missionBranchOf(i) === null || !(error instanceof SessionFailure) || error.code !== "container_failed") throw error;
      deps.onProblem("session_sidecar_not_started", { session_id: i.session_id, ...exitCodeOf(error) });
      // 応えないサイドカーを残さない。次に始めるときに作り直す
      await operate({ name: "session_part_remove", session_id: i.session_id, part: "sidecar" });
      return masked(i.session_id, error.text);
    }
  };

  const checkSidecars = async (): Promise<void> => {
    if (checkingSidecars) return;
    checkingSidecars = true;
    const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=docker`, "--filter", "status=running", "--format", `{{.Label "${LABEL}.session"}}`]).catch(() => null);
    const sessions = result?.code === 0 ? result.stdout.split("\n").filter((line) => line !== "") : [];
    for (const sessionId of sessions) {
      await checkSidecar(sessionId).catch((error: unknown) => {
        if (signal?.aborted !== true) deps.onProblem("session_sidecar_not_checked", { session_id: sessionId, ...exitCodeOf(error) });
      });
    }
    checkingSidecars = false;
  };

  return { startSidecar, checkSidecars };
}
export type Sidecars = ReturnType<typeof createSidecars>;
