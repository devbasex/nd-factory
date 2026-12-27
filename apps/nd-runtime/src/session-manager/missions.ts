import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { SessionFailure, Superseded } from "../session-containers.ts";
import type { ManagerDeps } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { TokenPlacer } from "./tokens.ts";

// ミッションのセッションにだけ要るもの（docs/nd-factory/mission-freedom.md の「新しい形」）

/** オンボーディングのシナリオの定義と上限を置くファイル（session.sh の onboarding）。ミッションのセッションにだけ置き、中の利用者は読むだけ */
export const ONBOARDING_FILE = "/opt/nd-session/onboarding.json";
/** サイドカーを起こせず、Docker の無いまま始めた理由を置くファイル（session.sh の docker_problem）。ミッションのセッションにだけ置き、中の利用者は読むだけ */
export const DOCKER_PROBLEM_FILE = "/opt/nd-session/docker-problem.json";

/** ミッションのセッションに置くもの */
export function createMissionPlacer(deps: ManagerDeps, { placeFile, placeBundle }: ContainerFiles, { placeMissionToken }: TokenPlacer) {
  const { signal } = deps;

  /**
   * ミッションシナリオ（設定の手順書）のプラグインを root で置く。`wanted` が偽なら、前に置いたものを消す（mission-scenarios.md の「配り方」）。
   * 置けなければ記録に残し、ミッションシナリオの無いまま始める
   */
  const placeMissionScenarios = async (sessionId: string, wanted: boolean): Promise<void> => {
    const placed = await placeBundle(sessionId, wanted ? "mission_scenarios" : "no_mission_scenarios");
    if (signal?.aborted === true) throw new Superseded();
    if (!placed) deps.onProblem("mission_scenarios_not_placed");
  };

  /**
   * ミッションのセッションにだけ要るものを、会話の前に置く（mission-freedom.md の「新しい形」）。
   * NDF に承認の証拠との照合を求める印だけは、置けなければ始めない。無いまま始めると、中の AI が打った承認を NDF が受ける
   */
  const placeMission = async ({ session_id }: SessionInstruction, dockerProblem: string | undefined): Promise<void> => {
    if (!(await placeBundle(session_id, "approval_mode"))) {
      if (signal?.aborted === true) throw new Superseded();
      throw new SessionFailure("container_failed", "承認の証拠の置き場を用意できませんでした");
    }
    // 置けなければ記録に残し、案内からオンボーディングの決まりを外して始める
    if (!(await placeBundle(session_id, "onboarding")) && signal?.aborted !== true) deps.onProblem("onboarding_not_placed");
    await placeMissionScenarios(session_id, deps.usesMissionScenarios?.() === true);
    // 会話の案内が、Docker を使えない理由を読む。起こせれば前に置いたものを消す。置けなくても始める
    if (!(await placeFile(session_id, "docker_problem", dockerProblem === undefined ? "" : JSON.stringify({ text: dockerProblem }))) && signal?.aborted !== true) deps.onProblem("docker_problem_not_noted");
    // 証明は、始めたと知らせた後に届く。案内に載せる呼び方だけを、会話の前に置く
    if ((deps.missionApi?.() ?? null) !== null && !(await placeMissionToken(session_id, "")) && signal?.aborted !== true) deps.onProblem("mission_token_not_placed");
  };

  return { placeMission };
}
export type MissionPlacer = ReturnType<typeof createMissionPlacer>;
