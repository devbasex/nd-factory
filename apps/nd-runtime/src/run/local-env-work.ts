import type { Capacity } from "@nd-factory/contracts/capacity";
import type { LocalEnvReport } from "@nd-factory/contracts/machine-endpoint";
import { LOCAL_ENV_WAIT_CODES } from "@nd-factory/contracts/rows/local/local-envs";
import type { CommandRunner } from "../command.ts";
import { LocalEnvFailure } from "../local-env/containers.ts";
import type { LocalEnvGiven, LocalEnvs, LocalEnvWaiting } from "../local-env/envs.ts";
import { readGateKey } from "../local-env/gate.ts";
import type { NdAppOutcome } from "../local-env/nd-app.ts";
import type { OpenedWatch } from "../local-env/opened.ts";
import type { DiskSpace } from "../local-env/space.ts";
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

export const refused = (code: Extract<NdAppOutcome, { result: "refused" }>["code"], details: readonly string[] = [], capacity?: Capacity): NdAppOutcome => ({ result: "refused", code, details: [...details], ...(capacity === undefined ? {} : { capacity }) });

/** 待てば空く上限に達したので、断らずに待つ */
type Waiting = { readonly result: "waiting"; readonly code: LocalEnvWaiting["code"] };
/** 待つ理由なら待つ結果に、ほかは断る結果にする */
const waitingOr = (outcome: NdAppOutcome): NdAppOutcome | Waiting => {
  const code = outcome.result === "refused" ? LOCAL_ENV_WAIT_CODES.find((known) => known === outcome.code) : undefined;
  return code === undefined ? outcome : { result: "waiting", code };
};

/** 起こすものを用意する。用意できなければ、断る結果 */
type GivenOf = () => Promise<LocalEnvGiven | NdAppOutcome>;
/** `nd-app up` の頼み 1 つ。終わるまで残す。code は、空くのを待っている上限で、起こしている途中は null */
type Wait = { readonly name: string; readonly requestId: string; readonly sessionId: string; code: LocalEnvWaiting["code"] | null; isEnded: boolean; resume: () => void };

/** 待っている頼みが空いたかを見る間隔 */
const RECHECK_MS = 5_000;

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
  readonly space: Pick<DiskSpace, "stage">;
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

/** 検証環境の今の状態と、受付に届いた番号を、ハートビートで知らせる */
function createEnvPublisher({ base: { log, signal, waker }, docker, envs, names: { nameOf }, reports, openedWatch, isOn }: Pick<EnvWorkDeps, "base" | "docker" | "envs" | "names" | "reports" | "openedWatch" | "isOn">) {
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
  return { publish, failed };
}
type EnvPublisher = ReturnType<typeof createEnvPublisher>;

/** 待っている `nd-app up` の頼みを持ち、空いたものを続け、取り下げる */
function createWaits({ space, envs, containersAllowed }: Pick<EnvWorkDeps, "space" | "envs" | "containersAllowed">, failed: EnvPublisher["failed"]) {
  /** 起こしている途中か、空くのを待っている `nd-app up` の頼み。頼まれた順に並ぶ */
  const waits = new Set<Wait>();
  const isAwaited = (name: string): boolean => [...waits].some((wait) => wait.name === name && !wait.isEnded);
  /** 空いたか */
  const IS_FREE: Readonly<Record<LocalEnvWaiting["code"], (name: string) => boolean | Promise<boolean>>> = {
    storage_reserving: containersAllowed,
    storage_recovering: () => space.stage() !== "stop",
    too_many: envs.hasRoom,
  };
  let recheckAtMs = 0;
  let isRechecking = false;
  const resumeFree = async (): Promise<void> => {
    if (isRechecking) return;
    isRechecking = true;
    for (const wait of waits) {
      try {
        if (wait.code !== null && (await IS_FREE[wait.code](wait.name))) wait.resume();
      } catch (error) {
        // 空いたかを読めなければ、待ち続けて次の回に見直す
        failed("wait", error);
      }
    }
    isRechecking = false;
  };
  /** 当たる頼みを取り下げる */
  const endWaits = (isTarget: (wait: Pick<Wait, "name" | "requestId" | "sessionId">) => boolean): void => {
    for (const wait of waits) {
      if (!isTarget(wait)) continue;
      wait.isEnded = true;
      wait.resume();
    }
  };
  return {
    add: (wait: Wait): void => void waits.add(wait),
    drop: (wait: Wait): void => void waits.delete(wait),
    isAwaited,
    endWaits,
    /** 間隔が来ていれば、待っている頼みのうち、空いたものを続ける */
    poll: (at: number): void => {
      if (at < recheckAtMs || waits.size === 0) return;
      recheckAtMs = at + RECHECK_MS;
      void resumeFree();
    },
    clockBack: (): void => {
      recheckAtMs = 0;
    },
  };
}

