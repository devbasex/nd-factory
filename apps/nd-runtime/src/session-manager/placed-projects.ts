import { exitCodeOf, LONG_MS, SCRIPT, type SessionManager, sessionNames } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { InstructionQueue } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";

// プロジェクトの設定の写し（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）

/** プロジェクトの設定の写し */
export function createPlacedProjects(deps: ManagerDeps, { run, isPaused, patrolFailed }: SessionHost, { follow }: InstructionQueue, { placeFile }: ContainerFiles) {
  const { machineId, signal } = deps;
  /** 最後に受け取った、セッションごとのプロジェクトの設定の写し（JSON） */
  const receivedProjects = new Map<string, string>();
  /** コンテナに置いた設定の写し（JSON）。置かないと決めて消したら空の文字列 */
  const placedProjects = new Map<string, string>();

  /** 写しを置く。`sync` なら、置いた後に session.sh の `project` で、増えたサブリポジトリの取得と計画へ加えることを済ませる。置けたら真 */
  const placeProject = async (sessionId: string, text: string, sync: boolean): Promise<boolean> => {
    placedProjects.set(sessionId, text);
    const placed = await placeFile(sessionId, "project", text);
    if (placed?.code !== 0) {
      // 待つ間に新しい写しを置き始めていれば、その結果に任せる
      if (placedProjects.get(sessionId) === text) placedProjects.delete(sessionId);
      await patrolFailed(sessionId, "session_project_not_placed", placed);
      return false;
    }
    if (!sync || text === "") return true;
    const synced = await run(["exec", sessionNames(sessionId, machineId).container, ...SCRIPT, "project"], LONG_MS).catch(() => null);
    if (synced?.code === 0 || signal?.aborted === true) return true;
    if (!(await isPaused(sessionId))) deps.onProblem("session_project_not_synced", { session_id: sessionId, ...exitCodeOf(synced) });
    // 途中で一時停止した。戻した後に、置くところから試し直す
    else if (placedProjects.get(sessionId) === text) placedProjects.delete(sessionId);
    return true;
  };

  /**
   * 覚えた設定の写しを、リポジトリを取得する前に置く。session.sh の `clone` と `start` が、これでサブリポジトリを取得し、計画へ加える。
   * まだ受け取っていなければ置かず、次に受け取ったときに置く。置けなくても始める
   */
  const placeReceivedProject = async (sessionId: string): Promise<void> => {
    const text = receivedProjects.get(sessionId);
    if (text === undefined) placedProjects.delete(sessionId);
    else await placeProject(sessionId, text, false);
  };

  const placeSessionProjects: SessionManager["placeSessionProjects"] = (projects, sessions) => {
    receivedProjects.clear();
    for (const { session_id, project } of projects) receivedProjects.set(session_id, JSON.stringify(project));
    for (const { session_id, state } of sessions) {
      if (state === "paused") continue;
      const text = receivedProjects.get(session_id) ?? "";
      if (state !== "running") placedProjects.delete(session_id);
      else if (placedProjects.get(session_id) !== text) {
        // 始める途中の手順（リポジトリの取得）と重ならないよう、セッションの指示の後に順に打つ
        placedProjects.set(session_id, text);
        follow(session_id, async () => void (await placeProject(session_id, text, true)));
      }
    }
  };

  return { placeReceivedProject, placeSessionProjects };
}
export type PlacedProjects = ReturnType<typeof createPlacedProjects>;
