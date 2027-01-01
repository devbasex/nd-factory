import { isDeepStrictEqual } from "node:util";
import { APPROVAL_ANSWERS_MAX, type ApprovalAnswer, type ApprovalAnswerResult, type ApprovalRequest, type ApprovalTriage, type ApprovalTriageResult, type HeartbeatContainers, type HeartbeatResponse, type UnreadRepositories, WAITING_APPROVALS_MAX, type WaitingPlace, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import { NDF_VERIFY_OPTIONS } from "@nd-factory/contracts/ndf-run";
import {
  answerCodec,
  answeredDigestCodec,
  answeredDigestKey,
  answerKey,
  type AnswerRow,
  type ApprovalGate,
  type ApprovalMaterial,
  type ApprovalRow,
  gateOf,
  isForPersonOnly,
  openApprovalCodec,
  openApprovalKey,
  type OpenApprovalRow,
  organizerMayAnswer,
  REPEAT_WINDOW_MS,
  type UnreadWaiting,
  VERIFY_WORDS,
  type VerifyWord,
} from "@nd-factory/contracts/rows/decisions";
import { NOTICE_BEHAVIOR_MAX, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import { type MachineRow, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { frontWatchWrite } from "@nd-factory/core/front-watch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { noticeWrites, numberOf } from "../notices/create.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { passedAnswerWrites } from "../local/session-containers/answer-marks.ts";
import { readContainer } from "../local/session-containers/rows.ts";
import { isOwnAnswer } from "./answer.ts";
import { answerHeldSessions, isAnswerHeld } from "../local/session-pauses.ts";
import { type CheckedRequest, checkRequest, type Refusal } from "../machines/refusals.ts";
import { type AwaitDeps, awaitsPerson, HOLD, type Hold, HOLD_CAUSE, holdOf, notWaitedOf, registeredOf, sharedRepositoryReads } from "./answerable.ts";
import { approvalItems, returnedRow } from "./items.ts";
import { malformedAsksHeartbeat } from "./malformed-asks.ts";
import { approvalMarks, replaceApprovals, settleMachineMark } from "./marks.ts";
import { cleanMaterial, fitted, readMaterial } from "./material.ts";
import { syncMergeCheckOf } from "./merge-check.ts";
import { withApprovedCriteria } from "./requirement.ts";
import { applyTriages, askTriagers, reportTimedOut, retargetTriages, type TriageAsk, type TriageContext, triageOnCreate } from "./triage.ts";
import { isQuestion, loadApproval, type Open, openApprovals, openRows, soleReaderOf, waitingApprovals } from "./waiting.ts";

// セッションのコンテナの中の実行が待つ承認（docs/nd-factory/detail/decisions.md の「セッションの承認」）。
// 「今どの承認を待っているか」の正は、待っている印の行（OPEN#）1 つにする。印はマシンの知らせで消える

const undelivered = (row: ApprovalRow): boolean => row.state === "answered" && (row.delivery === "pending" || row.delivery === "delivering");

/**
 * 前に答えた問いの索引を、届いた依頼を指すように書く書き込み（同じ問いへ前の答えを送り直すため）。TTL は答えた時刻から 24 時間。
 * 答えの行が読めなければ書かない（送り直さないだけで、閉じるのは止めない）
 */
async function answeredDigestWrites(db: Db, open: OpenApprovalRow, approval: ApprovalRow): Promise<TransactItem[]> {
  const answer = await load(db, answerCodec, answerKey({ project_id: approval.project_id, parent_id: approval.approval_id, answer_id: approval.answer_id ?? "" }), "decisions");
  if (answer === null) return [];
  const key = { machine_id: open.machine_id, container_id: open.container_id, digest: open.digest };
  const row = { ...key, approval_id: approval.approval_id, project_id: approval.project_id, expire_at: Math.ceil((Date.parse(answer.row.answered_at) + REPEAT_WINDOW_MS) / 1000) };
  const before = await load(db, answeredDigestCodec, answeredDigestKey(key), "local");
  if (before === null) return [putIfAbsent({ table: "local", item: rowToCreate(answeredDigestCodec, { ...row, version: 1 }), onConflict: "rebuild" })];
  return [replaceRead({ table: "local", codec: answeredDigestCodec, read: before, next: { ...before.row, ...row }, onConflict: "rebuild" })];
}

/** 停止の指示の後に渡った、本人の答えなら、止まった後の再開を求める印を付ける書き込み（#3834） */
async function passedWrites(db: Db, { origin, project_id, approval_id, answer_id = "" }: ApprovalRow, nowMs: number): Promise<TransactItem[]> {
  const container = origin === undefined ? null : await readContainer(db, origin.machine_id, origin.container_id);
  if (container === null) return [];
  const answer = await load(db, answerCodec, answerKey({ project_id, parent_id: approval_id, answer_id }), "decisions");
  return answer === null || !isOwnAnswer(answer.row) ? [] : passedAnswerWrites(container, answer.row.answered_at, new Date(nowMs).toISOString());
}

/**
 * 渡し始めたまま、届いたかを確かめる前に止まったセッションの答えを、停止の指示の後に渡ったものとして扱う。止まった知らせを行に書いた後に呼ぶ。
 * 渡っていれば答えた作業が始まり、渡っていなければ再開した後に渡し直す
 */
async function answersOnStop(db: Db, machineId: MachineRow["machine_id"], sessionIds: readonly string[], nowMs: number, log: Logger): Promise<void> {
  for (const { approval } of await openApprovals(db, machineId)) {
    if (approval === null || approval.row.state !== "answered" || approval.row.delivery !== "delivering" || !sessionIds.includes(approval.row.origin?.container_id ?? "")) continue;
    const writes = await passedWrites(db, approval.row, nowMs);
    if (writes.length > 0 && !(await writeAtomically(db, writes, log)).ok) log.warn("回答での再開を求める印を書けない", { machine_id: machineId });
  }
}

// 待ちが解けた依頼を閉じる書き込み。答える前なら取り消し、答えた後なら、マシンが受け取っていたときだけ届いたとし、前に答えた問いの索引を書く
async function closeWrites(db: Db, { open, approval }: Open, reachable: boolean, nowMs: number): Promise<TransactItem[]> {
  const writes: TransactItem[] = [deleteIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" })];
  if (approval !== null) {
    const { waiting_since: _waiting, unconfirmed: _unconfirmed, ...row } = approval.row;
    const next: ApprovalRow | null =
      row.state === "waiting" ? { ...row, state: "canceled" } : undelivered(row) ? { ...row, delivery: reachable && row.delivery === "delivering" ? "delivered" : "failed" } : null;
    if (next !== null) writes.push(...(await replaceApprovals(db, [{ read: approval, next }], nowMs)));
    if (next?.delivery === "delivered") writes.push(...(await answeredDigestWrites(db, open.row, next)), ...(await passedWrites(db, next, nowMs)));
  }
  return writes;
}

/**
 * 答えを待つ依頼を、確かめられない依頼にするか（unread に理由を渡す）、承認待ちに戻す（unread が null。#3558）。変わらなければ書かない。
 * 答えた後の依頼は、届くまで渡し続けるので変えない。続きの処理が使う、今の行を返す
 */
async function markUnconfirmed(db: Db, found: Open, unread: readonly UnreadWaiting[] | null, nowMs: number, log: Logger): Promise<Open> {
  const { approval } = found;
  if (approval === null || approval.row.state !== "waiting" || isDeepStrictEqual(approval.row.unconfirmed ?? null, unread)) return found;
  const { unconfirmed: _before, ...rest } = approval.row;
  const next: ApprovalRow = { ...rest, ...(unread === null ? {} : { unconfirmed: [...unread] }) };
  // 並んだ書き込みに外れたら、次のハートビートが同じ一覧から続ける
  await writeAtomically(db, await replaceApprovals(db, [{ read: approval, next }], nowMs), log);
  return { ...found, approval: await loadApproval(db, approval.row.project_id, approval.row.approval_id) };
}

/**
 * 依頼を出した実行がもう待っていない依頼（待ちの行が無い・同じ承認を同じセッションが後から出し直した）を取り消す（#1714）。人が今答えても進まないまま「待っている」で
 * 積み上がらないようにする。出し直された前の依頼の待ちの行は消さない。消すと、まだその要約値を載せるマシンへ資料を求め直し、同じ依頼をまた作るためである。
 * 行は要約値が一覧から消えたときに、ハートビートが消す。取り消せなくても依頼の作成は止めない（次に作るときにまた取り消す）
 */
async function cancelUnwaited(db: Db, projectId: string, nowMs: number, log: Logger): Promise<void> {
  try {
    const waiting = await waitingApprovals(db, projectId);
    for (const row of waiting) {
      if ((await notWaitedOf(db, row, waiting)) === null) continue;
      const read = await loadApproval(db, projectId, row.approval_id);
      if (read === null || read.row.state !== "waiting") continue;
      const { waiting_since: _waiting, unconfirmed: _unconfirmed, ...rest } = read.row;
      // 並んだ書き込みに外れたら、次に依頼を作るときに同じ行から続ける
      await writeAtomically(db, await replaceApprovals(db, [{ read, next: { ...rest, state: "canceled" } }], nowMs), log);
    }
  } catch (error) {
    log.error("待たれていない依頼を取り消せない", { project_id: projectId, error: error instanceof Error ? error.name : "unknown" });
  }
}

export type ApprovalsHeartbeat = { readonly approvals_wanted?: WantedApproval[]; readonly has_approval_answers?: true } & Pick<HeartbeatResponse, "approvals_held" | "approvals_held_remaining">;

type Github = GithubApp | null;

/**
 * 承認の通知の 1 行目に載せる、何を承認するかと CI。PR を持つ依頼は、送る関数が CI の通るまで待たせるので、送るときの CI は通っている。
 * 版と変わる動作の 1 文は、資料にあるときだけ書く
 */
function noticeApproval(row: Pick<ApprovalRow, "gate" | "pr">, material: Pick<ApprovalMaterial, "version" | "behavior_change">): NonNullable<NoticeRow["approval"]> {
  const behavior = material.behavior_change?.state === "known" ? fitted(material.behavior_change.after, NOTICE_BEHAVIOR_MAX).text : "";
  return {
    gate: row.gate,
    ci: row.pr === undefined ? "none" : "passed",
    ...(material.version === undefined || material.version === "" ? {} : { version: material.version }),
    ...(behavior === "" ? {} : { behavior }),
  };
}

/** 依頼の区分の通知の種類。`ndf ask` の質問は質問の、検証依頼は検証依頼の通知で、どちらも承認の 1 行（何を承認するかと CI）を持たない */
const NOTICE_KINDS: Partial<Record<ApprovalGate, NoticeRow["kind"]>> = { ask: "question", verify: "verification" };

/** 依頼の通知の行。`ndf ask` の質問は質問の通知、検証依頼は検証依頼の通知、ほかは承認の通知。hold があれば、リポジトリの登録を頼む通知にする */
const noticeOf = (db: Db, row: Pick<ApprovalRow, "project_id" | "approval_id" | "gate" | "issue" | "pr" | "owner_only">, material: ApprovalMaterial, ownerId: string, now: string, hold: Hold | null = null): Promise<TransactItem[]> => {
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
      ...(row.owner_only === undefined ? {} : { owner_only: row.owner_only }),
      ...(hold === null ? {} : { hold: hold.reason }),
    },
    now,
  );
};

/**
 * 知らせる印の付いた依頼（作ったばかりの依頼と、答えを渡せずに待ちへ戻った依頼）が人を待っているなら、1 回だけ通知の行を作る。印を消す書き込みと同じトランザクションで作る。
 * マシンの API の関数は GitHub App の秘密鍵を持たないので、PR の先頭と CI はここで読まず、送る関数（notices/deliver.ts）が一覧と同じ判定で確かめ、答えられるまで待たせる。
 * waitingOf は、印のある依頼があるときだけ呼ぶ。知らせたら真を返す
 */
async function noticeWhenAwaited(deps: AwaitDeps, approval: Loaded<ApprovalRow>, waitingOf: (projectId: string) => Promise<readonly ApprovalRow[]>, now: string, log: Logger): Promise<boolean> {
  const { db } = deps;
  const { origin, notice_pending: pending, ...rest } = approval.row;
  if (pending !== true || origin === undefined || !(await awaitsPerson(deps, approval.row, await waitingOf(approval.row.project_id), Date.parse(now)))) return false;
  const next: ApprovalRow = { ...rest, origin };
  // 並んだ書き込みに外れたら、次のハートビートが同じ印から続ける
  const material = await readMaterial(db, next.approval_id);
  return (await writeAtomically(db, [...(await replaceApprovals(db, [{ read: approval, next }], Date.parse(now))), ...(await noticeOf(db, next, material, origin.owner_id, now))], log)).ok;
}

type HeartbeatInput = { readonly machineId: Id<"mch">; readonly waiting: readonly WaitingPlace[] | undefined; readonly unreadRepositories?: readonly UnreadRepositories[] | undefined; readonly containers: HeartbeatContainers["sessions"]; readonly now: string; readonly log: Logger; readonly ask?: TriageAsk; /** 待たせている承認の一覧を読める版か */ readonly tellsHeld?: boolean };

/** 依頼のリポジトリの待ちを、全部読めているか。一部だけの一覧でも、読めなかったリポジトリを名前で絞れていれば、ほかのリポジトリは全部読めている（#3868） */
function isFullyRead({ approval }: Open, place: WaitingPlace, unreadRepositories: HeartbeatInput["unreadRepositories"]): boolean {
  if (place.complete !== false) return true;
  const unread = unreadRepositories?.find((one) => one.container_id === place.container_id)?.repositories;
  const repository = approval?.row.origin?.repository.toLowerCase();
  return unread !== undefined && repository !== undefined && !unread.some((name) => name.toLowerCase() === repository);
}

/** 待ちが解けたか。place は、依頼のコンテナの、今待っている承認の一覧 */
function isReleased(found: Open, place: WaitingPlace | undefined, { containers, unreadRepositories }: Pick<HeartbeatInput, "containers" | "unreadRepositories">): boolean {
  const { container_id, digest } = found.open.row;
  // 一覧に無いコンテナは、読めなかったか止まっている。Docker に聞けて、もう無いと分かったときだけ閉じる
  if (place === undefined) return containers !== undefined && !containers.some((c) => c.session_id === container_id);
  return !place.digests.includes(digest) && isFullyRead(found, place, unreadRepositories);
}

/** 待ちが解けた依頼を閉じ、全部ではない一覧に無い依頼を確かめられない依頼にする。閉じなかった依頼を返す */
async function settleOpens(db: Db, waiting: readonly WaitingPlace[], { machineId, containers, unreadRepositories, now, log }: HeartbeatInput): Promise<Open[]> {
  const nowMs = Date.parse(now);
  const kept: Open[] = [];
  for (const found of await openApprovals(db, machineId)) {
    const { container_id, digest } = found.open.row;
    const place = waiting.find((p) => p.container_id === container_id);
    // 並んだ書き込みに外れたら、次のハートビートが同じ一覧から続ける
    if (isReleased(found, place, { containers, unreadRepositories })) await writeAtomically(db, await closeWrites(db, found, place !== undefined, nowMs), log);
    else if (place === undefined) kept.push(found);
    else kept.push(await markUnconfirmed(db, found, place.digests.includes(digest) ? null : (place.unread ?? []), nowMs, log));
  }
  return kept;
}

/** 人を待つようになった依頼を知らせる。知らせられない依頼があっても、ほかの依頼と資料の求めを止めない（次のハートビートがまた確かめる）。
 * 登録を待たせていた承認は、登録するまで PR のチェックを付けられないので、答えられるようになって知らせたときに付ける */
async function noticeAwaited(deps: AwaitDeps & { readonly github: Github }, kept: readonly Open[], { machineId, now, log }: HeartbeatInput): Promise<void> {
  const failures: { approval_id: string; error: string }[] = [];
  const registered: ApprovalRow[] = [];
  // 待っている依頼は、1 回のハートビートでプロジェクトごとに 1 回だけ読む
  const waitingRows = new Map<string, Promise<ApprovalRow[]>>();
  const waitingOf = (projectId: string): Promise<ApprovalRow[]> => {
    const rows = waitingRows.get(projectId) ?? waitingApprovals(deps.db, projectId);
    waitingRows.set(projectId, rows);
    return rows;
  };
  for (const { approval } of kept) {
    if (approval === null) continue;
    try {
      const noticed = await noticeWhenAwaited(deps, approval, waitingOf, now, log);
      if (noticed && approval.row.owner_only === true) registered.push(approval.row);
    } catch (error) {
      failures.push({ approval_id: approval.row.approval_id, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  // 並べて付ける。GitHub を待つ時間を、件数だけ積み上げない
  await Promise.all(registered.map((row) => syncMergeCheckOf(deps.github, deps.db, row, log)));
  if (failures.length > 0) log.error("人を待つ承認を知らせられない", { machine_id: machineId, failed_count: failures.length, samples: failures.slice(0, 10) });
}

/** 捌く者がいなくなった依頼の宛て先を替える。替えられなくても、資料の求めは止めない（期限で人へ出る） */
async function retargeted(db: Db, kept: readonly Open[], { machineId, now, log }: HeartbeatInput): Promise<readonly Open[]> {
  try {
    return await retargetTriages(db, machineId, kept, Date.parse(now), log);
  } catch (error) {
    log.error("捌く者のいない依頼の宛て先を替えられない", { machine_id: machineId, error: error instanceof Error ? error.name : "unknown" });
    return kept;
  }
}

/** 捌く者を待つ依頼を、バトラーかオーガナイザーの会話へ捌くよう頼み、バトラー待ちの期限切れをオーガナイザーへ知らせる（#1385・#1445）。
 * 頼めなくても、資料の求めは止めない（期限で人へ出る） */
async function askForTriage(db: Db, kept: readonly Open[], ask: TriageAsk, { machineId, log }: HeartbeatInput): Promise<void> {
  const rows = kept.flatMap(({ approval }) => (approval === null || approval.row.unconfirmed !== undefined ? [] : [approval.row]));
  try {
    await askTriagers(db, machineId, rows, ask, log);
    await reportTimedOut(db, machineId, rows, ask, log);
  } catch (error) {
    log.error("依頼を捌くよう頼めない", { machine_id: machineId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** 渡せる答えがあるか。一時停止か停止したセッションの答えは、再開するまで待たせる */
async function hasAnswers(db: Db, machineId: Id<"mch">, kept: readonly Open[]): Promise<boolean> {
  const answers = kept.filter(({ approval }) => approval !== null && undelivered(approval.row));
  if (answers.length === 0) return false;
  const held = await answerHeldSessions(db, machineId);
  return answers.some(({ open }) => !held.has(open.row.container_id));
}

/** 今待たせている承認の全部。1 件も無くても空の一覧を返し、nd ランタイムが前の一覧を消せるようにする */
async function heldApprovals({ db, reads }: AwaitDeps, kept: readonly Open[]): Promise<Pick<ApprovalsHeartbeat, "approvals_held" | "approvals_held_remaining">> {
  const found = await Promise.all(
    kept.map(async ({ open, approval }) => {
      const hold = approval === null ? null : await holdOf(db, approval.row, reads?.repositoriesOf);
      return hold === null ? [] : [{ container_id: open.row.container_id as Id<"ses">, digest: open.row.digest, reason: hold.reason, next: hold.next }];
    }),
  );
  const held = found.flat();
  const remaining = held.length - WAITING_APPROVALS_MAX;
  return { approvals_held: held.slice(0, WAITING_APPROVALS_MAX), ...(remaining > 0 ? { approvals_held_remaining: remaining } : {}) };
}

/** ハートビートに載った、今待っている承認の一覧を当てる。待ちが解けた依頼を閉じ、全部ではない一覧に無い依頼を確かめられない依頼にし、依頼の無い承認の資料を求め、人を待つようになった依頼を知らせる。一覧が無い一時停止の間は、何も変えない */
async function approvalsHeartbeat(given: AwaitDeps & { readonly github: Github }, input: HeartbeatInput): Promise<ApprovalsHeartbeat> {
  const deps = { ...given, reads: sharedRepositoryReads() };
  const { db } = deps;
  const { machineId, waiting, ask, tellsHeld = false } = input;
  if (waiting === undefined) return {};
  const settled = await settleOpens(db, waiting, input);
  const kept = ask === undefined ? settled : await retargeted(db, settled, input);
  await noticeAwaited(deps, kept, input);
  if (ask !== undefined) await askForTriage(db, kept, ask, input);
  const wanted = waiting.flatMap(({ container_id, digests }) => digests.filter((digest) => !kept.some(({ open }) => open.row.container_id === container_id && open.row.digest === digest)).map((digest) => ({ container_id, digest })));
  const answered = await hasAnswers(db, machineId, kept);
  return { ...(wanted.length === 0 ? {} : { approvals_wanted: wanted.slice(0, WAITING_APPROVALS_MAX) }), ...(answered ? { has_approval_answers: true as const } : {}), ...(tellsHeld ? await heldApprovals(deps, kept) : {}) };
}

/** セッションのリポジトリか、セッションのプロジェクトに登録したリポジトリか。大文字と小文字は見分けない */
async function isProjectRepository(db: Db, container: { readonly project_id: string; readonly repository: string }, repository: string): Promise<boolean> {
  if (container.repository.toLowerCase() === repository.toLowerCase()) return true;
  return (await registeredOf(db, container.project_id, repository)) !== null;
}

/** サーバーが自分で行ったこと（前の答えの送り直し）を、主体 system で残す操作の記録の行。ownerId は、本人にだけ見せる依頼の持ち主 */
export type ResentAudit = (input: { readonly approvalId: string; readonly projectId: Id<"prj">; readonly ownerId: Id<"usr"> | undefined; readonly reasons: readonly string[] }) => TransactItem;

/** 送り直しの記録の理由（同じ問いへの前の答え） */
const REPEATED_QUESTION = "repeated_question";

/**
 * 同じ出所（マシン・コンテナ・リポジトリ）と要約値の問いへの、24 時間以内に届けた前の答え。無ければ null。
 * 索引は TTL で消えるまで遅れることがあるので、答えた時刻でも照らす
 */
async function previousAnswerOf(db: Db, key: { readonly machine_id: string; readonly container_id: string; readonly digest: string }, repository: string, nowMs: number): Promise<AnswerRow | null> {
  const marker = await load(db, answeredDigestCodec, answeredDigestKey(key), "local");
  const approval = marker === null ? null : await loadApproval(db, marker.row.project_id, marker.row.approval_id);
  if (approval === null || approval.row.state !== "answered" || approval.row.delivery !== "delivered" || approval.row.origin?.repository !== repository) return null;
  const answer = await load(db, answerCodec, answerKey({ project_id: approval.row.project_id, parent_id: approval.row.approval_id, answer_id: approval.row.answer_id ?? "" }), "decisions");
  return answer === null || nowMs - Date.parse(answer.row.answered_at) >= REPEAT_WINDOW_MS ? null : answer.row;
}

/** 前の答えを写した、サーバーが送り直す答え。答えた主体は system（利用者はマシンの持ち主） */
function resentAnswer(previous: AnswerRow, answerId: string, ownerId: string, now: string): Omit<AnswerRow, "incarnation" | "schema_version" | "project_id" | "parent_id"> {
  const { incarnation: _inc, schema_version: _schema, version: _version, answer_id: _answer, project_id: _project, parent_id: _parent, answered_by: _by, answered_at: _at, claimed_generation: _claimed, ndf_event_seqs: _seqs, head_sha: _head, ...kept } = previous;
  return { ...kept, version: 1, answer_id: answerId, answered_by: { kind: "system", user_id: ownerId }, answered_at: now };
}

/** 作ったばかりの依頼か、捌く者が人へ出したばかりの依頼を、行を読み直して知らせる。知らせられなくても元の書き込みは済んでいるので止めない（印が残り、次のハートビートが続ける） */
async function noticeNow(deps: AwaitDeps, key: Parameters<typeof openApprovalKey>[0], now: string, log: Logger): Promise<void> {
  const { db } = deps;
  try {
    const open = await load(db, openApprovalCodec, openApprovalKey(key), "decisions");
    const approval = open === null ? null : await loadApproval(db, open.row.project_id, open.row.approval_id);
    if (approval !== null) await noticeWhenAwaited(deps, approval, (projectId) => waitingApprovals(db, projectId), now, log);
  } catch (error) {
    log.error("人へ出した承認を知らせられない", { machine_id: key.machine_id, container_id: key.container_id, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** 受けた依頼の、出所と宛て先の欄。待たせる依頼にも、前の答えを送り直す依頼にも同じに書く */
type Asked = Pick<ApprovalRow, "project_id" | "gate" | "issue" | "pr" | "tracker" | "owner_only"> & { readonly origin: NonNullable<ApprovalRow["origin"]> };
type AskedApproval = Asked & Pick<ApprovalRow, "approval_id">;
/** 行に書く依頼の中身と時刻。material は request の材料の、伏せ字にしたもの */
type Draft = { readonly request: ApprovalRequest; readonly material: ApprovalMaterial; readonly clock: Clock; readonly now: string };

/**
 * 依頼の出所と宛て先。依頼のリポジトリは、セッションのリポジトリか、プロジェクトに登録したサブリポジトリ（同じコンテナの別のクローン。#1229）。
 * 登録していないリポジトリ（registered が偽）の依頼は、持ち主だけが読める（#3487）
 */
function askedOf(container: SessionContainerRow, { machine_id, user_id: owner_id }: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest, registered: boolean): Asked {
  const { container_id, repository } = request;
  return {
    project_id: container.project_id,
    gate: gateOf(request.step),
    origin: { owner_id, machine_id, container_id, repository },
    ...(request.issue === null ? {} : { issue: `${repository}#${request.issue}` }),
    ...(request.pr === null ? {} : { pr: request.pr }),
    ...(request.tracker === undefined ? {} : { tracker: request.tracker }),
    ...(registered ? {} : { owner_only: true }),
  };
}

/** 要求の承認を取り直す依頼には、前に人が承認した受け入れ条件を入れる（#2560） */
async function withEarlierCriteria(db: Db, { project_id, gate, issue, origin }: Asked, request: ApprovalRequest): Promise<ApprovalRequest> {
  if (gate !== "requirement" || issue === undefined) return request;
  return { ...request, material: await withApprovedCriteria(db, { projectId: project_id, issue, ownerId: origin.owner_id }, request.material) };
}

/** 前の答えを主体 system で送り直す依頼の書き込み */
function resentWrites(asked: AskedApproval, { request, clock, now }: Draft, previous: AnswerRow, resent: ResentAudit): TransactItem[] {
  const { project_id, approval_id, origin } = asked;
  const answer = resentAnswer(previous, newIdempotencyKey(clock), origin.owner_id, now);
  return [
    ...approvalItems({ ...asked, ...(request.issuer === undefined ? {} : { issuer: request.issuer }), answer_id: answer.answer_id }, request, now),
    putIfAbsent({ table: "decisions", item: rowToCreate(answerCodec, { ...answer, project_id, parent_id: approval_id }), onConflict: "rebuild" }),
    resent({ approvalId: approval_id, projectId: project_id as Id<"prj">, ownerId: soleReaderOf(asked), reasons: [REPEATED_QUESTION] }),
  ];
}

/** 人か捌く者を待つ依頼の書き込み。登録を待たせる依頼（hold）は、だれにも捌かせず、登録を頼む通知を持ち主へ 1 つ、依頼と一緒に作る */
async function waitingWrites(db: Db, container: SessionContainerRow, asked: AskedApproval, { request, material, clock, now }: Draft, previous: AnswerRow | null, hold: Hold | null): Promise<TransactItem[]> {
  // ワーカーとレフェリーの依頼は、バトラーかオーガナイザーがいれば捌く者を待たせ、人へは知らせない（人へ出たときに知らせる。#1385・#1445）
  const triage = await triageOnCreate(db, asked.origin.machine_id as Id<"mch">, container, request.issuer, isForPersonOnly(material) || hold !== null, clock.epochMs());
  // 前の答えを送り直した後にまた来た問いは、捌く者へ経緯を添える
  const repeated = previous?.answered_by.kind === "system" ? { repeated: true as const } : {};
  const marks = await approvalMarks(db, [{ before: null, next: { ...asked, ...triage, state: "waiting" } }], clock.epochMs());
  // 知らせる印は残し、登録した後に、答えられるようになったことを 1 回知らせる
  const notices = hold === null ? [] : await noticeOf(db, asked, material, asked.origin.owner_id, now, hold);
  return [...approvalItems({ ...asked, notice_pending: true, ...triage, ...repeated }, request, now, marks), ...notices];
}

/** 依頼を作るのに要るもの。resent は、前の答えを送り直したことを残す記録の行 */
type CreateContext = { readonly clock: Clock; readonly log: Logger; readonly resent: ResentAudit };

/** 承認を出したセッションと、依頼のリポジトリが登録されているか */
type AskedFrom = { readonly container: SessionContainerRow; readonly registered: boolean };

/** 承認を受けられるかを確かめる。そのマシンのセッションでなければ断り、登録していないリポジトリの承認（質問と検証依頼のほか）は待たせる（#3493）。何も書かない */
const checkApproval = (db: Db, { machine_id }: Pick<MachineRow, "machine_id">, { container_id, repository, step }: ApprovalRequest): Promise<CheckedRequest<AskedFrom>> =>
  checkRequest({
    read: async () => {
      const container = (await load(db, sessionContainerCodec, sessionContainerKey({ machine_id, session_id: container_id }), "local"))?.row;
      return container === undefined ? null : { container, registered: await isProjectRepository(db, container, repository) };
    },
    canSee: ({ container }) => container.machine_id === machine_id,
    judge: async ({ registered }) => (registered || isQuestion(gateOf(step)) ? null : HOLD_CAUSE),
  });

/**
 * 承認資料を受けて依頼を作る。checked は checkApproval の結果で、断る要求では依頼を作らない。プロジェクトは、セッションを始めたときに決まっている。応答を失った送り直しには、依頼を書かず、PR のチェックだけを付け直して、今の状態の結果を返す。
 * 登録していないリポジトリの承認は、待たせている依頼（holdOf）として残し、理由と次にすることを返す。
 * どの依頼も知らせる印を付けて作り、人を待つ依頼はすぐ通知の行を作って印を消す。捌く者を待つ依頼は、捌く者が人へ出したときに知らせる（triagesNoticed）。ほかは、人を待つようになったときにハートビートが知らせる。
 * 同じ出所と要約値の問いに 24 時間以内の答え（人・バトラー・オーガナイザー）があれば、人に限るものを除き、その答えを主体 system で 1 回だけ送り直す。
 * 送り直した後にまた来たら、経緯の印（repeated）を付けて、ふつうの依頼と同じく捌く者へ回す
 */
async function createApproval(deps: AwaitDeps & { readonly github: Github }, machine: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest, checked: CheckedRequest<AskedFrom>, { clock, log, resent }: CreateContext): Promise<"recorded" | Refusal> {
  const { db, github } = deps;
  const { container_id, repository, digest } = request;
  const { machine_id } = machine;
  if (checked.found === null) return checked.answer;
  const { container, registered } = checked.found;
  const hold = checked.answer === null ? null : HOLD;
  const openKey = { machine_id, container_id, digest };
  const received = askedOf(container, machine, request, registered);
  const { project_id, gate } = received;
  // 本番へ出す承認を待ち始めた PR は、人が承認するまでチェックを成功にしない。
  // 依頼を書いた要求がチェックを付ける前に途切れることがあるので、行が既にある送り直しでも付ける。登録を待たせている間は付けられない
  const syncCheck = (approval_id: string) => syncMergeCheckOf(github, db, { ...received, approval_id }, log);
  const existing = async (): Promise<"recorded" | Hold | null> => {
    const open = await load(db, openApprovalCodec, openApprovalKey(openKey), "decisions");
    if (open === null) return null;
    const approval = await loadApproval(db, open.row.project_id, open.row.approval_id);
    const held = approval === null ? null : await holdOf(db, approval.row);
    if (held !== null) return held;
    await syncCheck(open.row.approval_id);
    return "recorded";
  };
  const before = await existing();
  if (before !== null) return before;
  const now = clock.iso();
  const approval_id = newId("apr", clock);
  const asked = { ...received, approval_id };
  const filled = await withEarlierCriteria(db, received, request);
  const draft: Draft = { request: filled, material: cleanMaterial(filled.material), clock, now };
  const openItem = putIfAbsent({ table: "decisions", item: rowToCreate(openApprovalCodec, { ...openKey, version: 1, approval_id, project_id }), onConflict: "rebuild" });
  const previous = await previousAnswerOf(db, openKey, repository, clock.epochMs());
  // 前の答えの使い回しで、人に限る承認（要求・リリース・取り返しのつかない操作など）と、登録を待たせている承認を代えない
  const resend = hold === null && previous !== null && previous.answered_by.kind !== "system" && organizerMayAnswer(gate, draft.material);
  const writes = resend ? resentWrites(asked, draft, previous, resent) : await waitingWrites(db, container, asked, draft, previous, hold);
  const written = await writeAtomically(db, [openItem, ...writes, frontWatchWrite(machine)], log);
  if (written.ok) {
    if (hold === null) await syncCheck(approval_id);
    // 出し直した依頼の前の依頼と、待つ実行の無い依頼を閉じる
    await cancelUnwaited(db, project_id, clock.epochMs(), log);
    await noticeNow(deps, openKey, now, log);
    return hold ?? "recorded";
  }
  // 並んだ同じ要求が先に書いていれば、印がある。どちらでもなければ、マシンに送り直させる
  const concurrent = await existing();
  if (concurrent !== null) return concurrent;
  throw new Error("セッションの承認の依頼を書けない");
}

type Answered =
  | { readonly answer: Loaded<AnswerRow>; readonly word: "approved" | "request_changes"; readonly questionId: null }
  | { readonly answer: Loaded<AnswerRow>; readonly word: "reply" | VerifyWord; readonly questionId: string; readonly revision: number | undefined };

const isVerifyWord = (word: string): word is VerifyWord => (VERIFY_WORDS as readonly string[]).includes(word);

/** 依頼に確定した答えと、回答なら判断資料か検証依頼の材料から引いた質問の ID と直しの番号。マシンへ渡せる答えでなければ null */
async function answeredOf(db: Db, row: ApprovalRow): Promise<Answered | null> {
  const { project_id, approval_id, answer_id = "" } = row;
  const answer = await load(db, answerCodec, answerKey({ project_id, parent_id: approval_id, answer_id }), "decisions");
  if (answer === null) return null;
  const { word } = answer.row;
  if (word === "approved" || word === "request_changes") return { answer, word, questionId: null };
  if (word !== "reply" && !isVerifyWord(word)) return null;
  const material = await readMaterial(db, approval_id);
  const question = word === "reply" ? material.ask : material.verify;
  return question === undefined ? null : { answer, word, questionId: question.question_id, revision: question.revision };
}

/** 答えに付ける欄のうち、受け取るマシンが読めるもの。知らない欄を付けると、マシンは応答の全体を読めない */
type ReadableFields = { readonly answeredAt: boolean; readonly revision: boolean };

/** 答えを、マシンへ渡す指示にする。利用者のテーブルは読まない（マシンの API の関数に権限が無い）。呼び名の無い行は、利用者の ID で渡す */
function instructionOf(row: ApprovalRow, origin: NonNullable<ApprovalRow["origin"]>, answered: Answered, readable: ReadableFields): ApprovalAnswer {
  const { answer_id = "", issue, material_digest: digest } = row;
  const place = { answer_id, container_id: origin.container_id, repository: origin.repository, issue: issue === undefined ? null : numberOf(issue), digest, ...(readable.answeredAt ? { answered_at: answered.answer.row.answered_at } : {}) };
  if (answered.questionId === null) return { ...place, kind: "approval", word: answered.word, reason: answered.answer.row.reason ?? null };
  const { answer, word, questionId, revision } = answered;
  const read = readable.revision && revision !== undefined ? { revision } : {};
  const { answered_by, answered_by_name: by = answered_by.user_id, step, substitution } = answer.row;
  // 検証依頼の答えは、NDF の回答の名前で渡し、「期待と違う」には違った手順の番号を、代えた受け入れテストには代えたことを添える
  if (word !== "reply") return { ...place, kind: "ask", question_id: questionId, option: NDF_VERIFY_OPTIONS[word], note: answer.row.reason ?? null, by, ...(word === "different" && step !== undefined ? { step } : {}), ...(substitution === undefined ? {} : { substitution }), ...read };
  return { ...place, kind: "ask", question_id: questionId, option: answer.row.option ?? null, note: answer.row.reason ?? null, by, ...read };
}

type Delivering = { readonly row: ApprovalRow; readonly origin: NonNullable<ApprovalRow["origin"]>; readonly answered: Answered };

/** 1 件の依頼の、マシンへ渡す答え。渡し中にしてから返す。渡す答えが無ければ null */
async function startDelivery(db: Db, open: OpenApprovalRow, nowMs: number, log: Logger): Promise<Delivering | null> {
  const approval = await loadApproval(db, open.project_id, open.approval_id);
  const origin = approval?.row.origin;
  if (approval === null || origin === undefined || !undelivered(approval.row)) return null;
  const answered = await answeredOf(db, approval.row);
  if (answered === null) return null;
  if (approval.row.delivery === "pending") {
    const next: ApprovalRow = { ...approval.row, delivery: "delivering" };
    if (!(await writeAtomically(db, await replaceApprovals(db, [{ read: approval, next }], nowMs), log)).ok) return null;
  }
  return { row: approval.row, origin, answered };
}

/** 渡し中にした答えを、マシンへ渡す指示にする。承認の答えは、NDF がマージへ進む前に、PR のチェックを付け直す */
async function deliverAnswer(github: Github, db: Db, { row, origin, answered }: Delivering, readable: ReadableFields, log: Logger): Promise<ApprovalAnswer> {
  // 付けられなければ、届くまで答えを返すたびに付け直す
  if (answered.word === "approved") await syncMergeCheckOf(github, db, row, log);
  return instructionOf(row, origin, answered, readable);
}

/** 確定した答え。待ちが解けるまで、同じ答えを何度でも返す。作れない答えは飛ばし、ほかの答えを止めない（次のハートビートがまた知らせる） */
async function approvalAnswers(github: Github, db: Db, machineId: string, readable: ReadableFields, nowMs: number, log: Logger): Promise<ApprovalAnswer[]> {
  const failures: { approval_id: string; error: string }[] = [];
  // 一時停止中と停止中のセッションの答えは、行に残したまま、再開してから渡す
  const held = await answerHeldSessions(db, machineId);
  const open = (await openRows(db, machineId)).filter(({ row }) => !held.has(row.container_id));
  const guarded = async <T>(approval_id: string, work: () => Promise<T | null>): Promise<T | null> => {
    try {
      return await work();
    } catch (error) {
      failures.push({ approval_id, error: error instanceof Error ? error.name : "unknown" });
      return null;
    }
  };
  // 1 件ずつ渡し中にする。どれも同じ PC の印の行を進めるので、並べて書くと互いに衝突する
  const delivering: Delivering[] = [];
  for (const { row } of open) {
    const started = await guarded(row.approval_id, () => startDelivery(db, row, nowMs, log));
    if (started !== null) delivering.push(started);
  }
  // 並べて作る。GitHub が応答しないとき、チェックを待つ時間（MERGE_CHECK_WAIT_MS）が答えの件数だけ積み上がって関数が時間切れになるのを防ぐ
  const answers = await Promise.all(delivering.map((one) => guarded(one.row.approval_id, () => deliverAnswer(github, db, one, readable, log))));
  if (failures.length > 0) log.error("マシンへ渡す答えを作れない", { machine_id: machineId, failed_count: failures.length, samples: failures.slice(0, 10) });
  return answers.filter((answer) => answer !== null).slice(0, APPROVAL_ANSWERS_MAX);
}

/**
 * 渡せなかった答え。依頼を理由と一緒に待ちへ戻し、もう一度答えられるようにする。渡す間にセッションが止まって打てなかった答えは戻さず、再開してから渡し直す（#3677）。
 * 前の答えを送り直した依頼は、だれが捌くかを決めずに作ったので（triage が無い）、戻すときにふつうの依頼と同じ決め方で決める。
 * 受け入れテストの検証依頼は送り直さず、作ったときに人へ出すと決めているので、ここでは決め直さない
 */
async function answerFailed(db: Db, machineId: MachineRow["machine_id"], result: ApprovalAnswerResult, now: string, log: Logger): Promise<"recorded" | "closed"> {
  const open = await load(db, openApprovalCodec, openApprovalKey({ machine_id: machineId, container_id: result.container_id, digest: result.digest }), "decisions");
  const approval = open === null ? null : await loadApproval(db, open.row.project_id, open.row.approval_id);
  if (approval === null || approval.row.state !== "answered" || approval.row.answer_id !== result.answer_id) return "closed";
  const container = await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: result.container_id }), "local");
  if (result.reason === "launch_failed" && container !== null && isAnswerHeld(container.row)) {
    const waits: ApprovalRow = { ...approval.row, delivery: "pending" };
    if (!(await writeAtomically(db, await replaceApprovals(db, [{ read: approval, next: waits }], Date.parse(now)), log)).ok) throw new Error("答えを再開まで待たせることを書けない");
    return "recorded";
  }
  const triage = container === null || approval.row.triage !== undefined ? {} : await triageOnCreate(db, machineId as Id<"mch">, container.row, approval.row.issuer, false, Date.parse(now));
  const next: ApprovalRow = { ...returnedRow(approval.row, result, now), ...triage };
  if (!(await writeAtomically(db, await replaceApprovals(db, [{ read: approval, next }], Date.parse(now)), log)).ok) throw new Error("答えを渡せなかったことを書けない");
  return "recorded";
}


/** 捌く者の返しを当て、人へ出した依頼は、次のハートビートを待たずに知らせる（#2289） */
async function triagesNoticed(deps: AwaitDeps, machine: Pick<MachineRow, "machine_id" | "user_id">, items: readonly ApprovalTriage[], context: TriageContext): Promise<ApprovalTriageResult[]> {
  const results = await applyTriages(deps.db, machine, items, context);
  for (const [index, { action, container_id, digest }] of items.entries()) {
    if (action !== "escalate" || results[index]?.result !== "recorded") continue;
    await noticeNow(deps, { machine_id: machine.machine_id, container_id, digest }, context.clock.iso(), context.log);
  }
  return results;
}

/** 登録を解除したマシンの、待っている依頼を取り消す */
export async function closeMachineApprovals(db: Db, machineId: string, nowMs: number, log: Logger): Promise<void> {
  for (const found of await openApprovals(db, machineId)) {
    // 消した PC の印の行を作り直さないよう、番号を進めない
    const writes = (await closeWrites(db, found, false, nowMs)).map((item) => ({ ...item, marks: [] }));
    await writeAtomically(db, writes, log);
  }
}

/** エンドポイント machine が、照合と記録の確定の後に呼ぶ部品の組（malformedAsks だけは、確定と一緒に書くものを返す）。github は、承認のチェックを付けるときだけ使う */
export const createApprovalMachineRoutes = ({ github, ...flags }: { readonly github: Github } & Pick<AwaitDeps, "flags">) => ({
  heartbeat: (db: Db, input: Parameters<typeof approvalsHeartbeat>[1]) => approvalsHeartbeat({ db, github, ...flags }, input),
  settleMark: settleMachineMark,
  malformedAsks: malformedAsksHeartbeat,
  check: checkApproval,
  create: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest, checked: CheckedRequest<AskedFrom>, context: CreateContext) => createApproval({ db, github, ...flags }, machine, request, checked, context),
  answers: (db: Db, machineId: string, readable: ReadableFields, nowMs: number, log: Logger) => approvalAnswers(github, db, machineId, readable, nowMs, log),
  answerFailed,
  answersOnStop,
  // バトラーかオーガナイザーの返し（#1385・#1445）
  triages: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, items: readonly ApprovalTriage[], context: TriageContext) => triagesNoticed({ db, ...flags }, machine, items, context),
});
export type ApprovalMachineRoutes = ReturnType<typeof createApprovalMachineRoutes>;
