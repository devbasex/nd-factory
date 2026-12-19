import type { ApprovalTriage, ApprovalTriageResult, TriageRefusal } from "@nd-factory/contracts/machine-endpoint";
import { answerCodec, approvalCodec, type ApprovalIssuer, type ApprovalRow, isHeld, materialPartCodec, openApprovalCodec, openApprovalKey, type OpenApprovalRow, organizerMayAnswer, RELAY_PART_FIRST, relayFits, TRIAGE_WINDOW_MS } from "@nd-factory/contracts/rows/decisions";
import { type MachineRow, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { triageAskText } from "@nd-factory/contracts/triage";
import type { Clock } from "@nd-factory/core/clock";
import { checkIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readInputs } from "../local/inputs.ts";
import { type AskAudit, askConversationWrites, conversationOf, isAskFor } from "../local/queue-asks.ts";
import { readSessions } from "../local/rows.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { conversationLanguageOfUser } from "../users/profile.ts";
import { validAnswer } from "./answer-rules.ts";
import { cleanRelay, materialParts, readMaterial } from "./material.ts";
import { loadApproval } from "./waiting.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）。
// ワーカーとレフェリーの依頼は、同じセッションにオーガナイザーの会話があれば「オーガナイザー待ち」で作り、画面に出さない。
// オーガナイザーはコンテナの中の `nd-approvals` で、自分で答える・人へ出す・取り下げるを返す。期限を過ぎたものは、読むたびの判定（isHeld）で人へ出る

type Triage = Pick<ApprovalRow, "issuer" | "triage" | "triage_until" | "triage_reason">;

/**
 * 依頼を作るときの、だれが捌くか。ワーカーとレフェリーの依頼は、コンテナが動いていて人が話す会話があればオーガナイザー待ち、無ければ人へ出す（no_organizer）。
 * オーガナイザーが出した依頼と、出した者を送らない前の nd ランタイムの依頼は、今のとおり人へ出す（欄を書かない）
 */
export async function triageOnCreate(db: Db, machineId: Id<"mch">, container: SessionContainerRow, issuer: ApprovalIssuer | undefined, nowMs: number): Promise<Triage> {
  if (issuer === undefined) return {};
  if (issuer === "organizer") return { issuer };
  const conversation = conversationOf(container, await readSessions(db, machineId), nowMs);
  if (conversation === null) return { issuer, triage: "human", triage_reason: "no_organizer" };
  return { issuer, triage: "organizer", triage_until: new Date(nowMs + TRIAGE_WINDOW_MS).toISOString() };
}

/** オーガナイザーの会話へ捌くよう頼むのに要るもの。clock は会話への文の ID と時刻、audit は頼んだことを残す操作の記録の行 */
export type TriageAsk = { readonly clock: Clock; readonly audit: AskAudit };

/**
 * オーガナイザー待ちの依頼のうち、まだ頼んでいないものを、そのセッションのオーガナイザーの会話へ頼む。文は依頼 1 つに 1 回だけで、同じ文の行があれば頼まない。
 * 頼める会話が無くなっていれば頼まない（期限で人へ出る）。書けなければ、次のハートビートでまた頼む
 */
export async function askOrganizers(db: Db, machineId: Id<"mch">, approvals: readonly ApprovalRow[], ask: TriageAsk, log: Logger): Promise<void> {
  const nowMs = ask.clock.epochMs();
  const held = approvals.filter((row) => row.origin !== undefined && row.state === "waiting" && isHeld(row, nowMs));
  if (held.length === 0) return;
  const [sessions, inputs] = await Promise.all([readSessions(db, machineId), readInputs(db, machineId, nowMs)]);
  for (const row of held) {
    const origin = row.origin;
    if (origin === undefined) continue;
    const container = await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: origin.container_id }), "local");
    const conversation = container === null ? null : conversationOf(container.row, sessions, nowMs);
    if (conversation === null) continue;
    const material = row.gate === "ask" ? await readMaterial(db, row.approval_id) : null;
    const text = triageAskText({
      issuer: row.issuer ?? "worker",
      gate: row.gate,
      title: row.title,
      repository: origin.repository,
      issue: row.issue ?? null,
      digest: row.material_digest,
      until: row.triage_until ?? "",
      answerable: organizerMayAnswer(row.gate, material),
      withdrawable: row.gate === "ask" || row.gate === "verify",
    });
    if (inputs.some((input) => isAskFor(input, origin.container_id, text))) continue;
    const written = await writeAtomically(db, askConversationWrites({ machineId, conversation, text, clock: ask.clock, audit: ask.audit }), log);
    if (!written.ok) log.warn("オーガナイザーへ依頼を捌くよう頼めない", { machine_id: machineId, approval_id: row.approval_id });
  }
}

const refused = (status: number, reason: TriageRefusal): ApprovalTriageResult => ({ result: "refused", status, reason });
const RECORDED: ApprovalTriageResult = { result: "recorded", question_id: null };

