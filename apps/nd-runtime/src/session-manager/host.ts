import { DOCKER_MIN_MAJOR } from "@nd-factory/contracts/pc-requirements";
import { type SessionProblemCode, sessionProblemCode } from "@nd-factory/contracts/rows/local";
import { missionBranch } from "@nd-factory/contracts/rows/local/consultations";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { type ContainerStep, type FoundImage, imageFound, type ImageFound, sessionOutcome, type SessionPart, type SessionPartFound, sessionPartFound, type SessionVolume } from "@nd-factory/contracts/runtime-channel/session-containers";
import { z } from "zod";
import type { CommandResult } from "../command.ts";
import { PROJECT_DOCKERFILE_LABEL, PROJECT_DOCKERFILE_NONE } from "../project-image.ts";
import { SIDECAR_DOCKER_CONFIG_LABEL } from "../session-image.ts";
import { RpcRefusal } from "../rpc-peer.ts";
import { hasSecretsTmpfs } from "../session-secrets.ts";
import { isErrno } from "../state.ts";
import { ASK_SCREEN_ENV, CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, EXIT_CODES, exitCodeOf, GITHUB_LOGIN_DIR, LABEL, type OperateWatch, refuseUnsafeArgs, SCRIPT, SESSION_LABEL, SessionFailure, type SessionManagerDeps, type sessionNames, SHORT_MS, Stalled, Superseded, textOf } from "../session-containers.ts";

// セッションのコンテナとボリュームに触れる `docker` の呼び出し。失敗を種類に直し、自分のラベルの付いたものだけに触れ、コンテナを作る引数の守りを必ず通す

/** 決めた操作の、コマンドの結果の形と、終わらなかったときの形 */
const [, operationFailure] = sessionOutcome.options;
export const [commandResult] = sessionOutcome.options;

/** 省ける部品を補った、セッションの管理の部品 */
export type ManagerDeps = SessionManagerDeps & Required<Pick<SessionManagerDeps, "now" | "wait">>;
/** 指示の処理に渡す部品。`docker` を打つ手段・マシンの ID・本体の状態ディレクトリ・シークレットと証明の値の受け取りは持たせず、本体の中でもコンテナの部分でも同じ実装で動かせるようにする */
export type InstructionDeps = Omit<ManagerDeps, "docker" | "machineId" | "instructionPart" | "dir" | "bundlePath" | "collectorName" | "jobs" | "receiveSecrets" | "receiveGivenSecrets" | "receiveCloudTokens">;
/** `docker` の呼び出しに要る部品。Docker の決めた操作（docker-operations/session-host.ts）も、同じ守りを通す */
type HostDeps = Pick<ManagerDeps, "docker" | "machineId" | "signal" | "onProblem"> & Partial<Pick<ManagerDeps, "operate">>;
export type Names = ReturnType<typeof sessionNames>;

/** session.sh の手順。失敗の種類は終了コードから引く */
export const script = async (result: CommandResult, otherwise: SessionProblemCode): Promise<string> => {
  if (result.code !== 0) throw new SessionFailure(EXIT_CODES[result.code] ?? otherwise, textOf(result), result.code);
  return result.stdout;
};

export const missing = (result: CommandResult): boolean => /no such (?:object|container|volume)/i.test(result.stderr);

