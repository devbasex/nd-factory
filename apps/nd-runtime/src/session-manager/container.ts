import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { RELAY_ROOT } from "../collect.ts";
import { PROJECT_DOCKERFILE_LABEL } from "../project-image.ts";
import { SECRETS_TMPFS } from "../session-secrets.ts";
import { ASK_SCREEN_ENV, authMounts, CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, hostDiskFile, type Inspected, isThemeTalk, missionBranchOf, RELAY_VOLUME, REPOSITORY_LABEL, SessionFailure, textOf, volume, WORK } from "../session-containers.ts";
import type { ManagerDeps, Names, SessionHost } from "./host.ts";
import type { ProjectChoice } from "./project-images.ts";
import type { Stops } from "./stop.ts";

// セッションのコンテナを作るか見つけて起こす

/** `/tmp` の中身を消し、消せずに残った数と量（KB）を出す */
const CLEAR_TMP = 'find /tmp -mindepth 1 -delete 2>/dev/null; echo "$(find /tmp -mindepth 1 2>/dev/null | wc -l) $(du -sk /tmp 2>/dev/null | cut -f1)"';

/** running は始める前から動いていたか、keepsValues はそのコンテナが前に渡した値を持つか */
type BroughtUp = { readonly running: boolean; readonly keepsValues: boolean };

/** セッションのコンテナ */
export function createContainers(deps: ManagerDeps, host: SessionHost, { halt }: Stops) {
  const { run, must, launch, labels, inspectContainer, ensureVolume } = host;

  /**
   * 今あるコンテナ。シークレットの置き場か、相談のラベルかログインが足りなければ消して null を返す。クラウドの CLI は作り直さず、動いているコンテナへ入れる。
   * 止まっているコンテナが今のものと違うプロジェクトの Dockerfile から作られていて、今のプロジェクトのイメージを用意できていれば、作り直す（project-images.md の「動いているセッション」）
   */
  const usableContainer = async (i: SessionInstruction, names: Names, chosen: ProjectChoice): Promise<Inspected | null> => {
    const found = await inspectContainer(names.container, i.session_id);
    if (found === null) return null;
    const lacksSecrets = (i.secrets === true || i.cloud_tokens === true) && !found.secrets;
    // 相談のラベルの無い前のコンテナでは差分を読めず、ログインの無い前のコンテナでは GitHub・Codex・Kiro を使えない
    const lacksConsult = i.consultation !== undefined && !(found.consult && found.github);
    // 印の無い前のミッションのコンテナでは、承認と質問がフロントに出ない
    const lacksAsks = missionBranchOf(i) !== null && !found.asks;
    const otherDockerfile = !found.running && chosen.problem === undefined && found.dockerfile !== chosen.dockerfile;
    if (!lacksSecrets && !lacksConsult && !lacksAsks && !otherDockerfile) return found;
    // 置き場・ラベル・マウントは作るときにしか決められない。作業も会話もボリュームにあるので、コンテナだけを作り直す
    await halt(i);
    if ((await inspectContainer(names.sidecar, i.session_id)) !== null) await must("container_failed", ["rm", "--force", names.sidecar]);
    await must("container_failed", ["rm", "--force", names.container]);
    return null;
  };

  const createContainer = async (i: SessionInstruction, names: Names, { image, dockerfile }: ProjectChoice): Promise<void> => {
    await ensureVolume(names.work, i.session_id);
    const made = await launch([
      "create",
      "--name",
      names.container,
      "--hostname",
      names.host,
      ...labels(i.session_id, "session"),
      ...(i.consultation === undefined ? [] : ["--label", `${CONSULT_REPO_LABEL}=${i.repository}`, "--label", `${CONSULT_BRANCH_LABEL}=${i.branch ?? ""}`]),
      "--label",
      `${REPOSITORY_LABEL}=${i.repository}`,
      "--label",
      `${PROJECT_DOCKERFILE_LABEL}=${dockerfile}`,
      "--init",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--env",
      `NDF_MACHINE=${names.host}`,
      "--env",
      `ND_RELAY_CONTAINER_NAME=${i.repository.slice(i.repository.indexOf("/") + 1)}`,
      "--env",
      `NDF_HOST_DISK_FILE=${hostDiskFile(i.session_id)}`,
      // テーマの相談では、会話のほかに写しを残さないよう渡さない。シークレットの置き場は、アカウントのものを受け取るミッションのセッションには付ける
      ...(isThemeTalk(i) ? [] : ["--env", ASK_SCREEN_ENV]),
      ...(i.consultation === undefined || i.secrets === true ? ["--tmpfs", SECRETS_TMPFS] : []),
      ...volume(names.work, WORK),
      ...authMounts(names.auth),
      ...volume(RELAY_VOLUME, `${RELAY_ROOT}/${i.session_id}`, `,volume-subpath=${i.session_id}`),
      image,
    ]);
    if (made.code !== 0) throw new SessionFailure("container_failed", textOf(made));
  };

  /**
   * 止まっていたコンテナの `/tmp` を、Claude Code とスーパーバイザーを起こす前に空にする（`docker start` では消えない）。
   * セッションの利用者で消す（コンテナは管理者の権限を持たない）。消せなかったものは件数と量を残して、止めずに始める
   */
  const clearTmp = async (sessionId: string, container: string): Promise<void> => {
    const result = await run(["exec", container, "sh", "-c", CLEAR_TMP]).catch(() => null);
    const [left = Number.NaN, kilobytes = Number.NaN] = (result?.code === 0 ? result.stdout.trim().split(/\s+/) : []).map(Number);
    if (!Number.isFinite(left) || !Number.isFinite(kilobytes)) deps.onProblem("session_tmp_not_cleared");
    else if (left > 0) deps.onTmpNotCleared?.(sessionId, left, kilobytes);
  };

  /** 使えるコンテナを作るか見つけて起こす */
  const bringUpContainer = async (i: SessionInstruction, names: Names, chosen: ProjectChoice): Promise<BroughtUp> => {
    const found = await usableContainer(i, names, chosen);
    if (found === null) await createContainer(i, names, chosen);
    const running = found?.running === true;
    if (!running) {
      // サイドカーは、前に起動したときのネットワークを持ったままなので、止めておく
      if ((await inspectContainer(names.sidecar, i.session_id))?.running === true) await must("container_failed", ["stop", names.sidecar]);
      await must("container_failed", ["start", names.container]);
      // 作ったばかりのコンテナの /tmp は空なので、止まっていたコンテナだけを片付ける
      if (found !== null) await clearTmp(i.session_id, names.container);
    }
    return { running, keepsValues: running && found.secrets };
  };

  return { bringUpContainer };
}
export type Containers = ReturnType<typeof createContainers>;
