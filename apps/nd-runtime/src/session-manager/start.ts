import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { branchName, REPOSITORY_BRANCHES_MAX, type RepositoryFacts, startLimitCode } from "@nd-factory/contracts/rows/local";
import { dockerReadiness } from "@nd-factory/contracts/runtime-channel/session-containers";
import { githubLogin } from "@nd-factory/contracts/values";
import { exitCodeOf, isThemeTalk, missionBranchOf, SessionFailure } from "../session-containers.ts";
import { type InstructionDeps, type SessionOperations } from "./host.ts";
import type { InstructionQueue, Step } from "./queue.ts";
import type { ProjectChoice } from "./project-images.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { InstructionImages, KeptParts } from "./instruction-handling.ts";
import type { Sidecars } from "./sidecar.ts";
import type { ValuePlacement } from "./value-placement.ts";
import type { Materials } from "./materials.ts";
import type { MissionPlacer } from "./missions.ts";
import type { Containers } from "./container.ts";
import type { Preparation } from "./preparation.ts";

// セッションを始めるか再開する（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）

/** 前の版が相談のコンテナに root で置いた、MCP・コネクタ・claude.ai の道具を断つ Claude Code の管理の設定。今は置かず、残っていれば消す（#2416） */
export const OLD_MANAGED_SETTINGS_FILE = "/etc/claude-code/managed-settings.json";
/** 共通のイメージで始めた理由を置くファイル（session.sh の project_image）。コンテナの中の利用者は書き換えられない */
export const PROJECT_IMAGE_FILE = "/opt/nd-session/project-image.json";
/** session.sh の clone の出力から、フロントへ知らせる値を拾う。読めなければ undefined。形の正本に合わないブランチの名前は落とす。全部の数（branches）を出さない前の版のコンテナでは、残りの数を付けない */
function repositoryFactsOf(stdout: string): RepositoryFacts | undefined {
  const ndf = /^ndf: (yes|no)$/m.exec(stdout)?.[1];
  if (ndf === undefined) return undefined;
  const branches = [...stdout.matchAll(/^branch: (.+)$/gm)].map((m) => String(m[1])).filter((name) => branchName.safeParse(name).success).slice(0, REPOSITORY_BRANCHES_MAX);
  const remaining = Number(/^branches: (\d+)$/m.exec(stdout)?.[1] ?? 0) - branches.length;
  const login = githubLogin.safeParse(/^login: (.+)$/m.exec(stdout)?.[1]).data;
  return { ndf: ndf === "yes", branches, ...(remaining > 0 ? { branches_remaining: remaining } : {}), ...(login === undefined ? {} : { github_login: login }) };
}

/** 始める手順が使う部品 */
export type StartParts = {
  readonly operations: SessionOperations;
  readonly queue: InstructionQueue;
  readonly images: InstructionImages;
  readonly files: ContainerFiles;
  readonly preparation: Preparation;
  readonly containers: Containers;
  readonly kept: KeptParts;
  readonly materials: Materials;
  readonly sidecars: Sidecars;
  readonly values: ValuePlacement;
  readonly missions: MissionPlacer;
};

