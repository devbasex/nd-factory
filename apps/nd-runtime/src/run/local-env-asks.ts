import type { HeartbeatRequest, LocalEnvAsk } from "@nd-factory/contracts/machine-endpoint";
import type { RelayReading, RelayResultJobs } from "../approval-triages.ts";
import type { CommandRunner } from "../command.ts";
import type { LocalEnvs } from "../local-env/envs.ts";
import { type NdAppAsk, ndAppAsksOf, type NdAppOutcome, writeNdAppOutcome } from "../local-env/nd-app.ts";
import type { EnvSessions } from "../local-env/sessions.ts";
import { containerImage, sessionNames, SHORT_MS, WORK } from "../session-containers.ts";
import type { RunBase } from "./base.ts";
import type { LocalEnvReports } from "./local-env-reports.ts";
import { type EnvNames, type EnvWork, refused } from "./local-env-work.ts";

// 検証環境への頼みを受ける 2 つの口。どちらも、同じ頼みを 2 回行わない

type NdAppAsksDeps = {
  readonly base: Pick<RunBase, "log" | "machineId">;
  readonly docker: CommandRunner;
  readonly envs: LocalEnvs;
  readonly names: EnvNames;
  readonly work: EnvWork;
  readonly tracked: Pick<EnvSessions, "projectOf">;
  readonly jobs: RelayResultJobs;
  readonly containerOf: (sessionId: string) => string;
  readonly isOn: () => boolean;
};

/** セッションの中の `nd-app` の頼み */
export function createNdAppAsks({ base: { log, machineId }, docker, envs, names: { nameFor }, work, tracked, jobs, containerOf, isOn }: NdAppAsksDeps) {
  /** 今の状態。同時に動かせる数が空くのを待っていれば、動いているものの名前を添える */
  const statusOf = async (name: string): Promise<NdAppOutcome> => {
    const env = await envs.status(name);
    if (env.waiting?.code !== "too_many") return { result: "status", env };
    return { result: "status", env, running: envs.list().flatMap((other) => (other.name !== name && (other.phase === "running" || other.phase === "starting") ? [other.name] : [])) };
  };
  const answer = async (sessionId: string, ask: NdAppAsk): Promise<NdAppOutcome> => {
    if (!isOn()) return refused("feature_off");
    const projectId = tracked.projectOf(sessionId);
    if (projectId === null) return refused("no_project");
    const name = nameFor(projectId);
    if (ask.op === "up") {
      return await work.startOrWait(name, projectId, { requestId: ask.request_id, sessionId }, async () => {
        await envs.used(name);
        const image = await containerImage(docker, containerOf(sessionId), SHORT_MS);
        if (image === null) return refused("docker_failed");
        return { project_id: projectId, definition: ask.definition, source: { volume: sessionNames(sessionId, machineId).work, mount: WORK, path: ask.path, image } };
      });
    }
    return await work.operate(name, projectId, async () => {
      await envs.used(name);
      switch (ask.op) {
        case "stop":
          return await work.stop(name);
        case "remove":
          return await work.remove(name, projectId);
        case "status":
          return await statusOf(name);
      }
    });
  };
  /** 受けた頼みと、書き戻す結果。まだ終えていなければ null。頼みが共有の場所から消えるまで残し、同じ頼みを 2 回行わない */
  const answers = new Map<string, { readonly sessionId: string; outcome: NdAppOutcome | null }>();
  const deliver = async (requestId: string): Promise<void> => {
    const kept = answers.get(requestId);
    if (kept?.outcome != null) await writeNdAppOutcome(jobs, kept.sessionId, requestId, kept.outcome);
  };
  const accept = async (sessionId: string, ask: NdAppAsk): Promise<void> => {
    const kept: { readonly sessionId: string; outcome: NdAppOutcome | null } = { sessionId, outcome: null };
    answers.set(ask.request_id, kept);
    kept.outcome = await answer(sessionId, ask);
    log("local_env_asked", { session_id: sessionId, op: ask.op, result: kept.outcome.result === "refused" ? kept.outcome.code : kept.outcome.result });
    await deliver(ask.request_id);
  };
  return {
    /** コンテナ 1 つから読んだ頼みを受ける。行い終えた頼みがまだ残っていれば、結果を書き戻し直す */
    read: async (reading: RelayReading): Promise<void> => {
      const asks = ndAppAsksOf(reading);
      const present = new Set(asks.map(({ request_id }) => request_id));
      for (const [requestId, { sessionId }] of answers) {
        if (sessionId !== reading.container_id || present.has(requestId)) continue;
        answers.delete(requestId);
        // 頼みは共有の場所に残る間だけ待つ。読めなかっただけなら、次に読めたときに待ち直す
        work.endWaits((wait) => wait.requestId === requestId);
      }
      for (const ask of asks) {
        if (answers.has(ask.request_id)) await deliver(ask.request_id);
        else void accept(reading.container_id, ask);
      }
    },
  };
}

const askKey = ({ project_id, kind, requested_at }: LocalEnvAsk): string => `${project_id} ${kind} ${requested_at}`;

type ApiAsksDeps = {
  readonly base: Pick<RunBase, "waker">;
  readonly envs: LocalEnvs;
  readonly names: EnvNames;
  readonly work: EnvWork;
  readonly reports: LocalEnvReports;
};

/** フロントと API の頼み。ハートビートの応答で受け、済んだものを次のハートビートで返す */
export function createApiAsks({ base: { waker }, envs, names: { nameOf }, work, reports }: ApiAsksDeps) {
  /** 受けた頼み。応答に載らなくなるまで残し、同じ頼みを 2 回行わない */
  const taken = new Set<string>();
  let results: readonly LocalEnvAsk[] = [];
  const doAsk = async (ask: LocalEnvAsk): Promise<void> => {
    const { project_id, kind } = ask;
    const name = nameOf(project_id);
    // この PC に無い。残っている行を消してもらう
    if (name === undefined) reports.put({ project_id, env: null });
    else if (kind === "start") await work.start(name, project_id);
    else
      await work.operate(name, project_id, async () => {
        // 使える機能 local_environment_serve を知らせるまで、API は渡さない。届いても、動いている検証環境を止めない
        if (kind === "serve") return { result: "status", env: await envs.status(name) };
        return kind === "remove" ? await work.remove(name, project_id) : await work.stop(name);
      });
    results = [...results, ask];
    waker.wake();
  };
  return {
    results: (): readonly LocalEnvAsk[] => results,
    /** 送り終えた結果を片付ける */
    delivered: (sent: HeartbeatRequest["local_env_results"]): void => {
      const settled = new Set(sent?.map(askKey));
      results = results.filter((result) => !settled.has(askKey(result)));
    },
    /** 応答に載った頼みを受ける。`isOn` が偽なら行わず、On になってから行う */
    take: (wanted: readonly LocalEnvAsk[], isOn: boolean): void => {
      const keys = new Set(wanted.map(askKey));
      for (const key of taken) if (!keys.has(key)) taken.delete(key);
      for (const ask of isOn ? wanted : []) {
        if (taken.has(askKey(ask))) continue;
        taken.add(askKey(ask));
        void doAsk(ask);
      }
    },
  };
}
