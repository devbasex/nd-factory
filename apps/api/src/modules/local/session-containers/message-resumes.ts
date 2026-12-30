import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { stateOf } from "../../machines/limits.ts";
import { isResting } from "../../machines/machine-stops.ts";
import { readMachine } from "../../machines/rows.ts";
import { readContainers } from "../consultations.ts";
import type { LocalDeps } from "../deps.ts";
import { isClaudeEnded, isHumanMessage } from "../held-inputs.ts";
import { readInputs } from "../inputs.ts";
import { isRestarting } from "../session-restarts.ts";
import { startAgain } from "./resumes.ts";
import { patched, readContainer } from "./rows.ts";
import type { CheckContext } from "./starts.ts";

// 人が会話へ送った文での、止まっているセッションの再開（#3599。docs/nd-factory/detail/machine-messages.md の「止まっているセッションへの文」）。
// 人が書いたものではない文では再開しない。すぐ始められないときは行の印（resume_wanted_at）で覚え、止まった知らせかハートビートを受けたときに続ける

type Resume = Pick<HandlerOutput, "writes" | "afterCommit"> & { readonly kind: "started" | "refused" | "cleared" | "later" };

const LATER: Resume = { kind: "later", writes: [] };

// PC がつながっていないか、休止しているか、まだコンテナを使えない。使えるようになったら続ける
const WAITING_REASONS: ReadonlySet<unknown> = new Set(["containers_unavailable", "machine_stopped"]);

// 「再開」を押したときと同じ照らしを、今渡している組のまま通す。断られたら、停止中のまま理由を残す
async function resumeOf(deps: LocalDeps, ctx: CheckContext, machine: MachineRow, row: SessionContainerRow): Promise<Resume> {
  const { result, writes, afterCommit } = await startAgain(deps, row, ctx, machine, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
  if (result.ok) return { kind: "started", writes, afterCommit };
  if (WAITING_REASONS.has(result.reason)) return LATER;
  const marks = (["resume_wanted_at", "fell_at"] as const).filter((key) => row[key] !== undefined);
  return { kind: "refused", writes: [patched(row, { problem: { code: "resume_refused", text: String(result.reason) } }, ctx.clock.iso(), marks)] };
}

const isStopped = ({ state, instruction }: SessionContainerRow): boolean => (state === "stopped" || state === "failed") && instruction === null;

const isAway = (machine: MachineRow, nowMs: number): boolean => isResting(machine) || stateOf(machine, nowMs) !== "online";

/** 人の文を残すのと同じトランザクションで書く、再開の指示か、再開を求めた印。並んだ書き込みに外れたら、文ごと組み直す */
export async function messageResume(deps: LocalDeps, ctx: CheckContext, machine: MachineRow, sessionId: string, createdAt: string): Promise<Pick<HandlerOutput, "writes" | "afterCommit">> {
  const row = await readContainer(ctx.db, machine.machine_id, sessionId);
  if (row === null || row.moving_to !== undefined || row.moved_to !== undefined) return LATER;
  const nowMs = ctx.clock.epochMs();
  const isStopping = row.state === "stopping" && !isRestarting(row);
  const isRunningAway = row.state === "running" && isAway(machine, nowMs);
  const isEnded = row.state === "running" && !isRunningAway && row.instruction === null && isClaudeEnded(row, await readInputs(ctx.db, machine.machine_id, nowMs));
  if (!isStopping && !isRunningAway && !isEnded && !isStopped(row)) return LATER;
  const resume = isStopping || isRunningAway ? LATER : await resumeOf(deps, ctx, machine, row);
  // 印は文の作った時刻にする。今の時刻では行を読む間に進み、wantedResumes で当の文が当たらない。前の文が求めた時刻は、後の文で上書きしない。後の文だけを取り下げても、前の文で再開する
  const writes = resume.kind !== "later" ? resume.writes : row.resume_wanted_at === undefined ? [patched(row, { resume_wanted_at: createdAt }, ctx.clock.iso())] : [];
  return { writes: writes.map((write): TransactItem => ({ ...write, onConflict: "rebuild" })), afterCommit: resume.afterCommit };
}

/**
 * 再開を求めた印のあるセッションを再開する。止まった知らせ・Claude Code が終わった知らせ・ハートビートを行に書いた後に呼び、行ごとに自分で書く。
 * 求めた時刻から後の人の文がもう待っていなければ（取り下げた・期限が来た・渡った）、印だけを消す。isActual は、実際のコンテナの状態を行に合わせた後か。
 * 指示を出したら真
 */
export async function wantedResumes(deps: LocalDeps, ctx: CheckContext, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, isActual: boolean): Promise<boolean> {
  const rows = (await readContainers(ctx.db, machineId)).filter((row) => row.resume_wanted_at !== undefined && row.instruction === null);
  const machine = rows.length === 0 ? null : await readMachine(ctx.db, userId, machineId);
  if (machine === null) return false;
  const inputs = await readInputs(ctx.db, machineId, ctx.clock.epochMs());
  let started = false;
  for (const row of rows) {
    const isWaiting = inputs.some((input) => input.container_id === row.session_id && input.state === "pending" && isHumanMessage(input) && input.created_at >= (row.resume_wanted_at ?? ""));
    const isResumable = row.moving_to === undefined && (isStopped(row) || isClaudeEnded(row, inputs));
    // PC がつながった後、動いているかをまだ確かめていない
    if (isWaiting && !isResumable && row.state === "running" && !isActual) continue;
    const resume: Resume = isWaiting && isResumable ? await resumeOf(deps, ctx, machine, row) : { kind: "cleared", writes: [patched(row, {}, ctx.clock.iso(), ["resume_wanted_at"])] };
    // 外れたら、次のハートビートで見直す
    if (resume.kind === "later" || !(await writeAtomically(ctx.db, resume.writes)).ok) continue;
    await resume.afterCommit?.();
    started ||= resume.kind === "started";
  }
  return started;
}
