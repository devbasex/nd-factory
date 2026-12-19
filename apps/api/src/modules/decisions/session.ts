import { APPROVAL_ANSWERS_MAX, type ApprovalAnswer, type ApprovalAnswerResult, type ApprovalRequest, type ApprovalTriage, type ApprovalTriageResult, type HeartbeatContainers, WAITING_APPROVALS_MAX, type WaitingPlace, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import { NDF_VERIFY_OPTIONS } from "@nd-factory/contracts/ndf-run";
import { answerCodec, answerKey, type AnswerRow, approvalCodec, type ApprovalGate, type ApprovalMaterial, type ApprovalRow, openApprovalCodec, openApprovalKey, type OpenApprovalRow, VERIFY_WORDS, type VerifyWord } from "@nd-factory/contracts/rows/decisions";
import { NOTICE_BEHAVIOR_MAX, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import { type MachineRow, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { noticeWrites, numberOf } from "../notices/create.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import { answerableNow, pullRequestOf, registeredOf, requestAnswerable } from "./answerable.ts";
import { approvalItems, gateOf, returnedRow } from "./items.ts";
import { cleanMaterial, fitted, readMaterial } from "./material.ts";
import { syncMergeCheckOf } from "./merge-check.ts";
import { applyTriage, askOrganizers, type TriageAsk, triageOnCreate } from "./triage.ts";
import { cleanText } from "./urls.ts";
import { loadApproval } from "./waiting.ts";

// セッションのコンテナの中の実行が待つ承認（docs/nd-factory/detail/decisions.md の「セッションの承認」）。
// 「今どの承認を待っているか」の正は、待っている印の行（OPEN#）1 つにする。印はマシンの知らせで消える

type Open = { readonly open: Loaded<OpenApprovalRow>; readonly approval: Loaded<ApprovalRow> | null };

const openRows = (db: Db, machineId: string): Promise<Loaded<OpenApprovalRow>[]> => loadAll<OpenApprovalRow>(db, openApprovalCodec, `MACHINE#${machineId}`, "OPEN#", "decisions");

async function openApprovals(db: Db, machineId: string): Promise<Open[]> {
  const rows = await openRows(db, machineId);
  return await Promise.all(rows.map(async (open) => ({ open, approval: await loadApproval(db, open.row.project_id, open.row.approval_id) })));
}

const undelivered = (row: ApprovalRow): boolean => row.state === "answered" && (row.delivery === "pending" || row.delivery === "delivering");

// 待ちが解けた依頼を閉じる。答える前なら取り消し、答えた後なら、マシンが受け取っていたときだけ届いたとする
async function close(db: Db, { open, approval }: Open, reachable: boolean, log: Logger): Promise<void> {
  const writes: TransactItem[] = [deleteIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" })];
  if (approval !== null) {
    const { waiting_since: _waiting, ...row } = approval.row;
    const next: ApprovalRow | null =
      row.state === "waiting" ? { ...row, state: "canceled" } : undelivered(row) ? { ...row, delivery: reachable && row.delivery === "delivering" ? "delivered" : "failed" } : null;
    if (next !== null) writes.push(replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }));
  }
  // 並んだ書き込みに外れたら、次のハートビートが同じ一覧から続ける
  await writeAtomically(db, writes, log);
}

export type ApprovalsHeartbeat = { readonly approvals_wanted?: WantedApproval[]; readonly has_approval_answers?: true };

type Github = GithubApp | null;

/**
 * 承認の通知の 1 行目に載せる、何を承認するかと CI。通知は人が今答えられる依頼にだけ作るので、PR を持つ依頼の CI は通っている。
 * 版と変わる動作の 1 文は、資料にあるときだけ書く
 */
function noticeApproval(row: Pick<ApprovalRow, "gate" | "pr">, material: Pick<ApprovalMaterial, "version" | "behavior_change">): NonNullable<NoticeRow["approval"]> {
  const behavior = material.behavior_change?.state === "known" ? fitted(material.behavior_change.after, NOTICE_BEHAVIOR_MAX, cleanText).text : "";
  return {
    gate: row.gate,
    ci: row.pr === undefined ? "none" : "passed",
    ...(material.version === undefined || material.version === "" ? {} : { version: material.version }),
    ...(behavior === "" ? {} : { behavior }),
  };
}

/** 依頼の区分の通知の種類。`ndf ask` の質問は質問の、検証依頼は検証依頼の通知で、どちらも承認の 1 行（何を承認するかと CI）を持たない */
const NOTICE_KINDS: Partial<Record<ApprovalGate, NoticeRow["kind"]>> = { ask: "question", verify: "verification" };

/** 依頼の通知の行。`ndf ask` の質問は質問の通知、検証依頼は検証依頼の通知、ほかは承認の通知 */
const noticeOf = (db: Db, row: Pick<ApprovalRow, "project_id" | "approval_id" | "gate" | "issue" | "pr">, material: ApprovalMaterial, ownerId: string, now: string): Promise<TransactItem[]> => {
  const kind = NOTICE_KINDS[row.gate];
  return noticeWrites(
    db,
    {
      project_id: row.project_id,
      kind: kind ?? "approval",
      target_id: row.approval_id,
      started_by: ownerId,
      issues: row.issue === undefined ? [] : [{ issue: row.issue }],
      ...(kind === undefined ? { approval: noticeApproval(row, material) } : {}),
    },
    now,
  );
};

/** 作ったときに答えられなかった依頼が、答えられるようになったら 1 回だけ知らせる。印を消す書き込みと同じトランザクションで通知の行を作る */
async function noticeWhenAnswerable(db: Db, github: Github, approval: Loaded<ApprovalRow>, now: string, log: Logger): Promise<void> {
  const { origin, notice_pending: pending, ...rest } = approval.row;
  if (pending !== true || origin === undefined || !(await answerableNow(github, db, approval.row, [], Date.parse(now)))) return;
  const next: ApprovalRow = { ...rest, origin };
  // 並んだ書き込みに外れたら、次のハートビートが同じ印から続ける
  const material = await readMaterial(db, next.approval_id);
  await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }), ...(await noticeOf(db, next, material, origin.owner_id, now))], log);
}