/** 始める手順のうち、分岐の多い段階 */
function createStartStages(deps: InstructionDeps, parts: StartParts) {
  const { signal } = deps;
  const { placeFile, placeBundle } = parts.files;

  /** Docker とストレージを確かめ、移ってくるセッションなら受け取りを始めて、共通のイメージを用意する */
  const prepareImage = async (i: SessionInstruction): Promise<void> => {
    const usable = await parts.operations.ask(dockerReadiness, { name: "docker_ready" });
    if (usable !== "ready") throw new SessionFailure(usable, "");
    // 予備タンクを確かめる前は、イメージも組み立てずに断る（コンテナを起こす引数は、実行器の判定でも断る）
    if (deps.containersAllowed?.() === false) throw new SessionFailure("storage_reserving", "");
    if (i.carry === true) {
      if (deps.carryIn === undefined) throw new SessionFailure("carry_failed", "");
      // 前に移ってきたときの残りを捨て、イメージとコンテナの用意と並べて受け取る
      await deps.carryIn.forget(i.session_id);
      deps.carryIn.receive(i);
    }
    await parts.images.ensureImage();
  };

  /** 使うイメージ。テーマの相談は、開発の作業をしないので共通のイメージで始める */
  const chooseImage = async (i: SessionInstruction, step: Step): Promise<ProjectChoice> => {
    if (isThemeTalk(i)) return { project: null };
    step("project_image");
    return await parts.images.projectImageOf(i.repository);
  };

  /** Docker を使うリポジトリに、サイドカーを付ける。`cloned` は clone の出力。テーマの相談には付けない。Docker の無いまま始めるなら、その理由を返す */
  const attachSidecar = async (i: SessionInstruction, cloned: string, step: Step): Promise<string | undefined> => {
    // ミッションのセッションは ndf-home のほかのリポジトリも clone して開発するので、ndf-home が Docker を使わなくても付ける
    if (missionBranchOf(i) === null && (isThemeTalk(i) || !cloned.includes("docker: yes"))) return undefined;
    step("sidecar");
    return await parts.sidecars.startSidecar(i);
  };

  /** 会話を起こす前に、コンテナの中のものを今の版にし、会話が読むものを置く。`unread` は読めなかった材料、`dockerProblem` は Docker の無いまま始める理由 */
  const furnish = async (i: SessionInstruction, chosen: ProjectChoice, unread: readonly string[], dockerProblem: string | undefined): Promise<void> => {
    await parts.preparation.refreshContainer(i);
    if (i.consultation !== undefined) {
      await parts.materials.noteMaterials(i, unread);
      // 前の版が置いた管理の設定。Claude Code の起動の前に消す。消せなければ記録に残し、道具が断たれたまま始める
      const removed = await placeBundle(i.session_id, "no_managed_settings");
      if (removed?.code !== 0 && signal?.aborted !== true) deps.onProblem("managed_settings_not_removed", { session_id: i.session_id, ...exitCodeOf(removed) });
    }
    if (missionBranchOf(i) !== null) await parts.missions.placeMission(i, dockerProblem);
    // 開発のセッションの会話が読む、設定の口の Skill。トグルが Off なら、前に置いたものを消す。置けなくても始める
    if (i.consultation === undefined) {
      const skills = await placeBundle(i.session_id, deps.usesSettingsSkill?.() === true ? "session_skills" : "no_session_skills");
      if (skills?.code !== 0 && signal?.aborted !== true) deps.onProblem("session_skills_not_placed", { session_id: i.session_id, ...exitCodeOf(skills) });
    }
    // 会話の案内が、共通のイメージで始めた理由を読む。用意できれば前に置いたものを消す。置けなくても始める
    const noted = await placeFile(i.session_id, "project_image", chosen.problem === undefined ? "" : JSON.stringify(chosen.problem));
    if (noted?.code !== 0 && signal?.aborted !== true) deps.onProblem("project_image_not_noted", { session_id: i.session_id, ...exitCodeOf(noted) });
    // Claude Code の起動の引数は、置き場があるときだけ付く。取得できないものがあっても、待ちすぎずに始める
    await parts.kept.placeForStart(i.session_id);
  };

  /** 始まった知らせ */
  const startedReport = async (i: SessionInstruction, chosen: ProjectChoice, cloned: string, dockerProblem: string | undefined): Promise<SessionReport> => {
    const facts = isThemeTalk(i) ? undefined : repositoryFactsOf(cloned);
    // シークレットの置き場を付けない相談には、後からも渡せない
    const live = (i.consultation === undefined || i.secrets === true) && (await parts.values.readsLiveSecrets(i.session_id));
    return { session_id: i.session_id, generation: i.generation, kind: "running", ...(facts === undefined ? {} : { repository: facts }), ...(live ? { live_secrets: true as const } : {}), ...(chosen.problem === undefined ? {} : { project_image: chosen.problem }), ...(dockerProblem === undefined ? {} : { docker_problem: dockerProblem }) };
  };

  return { prepareImage, chooseImage, attachSidecar, furnish, startedReport };
}

