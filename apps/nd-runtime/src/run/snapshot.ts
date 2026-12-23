import { join } from "node:path";
import { LOG_DIR, type RuntimeSnapshot, type SnapshotContainer, type SnapshotSession, writeRuntimeStatus } from "../status.ts";
import type { RunBase } from "./base.ts";
import type { Link } from "./link.ts";
import type { Readings } from "./readings.ts";

// 手元の状態の写し（`runtime-status.json`）

/** 状態の写しに載せるセッションの数の上限 */
const SNAPSHOT_SESSIONS_MAX = 200;

export function createSnapshot({ deps, dir, log, logger, now, status }: RunBase, link: Link, readings: Readings, startedAtIso: string): (stopped?: RuntimeSnapshot["stopped"]) => Promise<void> {
  const { reportedAll, pendingStatuses } = readings;
  const snapshotSessions = (): SnapshotSession[] => {
    const names = new Map((readings.containerScan?.containers ?? []).map((c) => [c.container_id, c.container_name ?? undefined]));
    const nameOf = (containerId: string): { container_name?: string } => {
      const name = names.get(containerId);
      return name === undefined || name === null ? {} : { container_name: name };
    };
    const hasStatus = (containerId: string, sessionId: string): boolean =>
      readings.sentStatuses.some((r) => r.container_id === containerId && r.session_id === sessionId) || pendingStatuses().some((s) => s.containerId === containerId && s.sessionId === sessionId);
    const sending = reportedAll().map((n): SnapshotSession => ({
      container_id: n.containerId,
      ...nameOf(n.containerId),
      session_id: n.sessionId,
      name: n.name,
      role: n.role,
      state: "sending",
      has_status: hasStatus(n.containerId, n.sessionId),
      transcript_path: n.transcriptPath,
    }));
    const quiet = (readings.containerScan?.quiet ?? []).map((n): SnapshotSession => ({
      container_id: n.containerId,
      ...nameOf(n.containerId),
      session_id: n.sessionId,
      name: n.name,
      role: n.role,
      state: "no_relay",
    }));
    const rejected = (readings.containerScan?.rejected ?? [])
      .filter((item) => item.scope === "session")
      .map((item): SnapshotSession => ({ container_id: item.containerId, ...nameOf(item.containerId), session_id: item.sessionId, state: "rejected", reason: item.reason }));
    return [...sending, ...quiet, ...rejected].slice(0, SNAPSHOT_SESSIONS_MAX);
  };

  /** 手元の状態の写し（`runtime-status.json`）。会話の中身・token・proof・サーバーの nonce を持たない */
  const snapshot = (stopped?: RuntimeSnapshot["stopped"]): RuntimeSnapshot => {
    const at = now();
    const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
    return {
      version: deps.version,
      pid: process.pid,
      started_at: startedAtIso,
      paused: status.paused,
      limited: link.limited !== null && link.limited.untilMs > at ? { kind: link.limited.kind, until: new Date(link.limited.untilMs).toISOString() } : null,
      last_request_at: iso(link.lastRequestAtMs),
      last_ok_at: iso(link.lastOkAtMs),
      signing_failed: link.signingFailed,
      sessions: snapshotSessions(),
      collector: readings.collectorState,
      containers: readings.lastPlaces.map((p): SnapshotContainer => ({
        container_id: p.container_id,
        ...(p.container_name === null || p.container_name === undefined ? {} : { container_name: p.container_name }),
        state: p.state,
        changed_at: new Date(readings.placeSeen.get(p.container_id)?.changedAt ?? now()).toISOString(),
      })),
      log_dir: join(dir, LOG_DIR),
      log_error: logger.failed(),
      ...(stopped === undefined ? {} : { stopped }),
    };
  };
  return async (stopped?: RuntimeSnapshot["stopped"]): Promise<void> => {
    try {
      await writeRuntimeStatus(dir, snapshot(stopped));
    } catch (error) {
      log("status_write_failed", { reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
    }
  };
}
