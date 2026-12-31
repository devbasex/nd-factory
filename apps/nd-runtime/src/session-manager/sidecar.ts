import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { SIDECAR_DOCKER_CONFIG_VERSION } from "../session-image.ts";
import { exitCodeOf, LABEL, missionBranchOf, SessionFailure, sessionNames, textOf } from "../session-containers.ts";
import { lacksDefaultIds } from "../sidecar-ids.ts";
import { commandResult, type InstructionDeps, type ManagerDeps, type SessionHost, type SessionOperations } from "./host.ts";
import type { SecretPlacer } from "./secrets.ts";

// Docker のサイドカー（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）。起こし、メモリの上限を合わせ、メモリ不足の強制終了を数える

/** サイドカーの cgroup（v2）の出来事の数。`oom_kill` が、メモリ不足で強制終了されたプロセスの数 */
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";
/** サイドカーの Docker が応えるまでに試す回数（1 秒おき） */
const SIDECAR_TRIES = 60;
/** サイドカーのメモリの上限と、メモリ不足の強制終了の数。始める手順と見回りが同じ覚えを使う */
export function createSidecarMemory({ ask, patrolFailed }: SessionOperations) {
  /** サイドカーのメモリの上限を今の値に合わせたセッション */
  const fitted = new Set<string>();
  /** 最後に数えた、サイドカーのメモリ不足の強制終了の数 */
  const kills = new Map<string, number>();

  /** 今あるサイドカーのメモリの上限を、作り直さずに合わせる。Docker が使えるメモリを読めなければ変えない（上げた上限を、動いている間に 4 GB へ戻さない） */
  const fit = async (sessionId: string): Promise<void> => {
    const updated = await ask(commandResult.nullable(), { name: "sidecar_memory_fit", session_id: sessionId });
    if (updated === null) return;
    if (updated.code === 0) fitted.add(sessionId);
    else await patrolFailed(sessionId, "session_sidecar_memory_not_updated", updated);
  };

  return {
    fit,
    isFitted: (sessionId: string): boolean => fitted.has(sessionId),
    /** 強制終了の数は、起動のたびに 0 から始まる */
    started: (sessionId: string): void => void kills.set(sessionId, 0),
    /** 数えた数を覚え、前から増えた数を返す。nd ランタイムを起こし直した後の最初の回は、前に知らせた分かが分からないので、数えるだけにする */
    counted: (sessionId: string, total: number): number => {
      const before = kills.get(sessionId) ?? total;
      kills.set(sessionId, total);
      return total - before;
    },
  };
}
export type SidecarMemory = ReturnType<typeof createSidecarMemory>;

