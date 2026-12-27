import type { SessionProblemCode } from "@nd-factory/contracts/rows/local";
import { missionBranch } from "@nd-factory/contracts/rows/local/consultations";
import type { CommandResult } from "../command.ts";
import { PROJECT_DOCKERFILE_LABEL, PROJECT_DOCKERFILE_NONE } from "../project-image.ts";
import { SIDECAR_DOCKER_CONFIG_LABEL } from "../session-image.ts";
import { hasSecretsTmpfs } from "../session-secrets.ts";
import { isErrno } from "../state.ts";
import { ASK_SCREEN_ENV, CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, EXIT_CODES, GITHUB_LOGIN_DIR, type Inspected, LABEL, LONG_MS, refuseUnsafeArgs, SCRIPT, SESSION_LABEL, SessionFailure, type SessionManagerDeps, type sessionNames, SHORT_MS, Stalled, Superseded, textOf } from "../session-containers.ts";

// セッションのコンテナとボリュームに触れる `docker` の呼び出し。失敗を種類に直し、自分のラベルの付いたものだけに触れ、コンテナを作る引数の守りを必ず通す

/** ボリュームの一部だけをマウントできる最初の Docker */
const DOCKER_MIN_MAJOR = 26;

/** 省ける部品を補った、セッションの管理の部品 */
export type ManagerDeps = SessionManagerDeps & Required<Pick<SessionManagerDeps, "now" | "wait">>;
/** `docker` の呼び出しに要る部品。Docker の決めた操作（docker-operations/session-host.ts）も、同じ守りを通す */
type HostDeps = Pick<ManagerDeps, "docker" | "machineId" | "signal" | "onProblem" | "operate">;
export type Names = ReturnType<typeof sessionNames>;

/** session.sh の手順。失敗の種類は終了コードから引く */
export const script = async (result: CommandResult, otherwise: SessionProblemCode): Promise<string> => {
  if (result.code !== 0) throw new SessionFailure(EXIT_CODES[result.code] ?? otherwise, textOf(result));
  return result.stdout;
};

export const missing = (result: CommandResult): boolean => /no such (?:object|container|volume)/i.test(result.stderr);

/** `docker` を打つ入口 */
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
    if (result.code !== 0) throw new SessionFailure(code, textOf(result));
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
      throw new SessionFailure("docker_unavailable", textOf(result));
    }
    const found = (JSON.parse(result.stdout) as Record<string, unknown>[])[0] ?? {};
    const own = ((kind === "container" ? (found["Config"] as Record<string, unknown> | undefined)?.["Labels"] : found["Labels"]) ?? {}) as Record<string, string>;
    if (own[`${LABEL}.machine`] !== machineId || own[`${LABEL}.session`] !== sessionId) throw new SessionFailure("name_taken", `${name} は、このセッションが作ったものではありません`);
    return found;
  };
  const inspectContainer = async (name: string, sessionId: string): Promise<Inspected | null> => {
    const found = await inspect("container", name, sessionId);
    const labels = (found?.["Config"] as { Labels?: Record<string, string> } | undefined)?.Labels;
    return found === null ? null : { memory: Number((found["HostConfig"] as { Memory?: number } | undefined)?.Memory ?? 0), running: (found["State"] as { Running?: boolean } | undefined)?.Running === true, image: String(found["Image"] ?? ""), secrets: hasSecretsTmpfs(found["HostConfig"] as Parameters<typeof hasSecretsTmpfs>[0]), consult: labels?.[CONSULT_REPO_LABEL] !== undefined, mission: labels?.[CONSULT_BRANCH_LABEL] === missionBranch(sessionId), github: ((found["Mounts"] ?? []) as readonly { Destination?: string }[]).some((m) => m.Destination === GITHUB_LOGIN_DIR), asks: (found["Config"] as { Env?: readonly string[] | null } | undefined)?.Env?.includes(ASK_SCREEN_ENV) === true, dockerfile: labels?.[PROJECT_DOCKERFILE_LABEL] ?? PROJECT_DOCKERFILE_NONE, dockerConfig: labels?.[SIDECAR_DOCKER_CONFIG_LABEL] ?? null };
  };
  const ensureVolume = async (name: string, sessionId: string): Promise<void> => {
    if ((await inspect("volume", name, sessionId)) === null) await must("container_failed", ["volume", "create", ...labels(sessionId, "volume"), name]);
  };

  const oneOff = (tag: string, args: readonly string[], command: readonly string[]): string[] => ["run", "--rm", "--init", "--label", `${LABEL}.machine=${machineId}`, "--security-opt", "no-new-privileges", ...args, tag, ...SCRIPT, ...command];

  /** 公開のイメージ `image` の最新を取り、手元のイメージの ID を返す。取れなければ記録に残し、手元にあるもので続ける。手元にも無ければ null */
  const pullLatest = async (image: string, problem: string): Promise<string | null> => {
    if ((await run(["pull", image], LONG_MS)).code !== 0) deps.onProblem(problem);
    const id = await run(["image", "inspect", "--format", "{{.Id}}", image]);
    return id.code === 0 && id.stdout.trim() !== "" ? id.stdout.trim() : null;
  };

  /** Docker の決めた操作を、通り道を使わずに直に行う（runtime-container.ts の operate） */
  const operate: NonNullable<SessionManagerDeps["operate"]> = async (operation, watch) => {
    if (deps.operate === undefined) throw new Error("Docker の決めた操作を行う手段がありません");
    // 止める合図で、打っている途中のコマンドもすぐ終える
    return await deps.operate(operation, { ...(signal === undefined ? {} : { signal }), ...watch });
  };

  return { run, must, launch, version, labels, inspect, inspectContainer, ensureVolume, oneOff, pullLatest, operate };
}
export type SessionHost = ReturnType<typeof createSessionHost>;
