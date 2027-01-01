import type { ApprovalTriage, ApprovalTriageResult, TriageRefusal } from "@nd-factory/contracts/machine-endpoint";
import { mockProblem, mockTargetOf, relayMissing } from "@nd-factory/contracts/relay-rules";
import { type ApprovalIssuer, type ApprovalRow, isForPersonOnly, isHeld, isTriaging, materialPartCodec, openApprovalCodec, openApprovalKey, type OpenApprovalRow, organizerMayAnswer, RELAY_PART_FIRST, relayFits, TRIAGE_WINDOW_MS, triageReasonOf } from "@nd-factory/contracts/rows/decisions";
import { type MachineRow, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type Triager, triageAskText, type TriageReport, triageReportText } from "@nd-factory/contracts/triage";
import type { Disconnection } from "@nd-factory/contracts/triage-window";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem, writeAtomically, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { redact } from "@nd-factory/core/redact";
import { isWaitingNotice, moveTo, readInputs } from "../local/inputs.ts";
import { escalateFailure } from "../local/containers.ts";
import { type AskAudit, askConversationWrites, conversationOf, isAskFor, triagerConversationOf, triagerOf } from "../local/queue-asks.ts";
import { type ListedSessionRow, readSessions } from "../local/rows.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { conversationLanguageOfUser } from "../users/profile.ts";
import { answeredWrites } from "./answer.ts";
import { validAnswer } from "./answer-rules.ts";
import { headlineColumn } from "./items.ts";
import { type ApprovalChange, replaceApprovals } from "./marks.ts";
import { cleanRelay, materialParts, readMaterial } from "./material.ts";
import { HOLD, holdOf } from "./answerable.ts";
import { disconnectionsOfRow, isOpenToAnswer, loadApproval, type Open } from "./waiting.ts";

// 依頼を先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」「バトラーに替える」、#1385・#1445）。
// ワーカーとレフェリーの依頼は、同じセッションにバトラーの会話があればバトラー待ち（期限 10 分）、無くオーガナイザーの会話があれば
// オーガナイザー待ち（期限 20 分）で作り、フロントに出さない。どちらも無いか、はじめから人へ出す依頼（isForPersonOnly）なら、すぐ人へ出す。捌く者はコンテナの中の `nd-approvals` で、
// 自分で答える・人へ出す・取り下げるを返す。期限を過ぎたものは、読むたびの判定（isHeld）で人へ出る。PC の接続が切れている間は期限を進めない（#3606）。
// バトラーが捌いた結果と期限切れは、オーガナイザーの会話があれば、1 つの文で知らせる

type Triage = Pick<ApprovalRow, "issuer" | "triage" | "triage_until" | "triage_reason">;

/**
 * 依頼を作るときと、送り直した前の答えを渡せずに待ちへ戻すときの、だれが捌くか。ワーカーとレフェリーの依頼は、バトラーがいればバトラー待ち、いなくてオーガナイザーがいればオーガナイザー待ち、
 * どちらもいなければ人へ出す（no_organizer）。人だけが答える依頼（humanOnly が真。isForPersonOnly の依頼と、リポジトリの登録を待たせている承認）は、だれがいても人へ出す。オーガナイザーかバトラーが出した依頼と、出した者を送らない前の nd ランタイムの依頼は、今のとおり人へ出す（欄を書かない）
 */
export async function triageOnCreate(db: Db, machineId: Id<"mch">, container: SessionContainerRow, issuer: ApprovalIssuer | undefined, humanOnly: boolean, nowMs: number): Promise<Triage> {
  if (issuer === undefined) return {};
  if (issuer === "organizer" || issuer === "butler") return { issuer };
  if (humanOnly) return { issuer, triage: "human" };
  const triager = triagerOf(container, await readSessions(db, machineId), nowMs);
  if (triager === null) return { issuer, triage: "human", triage_reason: "no_organizer" };
  return { issuer, triage: triager, triage_until: new Date(nowMs + TRIAGE_WINDOW_MS[triager]).toISOString() };
}

/** 捌く者の会話へ頼むのに要るもの。clock は会話への文の ID と時刻、audit は頼んだことを残す操作の記録の行 */
export type TriageAsk = { readonly clock: Clock; readonly audit: AskAudit };

