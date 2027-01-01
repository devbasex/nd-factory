import { freemem } from "node:os";
import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { placeApprovalFile } from "../docker-operations/session-files.ts";
import { sessionRunner } from "../session-shell.ts";
import { CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, LABEL, SESSION_LABEL, type SessionManager, sessionNames } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { Standbys } from "./standby.ts";
import type { SecretPlacer } from "./secrets.ts";

// 動いているセッションの様子と、その中で打つ手順の入口

/** 動いているセッション */
export function createRunning(deps: ManagerDeps, { run, version, inspectContainer, isPaused }: SessionHost, { standbyAt }: Standbys, { maskOf }: SecretPlacer) {
  const { docker, machineId } = deps;

  const runnerOf: SessionManager["runnerOf"] = (sessionId, command) => sessionRunner(docker, [sessionNames(sessionId, machineId).container], command, async () => await maskOf(sessionId));

  const takesApprovalEvidence: SessionManager["takesApprovalEvidence"] = async (sessionId) => (await inspectContainer(sessionNames(sessionId, machineId).container, sessionId))?.mission === true;

  const placeApprovalEvidence: SessionManager["placeApprovalEvidence"] = async (sessionId, evidence) => await placeApprovalFile(deps, sessionId, evidence).then(({ code }) => code === 0, () => false);

  const state: SessionManager["state"] = async () => {
    const state = await version();
    const free = Math.max(0, Math.floor((deps.freeMemory ?? freemem)()));
    const format = `{{.Label "${LABEL}.session"}} {{.State}}`;
    const result = state === "docker_unavailable" ? null : await run(["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--format", format]).catch(() => null);
    if (result === null || result.code !== 0) return { state, free_memory_bytes: free };
    const sessions = result.stdout.split("\n").flatMap((line): NonNullable<HeartbeatContainers["sessions"]> => {
      const [session_id, status] = line.trim().split(" ");
      if (session_id === undefined || session_id === "") return [];
      if (status !== "running" && status !== "paused") return [{ session_id, state: "stopped" as const }];
      // 待機モードは、手順の出力で確かめたセッションだけを載せる（確かめる前は、サーバーが前の値を残す）
      const standby = standbyAt(session_id);
      return [{ session_id, state: status, ...(standby === undefined ? {} : { standby_at: standby }) }];
    });
    const remaining = Math.max(0, sessions.length - SESSION_CONTAINERS_MAX);
    return { state, sessions: sessions.slice(0, SESSION_CONTAINERS_MAX), ...(remaining === 0 ? {} : { sessions_remaining: remaining }), free_memory_bytes: free };
  };

  const missions = async (): Promise<string[]> => {
    const format = `{{.Label "${SESSION_LABEL}"}} {{.Label "${CONSULT_BRANCH_LABEL}"}}`;
    const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--filter", `label=${CONSULT_REPO_LABEL}`, "--filter", "status=running", "--format", format]).catch(() => null);
    return (result?.code === 0 ? result.stdout.split("\n") : []).flatMap((line) => {
      const [sessionId = "", branch = ""] = line.trim().split(" ");
      return sessionId !== "" && branch === `mission/${sessionId}` ? [sessionId] : [];
    });
  };

  return { missions, runnerOf, isPaused, takesApprovalEvidence, placeApprovalEvidence, state };
}
