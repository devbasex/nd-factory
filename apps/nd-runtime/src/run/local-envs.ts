import type { HeartbeatContainers, HeartbeatRequest, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { createIsolatedDockerPipe } from "../docker-config.ts";
import type { RelayResultJobs } from "../approval-triages.ts";
import type { CommandRunner } from "../command.ts";
import type { FeatureFlagHolder } from "../feature-flags.ts";
import { createLocalEnvs } from "../local-env/envs.ts";
import { createOpenedWatch } from "../local-env/opened.ts";
import type { LocalEnvDeps } from "../local-env/start.ts";
import { createEnvSessions } from "../local-env/sessions.ts";
import { createTailscaleRunner } from "../local-env/tailscale.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import { createApiAsks, createNdAppAsks } from "./local-env-asks.ts";
import { createEnvChecks } from "./local-env-checks.ts";
import { createNdAppEntries } from "./local-env-entries.ts";
import { createReports } from "./local-env-reports.ts";
import { createEnvNames, createEnvWork } from "./local-env-work.ts";
import type { Sessions } from "./sessions.ts";

// ローカル検証環境を、`nd-app`・API の頼み・セッションと PC の停止につなぐ（docs/nd-factory/detail/local-environments.md の「つなぐ所」）。
// 立てる・止める手順と決まりは local-env/ が持つ。どの操作も、検証環境ごとの 1 つの順番待ち（envs.ts）を通る

export type LocalEnvKeeperDeps = {
  readonly docker: CommandRunner;
  readonly containersAllowed: () => boolean;
  readonly featureFlags: FeatureFlagHolder;
  /** PC 本体の空きと段階 */
  readonly space: LocalEnvDeps["space"];
  readonly sessions: { readonly manager: Pick<Sessions["manager"], "state" | "reports" | "underway">; readonly jobs: RelayResultJobs; readonly containerOf: (sessionId: string) => string };
  /** PC の空いているポートの見方。省けば本物 */
  readonly freeHosts?: LocalEnvDeps["freeHosts"];
  /** `tailscale` の実行器。省けば本物 */
  readonly tailscale?: CommandRunner;
};

export async function createLocalEnvKeeper(base: RunBase, { docker: anyDocker, containersAllowed, featureFlags, space, sessions, freeHosts, tailscale = createTailscaleRunner(base.io.env) }: LocalEnvKeeperDeps) {
  const { dir, io, logger, now, signal, sleep } = base;
  // 起こしている途中でも、止める合図で切り上げる。残ったものは、次に起きたときに片付ける（envs.ts）
  const stoppable =
    (run: CommandRunner): CommandRunner =>
    async (args, opts) =>
      await run(args, { ...opts, ...(signal === undefined ? {} : { signal }) });
  const docker = stoppable(anyDocker);
  const envs = await createLocalEnvs({ dir, docker, tailscale: stoppable(tailscale), pipe: createIsolatedDockerPipe(dir, io.env, io.home), now, sleep: async (ms) => await sleep(ms), space, ...(freeHosts === undefined ? {} : { freeHosts }) });
  const { manager } = sessions;
  const tracked = await createEnvSessions({ dir, docker, now, containerOf: sessions.containerOf, containers: async () => (await manager.state()).sessions, underway: manager.underway });
  const { containerOf, jobs } = sessions;
  const isOn = (): boolean => featureFlags.isOn("local_environment");
  const reports = createReports();
  const names = createEnvNames(envs);
  const openedWatch = createOpenedWatch(anyDocker, signal);
  const work = createEnvWork({ base, docker, space, envs, names, reports, openedWatch, isOn, isServeOn: () => featureFlags.isOn("local_environment.serve"), containersAllowed });
  const ndAppAsks = createNdAppAsks({ base, docker, envs, names, work, tracked, jobs, containerOf, isOn });
  const apiAsks = createApiAsks({ base, names, work, reports });
  const checks = createEnvChecks({ base, space, envs, names, work, tracked });
  const entries = createNdAppEntries({ docker, containerOf, isWanted: (sessionId) => isOn() && tracked.projectOf(sessionId) !== null });
  /** ハートビートの応答を受けたか。受けるまでは、トグルが分からない */
  let isHeard = false;
  let wasOn = false;

  /** どのセッションがどのプロジェクトかと、プロジェクトの主リポジトリを覚える */
  const learn = ({ shared_document_places, session_projects }: HeartbeatResponse, running: NonNullable<HeartbeatContainers["sessions"]>): void => {
    if (shared_document_places === undefined) return;
    const unsent = new Set<string>(manager.reports().flatMap(({ kind, session_id }) => (kind === "stopped" ? [session_id] : [])));
    tracked.learn(shared_document_places, running, (sessionId) => unsent.has(sessionId));
    for (const { session_id, project } of session_projects ?? []) {
      const projectId = tracked.projectOf(session_id);
      const primary = project.repositories.find((repository) => repository.primary);
      if (projectId !== null && primary !== undefined) names.learn(projectId, primary.github_repo);
    }
    checks.learned();
  };

  return {
    /** 指示でセッションを止めたか消した。最後のセッションなら検証環境も止め、その名前を返す */
    sessionStopped: async (sessionId: string, isRestarting: boolean): Promise<string | null> => {
      entries.forget(sessionId);
      // 再起動なら、頼みは共有の場所に残る
      if (!isRestarting) work.endWaits((wait) => wait.sessionId === sessionId);
      return await checks.sessionStopped(sessionId, isRestarting);
    },
    /** 作り直せるものを、上限と期限で片付ける。トグルを Off にした後も続ける。消せないものがあれば偽 */
    clean: async (isTight: boolean): Promise<boolean> => {
      const cleaned = await envs.clean(isTight);
      if (cleaned.removed > 0 || cleaned.failed > 0) logger.info("local_env_cleaned", { ...cleaned });
      return cleaned.failed === 0;
    },
    area: {
      busy: work.isBusy,
      poll: (at) => {
        checks.poll(at);
        work.poll(at);
      },
      clockBack: () => {
        checks.clockBack();
        work.clockBack();
      },
      unreported: () => isOn() && (apiAsks.results().length > 0 || reports.isUrgent()),
      heartbeat: (): Partial<HeartbeatRequest> => {
        if (!isOn()) return {};
        const changed = reports.unsent();
        const results = apiAsks.results();
        return { ...(changed.length === 0 ? {} : { local_envs: changed }), ...(results.length === 0 ? {} : { local_env_results: [...results] }) };
      },
      reported: (body) => {
        reports.delivered(body.local_envs ?? []);
        apiAsks.delivered(body.local_env_results);
      },
      heard: (response, running) => {
        learn(response, running);
        isHeard = true;
        if (isOn() && !wasOn) reports.resend();
        wasOn = isOn();
        void entries.place(running.flatMap(({ session_id, state }) => (state === "running" ? [session_id] : [])));
        apiAsks.take(response.local_envs_wanted ?? [], isOn());
      },
      readRequests: async (reading) => {
        // トグルが分かるまでは、頼みを残しておく
        if (isHeard) await ndAppAsks.read(reading);
        return false;
      },
      answersWhilePaused: true,
      close: openedWatch.close,
    } satisfies RunArea as RunArea,
  };
}