/** セッションのコンテナの行。無ければ null */
export const containerOf = async (db: Db, machineId: Id<"mch">, containerId: string) =>
  (await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: containerId }), "local"))?.row ?? null;

/**
 * オーガナイザーの会話へ、バトラーが捌いた結果を 1 つの文で知らせる書き込み。オーガナイザーがいないか、知らせるものが無ければ空。
 * 同じコンテナに、まだ渡っていない前の知らせがあれば、取り下げて新しい文にまとめる（#3601）。その間に前の知らせを渡し始めていたら、書かずに失敗する
 */
async function reportWrites(db: Db, machineId: Id<"mch">, container: SessionContainerRow | null, sessions: readonly ListedSessionRow[], reports: readonly TriageReport[], ask: TriageAsk): Promise<TransactItem[]> {
  const nowMs = ask.clock.epochMs();
  const organizer = container === null ? null : conversationOf(container, sessions, nowMs);
  if (organizer === null) return [];
  const waiting = (await readInputs(db, machineId, nowMs)).filter((row) => row.container_id === organizer.container_id && isWaitingNotice(row));
  const text = triageReportText(reports, waiting.map((row) => row.answers[0] ?? ""));
  if (text === null) return [];
  return [...waiting.map((row) => moveTo(row, { state: "withdrawn", failure: undefined }, "rebuild")), ...askConversationWrites({ machineId, conversation: organizer, text, clock: ask.clock, audit: ask.audit })];
}

/** 知らせを書く回数の上限。前の知らせを渡し始めるのと重なったら、読み直して書く */
const REPORT_ATTEMPTS = 3;

/** 捌いた結果の知らせを書く。書けたか、知らせる相手がいなければ true */
async function writeReport(db: Db, machineId: Id<"mch">, containerId: string, sessions: readonly ListedSessionRow[], reports: readonly TriageReport[], ask: TriageAsk, log: Logger): Promise<boolean> {
  const container = await containerOf(db, machineId, containerId);
  for (let attempt = 0; attempt < REPORT_ATTEMPTS; attempt += 1) {
    const writes = await reportWrites(db, machineId, container, sessions, reports, ask);
    if (writes.length === 0 || (await writeAtomically(db, writes, log)).ok) return true;
  }
  return false;
}

/** 1 台のマシンの依頼を捌く間に、その PC の接続が切れていた間。捌く者を待つ依頼が無ければ、マシンの行を読まずに空を返す */
async function disconnectionsOfMachine(db: Db, approvals: readonly ApprovalRow[], nowMs: number): Promise<readonly Disconnection[]> {
  const row = approvals.find((r) => r.origin !== undefined && isTriaging(r));
  return row === undefined ? [] : disconnectionsOfRow(db, row, nowMs);
}

/** 捌く者へ頼む文。同じ依頼の行からは、いつも同じ文になる */
async function askTextOf(db: Db, row: ApprovalRow, { repository }: NonNullable<ApprovalRow["origin"]>, triager: Triager): Promise<string> {
  const material = row.gate === "ask" ? await readMaterial(db, row.approval_id) : null;
  return triageAskText({
    issuer: row.issuer ?? "worker",
    gate: row.gate,
    title: row.title,
    repository,
    issue: row.issue ?? null,
    digest: row.material_digest,
    triager,
    until: row.triage_until ?? "",
    answerable: organizerMayAnswer(row.gate, material),
    withdrawable: row.gate === "ask" || row.gate === "verify",
    repeated: row.repeated === true,
  });
}

/**
 * 捌く者がいなくなった依頼の、次の宛て先。今の捌く者がまだいれば null。バトラーがいなければオーガナイザーへ（期限は今から 20 分）、オーガナイザーもいなければ人へ出す。
 * オーガナイザーからバトラーへは戻さない。2 つの会話の間を行き来して、人へ届くのが遅れるのを防ぐ
 */
function nextTriageOf({ triage }: ApprovalRow, container: SessionContainerRow, sessions: readonly ListedSessionRow[], nowMs: number): Triage | null {
  if (triage === "butler" && triagerOf(container, sessions, nowMs) === "butler") return null;
  if (triagerConversationOf(container, sessions, nowMs, "organizer") === null) return { triage: "human", triage_reason: "no_organizer" };
  return triage === "organizer" ? null : { triage: "organizer", triage_until: new Date(nowMs + TRIAGE_WINDOW_MS.organizer).toISOString() };
}

