import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { branchName, REPOSITORY_BRANCHES_MAX, type RepositoryFacts } from "@nd-factory/contracts/rows/local";
import { githubLogin } from "@nd-factory/contracts/values";
import { exitCodeOf, isThemeTalk, LONG_MS, missionBranchOf, SessionFailure, sessionNames } from "../session-containers.ts";
import { type ManagerDeps, type Names, script, type SessionHost } from "./host.ts";
import type { InstructionQueue, Step } from "./queue.ts";
import type { SessionImages } from "./images.ts";
import type { ProjectChoice, ProjectImages } from "./project-images.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { Hooks } from "./hooks.ts";
import type { PlacedLists } from "./placed-lists.ts";
import type { PlacedProjects } from "./placed-projects.ts";
import type { PlacedPlugins } from "./placed-plugins.ts";
import type { Sidecars } from "./sidecar.ts";
import type { SecretPlacer } from "./secrets.ts";
import type { TokenPlacer } from "./tokens.ts";
import type { Materials } from "./materials.ts";
import type { MissionPlacer } from "./missions.ts";
import type { Containers } from "./container.ts";
import { branchArgs, consultationArgs, type Preparation } from "./preparation.ts";

// セッションを始めるか再開する（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）

/** 前の版が相談のコンテナに root で置いた、MCP・コネクタ・claude.ai の道具を断つ Claude Code の管理の設定。今は置かず、残っていれば消す（#2416） */
export const OLD_MANAGED_SETTINGS_FILE = "/etc/claude-code/managed-settings.json";
/** 共通のイメージで始めた理由を置くファイル（session.sh の project_image）。コンテナの中の利用者は書き換えられない */
export const PROJECT_IMAGE_FILE = "/opt/nd-session/project-image.json";
/** session.sh の clone の出力から、フロントへ知らせる値を拾う。読めなければ undefined。形の正本に合わないブランチの名前は落とす */
function repositoryFactsOf(stdout: string): RepositoryFacts | undefined {
  const ndf = /^ndf: (yes|no)$/m.exec(stdout)?.[1];
  if (ndf === undefined) return undefined;
  const branches = [...stdout.matchAll(/^branch: (.+)$/gm)].map((m) => String(m[1])).filter((name) => branchName.safeParse(name).success);
  const login = githubLogin.safeParse(/^login: (.+)$/m.exec(stdout)?.[1]).data;
  return { ndf: ndf === "yes", branches: branches.slice(0, REPOSITORY_BRANCHES_MAX), ...(login === undefined ? {} : { github_login: login }) };
}

/** 始める手順が使う部品 */
export type StartParts = {
  readonly host: SessionHost;
  readonly queue: InstructionQueue;
  readonly images: SessionImages;
  readonly projectImages: ProjectImages;
  readonly files: ContainerFiles;
  readonly preparation: Preparation;
  readonly containers: Containers;
  readonly placedLists: PlacedLists;
  readonly placedProjects: PlacedProjects;
  readonly placedPlugins: PlacedPlugins;
  readonly materials: Materials;
  readonly sidecars: Sidecars;
  readonly secrets: SecretPlacer;
  readonly tokens: TokenPlacer;
  readonly missions: MissionPlacer;
  readonly hooks: Hooks;
};

