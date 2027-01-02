import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { type RepositoryFacts, SESSION_PROBLEM_TEXT_MAX, SESSION_SECRETS_MAX, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import type { Id } from "@nd-factory/core/ids";
import { redact } from "@nd-factory/core/redact";
import { readMachine } from "../../machines/rows.ts";
import { type AskAudit, askConversationWrites, conversationOf } from "../queue-asks.ts";
import { readSessions } from "../rows.ts";
import { deletedWrites, purgeSession } from "../session-deletions.ts";
import { addedSecrets, secretsGivenText } from "../session-secrets.ts";
import { afterRestartStop, isRestartCancelled, restartEnd } from "../session-restarts.ts";
import { withoutTexts } from "../handovers.ts";
import { type BranchesWrite, maySplitBranches, reportedBranches } from "../session-branches.ts";
import { failedMoveWrites, openSourceOf } from "../session-moves.ts";
import type { EditorAccess } from "../editors.ts";
import { closeLinks } from "../relay-links.ts";
import { type Patch, patched, readContainer } from "./rows.ts";
import { allowedRepository } from "./starts.ts";

// nd ランタイムからの報告を行に写す

const ENDED: Patch = { step: null, problem: null, instruction: null };

// 知らせごとの、当てられる指示の種類。載っていない知らせ（段階と失敗）は、どの指示にも当てる
const REPORT_INSTRUCTION: Partial<Record<SessionReport["kind"], readonly SessionContainerRow["instruction"][]>> = { running: ["start", "unpause"], stopped: ["stop"], deleted: ["delete"], unsaved: ["delete"], pushed: ["push"], run_started: ["run"], handed: ["hand"], paused: ["pause"] };

type ReportOf<K extends SessionReport["kind"]> = Extract<SessionReport, { kind: K }>;

// 知らせの理由。文は伏せ字にして長さを切る
const problemOf = ({ code, text }: ReportOf<"failed">["problem"]) => ({ code, text: (redact(text) as string).slice(0, SESSION_PROBLEM_TEXT_MAX) });

// 動いた知らせ
function afterRunning(row: SessionContainerRow, report: ReportOf<"running">, now: string): Patch {
  // 凍った所から続いただけで、渡した組も用意したイメージも変わらない
  if (row.instruction === "unpause") return { ...ENDED, state: "running", unpaused_at: now };
  // 始めるときに今の組をすべて置いた。後から足したものは、ここからの差を知らせる
  return { ...ENDED, state: "running", secrets_placed: { revision: row.secrets_revision ?? 0, secret_ids: row.secret_ids ?? [] }, ...(report.live_secrets === true ? { live_secrets: true as const } : {}), ...(report.project_image === undefined ? {} : { project_image: report.project_image }), ...(report.docker_problem === undefined ? {} : { docker_problem: report.docker_problem }) };
}

// 止まった知らせ。再起動を取りやめた理由は残す
function afterStopped(row: SessionContainerRow, report: ReportOf<"stopped">): Patch {
  return { ...ENDED, state: "stopped", problem: isRestartCancelled(row) ? row.problem : null, unsaved: report.unsaved ?? null, ...(report.left === undefined ? {} : { stop_left: report.left }), ...(report.local_env === undefined ? {} : { stopped_local_env: report.local_env }) };
}

// 相談の文を Issue にした結果の知らせ。渡した文は行に残さない
function afterHanded(row: SessionContainerRow, report: ReportOf<"handed">): Patch | null {
  return row.handover === undefined ? null : { ...ENDED, handover: { ...withoutTexts(row.handover), state: report.problem === null ? "created" : "failed", urls: report.urls, problem: report.problem === null ? null : problemOf(report.problem) } };
}

// push が済んだ知らせ
const afterPushed = (row: SessionContainerRow): Patch | null => (row.push === undefined ? null : { ...ENDED, push: { ...row.push, state: "pushed", problem: null } });

// 続きを始めた知らせ
const afterRunStarted = (row: SessionContainerRow, now: string): Patch | null => (row.continued_run === undefined ? null : { ...ENDED, continued_run: { ...row.continued_run, state: "started", problem: null, at: now } });

// 知らせを行に当てる。指示の種類と合わない知らせは null
function afterReport(row: SessionContainerRow, report: SessionReport, now: string): Patch | "deleted" | null {
  const required = REPORT_INSTRUCTION[report.kind];
  if (required !== undefined && !required.includes(row.instruction)) return null;
  switch (report.kind) {
    case "step":
      return { step: report.step };
    case "paused":
      return { ...ENDED, state: "paused" };
    case "running":
      return afterRunning(row, report, now);
    case "stopped":
      return afterStopped(row, report);
    case "deleted":
      return "deleted";
    case "unsaved":
      return { ...ENDED, state: report.state, unsaved: report.unsaved };
    case "pushed":
      return afterPushed(row);
    case "handed":
      return afterHanded(row, report);
    case "run_started":
      return afterRunStarted(row, now);
    case "failed":
      return afterFailed(row, report, now);
    case "secrets_placed":
      return null;
  }
}

/** 後から渡したシークレットを会話へ知らせるのに要るもの。userId はマシンの持ち主、clock は会話への文の ID と時刻、audit は知らせたことを残す操作の記録の行 */
export type SecretsGivenNotice = { readonly userId: string; readonly clock: Clock; readonly audit: AskAudit };

/**
 * 動いているセッションへ後から渡した組を置けた知らせ（secrets.md の「届ける道」「会話への知らせ」）。置けた版を行に残し、足したもの（addedSecrets）の名前・種類・用途を、
 * オーガナイザーとバトラーの今の会話へ、仕組みが組んだ文（出所 secrets_given）で送り、知らせた ID を行に足す。行の今の版と違う知らせ（置いた後にまた足した）は受けず、次の届け直しで知らせる
 */
async function placedSecrets(db: Db, row: SessionContainerRow, report: ReportOf<"secrets_placed">, nowMs: number, notice: SecretsGivenNotice | undefined, branchesOf: () => Promise<BranchesWrite>): Promise<"recorded" | "closed"> {
  if (row.state !== "running" || row.secrets_revision !== report.revision || (row.secrets_placed?.revision ?? 0) >= report.revision) return "closed";
  const given = notice === undefined ? { rows: [], remaining: 0 } : await addedSecrets(db, notice.userId, row);
  const added = given.rows.map((secret) => secret.secret_id);
  const noticed = row.secrets_noticed ?? [];
  const writes: TransactItem[] = [];
  let sent = false;
  const text = secretsGivenText(given, noticed, report.missing_clis, report.cli_failures);
  if (notice !== undefined && text !== null) {
    const sessions = await readSessions(db, row.machine_id as Id<"mch">);
    const conversations = (["organizer", "butler"] as const).flatMap((role) => conversationOf(row, sessions, nowMs, role) ?? []);
    sent = conversations.length > 0;
    writes.push(...conversations.flatMap((conversation) => askConversationWrites({ machineId: row.machine_id as Id<"mch">, conversation, text, origin: "secrets_given", clock: notice.clock, audit: notice.audit })));
  }
  const told = sent ? { secrets_noticed: [...noticed.filter((id) => !added.includes(id)), ...added].slice(-SESSION_SECRETS_MAX) } : {};
  const branches = await branchesOf();
  writes.push(...branches.writes, patched(row, { ...branches.patch, secrets_placed: { revision: report.revision, secret_ids: row.secret_ids ?? [], ...(row.consultation === undefined || row.secrets_revised_at === undefined ? {} : { at: row.secrets_revised_at }) }, ...told }, new Date(nowMs).toISOString()));
  if (!(await writeAtomically(db, writes)).ok) throw new Error("セッションのコンテナの行の書き込みが外れた");
  return "recorded";
}

// 失敗の知らせを行に当てる
function afterFailed(row: SessionContainerRow, report: ReportOf<"failed">, now: string): Patch | null {
  const problem = problemOf(report.problem);
  // push の失敗では、セッションは動いたままである
  if (row.instruction === "push") return row.push === undefined ? null : { ...ENDED, push: { ...row.push, state: "failed", problem } };
  // 渡せなくても、セッションは動いたままである
  if (row.instruction === "hand") return row.handover === undefined ? null : { ...ENDED, handover: { ...withoutTexts(row.handover), state: "failed", problem } };
  // 続きを始められなくても、セッションは動いたままである
  if (row.instruction === "run") return row.continued_run === undefined ? null : { ...ENDED, continued_run: { ...row.continued_run, state: "failed", problem, at: now } };
  // 一時停止と、そこからの再開に失敗したら、nd ランタイムは元の形へ戻している。戻せなかったときは、ハートビートの実際の状態で行を合わせる
  if (row.instruction === "pause") return { ...ENDED, state: "running", problem };
  if (row.instruction === "unpause") return { ...ENDED, state: "paused", problem };
  const { waiting, capacity } = report.problem;
  return { state: "failed", step: report.step, problem: { ...problem, ...(capacity === undefined ? {} : { capacity }), ...(waiting === undefined ? {} : { waiting: { resumes: row.start_automatic === true } }) }, instruction: null };
}

// 再起動の途中に止まった知らせを受けたら、止めている間に変わりうる席・プロジェクト・使用するチームを今の値で照らす（session-restarts.md）
async function restartChecked(db: Db, row: SessionContainerRow, after: Patch, userId: string | undefined, now: string): Promise<Patch> {
  if (after.state !== "stopped") return after;
  const machine = userId === undefined ? null : await readMachine(db, userId as Id<"usr">, row.machine_id as Id<"mch">);
  const allowed = machine === null ? { reason: "not_found" } : await allowedRepository(db, machine, row.project_id, row.repository);
  return afterRestartStop(row, after, allowed, now) as Patch;
}

// 知らせ 1 つの後に、行へ当てる変更。前の世代の指示と、もう終わった指示の知らせは null
async function reportedChange(db: Db, row: SessionContainerRow, report: SessionReport, userId: string | undefined, now: string): Promise<Patch | "deleted" | null> {
  if (row.generation !== report.generation || row.instruction === null) return null;
  const reported = afterReport(row, report, now);
  if (reported === null || reported === "deleted") return reported;
  const checked = row.restart_at === undefined ? reported : await restartChecked(db, row, reported, userId, now);
  // 移動済みの行は、止めても消しそこねても移動済みのままにする
  return row.moved_to === undefined || checked.state === undefined ? checked : { ...checked, state: "moved" };
}

// 動いたか失敗した知らせの、まだ起こしてよいかを確かめていない移す元。無ければ null
const reportedSource = async (db: Db, row: SessionContainerRow, report: SessionReport): Promise<SessionContainerRow | null> => (report.kind === "running" || report.kind === "failed" ? await openSourceOf(db, row) : null);

// 知らせで行から消す印。再起動の印は、状態の変わる知らせ（止まった・失敗）で消す。支度の段階の知らせでは残す（消すと、止まった後に再開しない）
function endedMarks(row: SessionContainerRow, report: SessionReport, after: Patch): (keyof Patch)[] {
  const marks: (keyof Patch)[] = [];
  // 一時停止からの再開は、始めたときの印を変えない
  if (row.instruction === "unpause") return marks;
  if (report.kind === "running" && report.live_secrets !== true && row.live_secrets === true) marks.push("live_secrets");
  if (report.kind === "running" && report.project_image === undefined && row.project_image !== undefined) marks.push("project_image");
  if (report.kind === "running" && report.docker_problem === undefined && row.docker_problem !== undefined) marks.push("docker_problem");
  if (row.restart_at !== undefined && after.state !== undefined) marks.push("restart_at");
  return marks;
}

// 動いた知らせが添えたリポジトリの値。凍った所から続いただけなら、クローンを確かめ直していないので使わない
const factsOf = (row: SessionContainerRow, report: SessionReport): RepositoryFacts | undefined => (report.kind === "running" && row.instruction !== "unpause" ? report.repository : undefined);

// 消さない知らせの書き込み。移す先の失敗は、移す元の行と一緒に書く
const changedWrites = (row: SessionContainerRow, report: SessionReport, after: Patch, source: SessionContainerRow | null, { patch, writes }: BranchesWrite, now: string): readonly TransactItem[] => [
  ...(source === null ? [patched(row, { ...after, ...patch }, now, endedMarks(row, report, after))] : failedMoveWrites(source, row, { step: after.step ?? null, problem: after.problem ?? null, ...patch }, now)),
  ...writes,
];

// 受けた知らせを 1 つずつ書く。前の世代の指示と、もう終わった指示の知らせは closed で返す。並んだ書き込みに外れたら投げる（マシンが同じ要求を送り直す）
export async function sessionReportsCreate(db: Db, machineId: Id<"mch">, reports: readonly SessionReport[], nowMs: number, editors?: EditorAccess, notice?: SecretsGivenNotice, log?: Logger, stableReads = 0): Promise<("recorded" | "closed")[]> {
  const now = new Date(nowMs).toISOString();
  // 持ち主の分からない呼び出しでは、書く形を選べないので前の形のまま書く
  const maySplit = notice === undefined ? async () => ({ kind: "none" as const }) : maySplitBranches({ db, stableReads, ...(log === undefined ? {} : { log }) }, notice.userId);
  const record = async (report: SessionReport): Promise<"recorded" | "closed"> => {
    const row = await readContainer(db, machineId, report.session_id);
    if (row === null) return "closed";
    // 置けた知らせは指示に当てない。動いている間に届く
    if (report.kind === "secrets_placed") return row.generation === report.generation ? await placedSecrets(db, row, report, nowMs, notice, () => reportedBranches(row, undefined, maySplit)) : "closed";
    const after = await reportedChange(db, row, report, notice?.userId, now);
    const source = await reportedSource(db, row, report);
    // 起こしてよいかを確かめていない移す先の、動いた知らせは受けない
    if (after === null || (source !== null && report.kind === "running")) return "closed";
    const isDeleted = after === "deleted";
    if (isDeleted) await purgeSession(db, row, notice?.userId);
    const items = isDeleted ? deletedWrites(row) : changedWrites(row, report, after, source, await reportedBranches(row, factsOf(row, report), maySplit), now);
    if (!(await writeAtomically(db, items)).ok) throw new Error("セッションのコンテナの行の書き込みが外れた");
    const ended = isDeleted ? null : restartEnd(row, after);
    if (ended !== null) log?.warn("再起動したセッションが、再開せずに止まったままになった", { machine_id: machineId, session_id: row.session_id, force: row.force === true, ...ended });
    // 止まった・消えた・動かなくなったセッションのエディターと手元の Chrome への接続を切る（停止の経路によらない）。一時停止では切らない
    if (isDeleted || (after.state !== undefined && after.state !== "running" && after.state !== "paused")) await closeLinks({ access: editors, db, nowMs, log }, machineId, (opener) => opener.session_id === report.session_id, "session");
    return "recorded";
  };
  const results: ("recorded" | "closed")[] = [];
  for (const report of reports) results.push(await record(report));
  return results;
}