/**
 * 期限の中で捌く者を待つ依頼のうち、その捌く者がいなくなったものの宛て先を替える（#3869。decisions.md の「捌く者がいなくなったとき」）。替えた依頼は読み直して返し、ほかはそのまま返す。
 * まだ渡っていないバトラーへの文は取り下げる。動いていないセッションの依頼は、再開を待つので替えない。
 * 答えや取り次ぎが先に入っていれば替えず、書けなければ次のハートビートでまた試す
 */
export async function retargetTriages(db: Db, machineId: Id<"mch">, kept: readonly Open[], nowMs: number, log: Logger): Promise<readonly Open[]> {
  const rows = kept.flatMap(({ approval }) => (approval === null ? [] : [approval.row]));
  const disconnections = await disconnectionsOfMachine(db, rows, nowMs);
  const isWaiting = (row: ApprovalRow): boolean => row.state === "waiting" && row.unconfirmed === undefined && isHeld(row, nowMs, disconnections);
  if (!rows.some(isWaiting)) return kept;
  const [sessions, inputs] = await Promise.all([readSessions(db, machineId), readInputs(db, machineId, nowMs)]);
  const retarget = async (found: Open): Promise<Open> => {
    const origin = found.approval?.row.origin;
    if (found.approval === null || origin === undefined || !isWaiting(found.approval.row)) return found;
    const { project_id, approval_id, triage } = found.approval.row;
    const container = await containerOf(db, machineId, origin.container_id);
    if (container?.state !== "running") return found;
    const next = nextTriageOf(found.approval.row, container, sessions, nowMs);
    const fresh = next === null ? null : await loadApproval(db, project_id, approval_id);
    if (next === null || fresh === null || fresh.row.triage !== triage || !isWaiting(fresh.row)) return found;
    const asked = await askTextOf(db, fresh.row, origin, triage === "butler" ? "butler" : "organizer");
    const unsent = inputs.filter((input) => input.state === "pending" && isAskFor(input, origin.container_id, asked));
    const { triage_until: _until, ...rest } = fresh.row;
    const writes = [...(await replaceApprovals(db, [{ read: fresh, next: { ...rest, ...next } }], nowMs)), ...unsent.map((input) => moveTo(input, { state: "withdrawn", failure: undefined }, "rebuild"))];
    if (!(await writeAtomically(db, writes, log)).ok) {
      log.warn("捌く者のいない依頼の宛て先を替えられない", { machine_id: machineId, approval_id });
      return found;
    }
    return { ...found, approval: await loadApproval(db, project_id, approval_id) };
  };
  const retargeted: Open[] = [];
  for (const found of kept) retargeted.push(await retarget(found));
  return retargeted;
}

/**
 * 捌く者を待つ依頼のうち、まだ頼んでいないものを、そのセッションの捌く者（バトラーかオーガナイザー）の会話へ頼む。文は依頼 1 つに 1 回だけで、同じ文の行があれば頼まない。
 * 頼める会話が無くなっていれば頼まない（期限で人へ出る）。書けなければ、次のハートビートでまた頼む
 */
export async function askTriagers(db: Db, machineId: Id<"mch">, approvals: readonly ApprovalRow[], ask: TriageAsk, log: Logger): Promise<void> {
  const nowMs = ask.clock.epochMs();
  const disconnections = await disconnectionsOfMachine(db, approvals, nowMs);
  const held = approvals.filter((row) => row.origin !== undefined && row.state === "waiting" && isHeld(row, nowMs, disconnections));
  if (held.length === 0) return;
  const [sessions, inputs] = await Promise.all([readSessions(db, machineId), readInputs(db, machineId, nowMs)]);
  for (const row of held) {
    const origin = row.origin;
    const triager = row.triage;
    if (origin === undefined || (triager !== "butler" && triager !== "organizer")) continue;
    const container = await containerOf(db, machineId, origin.container_id);
    const conversation = container === null ? null : triagerConversationOf(container, sessions, nowMs, triager);
    if (conversation === null) continue;
    const text = await askTextOf(db, row, origin, triager);
    if (inputs.some((input) => isAskFor(input, origin.container_id, text))) continue;
    const written = await writeAtomically(db, askConversationWrites({ machineId, conversation, text, clock: ask.clock, audit: ask.audit }), log);
    if (!written.ok) log.warn("依頼を捌くよう頼めない", { machine_id: machineId, approval_id: row.approval_id, triager });
  }
}

