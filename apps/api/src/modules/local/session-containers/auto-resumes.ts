import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, SESSION_PROBLEM_TEXT_MAX, type SessionContainerRow, type MachineStopMark } from "@nd-factory/contracts/rows/local";
import { type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { readMachine } from "../../machines/rows.ts";
import { readContainers } from "../consultations.ts";
import type { LocalDeps } from "../deps.ts";
import { afterRestartStop } from "../session-restarts.ts";
import { failedMoveWrites } from "../session-moves.ts";
import { type CarryAccess, discardCarry } from "../session-carries.ts";
import { type CheckContext, allowedRepository } from "./starts.ts";
import { isSpaceAwaited, type Patch, patched, readContainer, write } from "./rows.ts";
import { startAgain, startMove } from "./resumes.ts";

// 持ち主の操作を待たずにセッションを再開する

type Settled = "started" | "refused" | "later";

/** 再開の照らしの結果を書く。later は、コンテナを使えない・PC を休ませている・書き込みが外れたので、次の回に頼み直すもの。refusedWrites は、断られた理由を行に残す書き込み */
async function settle(ctx: CheckContext, { result, writes, afterCommit }: HandlerOutput, refusedWrites: (problem: NonNullable<SessionContainerRow["problem"]>) => readonly TransactItem[]): Promise<Settled> {
  // 休ませる指示と並んだら、断った理由を残さない。止めたセッションとして印に入り、戻すときに再開する
  if (!result.ok && (result.reason === "containers_unavailable" || result.reason === "machine_stopped")) return "later";
  if (!(await writeAtomically(ctx.db, result.ok ? writes : refusedWrites({ code: "resume_refused", text: String(result.reason) }))).ok) return "later";
  if (!result.ok) return "refused";
  await afterCommit?.();
  return "started";
}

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
    const out = await startAgain(deps, row, ctx, machine, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
    const settledAs = await settle(ctx, out, (problem) => [patched(row, { problem }, ctx.clock.iso(), ["fell_at"])]);
    if (settledAs === "later") continue;
    settled.push(sessionId);
    started ||= settledAs === "started";
  }
  return { settled, started };
}

/**
 * ストレージの空くのを待つ、AI か仕組みの頼んだ開始と再開を続ける。空いたと分かったハートビートで呼ぶ。人が押したものは始めない。
 * 照らしは再開を押したときと同じで、断ったら理由を残して待つのをやめる。指示を出したら真
 */
export async function freedResumes(deps: LocalDeps, ctx: CheckContext, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }): Promise<boolean> {
  const rows = (await readContainers(ctx.db, machineId)).filter(isSpaceAwaited);
  const machine = rows.length === 0 ? null : await readMachine(ctx.db, userId, machineId);
  if (machine === null) return false;
  let started = false;
  for (const row of rows) {
    const settledAs = row.state === "moved" ? await moveAgain(deps, ctx, row, machine) : await settle(ctx, await startAgain(deps, row, ctx, machine, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] }), (problem) => [patched(row, { problem }, ctx.clock.iso())]);
    started ||= settledAs === "started";
  }
  return started;
}

/** 別の PC で再開する頼みを、移す先のこの PC でもう一度始める。元の行がもう待っていなければ（人が再開した・取りやめた・消した）、移す先の行の待ちを消す */
async function moveAgain(deps: LocalDeps, ctx: CheckContext, row: SessionContainerRow, machine: MachineRow): Promise<Settled> {
  const source = row.moved_to === undefined ? null : await readContainer(ctx.db, row.moved_to, row.session_id);
  if (source?.state !== "stopped" || source.problem?.waiting?.resumes !== true) {
    await write(ctx.db, patched(row, { problem: null }, ctx.clock.iso()));
    return "refused";
  }
  return await settle(ctx, await startMove(deps, source, ctx, {}, machine, { start_automatic: true }), (problem) => failedMoveWrites(source, row, { step: null, problem }, ctx.clock.iso()));
}

/** 壊れたリポジトリを理由に残す形。文の長さの上限に収まる所までの名前を 1 行ずつ載せ、載せなかった分は、nd ランタイムが切った数（unsent）と合わせて残りの数にする */
function brokenProblem(repositories: readonly string[], unsent: number): NonNullable<SessionContainerRow["problem"]> {
  let text = "";
  let shown = 0;
  for (const name of repositories) {
    const next = shown === 0 ? name : `${text}\n${name}`;
    if (next.length > SESSION_PROBLEM_TEXT_MAX) break;
    text = next;
    shown += 1;
  }
  const remaining = repositories.length - shown + unsent;
  return { code: "repository_broken", text, ...(remaining > 0 ? { repositories_remaining: remaining } : {}) };
}

/** 写しのうち再開に使うものと、写しの外で届いた、セッションごとの壊れたリポジトリの残りの数 */
type RestedMark = Pick<MachineStopMark, "sessions" | "broken"> & { readonly broken_remaining?: HeartbeatRequest["broken_repositories_remaining"] };

/**
 * 休ませた PC を戻したとき（ハートビートの止めた印の写しが starting）、印の止めたセッションだけを再開する（pc-stop.md の「戻す」）。
 * 起こすのは、止まっていて指示の無い行だけで、休ませる前から止まっていたもの（印に無い）・休ませる間に人が削除したか再開したものは起こさない。
 * 照らしと書く差分は再起動の止めた後と同じで、断られたら停止中のまま理由（resume_refused）を残す。壊れたリポジトリのあるもの（broken）は起こさず、
 * 停止中のまま理由（repository_broken）を残す。指示を書いたら真
 */
export async function restedResumes(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">, mark: RestedMark, nowMs: number, carries?: CarryAccess): Promise<boolean> {
  const now = new Date(nowMs).toISOString();
  const waiting = async (sessionId: string): Promise<SessionContainerRow | null> => {
    const row = await readContainer(db, machine.machine_id, sessionId);
    return row?.state === "stopped" && row.instruction === null && row.restart_at === undefined && row.moving_to === undefined ? row : null;
  };
  const unsent = new Map((mark.broken_remaining ?? []).map((one) => [one.session_id, one.remaining]));
  for (const { session_id, repositories } of mark.broken ?? []) {
    const row = await waiting(session_id);
    if (row !== null) await write(db, patched(row, { problem: brokenProblem(repositories, unsent.get(session_id) ?? 0) }, now));
  }
  let instructed = false;
  for (const sessionId of mark.sessions) {
    const row = await waiting(sessionId);
    if (row === null) continue;
    const allowed = await allowedRepository(db, machine, row.project_id, row.repository);
    const patch = afterRestartStop(row, { state: "stopped" }, allowed, now) as Patch;
    const starts = patch.instruction === "start";
    const discarded = starts ? await discardCarry(carries, db, [row.machine_id], row.session_id) : null;
    const { ok } = await writeAtomically(db, [patched(row, starts ? { ...patch, start_automatic: true } : patch, now), ...(discarded?.writes ?? [])]);
    if (ok) await discarded?.remove();
    instructed ||= starts;
  }
  return instructed;
}