/** 返しが指す依頼。そのマシンのそのコンテナの、待っている印の行が指すものだけ（ほかのコンテナの依頼は無いものと同じ） */
async function triagedOf(db: Db, machineId: MachineRow["machine_id"], item: ApprovalTriage) {
  const open = await load(db, openApprovalCodec, openApprovalKey({ machine_id: machineId, container_id: item.container_id, digest: item.digest }), "decisions");
  const approval = open === null ? null : await loadApproval(db, open.row.project_id, open.row.approval_id);
  return open === null || approval === null || approval.row.origin?.machine_id !== machineId || approval.row.origin.container_id !== item.container_id ? null : { open, approval };
}

/** オーガナイザーが自分で答えた。人の答えと同じ答えの行・同じ送達の道で届く。答えた者はオーガナイザー（マシンの持ち主のセッション） */
function answerWrites(open: Loaded<OpenApprovalRow>, approval: Loaded<ApprovalRow>, item: Extract<ApprovalTriage, { action: "answer" }>, answerId: string, now: string): TransactItem[] {
  const { waiting_since: _waiting, delivery: _delivery, delivery_reason: _reason, delivery_text: _text, ...row } = approval.row;
  const next: ApprovalRow = { ...row, state: "answered", answer_id: answerId, delivery: "pending" };
  const owner = row.origin?.owner_id ?? "";
  return [
    checkIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" }),
    replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }),
    putIfAbsent({
      table: "decisions",
      item: rowToCreate(answerCodec, {
        version: 1,
        answer_id: answerId,
        project_id: row.project_id,
        parent_id: row.approval_id,
        word: item.word,
        ...(item.text === undefined ? {} : { reason: item.text }),
        ...(item.option === undefined ? {} : { option: item.option }),
        ...(item.step === undefined ? {} : { step: item.step }),
        material_digest: row.material_digest,
        answered_by: { kind: "organizer", user_id: owner },
        answered_at: now,
      }),
      onConflict: "rebuild",
    }),
  ];
}

/**
 * オーガナイザーの返し 1 件を当てる。依頼はオーガナイザー待ちで期限の前のものだけを受ける（期限を過ぎたか人へ出したものは triage_closed）。
 * 答えるのは organizerMayAnswer が許すものだけ（設計・リリースの承認・取り返しのつかない操作は human_only）。取り下げは `ndf ask` の質問と検証依頼だけで、
 * 受けたら NDF の質問の ID を返し、nd ランタイムが NDF で取り下げる（待ちが解けたら、ハートビートが依頼を取り消す）
 */
export async function applyTriage(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, item: ApprovalTriage, clock: Clock, log: Logger): Promise<ApprovalTriageResult> {
  const found = await triagedOf(db, machine.machine_id, item);
  if (found === null) return refused(404, "not_found");
  const { open, approval } = found;
  const { row } = approval;
  // 応答を失って送り直した返しは、もう当たっていれば受けたと返す
  if (item.action === "answer" && row.state === "answered" && row.answer_id === item.request_id) return RECORDED;
  if (item.action === "escalate" && row.state === "waiting" && row.triage === "human" && row.triage_reason === "escalated") return RECORDED;
  if (row.state !== "waiting") return refused(409, "state_mismatch");
  if (!isHeld(row, clock.epochMs())) return refused(409, "triage_closed");
  if (item.action === "withdraw") {
    if (row.gate !== "ask" && row.gate !== "verify") return refused(409, "cannot_withdraw");
    const material = await readMaterial(db, row.approval_id);
    const question = material.ask?.question_id ?? material.verify?.question_id ?? null;
    return question === null ? refused(409, "cannot_withdraw") : { result: "recorded", question_id: question };
  }
  if (item.action === "answer") {
    const material = await readMaterial(db, row.approval_id);
    if (!organizerMayAnswer(row.gate, material)) return refused(403, "human_only");
    const fields = { answer: item.word, ...(item.text === undefined ? {} : { reason: item.text }), ...(item.option === undefined ? {} : { option: item.option }), ...(item.step === undefined ? {} : { step: item.step }) };
    // 差し戻しは、人の答えと同じく理由が要る
    if (!validAnswer(row.gate, fields, material) || (item.word === "request_changes" && item.text === undefined)) return refused(400, "item_invalid");
    const written = await writeAtomically(db, answerWrites(open, approval, item, item.request_id, clock.iso()), log);
    return written.ok ? RECORDED : refused(409, "state_mismatch");
  }
  if (!relayFits(row.gate, item.relay)) return refused(400, "item_invalid");
  const language = await conversationLanguageOfUser(db, machine.user_id);
  if (language !== null && language !== item.relay.language) return refused(400, "language_mismatch");
  const { triage_until: _until, ...rest } = row;
  const next: ApprovalRow = { ...rest, triage: "human", triage_reason: "escalated", relay: true };
  const parts = materialParts(row.approval_id, cleanRelay(item.relay), RELAY_PART_FIRST).map((part) => putIfAbsent({ table: "decisions", item: rowToCreate(materialPartCodec, part), onConflict: "fail" }));
  const written = await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }), ...parts], log);
  return written.ok ? RECORDED : refused(409, "state_mismatch");
}