/**
 * バトラー待ちのまま期限を過ぎた依頼を、人へ出した行（timed_out）に書き換え、オーガナイザーの会話があれば、コンテナごとに 1 つの文で知らせる。
 * PC の接続が長く切れていて捌けなかった依頼（disconnected。#3606）は、切断の記録が消えた後も理由が分かるよう、オーガナイザー待ちのものも書き換える（知らせるのはバトラー待ちだけ）。
 * 書き換えた行は次から拾わないので、知らせは 1 回だけになる。人への見え方は書き換えの前から変わらない（読むたびの判定で同じ理由になる）。
 * 書けなければ、次のハートビートでまた試す
 */
export async function reportTimedOut(db: Db, machineId: Id<"mch">, approvals: readonly ApprovalRow[], ask: TriageAsk, log: Logger): Promise<void> {
  const nowMs = ask.clock.epochMs();
  const disconnections = await disconnectionsOfMachine(db, approvals, nowMs);
  // 捌く者を待ったまま人へ出た理由。書き換えないものは null
  const expiredBy = (row: ApprovalRow): "timed_out" | "disconnected" | null => {
    if (row.state !== "waiting" || !isTriaging(row)) return null;
    const reason = triageReasonOf(row, nowMs, disconnections);
    return reason === "disconnected" || (reason === "timed_out" && row.triage === "butler") ? reason : null;
  };
  const expired = approvals.filter((row) => row.origin !== undefined && expiredBy(row) !== null);
  if (expired.length === 0) return;
  const sessions = await readSessions(db, machineId);
  for (const containerId of new Set(expired.map((row) => row.origin?.container_id ?? ""))) {
    const changes: ApprovalChange[] = [];
    const reports: TriageReport[] = [];
    for (const row of expired.filter((r) => r.origin?.container_id === containerId)) {
      // 同じハートビートで答えられるようになった知らせが先に書いていることがあるので、読み直してから書き換える
      const fresh = await loadApproval(db, row.project_id, row.approval_id);
      const reason = fresh === null ? null : expiredBy(fresh.row);
      if (fresh === null || reason === null) continue;
      const { triage_until: _until, ...rest } = fresh.row;
      changes.push({ read: fresh, next: { ...rest, triage: "human", triage_reason: reason } });
      if (fresh.row.triage === "butler") reports.push({ outcome: reason, title: row.title, repository: row.origin?.repository ?? "", issue: row.issue ?? null, reason: null });
    }
    if (changes.length === 0) continue;
    const writes = await replaceApprovals(db, changes, nowMs);
    const written = await writeAtomically(db, [...writes, ...(reports.length === 0 ? [] : await reportWrites(db, machineId, await containerOf(db, machineId, containerId), sessions, reports, ask))], log);
    if (!written.ok) log.warn("期限を過ぎた依頼を人へ出せない", { machine_id: machineId, count: changes.length });
  }
}

export const refused = (status: number, reason: TriageRefusal): ApprovalTriageResult => ({ result: "refused", status, reason });
const RECORDED: ApprovalTriageResult = { result: "recorded", question_id: null };

/** 返しが指す依頼。そのマシンのそのコンテナの、待っている印の行が指すものだけ（ほかのコンテナの依頼は無いものと同じ） */
async function triagedOf(db: Db, machineId: MachineRow["machine_id"], item: ApprovalTriage) {
  const open = await load(db, openApprovalCodec, openApprovalKey({ machine_id: machineId, container_id: item.container_id, digest: item.digest }), "decisions");
  const approval = open === null ? null : await loadApproval(db, open.row.project_id, open.row.approval_id);
  return open === null || approval === null || approval.row.origin?.machine_id !== machineId || approval.row.origin.container_id !== item.container_id ? null : { open, approval };
}

