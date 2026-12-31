import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { sessionLanguageText } from "../session-language.ts";
import { CarryRefused } from "../session-carry-git.ts";
import { exitCodeOf, missionBranchOf, SessionFailure, sessionNames, Superseded } from "../session-containers.ts";
import { type InstructionDeps, script, type SessionOperations } from "./host.ts";
import type { Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { ContainerTools } from "./container-tools.ts";
import type { CollectorSetup } from "./collector.ts";

// 始める手順の部品。認証と作業場所を用意し、会話を起こす前に渡すものをそろえる

/** 会話を起こす手順が、会話が始まらずに 1 回起こし直したときに出す行の頭。続きは理由（session.sh の `unstarted`） */
const RELAUNCHED_PREFIX = "relaunched: ";
/** 始める前の用意 */
export function createPreparation(deps: InstructionDeps, { operate, mustOperate, findPart, runStep }: SessionOperations, { refreshFiles, placeFile }: ContainerFiles, { updateNdf, updateClis }: ContainerTools, { ensureCollector }: CollectorSetup) {
  const { machineId, signal } = deps;

  /** 認証と会話の受け渡しのボリュームを用意し、マシンの GitHub のアカウントで書き込めるかを確かめる */
  const prepareAccess = async (i: SessionInstruction): Promise<void> => {
    await script(await operate({ name: "one_off_run", task: { kind: "session_init", session_id: i.session_id } }), "container_failed");
    await ensureCollector();
    // 確かめられなければ始めない（machine-security.md の T8）
    await script(await operate({ name: "one_off_run", task: { kind: "repository_access", repository: i.repository } }), "clone_failed");
  };

  /**
   * 別の PC から戻す前に、作業場所を始めの中身にする。この PC に前の作業場所が残っていれば、使わずに中へよけて残す（session-move.md の「移した先での戻し方」）。
   * 出力にはファイルの名前が混ざりうるので、失敗の文に入れない
   */
  const freshenWork = async (i: SessionInstruction): Promise<void> => {
    const { session_id } = i;
    if ((await findPart(session_id, "sidecar")) !== null) await mustOperate("container_failed", { name: "session_part_remove", session_id, part: "sidecar" });
    if ((await findPart(session_id, "session")) !== null) await mustOperate("container_failed", { name: "session_part_remove", session_id, part: "session" });
    const made = await operate({ name: "one_off_run", task: { kind: "fresh_work", session_id } });
    if (made.code !== 0) throw new SessionFailure("carry_failed", "");
  };

  /** 受け取った再開用のコピーを戻す。戻す処理と NDF を先に今の版にし、元の PC より古い NDF に記録を読ませない */
  const restoreCarry = async (i: SessionInstruction, step: Step): Promise<void> => {
    if (i.carry !== true) return;
    step("carry");
    await refreshFiles(i.session_id);
    await updateNdf(i.session_id);
    await deps.carryIn?.restore(i).catch((error: unknown) => {
      throw new SessionFailure(error instanceof CarryRefused && error.code === "invalid" ? "carry_invalid" : "carry_failed", "");
    });
  };

  /** Claude Code とスーパーバイザーを起こす直前に、この PC で起こしてよいかを確かめる（session-move.md の「2 台で動かさない守り」）。確かめられなければ起こさない */
  const mustBeGranted = async (i: SessionInstruction): Promise<void> => {
    if (deps.carryIn !== undefined && !(await deps.carryIn.claim(i))) throw new SessionFailure("claim_failed", "");
  };

  /** Claude Code を起動する前に渡し、最初の工程から効かせる */
  const deliverSettings = (i: SessionInstruction): Promise<void> => deps.deliverSettings(i.session_id, sessionNames(i.session_id, machineId).container).catch((error: unknown) => deps.onProblem("ndf_settings_not_delivered", { session_id: i.session_id, ...exitCodeOf(error) }));

  /**
   * Claude Code を起動する前に、手順と AI の CLI と NDF を今の版にし、設定と対話の言語を渡す。対話の言語は、指示に無ければ前に置いたものを消す。
   * 置けなくても始める（会話は Claude Code の言語の設定のまま始まる）
   */
  const refreshContainer = async (i: SessionInstruction): Promise<void> => {
    await refreshFiles(i.session_id);
    await updateClis(i.session_id, i.clis ?? []);
    // 移ってきたときは、コピーを戻す前に新しくしてある
    if (i.carry !== true) await updateNdf(i.session_id);
    await deliverSettings(i);
    const language = await placeFile(i.session_id, "language", sessionLanguageText(i.language));
    if (language?.code !== 0 && signal?.aborted !== true) deps.onProblem("session_language_not_placed", { session_id: i.session_id, ...exitCodeOf(language) });
  };

  /**
   * 「前のセッションから続ける」で選ばれた引継ぎ文書を受け取り、同じリポジトリの clone の .ndf/handoff/ に会話の利用者の権限で置く（session-handoffs.md の「置く決まり」）。
   * 同じ名前のファイルがあれば上書きしない。置けなくてもセッションは始め、記録に残す。本文は引数に載せず、標準入力で渡す
   */
  const placeHandoff = async (i: SessionInstruction, step: Step): Promise<void> => {
    if (i.handoff !== true) return;
    step("handoff");
    const handed = await deps.receiveHandoff({ session_id: i.session_id, generation: i.generation }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    const placed = handed === null ? null : await runStep(i.session_id, { kind: "handoff", repository: handed.repository, file: handed.name, text: handed.body }).catch(() => null);
    if (placed?.code !== 0) deps.onProblem("session_handoff_not_placed", { session_id: i.session_id, ...exitCodeOf(placed) });
  };

  /** 作業場所のリポジトリを取得し、手順の出力を返す */
  const cloneRepository = async (i: SessionInstruction): Promise<string> => {
    const mission_branch = missionBranchOf(i);
    // 移ってきたときは既定のブランチを取る。元のブランチは、GitHub に無いことがある。戻す処理が、元のブランチにする
    const branch = i.carry === true && i.consultation === undefined ? null : i.branch;
    return await script(await runStep(i.session_id, { kind: "clone", repository: i.repository, branch, mission_branch }), "clone_failed");
  };

  /** 会話を起こす手順 `start` を打つ */
  const startClaude = async (i: SessionInstruction): Promise<void> => {
    const theme = i.consultation === undefined ? null : { theme_id: i.consultation.theme_id, ...(i.consultation.folder === undefined ? {} : { folder: i.consultation.folder }) };
    const result = await runStep(i.session_id, { kind: "start", repository: i.repository, theme, mission_branch: missionBranchOf(i), context_extension: i.context_extension === true });
    const relaunched = result.stdout.split("\n").find((line) => line.startsWith(RELAUNCHED_PREFIX));
    if (relaunched !== undefined) deps.onStartTrouble?.(i.session_id, { step: "claude", problem: "claude_failed", text: relaunched.slice(RELAUNCHED_PREFIX.length), relaunched: true });
    await script(result, "claude_failed");
  };

  return { prepareAccess, freshenWork, restoreCarry, mustBeGranted, refreshContainer, placeHandoff, cloneRepository, startClaude };
}
export type Preparation = ReturnType<typeof createPreparation>;
