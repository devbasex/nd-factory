import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { PROJECT_DOCKERFILE_NONE } from "../project-image.ts";
import { exitCodeOf, type Inspected, isThemeTalk, missionBranchOf } from "../session-containers.ts";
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
  const { run, mustOperate, inspectContainer } = host;

  /**
   * 今あるコンテナ。シークレットの置き場か、相談のラベルかログインが足りなければ消して null を返す。クラウドの CLI は作り直さず、動いているコンテナへ入れる。
   * 止まっているコンテナが今のものと違うプロジェクトの Dockerfile から作られていて、今のプロジェクトのイメージを用意できていれば、作り直す（project-images.md の「動いているセッション」）
   */
  const usableContainer = async (i: SessionInstruction, names: Names, chosen: ProjectChoice): Promise<Inspected | null> => {
    const found = await inspectContainer(names.container, i.session_id);
    if (found === null) return null;
    const lacksSecrets = (i.secrets === true || i.cloud_tokens === true || deps.usesConnectors?.() === true) && !found.secrets;
    // 相談のラベルの無い前のコンテナでは差分を読めず、ログインの無い前のコンテナでは GitHub・Codex・Kiro を使えない
    const lacksConsult = i.consultation !== undefined && !(found.consult && found.github);
    // 印の無い前のミッションのコンテナでは、承認と質問がフロントに出ない
    const lacksAsks = missionBranchOf(i) !== null && !found.asks;
    const otherDockerfile = !found.running && chosen.problem === undefined && found.dockerfile !== (chosen.project?.dockerfile ?? PROJECT_DOCKERFILE_NONE);
    if (!lacksSecrets && !lacksConsult && !lacksAsks && !otherDockerfile) return found;
    // 置き場・ラベル・マウントは作るときにしか決められない。作業も会話もボリュームにあるので、コンテナだけを作り直す
    await halt(i);
    if ((await inspectContainer(names.sidecar, i.session_id)) !== null) await mustOperate("container_failed", { name: "session_part_remove", session_id: i.session_id, part: "sidecar" });
    await mustOperate("container_failed", { name: "session_part_remove", session_id: i.session_id, part: "session" });
    return null;
  };

  const createContainer = async (i: SessionInstruction, { project }: ProjectChoice): Promise<void> => {
    const kind = missionBranchOf(i) !== null ? "mission" : isThemeTalk(i) ? "theme_talk" : "development";
    await mustOperate("container_failed", { name: "session_container_create", session_id: i.session_id, repository: i.repository, branch: i.branch, kind, secrets: i.secrets === true || deps.usesConnectors?.() === true, project_image: project });
  };

  /**
   * 止まっていたコンテナの `/tmp` を、Claude Code とスーパーバイザーを起こす前に空にする（`docker start` では消えない）。
   * セッションの利用者で消す（コンテナは管理者の権限を持たない）。消せなかったものは件数と量を残して、止めずに始める
   */
  const clearTmp = async (sessionId: string, container: string): Promise<void> => {
    const result = await run(["exec", container, "sh", "-c", CLEAR_TMP]).catch(() => null);
    const [left = Number.NaN, kilobytes = Number.NaN] = (result?.code === 0 ? result.stdout.trim().split(/\s+/) : []).map(Number);
    if (!Number.isFinite(left) || !Number.isFinite(kilobytes)) deps.onProblem("session_tmp_not_cleared", { session_id: sessionId, ...exitCodeOf(result) });
    else if (left > 0) deps.onTmpNotCleared?.(sessionId, left, kilobytes);
  };

  /** 使えるコンテナを作るか見つけて起こす */
  const bringUpContainer = async (i: SessionInstruction, names: Names, chosen: ProjectChoice): Promise<BroughtUp> => {
    const found = await usableContainer(i, names, chosen);
    if (found === null) await createContainer(i, chosen);
    const running = found?.running === true;
    if (!running) {
      // サイドカーは、前に起動したときのネットワークを持ったままなので、止めておく
      if ((await inspectContainer(names.sidecar, i.session_id))?.running === true) await mustOperate("container_failed", { name: "session_part_stop", session_id: i.session_id, part: "sidecar" });
      await mustOperate("container_failed", { name: "session_part_start", session_id: i.session_id, part: "session" });
      // 作ったばかりのコンテナの /tmp は空なので、止まっていたコンテナだけを片付ける
      if (found !== null) await clearTmp(i.session_id, names.container);
    }
    return { running, keepsValues: running && found.secrets };
  };

  return { bringUpContainer };
}
export type Containers = ReturnType<typeof createContainers>;
