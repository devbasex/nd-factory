import type { LocalEnvReport } from "@nd-factory/contracts/machine-endpoint";
import type { CommandRunner } from "../command.ts";
import { LocalEnvFailure } from "../local-env/containers.ts";
import type { LocalEnvs } from "../local-env/envs.ts";
import { readGateKey } from "../local-env/gate.ts";
import type { NdAppOutcome } from "../local-env/nd-app.ts";
import type { OpenedWatch } from "../local-env/opened.ts";
import { isMachineStopped } from "../pc-stops.ts";
import type { RunBase } from "./base.ts";
import type { LocalEnvReports } from "./local-env-reports.ts";

// 検証環境への操作 1 つを行い、終わった後の状態を知らせる。`nd-app`・API の頼み・止める決まり（local-env-asks.ts・local-env-checks.ts）が使う

/** 名前にする主リポジトリの名前が分からないか、使える文字が無いときの名前 */
const FALLBACK_NAME = "app";

/** 主リポジトリの名前から、`<名前>.localhost` に使える名前を作る。`taken` にあれば番号を足す */
export function localEnvNameFor(repository: string | undefined, taken: ReadonlySet<string>): string {
  const slug = (repository?.split("/").at(-1) ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 50).replace(/^-+|-+$/g, "");
  const base = slug === "" ? FALLBACK_NAME : slug;
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
  return name;
}

export const refused = (code: Extract<NdAppOutcome, { result: "refused" }>["code"], details: readonly string[] = []): NdAppOutcome => ({ result: "refused", code, details: [...details] });

export type EnvNames = ReturnType<typeof createEnvNames>;
/** 検証環境の名前。プロジェクトごとに 1 つ決める */
export function createEnvNames(envs: Pick<LocalEnvs, "list">) {
  /** プロジェクトの主リポジトリ。検証環境の名前の元にする */
  const repositories = new Map<string, string>();
  /** 名前を決めて、まだ覚え書きに無いもの */
  const naming = new Map<string, string>();
  const recordOf = (projectId: string) => envs.list().find(({ project_id }) => project_id === projectId);
  const nameOf = (projectId: string): string | undefined => recordOf(projectId)?.name;
  return {
    recordOf,
    nameOf,
    nameFor: (projectId: string): string => {
      const name = nameOf(projectId) ?? naming.get(projectId) ?? localEnvNameFor(repositories.get(projectId), new Set([...envs.list().map(({ name }) => name), ...naming.values()]));
      naming.set(projectId, name);
      return name;
    },
    forget: (projectId: string): void => void naming.delete(projectId),
    learn: (projectId: string, repository: string): void => void repositories.set(projectId, repository),
  };
}

type EnvWorkDeps = {
  readonly base: Pick<RunBase, "dir" | "log" | "signal" | "waker">;
  readonly docker: CommandRunner;
  readonly envs: LocalEnvs;
  readonly names: EnvNames;
  readonly reports: LocalEnvReports;
  readonly openedWatch: OpenedWatch;
  readonly isOn: () => boolean;
  /** `serve` を始めてよいか。張ってあるものを外すことは、偽でも続ける */
  readonly isServeOn: () => boolean;
  readonly containersAllowed: () => boolean;
};
export type EnvWork = ReturnType<typeof createEnvWork>;

export function createEnvWork({ base: { dir, log, signal, waker }, docker, envs, names: { nameOf, forget }, reports, openedWatch, isOn, isServeOn, containersAllowed }: EnvWorkDeps) {
  let working = 0;

  /** 今の状態を、次のハートビートで知らせる。合言葉は動いているときだけ添える */
  const publish = async (name: string, project_id: string): Promise<void> => {
    const status = await envs.status(name);
    // 読んでいる間に消した
    if (nameOf(project_id) !== name) return;
    reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: { ...status, gate_key: status.state === "running" ? await readGateKey(docker, name) : null } });
    if (reports.isUrgent()) waker.wake();
    if (status.state === "running" && isOn()) void watchOpened(name, project_id);
  };
  const failed = (step: string, error: unknown): void => {
    if (signal?.aborted !== true) log("local_env_failed", { step, reason: error instanceof LocalEnvFailure ? error.code : "error" });
  };
  /** 受付に番号が届いたら、すぐ知らせる。読めずに終わっても、次に状態を知らせるときに読み直す */
  const watchOpened = async (name: string, project_id: string): Promise<void> =>
    await openedWatch
      .follow(name, (number) => {
        reports.opened(project_id, number);
        if (reports.isUrgent()) waker.wake();
      })
      .catch((error: unknown) => failed("opened", error));

  /** 立ち上げてよいか。断るなら、その理由 */
  const startRefusal = async (): Promise<NdAppOutcome | null> => {
    if (!isOn()) return refused("feature_off");
    if (await isMachineStopped(dir)) return refused("machine_stopped");
    return containersAllowed() ? null : refused("storage_reserving");
  };
  /** 起こす。`given` が null なら、前に写したコードで起こす。準備中になったことを先に知らせる */
  const start = async (name: string, project_id: string, given: Parameters<typeof envs.start>[1]): Promise<NdAppOutcome> => {
    const refusal = await startRefusal();
    if (refusal !== null) return refusal;
    const started = envs.start(name, given);
    void publish(name, project_id).catch((error: unknown) => failed("status", error));
    const result = await started;
    return result.ok ? { result: "status", env: await envs.status(name) } : refused(result.code, result.details);
  };
  const stop = async (name: string): Promise<NdAppOutcome> => ({ result: "status", env: await envs.stop(name, "user") });
  /** 本人の頼みで `serve` を張る。張れなくても、検証環境はそのまま動き続ける */
  const serve = async (name: string): Promise<NdAppOutcome> => {
    if (!isOn() || !isServeOn()) return refused("feature_off");
    const reason = await envs.serve(name);
    if (reason !== null) log("local_env_serve_refused", { reason });
    return { result: "status", env: await envs.status(name) };
  };
  const remove = async (name: string, project_id: string): Promise<NdAppOutcome> => {
    await envs.remove(name);
    forget(project_id);
    reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: null });
    return { result: "removed" };
  };
  /** 操作 1 つを行い、終わった後の状態を知らせる。投げずに、失敗も結果にする */
  const operate = async (name: string, project_id: string, work: () => Promise<NdAppOutcome>): Promise<NdAppOutcome> => {
    working += 1;
    try {
      return await work();
    } catch (error) {
      failed("operation", error);
      return error instanceof LocalEnvFailure ? refused(error.code, error.details) : refused("error");
    } finally {
      if (nameOf(project_id) === name) await publish(name, project_id).catch((error: unknown) => failed("status", error));
      // 初めての環境定義が検査に外れると、準備中と知らせた後で、覚え書きが無くなる
      else if (reports.isShown(project_id)) reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: null });
      working -= 1;
      waker.wake();
    }
  };

  return { isBusy: (): boolean => working > 0, publish, failed, start, stop, serve, remove, operate };
}
