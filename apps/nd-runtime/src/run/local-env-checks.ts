import type { LocalEnvs } from "../local-env/envs.ts";
import type { DiskSpace } from "../local-env/space.ts";
import type { EnvSessions } from "../local-env/sessions.ts";
import { readStopMark } from "../pc-stops.ts";
import type { RunBase } from "./base.ts";
import type { EnvNames, EnvWork } from "./local-env-work.ts";

// 止める決まりを見る時（間隔ごと・セッションの停止）と、当たったときの停止。決まりそのものは local-env/lifetime.ts が持つ

/** 止める決まりを見る間隔。5 分を超えると、スリープしていたとみて数え直す */
const CHECK_MS = 60_000;
/** セッションの止まった知らせを、検証環境の停止のために待たせる上限。起こしている途中なら、知らせを先に送り、起き終わってから止める */
const STOP_WAIT_MS = 60_000;

type EnvChecksDeps = {
  readonly base: Pick<RunBase, "dir" | "logger" | "signal" | "sleep">;
  /** PC 本体のストレージの段階 */
  readonly space: Pick<DiskSpace, "stage">;
  readonly envs: LocalEnvs;
  readonly names: EnvNames;
  readonly work: EnvWork;
  readonly tracked: EnvSessions;
};

export function createEnvChecks({ base: { dir, logger, signal, sleep }, space, envs, names: { nameOf, recordOf }, work: { publish, failed }, tracked }: EnvChecksDeps) {
  /** どのセッションがどのプロジェクトかを受けたか。受けるまでは、最後のセッションの判定をしない */
  let isLearned = false;
  const projects = (): ReadonlySet<string> => new Set(envs.list().map(({ project_id }) => project_id));
  /** 止める決まりに当たれば止める */
  const judge = async (projectId: string): Promise<void> => {
    const mark = await readStopMark(dir).catch(() => null);
    // PC を休ませている間はセッションが 0 になるが、最後のセッションが止まったのではない。止め終えた印の後に起きたものは、ここで止める
    const isResting = mark !== null && mark.phase !== "starting";
    const [stopped] = await envs.check(isResting || !isLearned ? () => [] : tracked.of, projectId);
    if (stopped !== undefined) logger.info("local_env_stopped", { reason: stopped.reason });
    const name = nameOf(projectId);
    if (mark?.phase === "stopped" && name !== undefined && (await envs.status(name)).state === "running") await envs.stop(name, "machine");
    if (name !== undefined) await publish(name, projectId);
  };
  const judging = new Set<string>();
  let checkAtMs = 0;
  let wasFull = false;
  const check = async (): Promise<void> => {
    await tracked.refresh(projects());
    await Promise.all(
      [...projects()].map(async (projectId) => {
        // 起こしている途中の検証環境の判定は、起き終わるまで待つ
        if (judging.has(projectId) || signal?.aborted === true) return;
        judging.add(projectId);
        await judge(projectId)
          .catch((error: unknown) => failed("check", error))
          .finally(() => judging.delete(projectId));
      }),
    );
    await envs.measureNew();
  };
  return {
    /** 間隔が来ているか、ストレージの段階が「停止」に入ったら、裏で判定する */
    poll: (at: number): void => {
      const isFull = space.stage() === "stop";
      const isFilled = isFull && !wasFull;
      wasFull = isFull;
      if (at < checkAtMs && !isFilled) return;
      checkAtMs = at + CHECK_MS;
      // トグルを Off にした後も、残った検証環境は決まりのとおりに止める
      if (envs.list().length > 0) void check().catch((error: unknown) => failed("check", error));
    },
    clockBack: (): void => {
      checkAtMs = 0;
    },
    /** どのセッションがどのプロジェクトかを受けた。起きた後の初めの応答では、間隔を待たずに判定する */
    learned: (): void => {
      if (!isLearned) checkAtMs = 0;
      isLearned = true;
    },
    /** 指示でセッションを止めたか消した。最後のセッションなら検証環境も止め、その名前を返す */
    sessionStopped: async (sessionId: string, isRestarting: boolean): Promise<string | null> => {
      const projectId = tracked.projectOf(sessionId);
      const before = projectId === null ? undefined : recordOf(projectId);
      tracked.ended(sessionId, isRestarting);
      if (projectId === null || isRestarting || (before?.phase !== "running" && before?.phase !== "starting")) return null;
      const stopping = tracked
        .refresh(projects())
        .then(async () => await judge(projectId))
        .catch((error: unknown) => failed("check", error));
      await Promise.race([stopping, sleep(STOP_WAIT_MS)]);
      // 間隔ごとの判定が先に止めていても、このセッションに連れて止めたものに数える
      const after = recordOf(projectId);
      return after?.phase === "stopped" && after.reason === "last_session" ? after.name : null;
    },
  };
}
