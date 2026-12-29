import { assignmentCodec, projectCodec, type ProjectRow, TRANSFER_PENDING } from "@nd-factory/contracts/rows/projects";
import type { Clock } from "@nd-factory/core/clock";
import { cond, type Condition, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import { isSelf } from "@nd-factory/core/auth";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { activeSessions, stopTransferSessions } from "../local/project-sessions.ts";
import { failed, pageOf } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import { isSolo, readTeam } from "../teams/teams.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { withoutCloudFederation } from "./cloud-federation.ts";
import { primaryClaim } from "./primary-repository.ts";
import { projectPurgeMark } from "./purge-mark.ts";
import { type Loaded, loadProject, ownedProject, ownedTeam, repositoriesOf } from "./rows.ts";

// project_transfers.list・create・accept・delete と projects.archive、定期の処理が呼ぶ移しの続き。
// 流れは docs/nd-factory/detail/projects.md の「割り当てを変える流れ」にある

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

type Transfer = { readonly id: string; readonly toTeamId: Id<"team">; readonly confirmedBy: string; readonly createdAt: string; readonly withdrawn: boolean };

function transferOf(row: ProjectRow): Transfer | null {
  const { transfer_in_progress: id, transfer_to_team_id: toTeamId, transfer } = row;
  if (id === undefined || toTeamId === undefined || transfer === undefined) return null;
  return { id, toTeamId: toTeamId as Id<"team">, confirmedBy: transfer.confirmed_by, createdAt: transfer.created_at, withdrawn: transfer.withdrawn_at !== undefined };
}

// 移しの途中の状態。止め終えたかは、動いているセッションの数で決まる
const stateOf = (transfer: Transfer, running: number): "stopping" | "waiting" | "withdrawn" => (transfer.withdrawn ? "withdrawn" : running > 0 ? "stopping" : "waiting");

const runningOf = async (db: Db, row: ProjectRow): Promise<number> => (await activeSessions(db, row)).length;

const teamNameOf = async (db: Db, teamId: Id<"team">): Promise<string> => (await readTeam(db, teamId))?.row.name ?? teamId;

export async function transferViewOf(db: Db, row: ProjectRow, running: number) {
  const transfer = transferOf(row);
  if (transfer === null) return null;
  return { transfer_id: transfer.id, to_team_id: transfer.toTeamId, to_team_name: await teamNameOf(db, transfer.toTeamId), state: stateOf(transfer, running), created_at: transfer.createdAt };
}

// 移しの列を外した行
function withoutTransfer(row: ProjectRow): ProjectRow {
  const { transfer_in_progress: _id, transfer_pending: _pending, transfer_to_team_id: _to, transfer: _transfer, ...rest } = row;
  return rest;
}

// 受け入れた後の行。前のチームの共有文書を新しいチームに黙って見せず、前のチームのクラウドを使わせないよう、置き場とクラウドの連携も外す
function accepted(row: ProjectRow, teamId: Id<"team">, assignId: string): ProjectRow {
  const { shared_documents: _place, ...rest } = withoutCloudFederation(withoutTransfer(row));
  return { ...rest, current_team_id: teamId, current_assign_id: assignId };
}

// 割り当てを外した行。クラウドの連携も外す
function unassigned(row: ProjectRow): ProjectRow {
  const { current_team_id: _team, current_assign_id: _assign, ...rest } = withoutCloudFederation(row);
  return rest;
}

const replaceProject = (read: Loaded<ProjectRow>, next: ProjectRow, extra?: Condition, onConflict: TransactItem["onConflict"] = "version_mismatch"): TransactItem =>
  replaceRead({ table: "projects", codec: projectCodec, read, next, ...(extra === undefined ? {} : { extra }), onConflict });

// 移しの途中のプロジェクト。索引は候補を出すだけで、行を強い整合で読み直す（決定 14）
async function transferring(db: Db, toTeamId?: Id<"team">): Promise<Loaded<ProjectRow>[]> {
  const candidates: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  const sort = toTeamId === undefined ? {} : { sort: { column: "transfer_to_team_id", op: "=", value: toTeamId } as const };
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.queryIndex("projects", "transfers", { partition: { column: "transfer_pending", value: TRANSFER_PENDING }, ...sort }, { startKey });
    candidates.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  const projects = await Promise.all(candidates.map((c) => loadProject(db, String(c["project_id"]))));
  return projects.flatMap((p) => {
    const transfer = p === null ? null : transferOf(p.row);
    return p !== null && transfer !== null && (toTeamId === undefined || transfer.toTeamId === toTeamId) ? [p] : [];
  });
}

/** 移す先のチームに届いている、その ID の移しの途中のプロジェクト。無いか取り下げていれば null */
export async function incomingTransferOf(db: Db, teamId: Id<"team">, transferId: string): Promise<Loaded<ProjectRow> | null> {
  const project = (await transferring(db, teamId)).find((p) => p.row.transfer_in_progress === transferId);
  return project === undefined || transferOf(project.row)?.withdrawn !== false ? null : project;
}

// 移す先のチームに届いた移し。受け入れの前は、持ち主の本人にだけ名前を見せる
export const transfersListHandler =
  (_deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly team_id: Id<"team">; readonly limit?: number; readonly cursor?: string };
    if (!isSelf(ctx.principal) || ctx.authz.role !== "owner") return { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    const incoming = (await transferring(ctx.db, item.team_id)).flatMap(({ row }) => {
      const transfer = transferOf(row);
      const from = row.current_team_id as Id<"team"> | undefined;
      return transfer === null || transfer.withdrawn || from === undefined ? [] : [{ row, transfer, from }];
    });
    const page = pageOf(incoming, (i) => i.transfer.id, item);
    const items = await Promise.all(
      page.items.map(async ({ row, transfer, from }) => ({
        transfer_id: transfer.id,
        project_id: row.project_id,
        project_name: row.name,
        from_team_id: from,
        from_team_name: await teamNameOf(ctx.db, from),
        to_team_id: transfer.toTeamId,
        state: stateOf(transfer, await runningOf(ctx.db, row)),
        version: row.version,
        created_at: transfer.createdAt,
      })),
    );
    return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
  };

// 移しの途中は、次の移しもアーカイブも始めない（I20）
const blockedBy = (row: ProjectRow): string | null => (row.transfer_in_progress !== undefined ? "project_transfer_in_progress" : null);

// 移しの印を先に書き、確定した後にセッションを止める。逆の順では、間に始まったセッションが停止から漏れる
export const transfersCreateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly to_team_id: Id<"team">; readonly version: number };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { row } = owned.project;
    const blocked = blockedBy(row);
    if (blocked !== null) return refuse(409, blocked);
    if (row.version !== item.version) return refuse(409, "version_mismatch");
    if (item.to_team_id === owned.teamId) return refuse(400, "item_invalid");
    // 席の無いチームは、無いチームと同じ応答にする
    if ((await seatOf(ctx.db, item.to_team_id, owned.person)) === null) return refuse(404, "not_found");
    if ((await isSolo(ctx.db, owned.teamId)) || (await isSolo(ctx.db, item.to_team_id))) return refuse(409, "team_solo");
    const transferId = newId("trf", deps.clock);
    const now = deps.clock.iso();
    const next: ProjectRow = { ...row, transfer_in_progress: transferId, transfer_pending: TRANSFER_PENDING, transfer_to_team_id: item.to_team_id, transfer: { confirmed_by: owned.person, created_at: now } };
    return {
      result: { ok: true, item: { transfer_id: transferId, project_id: item.project_id } },
      writes: [replaceProject(owned.project, next), owned.seatCheck],
      afterCommit: () => stopTransferSessions(ctx.db, { project_id: item.project_id, transfer_id: transferId }, now, deps.log),
    };
  };