/** 始める手順のうち、分岐の多い段階 */
function createStartStages(deps: ManagerDeps, parts: StartParts) {
  const { signal } = deps;
  const { placeFile, placeBundle } = parts.files;

  /** Docker とストレージを確かめ、移ってくるセッションなら受け取りを始めて、共通のイメージを用意する */
  const prepareImage = async (i: SessionInstruction): Promise<void> => {
    const usable = await parts.host.version();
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
    return await parts.projectImages.projectImageOf(i.repository);
  };

  /** Docker を使うリポジトリに、サイドカーを付ける。`cloned` は clone の出力。テーマの相談には付けない。Docker の無いまま始めるなら、その理由を返す */
  const attachSidecar = async (i: SessionInstruction, names: Names, cloned: string, step: Step): Promise<string | undefined> => {
    // ミッションのセッションは ndf-home のほかのリポジトリも clone して開発するので、ndf-home が Docker を使わなくても付ける
    if (missionBranchOf(i) === null && (isThemeTalk(i) || !cloned.includes("docker: yes"))) return undefined;
    step("sidecar");
    return await parts.sidecars.startSidecar(i, names);
  };

  /** 会話を起こす前に、コンテナの中のものを今の版にし、会話が読むものを置く。`unread` は読めなかった材料、`dockerProblem` は Docker の無いまま始める理由 */
  const furnish = async (i: SessionInstruction, names: Names, chosen: ProjectChoice, unread: readonly string[], dockerProblem: string | undefined): Promise<void> => {
    await parts.preparation.refreshContainer(i, names.container);
    if (i.consultation !== undefined) {
      await parts.materials.noteMaterials(i, names.container, unread);
      // 前の版が置いた管理の設定。Claude Code の起動の前に消す。消せなければ記録に残し、道具が断たれたまま始める
      const removed = await placeBundle(i.session_id, "no_managed_settings");
      if (removed?.code !== 0 && signal?.aborted !== true) deps.onProblem("managed_settings_not_removed", { session_id: i.session_id, ...exitCodeOf(removed) });
    }
    if (missionBranchOf(i) !== null) await parts.missions.placeMission(i, dockerProblem);
    // 会話の案内が、共通のイメージで始めた理由を読む。用意できれば前に置いたものを消す。置けなくても始める
    const noted = await placeFile(i.session_id, "project_image", chosen.problem === undefined ? "" : JSON.stringify(chosen.problem));
    if (noted?.code !== 0 && signal?.aborted !== true) deps.onProblem("project_image_not_noted", { session_id: i.session_id, ...exitCodeOf(noted) });
    // Claude Code の起動の引数は、置き場があるときだけ付く。取得できないものがあっても、待ちすぎずに始める
    await parts.placedPlugins.placeForStart(i.session_id);
  };

  /** 始まった知らせ */
  const startedReport = async (i: SessionInstruction, names: Names, chosen: ProjectChoice, cloned: string, dockerProblem: string | undefined): Promise<SessionReport> => {
    const facts = isThemeTalk(i) ? undefined : repositoryFactsOf(cloned);
    // シークレットの置き場を付けない相談には、後からも渡せない
    const live = (i.consultation === undefined || i.secrets === true) && (await parts.secrets.readsLiveSecrets(names.container));
    return { session_id: i.session_id, generation: i.generation, kind: "running", ...(facts === undefined ? {} : { repository: facts }), ...(live ? { live_secrets: true as const } : {}), ...(chosen.problem === undefined ? {} : { project_image: chosen.problem }), ...(dockerProblem === undefined ? {} : { docker_problem: dockerProblem }) };
  };

  return { prepareImage, chooseImage, attachSidecar, furnish, startedReport };
}

/** 始める手順 */
export function createStart(deps: ManagerDeps, parts: StartParts) {
  const { machineId } = deps;
  const stages = createStartStages(deps, parts);
  const { mustBeEnabled } = parts.queue;
  const { prepareAccess, freshenWork, restoreCarry, mustBeGranted, placeHandoff, execIn, startClaude } = parts.preparation;
  const { bringUpContainer } = parts.containers;
  const { placeReceivedProject } = parts.placedProjects;
  const { withExchange, copyMaterials } = parts.materials;
  const { placeValues } = parts.tokens;
  const { refreshHook } = parts.hooks;

  const startSession = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    // 使用するチームでないか、チームが分からなければ、何も作らずに断る
    mustBeEnabled(i);
    // ストレージが停止の段階なら、新しいセッションも再開も始めない。動いているものは止めない
    if (deps.startsStopped?.() === true) throw new SessionFailure("storage_low", "");
    // 前の世代の証明は入れ替えない。渡すなら、下で受け取り直す
    deps.forgetCloudTokens(i.session_id);
    await deps.holdMissionToken?.(i.session_id);
    await deps.holdConnectorProof?.(i.session_id);
    const names = sessionNames(i.session_id, machineId);
    step("image");
    await stages.prepareImage(i);

    step("access");
    await prepareAccess(i);

    const chosen = await stages.chooseImage(i, step);

    step("container");
    if (i.carry === true) await freshenWork(i, names);
    const { running, keepsValues } = await bringUpContainer(i, names, chosen);

    step("repository");
    await placeReceivedProject(i.session_id);
    const cloned = await script(await execIn(names, ["clone", i.repository, ...branchArgs(i)], LONG_MS), "clone_failed");
    const unread = i.consultation === undefined ? [] : await withExchange(i, async () => await copyMaterials(i));
    await restoreCarry(i, step);
    const dockerProblem = await stages.attachSidecar(i, names, cloned, step);

    await placeHandoff(i, names.container, step);
    await placeValues(i, running, keepsValues, step);
    // 会話は起動のときにだけ登録を読むので、先に受け取る。置けなくても、登録の無いまま始める
    if (deps.usesConnectors?.() === true) await deps.takeConnectorProof?.(i.session_id);

    step("claude");
    await stages.furnish(i, names, chosen, unread, dockerProblem);
    await mustBeGranted(i);
    await startClaude(i, names, consultationArgs(i));
    // 起動の前に今の版を置けなかったコンテナでは、上の手順が hook を前の版に戻す
    await refreshHook(i.session_id);
    return await stages.startedReport(i, names, chosen, cloned, dockerProblem);
  };

  const start = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    try {
      return await startSession(i, step);
    } catch (error) {
      // 始められなかったセッションに、証明を残さず、頼み続けない
      await deps.holdConnectorProof?.(i.session_id);
      throw error;
    } finally {
      // 途中でコンテナを作り直していれば、置いたファイルも消えている。次のハートビートで置き直す
      parts.placedLists.forget(i.session_id);
    }
  };

  return { start };
}
export type Start = ReturnType<typeof createStart>;
