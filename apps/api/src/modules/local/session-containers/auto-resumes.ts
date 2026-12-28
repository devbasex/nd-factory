import { type MachineRow, SESSION_PROBLEM_TEXT_MAX, type SessionContainerRow, type MachineStopMark } from "@nd-factory/contracts/rows/local";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readMachine } from "../../machines/rows.ts";
import type { LocalDeps } from "../deps.ts";
import { afterRestartStop } from "../session-restarts.ts";
import { type CarryAccess, discardCarry } from "../session-carries.ts";
import { type CheckContext, allowedRepository } from "./starts.ts";
import { type Patch, patched, readContainer, write } from "./rows.ts";
import { startAgain } from "./resumes.ts";

// 持ち主の操作を待たずにセッションを再開する

/**
 * nd ランタイムが頼んだ、満杯で Docker が止まる前に動いていたセッションの再開（#1762。storage-reserve.md の「止まる前のセッションの再開」）。containersHeartbeat で行を合わせた後に呼ぶ。
 * 人が再開を押したときと同じ照らしを、今渡している組のまま通す。断ったら停止中のまま理由を残す。人が止めたか、ほかの指示の出たセッションは再開しない。
 * settled は済んだもので、載せないもの（コンテナを使えない・PC を休ませている・書き込みが外れた）は nd ランタイムが頼み直す。started は始める指示を出したか
 */
export async function sessionsResume(deps: LocalDeps, ctx: CheckContext, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, sessionIds: readonly string[]): Promise<{ readonly settled: string[]; readonly started: boolean }> {
  const settled: string[] = [];
  let started = false;
  const machine = sessionIds.length === 0 ? null : await readMachine(ctx.db, userId, machineId);
  if (machine === null) return { settled, started };
  for (const sessionId of sessionIds) {
    const row = await readContainer(ctx.db, machineId, sessionId);
    // 止まったことをまだ行に合わせていない（指示の途中か、書き込みが外れた）。合わせた後の回で再開する
    if (row?.state === "running") continue;
    if (row?.state !== "stopped" || row.fell_at === undefined) {
      settled.push(sessionId);
      continue;
    }
    const { result, writes, afterCommit } = await startAgain(deps, row, ctx, machine, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
    // 休ませる指示と並んだら、断った理由を残さない。止めたセッションとして印に入り、戻すときに再開する
    if (!result.ok && (result.reason === "containers_unavailable" || result.reason === "machine_stopped")) continue;
    const items = result.ok ? writes : [patched(row, { problem: { code: "resume_refused", text: String(result.reason) } }, ctx.clock.iso(), ["fell_at"])];
    if (!(await writeAtomically(ctx.db, items)).ok) continue;
    if (result.ok) await afterCommit?.();
    settled.push(sessionId);
    started ||= result.ok;
  }
  return { settled, started };
}

/**
 * 休ませた PC を戻したとき（ハートビートの止めた印の写しが starting）、印の止めたセッションだけを再開する（pc-stop.md の「戻す」）。
 * 起こすのは、止まっていて指示の無い行だけで、休ませる前から止まっていたもの（印に無い）・休ませる間に人が削除したか再開したものは起こさない。
 * 照らしと書く差分は再起動の止めた後と同じで、断られたら停止中のまま理由（resume_refused）を残す。壊れたリポジトリのあるもの（broken）は起こさず、
 * 停止中のまま理由（repository_broken）を残す。指示を書いたら真
 */
export async function restedResumes(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">, mark: Pick<MachineStopMark, "sessions" | "broken">, nowMs: number, carries?: CarryAccess): Promise<boolean> {
  const now = new Date(nowMs).toISOString();
  const waiting = async (sessionId: string): Promise<SessionContainerRow | null> => {
    const row = await readContainer(db, machine.machine_id, sessionId);
    return row?.state === "stopped" && row.instruction === null && row.restart_at === undefined && row.moving_to === undefined ? row : null;
  };
  for (const { session_id, repositories } of mark.broken ?? []) {
    const row = await waiting(session_id);
    if (row !== null) await write(db, patched(row, { problem: { code: "repository_broken", text: repositories.join("\n").slice(0, SESSION_PROBLEM_TEXT_MAX) } }, now));
  }
  let instructed = false;
  for (const sessionId of mark.sessions) {
    const row = await waiting(sessionId);
    if (row === null) continue;
    const allowed = await allowedRepository(db, machine, row.project_id, row.repository);
    const patch = afterRestartStop(row, { state: "stopped" }, allowed, now) as Patch;
    const starts = patch.instruction === "start";
    const discarded = starts ? await discardCarry(carries, db, [row.machine_id], row.session_id) : null;
    const { ok } = await writeAtomically(db, [patched(row, patch, now), ...(discarded?.writes ?? [])]);
    if (ok) await discarded?.remove();
    instructed ||= starts;
  }
  return instructed;
}
