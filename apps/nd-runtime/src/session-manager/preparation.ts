import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { RELAY_ROOT } from "../collect.ts";
import type { CommandResult } from "../command.ts";
import { SESSION_LANGUAGE_FILE, sessionLanguageText } from "../session-language.ts";
import { CarryRefused } from "../session-carry-git.ts";
import { authMounts, missionBranchOf, RELAY_VOLUME, SCRIPT, SessionFailure, SHORT_MS, START_MS, Superseded, volume } from "../session-containers.ts";
import { type ManagerDeps, type Names, script, type SessionHost } from "./host.ts";
import type { Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { ContainerTools } from "./container-tools.ts";
import type { Collector } from "./collector.ts";

// 始める手順の部品。認証と作業場所を用意し、会話を起こす前に渡すものをそろえる

/** 会話を起こす手順 `start` の上限。会話が始まらなければ 1 回起こし直すので、待ちが 2 回分ある */
const START_CLAUDE_MS = 10 * 60_000;
/** 会話を起こす手順が、会話が始まらずに 1 回起こし直したときに出す行の頭。続きは理由（session.sh の `unstarted`） */
const RELAUNCHED_PREFIX = "relaunched: ";
/** 作業場所を作り直す一時のコンテナで、作業場所のボリュームを置く場所。イメージの /work を写せるよう、別の場所にする */
const FRESH_WORK = "/nd-fresh-work";

/** 会話を起こす手順 `start` に渡す、テーマの ID・theme.md の案のフォルダ・ミッションのセッションのブランチ。開発のセッションでは空 */
export const consultationArgs = (i: SessionInstruction): string[] => {
  if (i.consultation === undefined) return [];
  const { theme_id, folder } = i.consultation;
  const mission = missionBranchOf(i);
  if (mission !== null) return [theme_id, folder ?? "", mission];
  return folder === undefined ? [theme_id] : [theme_id, folder];
};

/** リポジトリを取得する手順 `clone` に渡す、取得するブランチと、ミッションのセッションのブランチ。ミッションのセッションは既定のブランチを取得し、初めて取得したときに自分のブランチを起こす */
export const branchArgs = (i: SessionInstruction): string[] => {
  const mission = missionBranchOf(i);
  if (mission !== null) return ["", mission];
  // 移ってきたときは既定のブランチを取る。元のブランチは、GitHub に無いことがある。戻す処理が、元のブランチにする
  return [i.carry === true && i.consultation === undefined ? "" : (i.branch ?? "")];
};

/** 始める前の用意 */
export function createPreparation(deps: ManagerDeps, { run, must, launch, inspect, inspectContainer, ensureVolume, oneOff, labels }: SessionHost, { refreshFiles, writeRootFile }: ContainerFiles, { updateNdf, updateClis }: ContainerTools, { ensureCollector }: Collector) {
  const { docker, signal } = deps;

  /** 認証と会話の受け渡しのボリュームを用意し、マシンの GitHub のアカウントで書き込めるかを確かめる */
  const prepareAccess = async (i: SessionInstruction, names: Names, tag: string): Promise<void> => {
    if ((await inspect("volume", names.auth, "shared")) === null) await must("container_failed", ["volume", "create", ...labels("shared", "auth"), names.auth]);
    // 開発コンテナと同じボリューム。あれば何もしない
    await must("container_failed", ["volume", "create", RELAY_VOLUME]);
    await script(await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(names.auth, "/auth"), ...volume(RELAY_VOLUME, RELAY_ROOT)], ["init", i.session_id])), "container_failed");
    await ensureCollector();
    // 確かめられなければ始めない（machine-security.md の T8）
    await script(await launch(oneOff(tag, ["--cap-drop", "ALL", ...authMounts(names.auth)], ["access", i.repository, ...(i.consultation === undefined ? [] : ["private"])])), "clone_failed");
  };

  /**
   * 別の PC から戻す前に、作業場所を始めの中身にする。この PC に前の作業場所が残っていれば、使わずに中へよけて残す（session-move.md の「移した先での戻し方」）。
   * 出力にはファイルの名前が混ざりうるので、失敗の文に入れない
   */
  const freshenWork = async (i: SessionInstruction, names: Names, tag: string): Promise<void> => {
    for (const name of [names.sidecar, names.container]) if ((await inspectContainer(name, i.session_id)) !== null) await must("container_failed", ["rm", "--force", name]);
    await ensureVolume(names.work, i.session_id);
    const made = await launch(oneOff(tag, ["--user", "0", "--network", "none", ...volume(names.work, FRESH_WORK)], ["fresh-work", FRESH_WORK]), START_MS);
    if (made.code !== 0) throw new SessionFailure("carry_failed", "");
  };

  /** 受け取った再開用のコピーを戻す。戻す処理と NDF を先に今の版にし、元の PC より古い NDF に記録を読ませない */
  const restoreCarry = async (i: SessionInstruction, container: string, step: Step): Promise<void> => {
    if (i.carry !== true) return;
    step("carry");
    await refreshFiles(container);
    await updateNdf(container);
    await deps.carryIn?.restore(i).catch((error: unknown) => {
      throw new SessionFailure(error instanceof CarryRefused && error.code === "invalid" ? "carry_invalid" : "carry_failed", "");
    });
  };

  /** Claude Code とスーパーバイザーを起こす直前に、この PC で起こしてよいかを確かめる（session-move.md の「2 台で動かさない守り」）。確かめられなければ起こさない */
  const mustBeGranted = async (i: SessionInstruction): Promise<void> => {
    if (deps.carryIn !== undefined && !(await deps.carryIn.claim(i))) throw new SessionFailure("claim_failed", "");
  };

  /** Claude Code を起動する前に渡し、最初の工程から効かせる */
  const deliverSettings = (i: SessionInstruction, container: string): Promise<void> => deps.deliverSettings(i.session_id, container).catch(() => deps.onProblem("ndf_settings_not_delivered"));

  /**
   * Claude Code を起動する前に、手順と AI の CLI と NDF を今の版にし、設定と対話の言語を渡す。対話の言語は、指示に無ければ前に置いたものを消す。
   * 置けなくても始める（会話は Claude Code の言語の設定のまま始まる）
   */
  const refreshContainer = async (i: SessionInstruction, container: string): Promise<void> => {
    await refreshFiles(container);
    await updateClis(container, i.clis ?? []);
    // 移ってきたときは、コピーを戻す前に新しくしてある
    if (i.carry !== true) await updateNdf(container);
    await deliverSettings(i, container);
    if (!(await writeRootFile(container, SESSION_LANGUAGE_FILE, sessionLanguageText(i.language))) && signal?.aborted !== true) deps.onProblem("session_language_not_placed");
  };

  /**
   * 「前のセッションから続ける」で選ばれた引継ぎ文書を受け取り、同じリポジトリの clone の .ndf/handoff/ に会話の利用者の権限で置く（session-handoffs.md の「置く決まり」）。
   * 同じ名前のファイルがあれば上書きしない。置けなくてもセッションは始め、記録に残す。本文は引数に載せず、標準入力で渡す
   */
  const placeHandoff = async (i: SessionInstruction, container: string, step: Step): Promise<void> => {
    if (i.handoff !== true) return;
    step("handoff");
    const handed = await deps.receiveHandoff({ session_id: i.session_id, generation: i.generation }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    const placed = handed === null ? null : await docker(["exec", "--interactive", container, ...SCRIPT, "handoff", handed.repository, handed.name], { input: handed.body, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (placed?.code !== 0) deps.onProblem("session_handoff_not_placed");
  };

  const execIn = async (names: Names, command: readonly string[], timeoutMs: number, options: readonly string[] = []): Promise<CommandResult> => await run(["exec", ...options, names.container, ...SCRIPT, ...command], timeoutMs);
  /** 会話を起こす手順 `start` を打つ。延長に答えられる印があれば、セッションの中継にそれを名乗らせる（context-extension.md） */
  const startClaude = async (i: SessionInstruction, names: Names, more: readonly string[] = []): Promise<void> => {
    const result = await execIn(names, ["start", i.session_id, i.repository, ...more], START_CLAUDE_MS, i.context_extension === true ? ["--env", "ND_CONTEXT_EXTENSION=1"] : []);
    const relaunched = result.stdout.split("\n").find((line) => line.startsWith(RELAUNCHED_PREFIX));
    if (relaunched !== undefined) deps.onStartTrouble?.(i.session_id, { step: "claude", problem: "claude_failed", text: relaunched.slice(RELAUNCHED_PREFIX.length), relaunched: true });
    await script(result, "claude_failed");
  };

  return { prepareAccess, freshenWork, restoreCarry, mustBeGranted, refreshContainer, placeHandoff, execIn, startClaude };
}
export type Preparation = ReturnType<typeof createPreparation>;