// 移す間はセッションを始められないので、止め終えたことを読んだ後に、同じ移しの途中であることを割り当ての差し替えの条件で照らす
export const transfersAcceptHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly transfer_id: string; readonly team_id: Id<"team">; readonly version: number };
    const owned = await ownedTeam(ctx, item.team_id);
    if (!owned.ok) return owned.refused;
    if (await isSolo(ctx.db, item.team_id)) return refuse(409, "team_solo");
    const project = await incomingTransferOf(ctx.db, item.team_id, item.transfer_id);
    const transfer = project === null ? null : transferOf(project.row);
    if (project === null || transfer === null) return refuse(404, "not_found");
    if ((await runningOf(ctx.db, project.row)) > 0) return refuse(409, "state_mismatch");
    if (project.row.version !== item.version) return refuse(409, "version_mismatch");
    const projectId = project.row.project_id;
    const primary = (await repositoriesOf(ctx.db, projectId)).find((r) => r.row.primary);
    if (primary === undefined) throw new Error("主のリポジトリが無いプロジェクト");
    const claim = await primaryClaim(ctx, { teamId: item.team_id, githubRepo: primary.row.github_repo, projectId });
    if (claim === null) return refuse(409, "primary_repository_taken");
    const assignId = newIdempotencyKey(deps.clock);
    const assignment = rowToCreate(assignmentCodec, { assign_id: assignId, project_id: projectId, team_id: item.team_id, confirmed_by: transfer.confirmedBy, accepted_by: owned.person, confirmed_at: deps.clock.iso() });
    return {
      result: { ok: true, item: { transfer_id: item.transfer_id, project_id: projectId } },
      writes: [
        replaceProject(project, accepted(project.row, item.team_id, assignId), cond.eq("transfer_in_progress", item.transfer_id)),
        putIfAbsent({ table: "projects", item: assignment, onConflict: "state_mismatch" }),
        claim,
        owned.seatCheck,
      ],
    };
  };