/** 捌く者が自分で答えた。人の答えと同じ答えの行・同じ送達の道で届く。答えた者はバトラーかオーガナイザー（マシンの持ち主のセッション） */
function answerWrites(db: Db, open: Loaded<OpenApprovalRow>, approval: Loaded<ApprovalRow>, item: Extract<ApprovalTriage, { action: "answer" }>, by: Triager, now: string): Promise<TransactItem[]> {
  return answeredWrites(db, open, approval, {
    answer_id: item.request_id,
    word: item.word,
    ...(item.text === undefined ? {} : { reason: item.text }),
    ...(item.option === undefined ? {} : { option: item.option }),
    ...(item.step === undefined ? {} : { step: item.step }),
    answered_by: { kind: by, user_id: approval.row.origin?.owner_id ?? "" },
    answered_at: now,
  });
}

/** 返しを当てたか待たせたことを残す操作の記録の 1 行。by は返した者（待たせた返しでは決まらないので無い）、reasons は待たせた理由のコード、targetIds は捌いた依頼か失敗のセッション、index は要求の中の要素の番号 */
type TriageAudit = (input: { readonly by?: Triager; readonly targetIds: Readonly<Record<string, string>>; readonly index: number; readonly reasons?: readonly string[] }) => TransactItem;

/** 返しを当てるのに要るもの。audit は返しごとの操作の記録、ask はオーガナイザーへ知らせる文の時計と記録 */
export type TriageContext = { readonly clock: Clock; readonly log: Logger; readonly audit: TriageAudit; readonly ask: TriageAsk };

/** 当てた返し 1 件の結果と、オーガナイザーへ知らせる 1 行（バトラーが捌いたときだけ） */
type Applied = { readonly result: ApprovalTriageResult; readonly report: TriageReport | null };

const plain = (result: ApprovalTriageResult): Applied => ({ result, report: null });

/** 知らせる理由の要約。伏せ字を通す */
const reasonOf = (item: ApprovalTriage): string | null => {
  const text = item.action === "answer" ? (item.text ?? item.option ?? item.word) : item.action === "escalate" ? item.relay.title : item.reason;
  return redact(text) as string;
};

type TriageOf<A extends ApprovalTriage["action"]> = Extract<ApprovalTriage, { action: A }>;

/** 待っている依頼に返しを当てるのに要るもの。recorded は返した者の操作の記録の行、applied は結果に知らせる 1 行を添える */
type Held = {
  readonly db: Db;
  readonly log: Logger;
  readonly found: { readonly open: Loaded<OpenApprovalRow>; readonly approval: Loaded<ApprovalRow> };
  readonly by: Triager;
  readonly recorded: TransactItem;
  readonly applied: (result: ApprovalTriageResult, outcome: TriageReport["outcome"]) => Applied;
};

/** キューの失敗を人へ回す返し。依頼を持たないので、セッションの行に残す（escalateFailure） */
async function applyEscalateFailure(db: Db, machine: Pick<MachineRow, "machine_id">, item: TriageOf<"escalate-failure">, index: number, { clock, audit }: TriageContext): Promise<Applied> {
  const escalated = await escalateFailure(db, machine.machine_id as Id<"mch">, item, clock.epochMs(), (by) => audit({ by, targetIds: { session_id: item.container_id }, index }));
  if (escalated === null) return plain(refused(404, "not_found"));
  if (!escalated.written) return plain(refused(409, "state_mismatch"));
  const { by, title, repository } = escalated;
  return { result: RECORDED, report: by === "butler" ? { outcome: "escalated", title, repository, issue: null, reason: reasonOf(item) } : null };
}

/** 応答を失って送り直した返しで、もう当たっているもの */
const alreadyApplied = (item: ApprovalTriage, row: ApprovalRow): boolean =>
  (item.action === "answer" && row.state === "answered" && row.answer_id === item.request_id) ||
  (item.action === "escalate" && row.state === "waiting" && row.triage === "human" && row.triage_reason === "escalated");

