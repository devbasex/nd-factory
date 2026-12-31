import { itemFailureOf } from "@nd-factory/contracts/reasons";
import { assignmentCodec, projectCodec, type ProjectRow, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import { splitApprovalOf } from "../decisions/split-approval.ts";
import { ownSessionOf } from "../local/consultations.ts";
import { prepareToCreate } from "../local/ndf-setting-pulls.ts";
import { activeSessions } from "../local/project-sessions.ts";
import { askConversationWrites, conversationOf } from "../local/queue-asks.ts";
import { readSessions } from "../local/rows.ts";
import { wakeMachines } from "../local/wake.ts";
import { cloudFederationView } from "./cloud-federation.ts";
import { failed, pageOf } from "../teams/rules.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { type AllowedRepository, allowedRepositories, defersRepositories } from "./installations.ts";
import { primaryClaim } from "./primary-repository.ts";
import { distinctNamesOf, loadProject, ownedProject, ownedTeam, projectUnchanged, reservedReasonOf } from "./rows.ts";
import { transferViewOf } from "./transfers.ts";

// projects.list・projects.get・projects.create・projects.update

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

const placeNameOf = (row: ProjectRow): string | null => row.shared_documents?.github_repo ?? null;

export const projectsListHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const page = pageOf(await deps.visibleProjects(ctx.principal), (id) => id, raw as { limit?: number; cursor?: string });
    const projects = await Promise.all(page.items.map((id) => loadProject(ctx.db, id)));
    const items = projects.flatMap((p) => (p?.row.current_team_id === undefined ? [] : [{ project_id: p.row.project_id, team_id: p.row.current_team_id, name: p.row.name, shared_document_repository: placeNameOf(p.row) }]));
    return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
  };

export const projectsGetHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const project = await loadProject(ctx.db, (raw as { project_id: string }).project_id);
    if (project?.row.current_team_id === undefined) return refuse(404, "not_found");
    const { row } = project;
    const running = (await activeSessions(ctx.db, row)).length;
    return { result: { ok: true, item: { project_id: row.project_id, team_id: row.current_team_id, name: row.name, version: row.version, transfer: await transferViewOf(ctx.db, row, running), running_sessions: running, shared_document_repository: placeNameOf(row), cloud_federation: cloudFederationView(deps, row, project.row.current_team_id) } }, writes: [] };
  };

type CreateItem = { readonly team_id: Id<"team">; readonly name: string; readonly primary_repository?: string; readonly sub_repositories?: readonly string[] };

// 文書の場所のうち、リポジトリの行に書く列。既定のブランチ（null）と、渡していないものは書かない
export type DocumentPlaces = { readonly doc_branch?: string | null | undefined; readonly doc_paths?: readonly string[] | undefined };
export const documentPlaceColumns = ({ doc_branch, doc_paths }: DocumentPlaces) => ({ ...(doc_branch == null ? {} : { doc_branch }), ...(doc_paths === undefined ? {} : { doc_paths: [...doc_paths] }) });

// GitHub の数の ID も書く。ndf-home のリポジトリは、名前を変えても今の名前を ID から引く
export const repositoryToCreate = (projectId: string, found: AllowedRepository, primary: boolean, deps: ProjectModuleDeps, places: DocumentPlaces = {}) => {
  const repoId = newId("repo", deps.clock);
  const item = rowToCreate(repositoryCodec, {
    repo_id: repoId,
    project_id: projectId,
    github_repo: found.name,
    installation_id: found.installationId,
    primary,
    added_at: deps.clock.iso(),
    ...documentPlaceColumns(places),
    github_id: found.repositoryId,
    version: 1,
  });
  return { repoId, write: putIfAbsent({ table: "projects", item, onConflict: "state_mismatch" }) };
};

type NewProject = { readonly teamId: Id<"team">; readonly person: Id<"usr">; readonly name: string; readonly repositories: readonly AllowedRepository[]; readonly docPaths?: readonly string[] };

// プロジェクト・主（先頭）とサブのリポジトリ・最初の割り当ての書き込み。1 つのトランザクションで書く（I1・I3）。
// チームの別のプロジェクトが主のリポジトリをもうメインにしていれば null
export async function projectToCreate(deps: ProjectModuleDeps, ctx: HandlerContext, { teamId, person, name, repositories, docPaths }: NewProject): Promise<{ readonly projectId: Id<"prj">; readonly primaryRepoId: Id<"repo">; readonly writes: TransactItem[] } | null> {
  const projectId = newId("prj", deps.clock);
  const claim = await primaryClaim(ctx, { teamId, githubRepo: repositories[0]!.name, projectId });
  if (claim === null) return null;
  const assignId = newIdempotencyKey(deps.clock);
  const now = deps.clock.iso();
  const create = (row: Parameters<typeof putIfAbsent>[0]["item"]): TransactItem => putIfAbsent({ table: "projects", item: row, onConflict: "state_mismatch" });
  const project = rowToCreate(projectCodec, {
    project_id: projectId,
    name,
    current_team_id: teamId,
    current_assign_id: assignId,
    // 廃止したスプリントの数。読む処理は無く、前の版へ戻したときに行を読めるように書く（#632）
    running_sprints: 0,
    gh_token_generation: 0,
    created_at: now,
    version: 1,
  });
  const assignment = rowToCreate(assignmentCodec, { assign_id: assignId, project_id: projectId, team_id: teamId, confirmed_by: person, confirmed_at: now });
  const added = repositories.map((repository, k) => repositoryToCreate(projectId, repository, k === 0, deps, { doc_paths: docPaths }));
  return { projectId, primaryRepoId: added[0]!.repoId, writes: [create(project), create(assignment), claim, ...added.map(({ write }) => write)] };
}