// 止め終えていれば印をすぐ消す。まだなら取り下げたことだけを記し、止め終えた後に定期の処理が消す
export const transfersDeleteHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly transfer_id: string; readonly project_id: string; readonly version: number };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { row } = owned.project;
    const transfer = transferOf(row);
    if (transfer === null || transfer.id !== item.transfer_id || transfer.withdrawn) return refuse(409, "state_mismatch");
    if (row.version !== item.version) return refuse(409, "version_mismatch");
    const next = (await runningOf(ctx.db, row)) === 0 ? withoutTransfer(row) : { ...row, transfer: { confirmed_by: transfer.confirmedBy, created_at: transfer.createdAt, withdrawn_at: deps.clock.iso() } };
    return { result: { ok: true, item: { transfer_id: item.transfer_id, project_id: item.project_id } }, writes: [replaceProject(owned.project, next), owned.seatCheck] };
  };

/** アーカイブできない理由。できれば null。オーガナイザー（#10）はまだ無いので照らさない */
export const archiveBlock = async (db: Db, row: ProjectRow): Promise<string | null> => blockedBy(row) ?? ((await runningOf(db, row)) > 0 ? "sessions_not_stopped" : null);

/**
 * 今の割り当てを外し、1 年の後に消す削除待ちの行を足す書き込み。archiveBlock で確かめた行を渡す。確かめた後に始まったセッションがあれば、プロジェクトの行の版が変わって外れる（local/session-containers/starts.ts の startable）。
 * 割り当ての無いプロジェクトは、どのチームからも見えない
 */
export function archiveWrites(clock: Clock, { project, person, seatCheck }: Pick<Extract<Awaited<ReturnType<typeof ownedProject>>, { ok: true }>, "project" | "person" | "seatCheck">, onConflict: TransactItem["onConflict"]): TransactItem[] {
  const { project_id } = project.row;
  const archivedAt = clock.iso();
  const archived = rowToCreate(assignmentCodec, { assign_id: newIdempotencyKey(clock), project_id, confirmed_by: person, confirmed_at: archivedAt });
  return [
    replaceProject(project, unassigned(project.row), undefined, onConflict),
    putIfAbsent({ table: "projects", item: archived, onConflict: "state_mismatch" }),
    projectPurgeMark(project_id, archivedAt, "state_mismatch"),
    seatCheck,
  ];
}

export const projectsArchiveHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly version: number };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { row } = owned.project;
    const blocked = await archiveBlock(ctx.db, row);
    if (blocked !== null) return refuse(409, blocked);
    if (row.version !== item.version) return refuse(409, "version_mismatch");
    return { result: { ok: true, item: { project_id: item.project_id } }, writes: archiveWrites(deps.clock, owned, "version_mismatch") };
  };

export type SettleTransfersDeps = { readonly db: Db; readonly clock: Clock; readonly log: Logger };

// 定期の処理が呼ぶ、移しの続き。確定の直後に止められなかったセッションを止め、
// 取り下げた移しの印を、止め終えた後に消す。1 つのプロジェクトの失敗で、ほかを止めない
export async function settleTransfers(deps: SettleTransfersDeps, outOfTime: () => boolean): Promise<void> {
  const { db, clock, log } = deps;
  const projects = await transferring(db);
  let [left, failures] = [0, 0];
  for (const project of projects) {
    const { project_id } = project.row;
    const id = project.row.transfer_in_progress;
    if (id === undefined || outOfTime()) {
      left += 1;
      continue;
    }
    try {
      await stopTransferSessions(db, { project_id, transfer_id: id }, clock.iso(), log);
      const read = await loadProject(db, project_id);
      const transfer = read === null ? null : transferOf(read.row);
      if (read === null || transfer?.id !== id) continue;
      const running = await runningOf(db, read.row);
      if (stateOf(transfer, running) === "waiting") continue;
      const ended = transfer.withdrawn && running === 0;
      if (!ended || !(await writeAtomically(db, [replaceProject(read, withoutTransfer(read.row))], log)).ok) left += 1;
    } catch {
      failures += 1;
    }
  }
  if (projects.length > 0) log.info("割り当ての移しの続きを行った", { pulled: projects.length, left, failures });
}