/** 取り下げ。`ndf ask` の質問と検証依頼だけで、受けたら NDF の質問の ID を返す */
async function applyWithdraw({ db, log, found, recorded, applied }: Held): Promise<Applied> {
  const { row } = found.approval;
  if (row.gate !== "ask" && row.gate !== "verify") return plain(refused(409, "cannot_withdraw"));
  const material = await readMaterial(db, row.approval_id);
  const question = material.ask?.question_id ?? material.verify?.question_id ?? null;
  if (question === null) return plain(refused(409, "cannot_withdraw"));
  // 依頼の行は書かない（NDF で取り下げると待ちが解ける）。だれが取り下げたかだけを記録に残す
  await writeOne(db, recorded, log);
  return applied({ result: "recorded", question_id: question }, "withdrawn");
}

/** 捌く者が自分で答える。答えるのは organizerMayAnswer が許すものだけ */
async function applyAnswer({ db, log, found, by, recorded, applied }: Held, item: TriageOf<"answer">, clock: Clock): Promise<Applied> {
  const { open, approval } = found;
  const { row } = approval;
  if (!isOpenToAnswer(row)) return plain(refused(409, "state_mismatch"));
  const material = await readMaterial(db, row.approval_id);
  if (!organizerMayAnswer(row.gate, material)) return plain(refused(403, "human_only"));
  const fields = { answer: item.word, ...(item.text === undefined ? {} : { reason: item.text }), ...(item.option === undefined ? {} : { option: item.option }), ...(item.step === undefined ? {} : { step: item.step }) };
  // 差し戻しは、人の答えと同じく理由が要る
  if (!validAnswer(row.gate, fields, material) || (item.word === "request_changes" && item.text === undefined)) return plain(refused(400, "item_invalid"));
  const written = await writeAtomically(db, [...(await answerWrites(db, open, approval, item, by, clock.iso())), recorded], log);
  return applied(written.ok ? RECORDED : refused(409, "state_mismatch"), "answered");
}

/** 取り次ぎの資料と、それを作った者を添えて人へ出す */
async function applyEscalate({ db, log, found, by, recorded, applied }: Held, item: TriageOf<"escalate">, userId: MachineRow["user_id"], nowMs: number): Promise<Applied> {
  const { approval } = found;
  const { row } = approval;
  // 質問の取り次ぎの選択肢は、元の質問の選択肢のどれかに当たる（選んだものを元の選択肢の名前で NDF へ渡すため。#1489）
  const material = await readMaterial(db, row.approval_id);
  const askLabels = row.gate === "ask" ? (material.ask?.options.map((o) => o.label) ?? null) : null;
  if (!relayFits(row.gate, item.relay, askLabels)) return plain(refused(400, "item_invalid"));
  // 要求の承認は、描かれたモックを開くリンクか、モックが無い理由を持つ。モックは同じプロジェクトの共有文書だけを指す（#1698・#2560）
  if (mockProblem(row.gate, item.relay) !== null) return plain(refused(400, "item_invalid"));
  if (item.relay.evidence.some((e) => e.kind === "mock" && mockTargetOf(e.ref)?.project_id !== row.project_id)) return plain(refused(400, "item_invalid"));
  // 前提・課題・決めたいことと、元の依頼にあった承認の対象・資料が抜けた書き直しは受けない。抜けた項目の名前は、nd ランタイムが同じ関数で添える（#3880）
  if (relayMissing(item.relay, material, row.origin?.repository ?? "").length > 0) return plain(refused(400, "item_invalid"));
  const language = await conversationLanguageOfUser(db, userId);
  if (language !== null && language !== item.relay.language) return plain(refused(400, "language_mismatch"));
  const { triage_until: _until, ...rest } = row;
  const relay = cleanRelay(item.relay);
  // 書き直した資料が 1 文の要約を持てば、元の要約と入れ替える
  const next: ApprovalRow = { ...rest, ...headlineColumn(relay.headline), triage: "human", triage_reason: "escalated", relay: true, relay_by: by };
  const parts = materialParts(row.approval_id, relay, RELAY_PART_FIRST).map((part) => putIfAbsent({ table: "decisions", item: rowToCreate(materialPartCodec, part), onConflict: "fail" }));
  const written = await writeAtomically(db, [...(await replaceApprovals(db, [{ read: approval, next }], nowMs)), ...parts, recorded], log);
  return applied(written.ok ? RECORDED : refused(409, "state_mismatch"), "escalated");
}