/** ハートビートに載った、今待っている承認の一覧を当てる。待ちが解けた依頼を閉じ、依頼の無い承認の資料を求め、答えられるようになった依頼を知らせる。一覧が無い一時停止の間は、何も変えない */
async function approvalsHeartbeat(
  github: Github,
  db: Db,
  input: { readonly machineId: Id<"mch">; readonly waiting: readonly WaitingPlace[] | undefined; readonly containers: HeartbeatContainers["sessions"]; readonly now: string; readonly log: Logger; readonly ask?: TriageAsk },
): Promise<ApprovalsHeartbeat> {
  const { machineId, waiting, containers, now, log } = input;
  if (waiting === undefined) return {};
  const opens = await openApprovals(db, machineId);
  const kept: Open[] = [];
  for (const found of opens) {
    const { container_id, digest } = found.open.row;
    const place = waiting.find((p) => p.container_id === container_id);
    // 一覧に無いコンテナは、読めなかったか止まっている。Docker に聞けて、もう無いと分かったときだけ閉じる
    const gone = place === undefined ? containers !== undefined && !containers.some((c) => c.session_id === container_id) : !place.digests.includes(digest);
    if (gone) await close(db, found, place !== undefined, log);
    else kept.push(found);
  }
  // 知らせられない依頼があっても、ほかの依頼と資料の求めを止めない（次のハートビートがまた確かめる）
  const failures: { approval_id: string; error: string }[] = [];
  for (const { approval } of kept) {
    if (approval === null) continue;
    try {
      await noticeWhenAnswerable(db, github, approval, now, log);
    } catch (error) {
      failures.push({ approval_id: approval.row.approval_id, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  if (failures.length > 0) log.error("答えられるようになった承認を知らせられない", { machine_id: machineId, failed_count: failures.length, samples: failures.slice(0, 10) });
  // オーガナイザー待ちの依頼を、オーガナイザーの会話へ捌くよう頼む（#1385）。頼めなくても、資料の求めは止めない（期限で人へ出る）
  if (input.ask !== undefined) {
    try {
      await askOrganizers(db, machineId, kept.flatMap(({ approval }) => (approval === null ? [] : [approval.row])), input.ask, log);
    } catch (error) {
      log.error("オーガナイザーへ依頼を捌くよう頼めない", { machine_id: machineId, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  const wanted = waiting.flatMap(({ container_id, digests }) => digests.filter((digest) => !kept.some(({ open }) => open.row.container_id === container_id && open.row.digest === digest)).map((digest) => ({ container_id, digest })));
  const answered = kept.some(({ approval }) => approval !== null && undelivered(approval.row));
  return { ...(wanted.length === 0 ? {} : { approvals_wanted: wanted.slice(0, WAITING_APPROVALS_MAX) }), ...(answered ? { has_approval_answers: true as const } : {}) };
}

/** セッションのリポジトリか、セッションのプロジェクトに登録したリポジトリか。大文字と小文字は見分けない */
async function isProjectRepository(db: Db, container: { readonly project_id: string; readonly repository: string }, repository: string): Promise<boolean> {
  if (container.repository.toLowerCase() === repository.toLowerCase()) return true;
  return (await registeredOf(db, container.project_id, repository)) !== null;
}

/**
 * 承認資料を受けて依頼を作る。プロジェクトは、セッションを始めたときに決まっている。応答を失った送り直しには、書かずに recorded を返す。
 * 人が今答えられる依頼だけをすぐ知らせ、ほかは印を付けて、答えられるようになったときにハートビートが知らせる
 */
async function createApproval(github: Github, db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest, clock: Clock, log: Logger): Promise<"recorded" | "closed"> {
  const { container_id, repository, digest } = request;
  const { machine_id, user_id: owner_id } = machine;
  const container = await load(db, sessionContainerCodec, sessionContainerKey({ machine_id, session_id: container_id }), "local");
  const openKey = { machine_id, container_id, digest };
  // 依頼のリポジトリは、セッションのリポジトリか、プロジェクトに登録したサブリポジトリ（同じコンテナの別のクローン。#1229）
  if (container === null || !(await isProjectRepository(db, container.row, repository))) return "closed";
  if ((await load(db, openApprovalCodec, openApprovalKey(openKey), "decisions")) !== null) return "recorded";
  const { project_id } = container.row;
  const now = clock.iso();
  const approval_id = newId("apr", clock);
  const issue = request.issue === null ? undefined : `${repository}#${request.issue}`;
  const pull = request.pr === null ? null : await pullRequestOf(github, db, project_id, repository, request.pr);
  const material = cleanMaterial(request.material);
  // ワーカーとレフェリーの依頼は、オーガナイザーがいればオーガナイザー待ちにし、人へは知らせない（人へ出たときにハートビートが知らせる。#1385）
  const triage = await triageOnCreate(db, machine_id as Id<"mch">, container.row, request.issuer, clock.epochMs());
  const answerable = triage.triage !== "organizer" && requestAnswerable(true, request.pr, material, pull?.github ?? null);
  const about = { project_id, approval_id, gate: gateOf(request.step), ...(issue === undefined ? {} : { issue }) };
  const written = await writeAtomically(
    db,
    [
      putIfAbsent({ table: "decisions", item: rowToCreate(openApprovalCodec, { ...openKey, version: 1, approval_id, project_id }), onConflict: "rebuild" }),
      ...approvalItems(
        { ...about, origin: { owner_id, machine_id, container_id, repository }, ...(request.pr === null ? {} : { pr: request.pr }), ...(answerable ? {} : { notice_pending: true as const }), ...triage },
        request,
        now,
      ),
      ...(answerable ? await noticeOf(db, { ...about, ...(request.pr === null ? {} : { pr: request.pr }) }, material, owner_id, now) : []),
    ],
    log,
  );
  // 本番へ出す承認を待ち始めた PR は、人が承認するまでチェックを成功にしない
  if (written.ok) await syncMergeCheckOf(github, db, { ...about, origin: { owner_id, machine_id, container_id, repository }, ...(request.pr === null ? {} : { pr: request.pr }) }, log);
  // 並んだ同じ要求が先に書いていれば、印がある。どちらでもなければ、マシンに送り直させる
  if (written.ok || (await load(db, openApprovalCodec, openApprovalKey(openKey), "decisions")) !== null) return "recorded";
  throw new Error("セッションの承認の依頼を書けない");
}

type Answered =
  | { readonly answer: Loaded<AnswerRow>; readonly word: "approved" | "request_changes"; readonly questionId: null }
  | { readonly answer: Loaded<AnswerRow>; readonly word: "reply" | VerifyWord; readonly questionId: string };

const isVerifyWord = (word: string): word is VerifyWord => (VERIFY_WORDS as readonly string[]).includes(word);

/** 依頼に確定した答えと、回答なら判断資料か検証依頼の材料から引いた質問の ID。マシンへ渡せる答えでなければ null */
async function answeredOf(db: Db, row: ApprovalRow): Promise<Answered | null> {
  const { project_id, approval_id, answer_id = "" } = row;
  const answer = await load(db, answerCodec, answerKey({ project_id, parent_id: approval_id, answer_id }), "decisions");
  if (answer === null) return null;
  const { word } = answer.row;
  if (word === "approved" || word === "request_changes") return { answer, word, questionId: null };
  if (word !== "reply" && !isVerifyWord(word)) return null;
  const material = await readMaterial(db, approval_id);
  const question = word === "reply" ? material.ask : material.verify;
  return question === undefined ? null : { answer, word, questionId: question.question_id };
}

/** 答えを、マシンへ渡す指示にする。利用者のテーブルは読まない（マシンの API の関数に権限が無い）。呼び名の無い行は、利用者の ID で渡す */
function instructionOf(row: ApprovalRow, origin: NonNullable<ApprovalRow["origin"]>, answered: Answered): ApprovalAnswer {
  const { answer_id = "", issue, material_digest: digest } = row;
  const place = { answer_id, container_id: origin.container_id, repository: origin.repository, issue: issue === undefined ? null : numberOf(issue), digest };
  if (answered.questionId === null) return { ...place, kind: "approval", word: answered.word, reason: answered.answer.row.reason ?? null };
  const { answer, word, questionId } = answered;
  const { answered_by, answered_by_name: by = answered_by.user_id, step } = answer.row;
  // 検証依頼の答えは、NDF の回答の名前で渡し、「期待と違う」には違った手順の番号を添える
  if (word !== "reply") return { ...place, kind: "ask", question_id: questionId, option: NDF_VERIFY_OPTIONS[word], note: answer.row.reason ?? null, by, ...(word === "different" && step !== undefined ? { step } : {}) };
  return { ...place, kind: "ask", question_id: questionId, option: answer.row.option ?? null, note: answer.row.reason ?? null, by };
}

/** 1 件の依頼の答え。渡す答えが無ければ null。渡すときは、渡し中にしてから返す。承認の答えは、NDF がマージへ進む前に、PR のチェックを付け直す */
async function deliverAnswer(github: Github, db: Db, open: OpenApprovalRow, log: Logger): Promise<ApprovalAnswer | null> {
  const approval = await loadApproval(db, open.project_id, open.approval_id);
  const origin = approval?.row.origin;
  if (approval === null || origin === undefined || !undelivered(approval.row)) return null;
  const answered = await answeredOf(db, approval.row);
  if (answered === null) return null;
  if (approval.row.delivery === "pending") {
    const next: ApprovalRow = { ...approval.row, delivery: "delivering" };
    if (!(await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" })], log)).ok) return null;
  }
  // 付けられなければ、届くまで答えを返すたびに付け直す
  if (answered.word === "approved") await syncMergeCheckOf(github, db, approval.row, log);
  return instructionOf(approval.row, origin, answered);
}

/** 確定した答え。待ちが解けるまで、同じ答えを何度でも返す。作れない答えは飛ばし、ほかの答えを止めない（次のハートビートがまた知らせる） */
async function approvalAnswers(github: Github, db: Db, machineId: string, log: Logger): Promise<ApprovalAnswer[]> {
  const out: ApprovalAnswer[] = [];
  const failures: { approval_id: string; error: string }[] = [];
  for (const { row } of await openRows(db, machineId)) {
    try {
      const answer = await deliverAnswer(github, db, row, log);
      if (answer !== null) out.push(answer);
    } catch (error) {
      failures.push({ approval_id: row.approval_id, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  if (failures.length > 0) log.error("マシンへ渡す答えを作れない", { machine_id: machineId, failed_count: failures.length, samples: failures.slice(0, 10) });
  return out.slice(0, APPROVAL_ANSWERS_MAX);
}

/** 渡せなかった答え。依頼を理由と一緒に待ちへ戻し、もう一度答えられるようにする */
async function answerFailed(db: Db, machineId: MachineRow["machine_id"], result: ApprovalAnswerResult, now: string, log: Logger): Promise<"recorded" | "closed"> {
  const open = await load(db, openApprovalCodec, openApprovalKey({ machine_id: machineId, container_id: result.container_id, digest: result.digest }), "decisions");
  const approval = open === null ? null : await loadApproval(db, open.row.project_id, open.row.approval_id);
  if (approval === null || approval.row.state !== "answered" || approval.row.answer_id !== result.answer_id) return "closed";
  if (!(await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next: returnedRow(approval.row, result, now), onConflict: "rebuild" })], log)).ok) throw new Error("答えを渡せなかったことを書けない");
  return "recorded";
}

/** オーガナイザーの返し（#1385）。1 件ずつ当て、受けたか断った理由を同じ順に返す */
async function approvalTriages(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, triages: readonly ApprovalTriage[], clock: Clock, log: Logger): Promise<ApprovalTriageResult[]> {
  const out: ApprovalTriageResult[] = [];
  for (const item of triages) out.push(await applyTriage(db, machine, item, clock, log));
  return out;
}

/** 登録を解除したマシンの、待っている依頼を取り消す */
export async function closeMachineApprovals(db: Db, machineId: string, log: Logger): Promise<void> {
  for (const found of await openApprovals(db, machineId)) await close(db, found, false, log);
}

/** エンドポイント machine が、照合と記録の確定の後に呼ぶ部品の組。github は、依頼の PR の今の先頭と CI を読み、承認のチェックを付ける */
export const createApprovalMachineRoutes = ({ github }: { readonly github: Github }) => ({
  heartbeat: (db: Db, input: Parameters<typeof approvalsHeartbeat>[2]) => approvalsHeartbeat(github, db, input),
  create: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest, clock: Clock, log: Logger) => createApproval(github, db, machine, request, clock, log),
  answers: (db: Db, machineId: string, log: Logger) => approvalAnswers(github, db, machineId, log),
  answerFailed,
  triages: approvalTriages,
});
export type ApprovalMachineRoutes = ReturnType<typeof createApprovalMachineRoutes>;