/** 始める手順 */
export function createStart(deps: InstructionDeps, parts: StartParts) {
  const stages = createStartStages(deps, parts);
  const { mustBeEnabled } = parts.queue;
  const { prepareAccess, freshenWork, restoreCarry, mustBeGranted, placeHandoff, cloneRepository, startClaude } = parts.preparation;
  const { bringUpContainer } = parts.containers;
  const { placeReceivedProject, refreshHook } = parts.kept;
  const { withExchange, copyMaterials } = parts.materials;
  const { placeValues } = parts.values;

  const startSession = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    // 使用するチームでないか、チームが分からなければ、何も作らずに断る
    mustBeEnabled(i);
    // ストレージが停止の段階なら、新しいセッションも再開も始めない。動いているものは止めない
    if (deps.startsStopped?.() === true) throw new SessionFailure("storage_low", "");
    // 前の世代の証明は入れ替えない。渡すなら、下で受け取り直す
    deps.forgetCloudTokens(i.session_id);
    await deps.holdMissionToken?.(i.session_id);
    await deps.holdConnectorProof?.(i.session_id);
    step("image");
    await stages.prepareImage(i);

    step("access");
    await prepareAccess(i);

    const chosen = await stages.chooseImage(i, step);

    step("container");
    if (i.carry === true) await freshenWork(i);
    const { running, keepsValues } = await bringUpContainer(i, chosen);

    step("repository");
    await placeReceivedProject(i.session_id);
    const cloned = await cloneRepository(i);
    const unread = i.consultation === undefined ? [] : await withExchange(i, async () => await copyMaterials(i));
    await restoreCarry(i, step);
    const dockerProblem = await stages.attachSidecar(i, cloned, step);

    await placeHandoff(i, step);
    await placeValues(i, running, keepsValues, step);
    // 会話は起動のときにだけ登録を読むので、先に受け取る。置けなくても、登録の無いまま始める
    if (deps.usesConnectors?.() === true) await deps.takeConnectorProof?.(i.session_id);

    step("claude");
    await stages.furnish(i, chosen, unread, dockerProblem);
    await mustBeGranted(i);
    await startClaude(i);
    // 起動の前に今の版を置けなかったコンテナでは、上の手順が hook を前の版に戻す
    await refreshHook(i.session_id);
    return await stages.startedReport(i, chosen, cloned, dockerProblem);
  };

  /** ストレージの上限で始められなかった失敗に、待てば空くかと、今の値・上限・減らし方を添える。ほかの失敗と、判定を読めないときは、そのまま返す */
  const withLimit = async (i: SessionInstruction, error: unknown): Promise<unknown> => {
    if (!(error instanceof SessionFailure)) return error;
    const code = startLimitCode.safeParse(error.code);
    if (!code.success) return error;
    try {
      const limit = (await deps.startLimit?.(code.data)) ?? null;
      return limit === null ? error : new SessionFailure(error.code, error.text, error.exitCode, limit);
    } catch {
      if (deps.signal?.aborted !== true) deps.onProblem("start_limit_unread", { session_id: i.session_id });
      return error;
    }
  };

  const start = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    try {
      return await startSession(i, step);
    } catch (error) {
      // 始められなかったセッションに、証明を残さず、頼み続けない
      await deps.holdConnectorProof?.(i.session_id);
      throw await withLimit(i, error);
    } finally {
      // 途中でコンテナを作り直していれば、置いたファイルも消えている。次のハートビートで置き直す
      parts.kept.forgetPlaced(i.session_id);
    }
  };

  return { start };
}
export type Start = ReturnType<typeof createStart>;