/**
 * 捌く者の返し 1 件を当てる。依頼は捌く者を待っていて期限の前のものだけを受ける（期限を過ぎたか人へ出したものは triage_closed）。返した者は、依頼が待っていた者（バトラーかオーガナイザー）とする。
 * 答えるのは organizerMayAnswer が許すものだけ（要求・リリースの承認・取り返しのつかない操作・はじめから人へ出す依頼（isForPersonOnly）は human_only。バトラーも同じ）。取り下げは `ndf ask` の質問と検証依頼だけで、
 * 受けたら NDF の質問の ID を返し、nd ランタイムが NDF で取り下げる（待ちが解けたら、ハートビートが依頼を取り消す）。
 * キューの失敗を人へ回す返しは、依頼を持たないので、セッションの行に残す（escalateFailure）
 */
async function applyOne(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, item: ApprovalTriage, index: number, context: TriageContext): Promise<Applied> {
  if (item.action === "escalate-failure") return applyEscalateFailure(db, machine, item, index, context);
  const { clock, log, audit } = context;
  const found = await triagedOf(db, machine.machine_id, item);
  if (found === null) return plain(refused(404, "not_found"));
  const { row } = found.approval;
  // 応答を失って送り直した返しは、もう当たっていれば受けたと返す
  if (alreadyApplied(item, row)) return plain(RECORDED);
  // リポジトリの登録を待たせている承認は、だれにも捌かせず、待たせたまま残す
  if ((await holdOf(db, row)) !== null) {
    await writeOne(db, audit({ targetIds: { approval_id: row.approval_id }, index, reasons: [HOLD.reason] }), log);
    return plain(HOLD);
  }
  if (row.state !== "waiting") return plain(refused(409, "state_mismatch"));
  // はじめから人へ出ている依頼への AI の答えには、捌く期限でなく、人に限ることを理由に返す
  if (item.action === "answer" && (row.gate === "ask" || row.gate === "verify") && isForPersonOnly(await readMaterial(db, row.approval_id))) return plain(refused(403, "human_only"));
  const nowMs = clock.epochMs();
  if (!isHeld(row, nowMs, await disconnectionsOfRow(db, row, nowMs))) return plain(refused(409, "triage_closed"));
  const by: Triager = row.triage === "butler" ? "butler" : "organizer";
  const held: Held = {
    db,
    log,
    found,
    by,
    recorded: audit({ by, targetIds: { approval_id: row.approval_id }, index }),
    applied: (result, outcome) => ({
      result,
      report: by === "butler" && result.result === "recorded" ? { outcome, title: row.title, repository: row.origin?.repository ?? "", issue: row.issue ?? null, reason: reasonOf(item) } : null,
    }),
  };
  if (item.action === "withdraw") return applyWithdraw(held);
  if (item.action === "answer") return applyAnswer(held, item, clock);
  return applyEscalate(held, item, machine.user_id, nowMs);
}

/**
 * 捌く者の返し（1 回の要求に 10 件まで）を 1 件ずつ当て、受けたか断った理由を同じ順に返す。バトラーが捌いたものは、
 * オーガナイザーの会話があれば、コンテナごとに 1 つの文で知らせる（同じ要求の返しをまとめる）。知らせを書けなくても、返しの結果は変えない
 */
export async function applyTriages(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, items: readonly ApprovalTriage[], context: TriageContext): Promise<ApprovalTriageResult[]> {
  const applied: Applied[] = [];
  for (const [index, item] of items.entries()) applied.push(await applyOne(db, machine, item, index, context));
  const machineId = machine.machine_id as Id<"mch">;
  const reported = items.flatMap((item, i) => {
    const report = applied[i]?.report ?? null;
    return report === null ? [] : [{ containerId: item.container_id, report }];
  });
  if (reported.length > 0) {
    const sessions = await readSessions(db, machineId);
    for (const containerId of new Set(reported.map((r) => r.containerId))) {
      const reports = reported.filter((r) => r.containerId === containerId).map((r) => r.report);
      if (!(await writeReport(db, machineId, containerId, sessions, reports, context.ask, context.log))) context.log.warn("バトラーが捌いた結果をオーガナイザーへ知らせられない", { machine_id: machineId, count: reports.length });
    }
  }
  return applied.map((a) => a.result);
}