/** Docker の決めた操作を頼む入口。`docker` は打たない */
export function createSessionOperations(deps: Omit<HostDeps, "docker" | "machineId">) {
  const { signal } = deps;

  /** Docker の決めた操作を、通り道を使わずに直に行い、`shape` の答えを返す（runtime-container.ts の operate）。操作の失敗は、`docker` を打つ `run` と同じ失敗に直して投げる */
  const ask = async <T>(shape: z.ZodType<T>, operation: DockerOperation, watch?: OperateWatch): Promise<T> => {
    if (deps.operate === undefined) throw new Error("Docker の決めた操作を行う手段がありません");
    const answer = await deps.operate(operation, { ...watch, masksLater: true, ...(signal === undefined ? {} : { signal }) });
    const failed = operationFailure.safeParse(answer);
    if (!failed.success) return shape.parse(answer);
    if (signal?.aborted === true) throw new Superseded();
    const { error, text, exit_code } = failed.data;
    if (error === "stalled") throw new Stalled();
    const code = sessionProblemCode.safeParse(error);
    if (code.success) throw new SessionFailure(code.data, text, exit_code);
    // 相手のコンテナの確かめを打てなかった
    if (error === "ENOENT") throw new SessionFailure("docker_unavailable", "docker のコマンドがありません");
    throw Object.assign(new Error(`決めた操作 ${operation.name}: ${error}`), { code: error });
  };
  /** コマンドの結果を返す決めた操作。相手が無いなどで本体が断ったときと、相手の確かめが時間切れになったときは、`docker` が失敗で終わったときと同じに返す */
  const operate = async (operation: DockerOperation, watch?: OperateWatch): Promise<CommandResult> => {
    try {
      return await ask(commandResult, operation, watch);
    } catch (error) {
      if (error instanceof RpcRefusal) return { code: 1, stdout: "", stderr: error.message };
      if (isErrno(error, "ETIMEDOUT")) return { code: 124, stdout: "", stderr: `${operation.name}: 時間切れ` };
      throw error;
    }
  };
  const mustOperate = async (code: SessionProblemCode, operation: DockerOperation): Promise<CommandResult> => {
    const result = await operate(operation);
    if (result.code !== 0) throw new SessionFailure(code, textOf(result), result.code);
    return result;
  };

  // ---- 決めた操作で読む・手順を打つ ----

  /** セッションの部品の今の姿。無ければ null。自分のものでなければ失敗にする */
  const findPart = async (session_id: string, part: SessionPart): Promise<SessionPartFound | null> => await ask(sessionPartFound.nullable(), { name: "session_part_find", session_id, part });
  /** セッションのボリュームがあるか。自分のものでなければ失敗にする */
  const hasVolume = async (session_id: string, volume: SessionVolume): Promise<boolean> => await ask(z.boolean(), { name: "session_volume_find", session_id, volume });
  /** 手元のイメージ。無ければ null */
  const findImage = async (image: FoundImage): Promise<ImageFound> => await ask(imageFound, { name: "image_find", image });
  /** 動いているセッションのコンテナの中で、会話の利用者として手順を打つ。出力は伏せていないので、見せる前に伏せる */
  const runStep = async (session_id: string, step: ContainerStep, watch?: OperateWatch): Promise<CommandResult> => await operate({ name: "session_step_run", session_id, step }, watch);

  /** セッションのコンテナとサイドカーのどちらかが凍っているか。凍らせる順（セッションのコンテナが先）に読む。読めない部品は凍っていないとみなし、投げない */
  const isPaused = async (sessionId: string): Promise<boolean> => {
    for (const part of ["session", "sidecar"] as const) if ((await findPart(sessionId, part).catch(() => null))?.paused === true) return true;
    return false;
  };
  /** 見回りの失敗を記録に残す。打っている間にセッションが一時停止で凍っていれば、不具合ではないので残さない。`failed` は、終了コードを取り出す失敗 */
  const patrolFailed = async (sessionId: string, reason: string, failed?: unknown): Promise<void> => {
    if (signal?.aborted !== true && !(await isPaused(sessionId))) deps.onProblem(reason, { session_id: sessionId, ...exitCodeOf(failed) });
  };

  return { ask, operate, mustOperate, findPart, hasVolume, findImage, runStep, isPaused, patrolFailed };
}
export type SessionOperations = ReturnType<typeof createSessionOperations>;