/** サイドカーを起こす手順 */
export function createSidecars(deps: InstructionDeps, { operate, mustOperate, findPart, findImage, runStep }: SessionOperations, memory: SidecarMemory, { masked }: Pick<SecretPlacer, "masked">) {
  const { wait } = deps;

  /** 作業場所を、サイドカーの中の 1000 番の利用者にも書けるようにする。前の版のイメージから作ったコンテナにも効くよう、今のイメージの一時のコンテナで打つ */
  const shareWork = async (sessionId: string, narrow: boolean): Promise<void> => {
    const shared = await operate({ name: "one_off_run", task: { kind: "share_work", session_id: sessionId, narrow_ids: narrow } });
    // ACL の無いファイルシステムなど。中の 0 番の利用者では今までどおり書けるので、続ける
    if (shared.code !== 0) deps.onProblem("session_work_not_shared", { session_id: sessionId, ...exitCodeOf(shared) });
  };

  const ensureSidecar = async (sessionId: string, narrow: boolean): Promise<void> => {
    const pulled = await operate({ name: "sidecar_image_pull" });
    if (pulled.code !== 0) deps.onProblem("session_sidecar_image_not_pulled", { session_id: sessionId, ...exitCodeOf(pulled) });
    const latest = await findImage("sidecar");
    let found = await findPart(sessionId, "sidecar");
    // 止まっているサイドカーが前のイメージか、ビルドキャッシュの上限の設定の前に作ったものなら、作り直す。中で取ったイメージは別のボリューム（names.images）にあるので残る
    if (found !== null && !found.running && ((latest !== null && found.image !== latest.id) || found.dockerConfig !== SIDECAR_DOCKER_CONFIG_VERSION)) {
      await mustOperate("container_failed", { name: "session_part_remove", session_id: sessionId, part: "sidecar" });
      found = null;
    }
    if (found !== null) await memory.fit(sessionId);
    else await mustOperate("container_failed", { name: "sidecar_create", session_id: sessionId });
    if (found?.running !== true) {
      // 設定は作業場所に置くので、起こすたびに置き直す（セッションの中から変えられても、次の起動で戻る）
      await mustOperate("container_failed", { name: "sidecar_settings_place", session_id: sessionId, narrow_ids: narrow });
      await deps.beforeSidecar?.(sessionId);
      await mustOperate("container_failed", { name: "session_part_start", session_id: sessionId, part: "sidecar" });
      memory.started(sessionId);
    }
    for (let tries = 0; ; tries += 1) {
      const answered = await runStep(sessionId, { kind: "docker_answers" });
      if (answered.code === 0) return;
      // 起動に失敗して終わったサイドカーは、待っても応えない
      if (tries >= SIDECAR_TRIES || (await findPart(sessionId, "sidecar"))?.running !== true) throw new SessionFailure("container_failed", textOf(await operate({ name: "sidecar_log_read", session_id: sessionId })), answered.code);
      await wait(1_000);
    }
  };

  /**
   * サイドカーを起こす。ミッションのセッションは Docker を使わない会話もできるので、起こせなければ理由を返して Docker の無いまま始める。
   * Docker を使うリポジトリの開発のセッションは、失敗にする
   */
  const startSidecar = async (i: SessionInstruction): Promise<string | undefined> => {
    try {
      const narrow = lacksDefaultIds(await operate({ name: "one_off_run", task: { kind: "id_range" } }));
      await shareWork(i.session_id, narrow);
      await ensureSidecar(i.session_id, narrow);
      return undefined;
    } catch (error) {
      if (missionBranchOf(i) === null || !(error instanceof SessionFailure) || error.code !== "container_failed") throw error;
      deps.onProblem("session_sidecar_not_started", { session_id: i.session_id, ...exitCodeOf(error) });
      // 応えないサイドカーを残さない。次に始めるときに作り直す
      await operate({ name: "session_part_remove", session_id: i.session_id, part: "sidecar" });
      return masked(i.session_id, error.text);
    }
  };

  return { startSidecar };
}
export type Sidecars = ReturnType<typeof createSidecars>;

/** 動いているサイドカーの見回り */
export function createSidecarChecks(deps: ManagerDeps, { run, findPart, patrolFailed }: SessionHost, memory: SidecarMemory) {
  const { machineId } = deps;
  let checkingSidecars = false;

  const countMemoryKills = async (sidecar: string, sessionId: string): Promise<void> => {
    const result = await run(["exec", sidecar, "cat", MEMORY_EVENTS]);
    const found = result.code === 0 ? /^oom_kill (\d+)$/m.exec(result.stdout)?.[1] : undefined;
    if (found === undefined) return;
    const total = Number(found);
    const killed = memory.counted(sessionId, total);
    if (killed > 0) deps.onOutOfMemory(sessionId, killed, total);
  };

  const checkSidecar = async (sessionId: string): Promise<void> => {
    const { sidecar } = sessionNames(sessionId, machineId);
    if (!memory.isFitted(sessionId)) {
      if ((await findPart(sessionId, "sidecar")) !== null) await memory.fit(sessionId);
    }
    await countMemoryKills(sidecar, sessionId);
  };

  const checkSidecars = async (): Promise<void> => {
    if (checkingSidecars) return;
    checkingSidecars = true;
    const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=docker`, "--filter", "status=running", "--format", `{{.Label "${LABEL}.session"}}`]).catch(() => null);
    const sessions = result?.code === 0 ? result.stdout.split("\n").filter((line) => line !== "") : [];
    for (const sessionId of sessions) {
      await checkSidecar(sessionId).catch(async (error: unknown) => await patrolFailed(sessionId, "session_sidecar_not_checked", error));
    }
    checkingSidecars = false;
  };

  return { checkSidecars };
}
