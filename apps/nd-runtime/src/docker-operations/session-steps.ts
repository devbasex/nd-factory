import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PLUGIN_PACK_BYTES_MAX } from "@nd-factory/contracts/plugins";
import type { ContainerStep, SessionHookReplaced } from "@nd-factory/contracts/runtime-channel/session-containers";
import type { CommandResult } from "../command.ts";
import { exitCodeOf, interruptScript, LONG_MS, SCRIPT, SHORT_MS, START_MS, stopScript } from "../session-containers.ts";
import { HOOK_RUNTIME, replaceHookCommand } from "../session-manager/hooks.ts";
import { maskedResult, SECRETS_LOADER } from "../session-secrets.ts";
import { maskUnknown } from "../session-shell.ts";
import type { AreaOperations, DockerOperationDeps } from "./area.ts";
import { hostOf, partId, settled } from "./session-host.ts";
import { ownSessionId } from "./sessions.ts";

// 動いているセッションのコンテナの中で、会話の利用者として手順を打つ、Docker の決めた操作。打つコマンドと待つ長さは、手順ごとにここで決める

/** 会話を起こす手順 `start` の上限。会話が始まらなければ 1 回起こし直すので、待ちが 2 回分ある */
const START_CLAUDE_MS = 10 * 60_000;
/** NDF の更新を待つ長さ。中の手順が自分で打ち切る長さの合計より長くする */
const NDF_UPDATE_MS = 10 * 60_000;
/** `/tmp` の中身を消し、消せずに残った数と量（KB）を出す */
const CLEAR_TMP = 'find /tmp -mindepth 1 -delete 2>/dev/null; echo "$(find /tmp -mindepth 1 2>/dev/null | wc -l) $(du -sk /tmp 2>/dev/null | cut -f1)"';

type StepOf<K extends ContainerStep["kind"]> = Extract<ContainerStep, { kind: K }>;

/** 取得するブランチと、ミッションのセッションのブランチ。ミッションのセッションは既定のブランチを取得し、初めて取得したときに自分のブランチを起こす */
const branchArgs = ({ branch, mission_branch }: StepOf<"clone">): string[] => (mission_branch === null ? [branch ?? ""] : ["", mission_branch]);

/** テーマの ID・theme.md の案のフォルダ・ミッションのセッションのブランチ。開発のセッションでは空 */
const themeArgs = ({ theme, mission_branch }: StepOf<"start">): string[] => {
  if (theme === null) return [];
  if (mission_branch !== null) return [theme.theme_id, theme.folder ?? "", mission_branch];
  return theme.folder === undefined ? [theme.theme_id] : [theme.theme_id, theme.folder];
};

type Exec = { readonly args: readonly string[]; readonly timeoutMs: number; readonly input?: string };

/** コンテナ `id` の中で手順を打つ `docker` の引数。本文は引数に載せず、標準入力で渡す */
function execOf(id: string, sessionId: string, step: ContainerStep): Exec {
  const script = (args: readonly string[], timeoutMs: number, options: readonly string[] = []): Exec => ({ args: ["exec", ...options, id, ...SCRIPT, ...args], timeoutMs });
  const written = (args: readonly string[], input: string): Exec => ({ ...script(args, SHORT_MS, ["--interactive"]), input });
  const command = (...args: readonly string[]): Exec => ({ args: ["exec", id, ...args], timeoutMs: SHORT_MS });
  switch (step.kind) {
    case "clone":
      return script(["clone", step.repository, ...branchArgs(step)], LONG_MS);
    case "start":
      // 延長に答えられる印があれば、セッションの中継にそれを名乗らせる（context-extension.md）
      return script(["start", sessionId, step.repository, ...themeArgs(step)], START_CLAUDE_MS, step.context_extension ? ["--env", "ND_CONTEXT_EXTENSION=1"] : []);
    case "run":
      return script(["run", step.repository, String(step.issue)], START_MS);
    case "stop":
      return stopScript(id, step.repository, step.force);
    case "interrupt":
      return { args: interruptScript(id), timeoutMs: SHORT_MS };
    case "update_ndf":
      return script(["update-ndf"], NDF_UPDATE_MS);
    case "consult_notes":
      return written(["consult-notes"], step.text);
    case "handoff":
      return written(["handoff", step.repository, step.file], step.text);
    case "plugin_fetch": {
      const { repository, path, commit_sha } = step.plugin;
      return script(["plugin-fetch", repository, path, commit_sha, String(PLUGIN_PACK_BYTES_MAX)], LONG_MS);
    }
    case "clear_tmp":
      return command("sh", "-c", CLEAR_TMP);
    case "live_secrets":
      return command("test", "-r", SECRETS_LOADER);
    case "docker_answers":
      return command("docker", "version");
  }
}

/** 通り道から頼まれたときは、渡したシークレットの値を伏せて返す。値が分からなければ返さない。本体の中の呼び手は、見せる前に自分で伏せる */
async function shown(deps: DockerOperationDeps, sessionId: string, result: CommandResult): Promise<CommandResult> {
  if (deps.masksLater === true) return result;
  const mask = await deps.maskOf(sessionId);
  return mask === null ? maskUnknown() : maskedResult(result, mask);
}

/** hook の写しを今の配布物に入れ替える */
async function replaceHook(deps: DockerOperationDeps, sessionId: string): Promise<SessionHookReplaced> {
  const runtime = await readFile(deps.sessionParts.bundlePath);
  const id = await ownSessionId(deps, sessionId);
  const result = await hostOf(deps).run(["exec", "--interactive", id, ...replaceHookCommand(HOOK_RUNTIME, runtime.length)], SHORT_MS, undefined, undefined, runtime.toString("utf8"));
  return { sha256: result.code === 0 ? createHash("sha256").update(runtime).digest("hex") : null, ...exitCodeOf(result) };
}

export const STEP_OPERATIONS = {
  session_step_run: async (deps, { session_id, step }) =>
    await settled(async () => {
      const { args, timeoutMs, input } = execOf(await ownSessionId(deps, session_id), session_id, step);
      // 通り道の答えは 1 回なので、止める前の支度の段階は、本体が出力から読んで知らせる
      const onOutput = deps.onOutput ?? (step.kind === "stop" && deps.masksLater !== true ? deps.sessionParts.instructionParts().stopOutput(session_id) : undefined);
      return await shown(deps, session_id, await hostOf(deps).run(args, timeoutMs, undefined, onOutput, input));
    }),
  session_hook_replace: async (deps, { session_id }) => await settled(async () => await replaceHook(deps, session_id)),
  sidecar_log_read: async (deps, { session_id }) => await settled(async () => await shown(deps, session_id, await hostOf(deps).run(["logs", "--tail", "20", await partId(deps, session_id, "sidecar")]))),
} satisfies Partial<AreaOperations<"session_containers">>;
