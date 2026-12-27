import { freemem } from "node:os";
import { approvalEvidenceFile } from "@nd-factory/contracts/approval-evidence";
import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { maskedResult } from "../session-secrets.ts";
import { ndfInSession } from "../session-shell.ts";
import { LABEL, type SessionManager, sessionNames } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { Standbys } from "./standby.ts";
import type { SecretPlacer } from "./secrets.ts";

// 動いているセッションの様子と、その中で打つ手順の入口

/** 動いているセッション */
export function createRunning(deps: ManagerDeps, { run, version, inspectContainer }: SessionHost, { standbyAt }: Standbys, { maskOf }: SecretPlacer, { writeApprovalFile }: ContainerFiles) {
  const { docker, machineId } = deps;

  const runnerOf: SessionManager["runnerOf"] = (sessionId, command) => async (args, opts = {}) => {
    const { cwd, ...rest } = opts;
    const inside = command === "ndf" ? ndfInSession(args) : [command, ...args];
    const result = await docker(["exec", ...(cwd === undefined ? [] : ["--workdir", cwd]), sessionNames(sessionId, machineId).container, ...inside], rest);
    // `ndf` は渡したシークレットを読むので、理由として人へ見せる失敗の出力から値を伏せる。渡した値が分からなければ、出力を使わない
    return command === "ndf" && result.code !== 0 ? maskedResult(result, (await maskOf(sessionId)) ?? (() => "")) : result;
  };

  const takesApprovalEvidence: SessionManager["takesApprovalEvidence"] = async (sessionId) => (await inspectContainer(sessionNames(sessionId, machineId).container, sessionId))?.mission === true;

  const placeApprovalEvidence: SessionManager["placeApprovalEvidence"] = async (sessionId, evidence) => await writeApprovalFile(sessionNames(sessionId, machineId).container, approvalEvidenceFile(evidence), `${JSON.stringify(evidence)}\n`);

  const state: SessionManager["state"] = async () => {
    const state = await version();
    const free = Math.max(0, Math.floor((deps.freeMemory ?? freemem)()));
    const format = `{{.Label "${LABEL}.session"}} {{.State}}`;
    const result = state === "docker_unavailable" ? null : await run(["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--format", format]).catch(() => null);
    if (result === null || result.code !== 0) return { state, free_memory_bytes: free };
    const sessions = result.stdout.split("\n").flatMap((line): NonNullable<HeartbeatContainers["sessions"]> => {
      const [session_id, status] = line.trim().split(" ");
      if (session_id === undefined || session_id === "") return [];
      if (status !== "running") return [{ session_id, state: "stopped" as const }];
      // 待機モードは、手順の出力で確かめたセッションだけを載せる（確かめる前は、サーバーが前の値を残す）
      const standby = standbyAt(session_id);
      return [{ session_id, state: "running" as const, ...(standby === undefined ? {} : { standby_at: standby }) }];
    });
    return { state, sessions: sessions.slice(0, SESSION_CONTAINERS_MAX), free_memory_bytes: free };
  };

  return { runnerOf, takesApprovalEvidence, placeApprovalEvidence, state };
}