type Telling = Pick<HandlerOutput, "afterCommit"> & { readonly writes: TransactItem[] };

/**
 * ミッションの AI が確定のカードを出さずに作ったことの、本人への知らせ（docs/nd-factory/mission-setting-plans.md の「確定のカードを出さずに作るプロジェクト」）。
 * 作ったプロジェクトと根拠の承認を、AI のセッションの会話へ出す。元のプロジェクトのチームが変わっていないことも、同じトランザクションで照らす。
 * 根拠の承認か、知らせる会話が無ければ null
 */
async function tellCreated(deps: ProjectModuleDeps, ctx: HandlerContext, item: CreateItem, projectId: Id<"prj">): Promise<Telling | null> {
  if (ctx.principal.kind !== "mission") return { writes: [] };
  const { userId, sessionId } = ctx.principal;
  const found = await splitApprovalOf(ctx.db, userId, item);
  const container = sessionId === null ? undefined : await ownSessionOf(ctx.db, userId, sessionId);
  if (found === null || container === undefined) return null;
  const machineId = container.machine_id as Id<"mch">;
  const conversation = conversationOf(container, await readSessions(ctx.db, machineId), deps.clock.epochMs());
  if (conversation === null) return null;
  const { approval, source } = found;
  const text = [
    `プロジェクト「${item.name}」（メインのリポジトリ: ${item.primary_repository ?? ""}）を、確定のカードを出さずに作りました。見られる人は、元のプロジェクト「${source.row.name}」と同じチームです。`,
    `作ったプロジェクト: ${deps.webOrigin}/p/${projectId}`,
    `根拠にした、利用者の承認: ${approval.title}（ ${deps.webOrigin}/approvals?item=approval:${approval.approval_id} ）`,
    "作ったことと根拠の承認を、利用者に伝えてください。",
  ].join("\n");
  return {
    writes: [projectUnchanged(source), ...askConversationWrites({ machineId, conversation, text, clock: deps.clock })],
    afterCommit: async () => void (await wakeMachines(deps, ctx.db, userId, { type: "input", machineId })),
  };
}

export const projectsCreateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as CreateItem;
    const owned = await ownedTeam(ctx, item.team_id);
    if (!owned.ok) return owned.refused;
    if (item.primary_repository === undefined) return refuse(409, "primary_repository_missing");
    const names = distinctNamesOf(item.primary_repository, item.sub_repositories);
    if (names === null) return refuse(409, "repository_already_added");
    const deferred = defersRepositories(deps, ctx);
    const allowed = await allowedRepositories(deps, ctx, item.team_id, owned.person);
    const found = names.flatMap((name) => allowed.get(name) ?? []);
    if (!deferred && found.length !== names.length) return refuse(409, "repository_not_allowed");

    const reserved = await reservedReasonOf(ctx.db, owned.person, () => deps.visibleProjects(ctx.principal), names);
    if (reserved !== null) return refuse(409, reserved);
    if (deferred) {
      const projectId = newId("prj", deps.clock);
      const claim = await primaryClaim(ctx, { teamId: item.team_id, githubRepo: item.primary_repository, projectId });
      // 確かめていないリポジトリの行は組まない
      return claim === null ? refuse(409, "primary_repository_taken") : { result: { ok: true, item: { project_id: projectId, team_id: item.team_id } }, writes: [] };
    }
    const created = await projectToCreate(deps, ctx, { teamId: item.team_id, person: owned.person, name: item.name, repositories: found });
    if (created === null) return refuse(409, "primary_repository_taken");
    // 組み直しでは認可が判定し直されないので、根拠の承認も呼ばれるたびに読み直す
    const told = await tellCreated(deps, ctx, item, created.projectId);
    if (told === null) return { result: itemFailureOf("human_only"), writes: [] };
    const prepared = found.map(({ name }) => prepareToCreate(deps.clock, { userId: owned.person, projectId: created.projectId, repository: name }));
    return { ...told, result: { ok: true, item: { project_id: created.projectId, team_id: item.team_id } }, writes: [...created.writes, ...prepared, owned.seatCheck, ...told.writes] };
  };

export const projectsUpdateHandler =
  (_deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly name: string; readonly version: number };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { project } = owned;
    if (project.row.version !== item.version) return refuse(409, "version_mismatch");
    const write = replaceRead({ table: "projects", codec: projectCodec, read: project, next: { ...project.row, name: item.name }, onConflict: "version_mismatch" });
    return { result: { ok: true, item: { project_id: item.project_id, version: project.row.version + 1 } }, writes: [write, owned.seatCheck] };
  };
