import { isSessionContainer, type LocalInputRow, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { stateOf } from "../../machines/limits.ts";
import { isResting } from "../../machines/machine-stops.ts";
import { readMachine } from "../../machines/rows.ts";
import { readContainers } from "../consultations.ts";
import type { LocalDeps } from "../deps.ts";
import { frontTalkOf } from "../front-asks.ts";
import { isClaudeEnded, isHumanAnswer, isHumanMessage, isResumeWanted } from "../held-inputs.ts";
import { type MessageResume, readInputs } from "../inputs.ts";
import { type AskAudit, askConversationWrites, talkOf } from "../queue-asks.ts";
import { readContainerSessions } from "../rows.ts";
import { isRestarting } from "../session-restarts.ts";
import { startAgain } from "./resumes.ts";
import { patched, readContainer, wantedMarks } from "./rows.ts";
import type { CheckContext } from "./starts.ts";

// 人が会話へ送った文と人の回答での、止まっているセッションの再開（#3599・#3834。docs/nd-factory/detail/machine-messages.md の「止まっているセッションへの文」）。
// 人が書いたものではない文と、AI が代わりに答えたものでは再開しない。すぐ始められないときは行の印（resume_wanted_at・resume_answered_at）で覚え、止まった知らせかハートビートを受けたときに続ける

type Resume = Pick<HandlerOutput, "writes" | "afterCommit"> & { readonly kind: "started" | "refused" | "cleared" | "later" };

const LATER: Resume = { kind: "later", writes: [] };

// PC がつながっていないか、休止しているか、まだコンテナを使えない。使えるようになったら続ける
const WAITING_REASONS: ReadonlySet<unknown> = new Set(["containers_unavailable", "machine_stopped"]);

/** 回答で再開した会話へ送る文。支度の間に渡った回答は、引継ぎ文書に書かれただけで作業が始まっていない */
const ANSWERED_TEXT =
  "止めていたセッションの質問か承認に利用者が回答したので、セッションを自動で再開した。引継ぎ文書と ndf ask の記録で、止める途中と止まっている間に受け取った回答を確かめ、答えた作業のうちまだ始めていないものを始める。回答をもう受け取っているので、同じことを利用者に聞き直さない。もう始めているか終えた作業は、繰り返さない。";

// 回答で再開した会話へ、答えた作業を始める文を残す書き込み。止まる前の会話の続きで開くので、その会話へ送る
async function answeredTextWrites(ctx: CheckContext, row: SessionContainerRow, audit: AskAudit | undefined): Promise<TransactItem[]> {
  const machineId = row.machine_id as Id<"mch">;
  const conversation = talkOf(row, await readContainerSessions(ctx.db, machineId, [row.session_id]), ctx.clock.epochMs());
  return conversation === null ? [] : askConversationWrites({ machineId, conversation, text: ANSWERED_TEXT, clock: ctx.clock, ...(audit === undefined ? {} : { audit }) });
}

// 「再開」を押したときと同じ照らしを、今渡している組のまま通す。断られたら、停止中のまま理由を残す。isAnswered は、人の回答での再開か
async function resumeOf(deps: LocalDeps, ctx: CheckContext, machine: MachineRow, row: SessionContainerRow, isAnswered: boolean, audit?: AskAudit): Promise<Resume> {
  const { result, writes, afterCommit } = await startAgain(deps, row, ctx, machine, { secret_ids: row.secret_ids ?? [], clouds: row.clouds ?? [] });
  if (result.ok) return { kind: "started", writes: isAnswered ? [...writes, ...(await answeredTextWrites(ctx, row, audit))] : writes, afterCommit };
  if (WAITING_REASONS.has(result.reason)) return LATER;
  const marks = [...wantedMarks(row), ...(row.fell_at === undefined ? [] : (["fell_at"] as const))];
  return { kind: "refused", writes: [patched(row, { problem: { code: "resume_refused", text: String(result.reason) } }, ctx.clock.iso(), marks)] };
}

const isStopped = ({ state, instruction }: SessionContainerRow): boolean => (state === "stopped" || state === "failed") && instruction === null;

const isAway = (machine: MachineRow, nowMs: number): boolean => isResting(machine) || stateOf(machine, nowMs) !== "online";

// 今の会話が、最後に始めるか再開した後に終わったと知らされているか。待っている文が無くても、Claude Code だけが終わったことが分かる
async function isTalkEnded(ctx: CheckContext, row: SessionContainerRow): Promise<boolean> {
  const talk = talkOf(row, await readContainerSessions(ctx.db, row.machine_id as Id<"mch">, [row.session_id]), ctx.clock.epochMs());
  return talk?.state?.kind === "ended" && talk.state.at > (row.resumed_at ?? row.created_at);
}

type AskedBy = "message" | "answer";
const MARKS = { message: "resume_wanted_at", answer: "resume_answered_at" } as const satisfies Record<AskedBy, keyof SessionContainerRow>;

// 人の文か回答を残すのと同じトランザクションで書く、再開の指示か、再開を求めた印。並んだ書き込みに外れたら、文か回答ごと組み直す
async function askedResume(deps: LocalDeps, ctx: CheckContext, machine: MachineRow, sessionId: string, at: string, by: AskedBy): Promise<Pick<HandlerOutput, "writes" | "afterCommit">> {
  const row = await readContainer(ctx.db, machine.machine_id, sessionId);
  if (row === null || row.moving_to !== undefined || row.moved_to !== undefined) return LATER;
  const nowMs = ctx.clock.epochMs();
  const isStopping = row.state === "stopping" && !isRestarting(row);
  const isRunningAway = row.state === "running" && isAway(machine, nowMs);
  const isEnded = row.state === "running" && !isRunningAway && row.instruction === null && (isClaudeEnded(row, await readInputs(ctx.db, machine.machine_id, nowMs)) || (by === "answer" && (await isTalkEnded(ctx, row))));
  if (!isStopping && !isRunningAway && !isEnded && !isStopped(row)) return LATER;
  const resume = isStopping || isRunningAway ? LATER : await resumeOf(deps, ctx, machine, row, by === "answer");
  // 印は文の作った時刻か回答した時刻にする。今の時刻では行を読む間に進み、wantedResumes で当の文が当たらない。前の文が求めた時刻は、後の文で上書きしない。後の文だけを取り下げても、前の文で再開する
  const mark = MARKS[by];
  const writes = resume.kind !== "later" ? resume.writes : row[mark] === undefined ? [patched(row, { [mark]: at }, ctx.clock.iso())] : [];
  return { writes: writes.map((write): TransactItem => ({ ...write, onConflict: "rebuild" })), afterCommit: resume.afterCommit };
}

/** 人の文と、開いている問いへの人の答えでの再開。待っている入力を照らすので、取り下げれば再開しない */
export const messageResume: MessageResume = (deps, ctx, machine, sessionId, createdAt) => askedResume(deps, ctx, machine, sessionId, createdAt, "message");

/** セッションの依頼（質問・承認・検証リクエスト）への、人の回答での再開 */
export type AnswerResume = (ctx: CheckContext, origin: { readonly machine_id: string; readonly container_id: string; readonly owner_id: string }, answeredAt: string) => Promise<Pick<HandlerOutput, "writes" | "afterCommit">>;

/** 回答を確定する操作（approvals.answer）に渡す、再開の口 */
export const createAnswerResume =
  (deps: LocalDeps): AnswerResume =>
  async (ctx, { machine_id, container_id, owner_id }, answeredAt) => {
    const machine = isSessionContainer(container_id) ? await readMachine(ctx.db, owner_id as Id<"usr">, machine_id as Id<"mch">) : null;
    return machine === null || machine.state === "deleted" ? LATER : await askedResume(deps, ctx, machine, container_id, answeredAt, "answer");
  };

/**
 * 再開を求めた印のあるセッションを再開する。止まった知らせ・Claude Code が終わった知らせ・ハートビートを行に書いた後に呼び、行ごとに自分で書く。
 * 人の文の印は、求めた時刻から後の人の文か答えがもう待っていなければ（取り下げた・期限が来た・渡った）、印だけを消す。回答の印は、渡った回答が待っている入力に残らないので照らさない。
 * isActual は、実際のコンテナの状態を行に合わせた後か。audit は、再開した会話へ送る文の操作の記録。指示を出したら真
 */
export async function wantedResumes(deps: LocalDeps, ctx: CheckContext, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, isActual: boolean, audit?: AskAudit): Promise<boolean> {
  const rows = (await readContainers(ctx.db, machineId)).filter((row) => isResumeWanted(row) && row.instruction === null);
  const machine = rows.length === 0 ? null : await readMachine(ctx.db, userId, machineId);
  if (machine === null) return false;
  const inputs = await readInputs(ctx.db, machineId, ctx.clock.epochMs());
  let started = false;
  for (const row of rows) {
    const { session_id, resume_wanted_at: wantedAt } = row;
    const isAnswered = row.resume_answered_at !== undefined;
    const isWaiting = isAnswered || (wantedAt !== undefined && inputs.some((input) => input.container_id === session_id && isAwaitingInput(input) && input.created_at >= wantedAt));
    const isResumable = row.moving_to === undefined && (isStopped(row) || isClaudeEnded(row, inputs));
    // PC がつながった後、動いているかをまだ確かめていない
    if (isWaiting && !isResumable && row.state === "running" && !isActual) continue;
    const resume: Resume = isWaiting && isResumable ? await resumeOf(deps, ctx, machine, row, isAnswered, audit) : { kind: "cleared", writes: [patched(row, {}, ctx.clock.iso(), wantedMarks(row))] };
    // 外れたら、次のハートビートで見直す
    if (resume.kind === "later" || !(await writeAtomically(ctx.db, resume.writes)).ok) continue;
    await resume.afterCommit?.();
    started ||= resume.kind === "started";
  }
  return started;
}

/**
 * 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）が頼む会話を、始め直す。コンテナが動いていて会話だけが終わっているセッションだけを、読み直してから始める。
 * 始められなければ偽を返し、行を変えない。人が押した「再開」ではないので、断られた理由をセッションに出さない
 */
export async function restartEndedTalk(deps: LocalDeps, ctx: CheckContext, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, sessionId: string): Promise<boolean> {
  const [row, machine] = await Promise.all([readContainer(ctx.db, machineId, sessionId), readMachine(ctx.db, userId, machineId)]);
  if (row === null || machine === null) return false;
  const nowMs = ctx.clock.epochMs();
  const [talks, inputs] = await Promise.all([readContainerSessions(ctx.db, machineId, [sessionId]), readInputs(ctx.db, machineId, nowMs)]);
  if (frontTalkOf(row, talks, inputs, nowMs).kind !== "ended") return false;
  const resume = await resumeOf(deps, ctx, machine, row, false);
  if (resume.kind !== "started" || !(await writeAtomically(ctx.db, resume.writes)).ok) return false;
  await resume.afterCommit?.();
  return true;
}

// 再開を待っている、人の文か、問いへの人の答えか
const isAwaitingInput = (input: LocalInputRow): boolean => input.state === "pending" && (isHumanMessage(input) || isHumanAnswer(input));