/** `docker` を打つ入口。決めた操作を頼む入口も兼ねる */
export function createSessionHost(deps: HostDeps) {
  const { docker, machineId, signal } = deps;

  /** `docker` を打つ。呼べなければ docker_unavailable。`input` は標準入力 */
  const run = async (args: readonly string[], timeoutMs = SHORT_MS, idleMs?: number, onOutput?: (text: string) => void, input?: string): Promise<CommandResult> => {
    try {
      return await docker(args, { timeoutMs, ...(idleMs === undefined ? {} : { idleMs }), ...(signal === undefined ? {} : { signal }), ...(onOutput === undefined ? {} : { onOutput }), ...(input === undefined ? {} : { input }) });
    } catch (error) {
      if (signal?.aborted === true) throw new Superseded();
      if (isErrno(error, "ENOENT")) throw new SessionFailure("docker_unavailable", "docker のコマンドがありません");
      if (isErrno(error, "EIDLE")) throw new Stalled();
      // 予備タンクを確かめる前なので、コンテナを起こさなかった（storage-recovery.ts）
      if (isErrno(error, "STORAGE_RESERVING")) throw new SessionFailure("storage_reserving", "");
      // 時間切れ。途中までの結果は分からないので、失敗として返す
      return { code: 124, stdout: "", stderr: error instanceof Error ? error.message : "" };
    }
  };
  const must = async (code: SessionProblemCode, args: readonly string[], timeoutMs?: number, idleMs?: number, onOutput?: (text: string) => void): Promise<CommandResult> => {
    const result = await run(args, timeoutMs, idleMs, onOutput);
    if (result.code !== 0) throw new SessionFailure(code, textOf(result), result.code);
    return result;
  };
  /** コンテナを作るか、一時のコンテナを動かす。引数の守りを必ず通す */
  const launch = async (args: readonly string[], timeoutMs?: number): Promise<CommandResult> => {
    refuseUnsafeArgs(args);
    return await run(args, timeoutMs);
  };

  const version = async (): Promise<"ready" | "docker_unavailable" | "docker_too_old"> => {
    const result = await run(["version", "--format", "{{.Server.Version}}"]).catch(() => null);
    if (result === null || result.code !== 0) return "docker_unavailable";
    return Number.parseInt(result.stdout, 10) >= DOCKER_MIN_MAJOR ? "ready" : "docker_too_old";
  };

  // ---- ラベル（自分の作ったものだけに触れる） ----

  const labels = (sessionId: string, role: string): string[] => ["--label", `${LABEL}.machine=${machineId}`, "--label", `${SESSION_LABEL}=${sessionId}`, "--label", `${LABEL}.role=${role}`];

  /** 同じ名前のものが無ければ null。自分のラベルが付いていなければ、触れずに失敗にする */
  const inspect = async (kind: "container" | "volume", name: string, sessionId: string): Promise<Record<string, unknown> | null> => {
    const result = await run([kind, "inspect", name]);
    if (result.code !== 0) {
      if (missing(result)) return null;
      throw new SessionFailure("docker_unavailable", textOf(result), result.code);
    }
    const found = (JSON.parse(result.stdout) as Record<string, unknown>[])[0] ?? {};
    const own = ((kind === "container" ? (found["Config"] as Record<string, unknown> | undefined)?.["Labels"] : found["Labels"]) ?? {}) as Record<string, string>;
    if (own[`${LABEL}.machine`] !== machineId || own[`${LABEL}.session`] !== sessionId) throw new SessionFailure("name_taken", `${name} は、このセッションが作ったものではありません`);
    return found;
  };
  const inspectContainer = async (name: string, sessionId: string): Promise<SessionPartFound | null> => {
    const found = await inspect("container", name, sessionId);
    const labels = (found?.["Config"] as { Labels?: Record<string, string> } | undefined)?.Labels;
    const state = found?.["State"] as { Running?: boolean; Paused?: boolean } | undefined;
    const paused = state?.Paused === true;
    return found === null ? null : { paused, memory: Number((found["HostConfig"] as { Memory?: number } | undefined)?.Memory ?? 0), running: state?.Running === true && !paused, image: String(found["Image"] ?? ""), secrets: hasSecretsTmpfs(found["HostConfig"] as Parameters<typeof hasSecretsTmpfs>[0]), consult: labels?.[CONSULT_REPO_LABEL] !== undefined, mission: labels?.[CONSULT_BRANCH_LABEL] === missionBranch(sessionId), github: ((found["Mounts"] ?? []) as readonly { Destination?: string }[]).some((m) => m.Destination === GITHUB_LOGIN_DIR), asks: (found["Config"] as { Env?: readonly string[] | null } | undefined)?.Env?.includes(ASK_SCREEN_ENV) === true, dockerfile: labels?.[PROJECT_DOCKERFILE_LABEL] ?? PROJECT_DOCKERFILE_NONE, dockerConfig: labels?.[SIDECAR_DOCKER_CONFIG_LABEL] ?? null };
  };
  const ensureVolume = async (name: string, sessionId: string): Promise<void> => {
    if ((await inspect("volume", name, sessionId)) === null) await must("container_failed", ["volume", "create", ...labels(sessionId, "volume"), name]);
  };

  const oneOff = (tag: string, args: readonly string[], command: readonly string[]): string[] => ["run", "--rm", "--init", "--label", `${LABEL}.machine=${machineId}`, "--security-opt", "no-new-privileges", ...args, tag, ...SCRIPT, ...command];

  return { run, must, launch, version, labels, inspect, inspectContainer, ensureVolume, oneOff, ...createSessionOperations(deps) };
}
export type SessionHost = ReturnType<typeof createSessionHost>;