/** 検証環境を 1 回起こす。断る理由と、待てば空く上限もここで見分ける */
function createEnvStarter({ base: { dir }, envs, isOn, containersAllowed }: Pick<EnvWorkDeps, "base" | "envs" | "isOn" | "containersAllowed">, { publish, failed }: EnvPublisher, isAwaited: (name: string) => boolean) {
  /** 立ち上げてよいか。断るなら、その理由 */
  const startRefusal = async (): Promise<NdAppOutcome | null> => {
    if (!isOn()) return refused("feature_off");
    if (await isMachineStopped(dir)) return refused("machine_stopped");
    return containersAllowed() ? null : refused("storage_reserving");
  };
  /** 起こす。`givenOf` が null なら、前に写したコードで起こす。準備中になったことを先に知らせる */
  const startOnce = async (name: string, project_id: string, givenOf: GivenOf | null): Promise<NdAppOutcome> => {
    const refusal = await startRefusal();
    if (refusal !== null) return refusal;
    const given = givenOf === null ? null : await givenOf();
    if (given !== null && "result" in given) return given;
    const result = await envs.start(name, given, () => void publish(name, project_id).catch((error: unknown) => failed("status", error)));
    return result.ok ? { result: "status", env: await envs.status(name) } : refused(result.code, result.details, result.capacity);
  };
  /** 起こす。待てば空く上限に達していたら、待っていることを残す。`wait` は `nd-app up` の頼みで、人が押したものなら null */
  const tryStart = async (name: string, project_id: LocalEnvGiven["project_id"], givenOf: GivenOf | null, wait: Wait | null): Promise<NdAppOutcome | Waiting> => {
    const outcome = waitingOr(
      await startOnce(name, project_id, givenOf).catch((error: unknown) => {
        // 起こしている途中で、予備タンクを確保し直し始めた
        if (error instanceof LocalEnvFailure || containersAllowed()) throw error;
        return refused("storage_reserving");
      }),
    );
    if (outcome.result === "waiting") await envs.hold(name, project_id, () => (wait?.isEnded === true ? null : { code: outcome.code, resumes: isAwaited(name) }));
    return outcome;
  };
  return tryStart;
}

export function createEnvWork(deps: EnvWorkDeps) {
  const { base: { log, waker }, envs, names: { nameOf, forget }, reports, isOn, isServeOn } = deps;
  const publisher = createEnvPublisher(deps);
  const { publish, failed } = publisher;
  const { add, drop, isAwaited, endWaits, poll, clockBack } = createWaits(deps, failed);
  const tryStart = createEnvStarter(deps, publisher, isAwaited);
  let working = 0;

  const stop = async (name: string): Promise<NdAppOutcome> => {
    endWaits((wait) => wait.name === name);
    return { result: "status", env: await envs.stop(name, "user") };
  };
  /** 本人の頼みで `serve` を張る。張れなくても、検証環境はそのまま動き続ける */
  const serve = async (name: string): Promise<NdAppOutcome> => {
    if (!isOn() || !isServeOn()) return refused("feature_off");
    const reason = await envs.serve(name);
    if (reason !== null) log("local_env_serve_refused", { reason });
    return { result: "status", env: await envs.status(name) };
  };
  const remove = async (name: string, project_id: string): Promise<NdAppOutcome> => {
    endWaits((wait) => wait.name === name);
    await envs.remove(name);
    forget(project_id);
    reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: null });
    return { result: "removed" };
  };
  /** 操作 1 つを行い、終わった後の状態を知らせる。投げずに、失敗も結果にする */
  const operate = async <T extends NdAppOutcome | Waiting>(name: string, project_id: string, work: () => Promise<T>): Promise<T | NdAppOutcome> => {
    working += 1;
    try {
      return await work();
    } catch (error) {
      failed("operation", error);
      return error instanceof LocalEnvFailure ? refused(error.code, error.details, error.capacity) : refused("error");
    } finally {
      if (nameOf(project_id) === name) await publish(name, project_id).catch((error: unknown) => failed("status", error));
      // 初めての環境定義が検査に外れると、準備中と知らせた後で、覚え書きが無くなる
      else if (reports.isShown(project_id)) reports.put({ project_id: project_id as LocalEnvReport["project_id"], env: null });
      working -= 1;
      waker.wake();
    }
  };

  /** 人が押した「動かす」。待てば空く上限に達していたら、待てばよいことを残して終え、後から勝手には動かさない */
  const start = async (name: string, project_id: LocalEnvGiven["project_id"]): Promise<void> => void (await operate(name, project_id, async () => await tryStart(name, project_id, null, null)));
  /** AI の `nd-app up`。待てば空く上限に達していたら、空くまで待って自動で続ける。待っている間は操作の途中に数えず、nd ランタイムの更新を止めない */
  const startOrWait = async (name: string, project_id: LocalEnvGiven["project_id"], by: Pick<Wait, "requestId" | "sessionId">, givenOf: GivenOf): Promise<NdAppOutcome> => {
    const wait: Wait = { name, ...by, code: null, isEnded: false, resume: () => undefined };
    add(wait);
    try {
      while (!wait.isEnded) {
        const outcome = await operate(name, project_id, async () => await tryStart(name, project_id, givenOf, wait));
        if (outcome.result !== "waiting") return outcome;
        if (wait.isEnded) break;
        await new Promise<void>((resolve) => {
          wait.resume = resolve;
          wait.code = outcome.code;
        });
        wait.code = null;
      }
    } finally {
      drop(wait);
    }
    return await operate(name, project_id, async () => {
      if (!isAwaited(name)) await envs.endWait(name);
      return refused("wait_ended");
    });
  };

  return {
    isBusy: (): boolean => working > 0,
    publish,
    failed,
    start,
    startOrWait,
    endWaits,
    poll,
    clockBack,
    stop,
    serve,
    remove,
    operate,
  };
}
