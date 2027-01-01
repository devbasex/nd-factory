import { readRow, type AnyRowCodec, type RowCodec } from "@nd-factory/contracts/row-codec";
import { projectCodec, type ProjectRow, repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { personIdOf, type Principal } from "@nd-factory/core/auth";
import type { ScopeReader, Target, TeamId, TeamProject } from "@nd-factory/core/authorize";
import { checkIfVersion, type ReadForReplace, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow, TableName } from "@nd-factory/core/db";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, parseId } from "@nd-factory/core/ids";
import { failed } from "../teams/rules.ts";
import { ownerSeatUnchanged, requireOwner, seatOf } from "../teams/seats-of.ts";

// プロジェクトの表の行の読みと、認可の読み手

export type Loaded<L> = ReadForReplace<L>;

// 形が合わない行は投げる（要求全体の 503）
export function parsed<L>(codec: RowCodec<L>, raw: StoredRow): Loaded<L> {
  const read = readRow(codec as unknown as AnyRowCodec, raw) as ReturnType<typeof readRow<L>>;
  if (!read.ok) throw new Error(`行の形が合わない: ${read.reason}`);
  return { row: read.row, raw, stored: read.stored };
}

// 1 行を読む。無ければ null。強い整合で読み、古い値でも困らない読みだけ、consistent を偽にする（単位が半分になる）
export async function load<L>(db: Db, codec: RowCodec<L>, key: RowKey, table: TableName = "projects", consistent = true): Promise<Loaded<L> | null> {
  const raw = await db.get(table, key, consistent);
  return raw === null ? null : parsed(codec, raw);
}

// 区切りの下の、頭がそろう行を、最後のページまで読む。強い整合で読み、短い間隔で読み直す表示の値だけ、consistent を偽にして結果整合で読む（単位が半分になる）
export async function loadAll<L>(db: Db, codec: RowCodec<L>, pk: string, skPrefix: string, table: TableName = "projects", consistent = true): Promise<Loaded<L>[]> {
  const out: Loaded<L>[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await db.query(table, { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: skPrefix } }, { consistent, startKey });
    out.push(...page.items.map((raw) => parsed(codec, raw)));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

export const projectPk = (projectId: string): string => `PROJECT#${projectId}`;

export const loadProject = (db: Db, projectId: string): Promise<Loaded<ProjectRow> | null> => load(db, projectCodec, { pk: projectPk(projectId), sk: "PROJECT" });

export const repositoriesOf = (db: Db, projectId: string): Promise<Loaded<RepositoryRow>[]> => loadAll(db, repositoryCodec, projectPk(projectId), "REPO#");

// その人の仕事のリポジトリのプロジェクト。登録していないか、アーカイブしていれば null
export async function workProjectOf(db: Db, userId: string): Promise<Loaded<ProjectRow> | null> {
  const projectId = (await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users"))?.row.work_project_id;
  const project = projectId === undefined ? null : await loadProject(db, projectId);
  return project?.row.current_team_id === undefined ? null : project;
}

// 仕事のリポジトリの名前（小文字）。登録していなければ null
export async function workRepositoryNameOf(db: Db, userId: string): Promise<string | null> {
  const project = await workProjectOf(db, userId);
  if (project === null) return null;
  return (await repositoriesOf(db, project.row.project_id)).find((r) => r.row.primary)?.row.github_repo.toLowerCase() ?? null;
}

// 渡したプロジェクトのどれかが、そのリポジトリ（小文字の名前）を登録しているか
export async function isRegisteredIn(db: Db, projectIds: readonly string[], name: string): Promise<boolean> {
  const repositories = (await Promise.all(projectIds.map((id) => repositoriesOf(db, id)))).flat();
  return repositories.some((r) => r.row.github_repo.toLowerCase() === name);
}

// 渡したプロジェクトのどれかが、そのリポジトリ（小文字の名前）のどれかを共有文書の置き場にしているか
export async function isDocumentPlaceIn(db: Db, projectIds: readonly string[], names: readonly string[]): Promise<boolean> {
  const projects = await Promise.all(projectIds.map((id) => loadProject(db, id)));
  return projects.some((p) => p?.row.shared_documents !== undefined && names.includes(p.row.shared_documents.github_repo.toLowerCase()));
}

/** プロジェクトに登録できないリポジトリ（小文字の名前）の理由。本人の ndf-home のリポジトリか、見えるプロジェクトの共有文書の置き場。どちらでもなければ null */
export async function reservedReasonOf(db: Db, userId: string, visible: () => Promise<readonly string[]>, names: readonly string[]): Promise<"repository_is_work" | "repository_is_document_place" | null> {
  if (names.includes((await workRepositoryNameOf(db, userId)) ?? "")) return "repository_is_work";
  return (await isDocumentPlaceIn(db, await visible(), names)) ? "repository_is_document_place" : null;
}

/** 登録するリポジトリの小文字の名前（先頭がメイン）。重なりがあれば null */
export function distinctNamesOf(primary: string, subs: readonly string[] = []): string[] | null {
  const names = [primary, ...subs].map((name) => name.toLowerCase());
  return new Set(names).size === names.length ? names : null;
}

// 索引は候補を出すだけで、今の割り当ては本体を強い整合で読んで確かめる（決定 14）
export function createProjectsOfTeams(db: Db): ScopeReader["projectsOfTeams"] {
  return async (teamIds) => {
    const found: TeamProject[] = [];
    for (const teamId of teamIds) {
      let startKey: StoredRow | null = null;
      do {
        const page = await db.queryIndex("projects", "team-projects", { partition: { column: "current_team_id", value: teamId } }, { startKey });
        const projects = await Promise.all(page.items.map((candidate) => loadProject(db, String(candidate["project_id"]))));
        for (const project of projects) {
          if (project?.row.current_team_id === teamId) found.push({ projectId: project.row.project_id as Id<"prj">, teamId });
        }
        startKey = page.lastKey;
      } while (startKey !== null);
    }
    return found;
  };
}

// プロジェクトを指す要素の対象。ID の形が違うか、行が無ければ null
export async function projectTargetOf(db: Db, value: unknown): Promise<Target | null> {
  const projectId = typeof value === "string" ? parseId("prj", value) : null;
  const project = projectId === null ? null : await loadProject(db, projectId);
  if (projectId === null || project === null) return null;
  return { kind: "project", projectId, teamId: (project.row.current_team_id as TeamId | undefined) ?? null };
}

export const personOf = (ctx: HandlerContext): Id<"usr"> => personIdOf(ctx.principal);

type Refused = { readonly ok: false; readonly refused: HandlerOutput };
// seatCheck は、確定のときも持ち主のままであることの照らし
type OwnedTeam = { readonly ok: true; readonly person: Id<"usr">; readonly seatCheck: TransactItem };

// 組み直しの呼び直しでは認可が判定し直されないため、持ち主だけの操作は呼ばれるたびに席を読み直す
export async function ownedTeam(ctx: HandlerContext, teamId: Id<"team">): Promise<OwnedTeam | Refused> {
  const person = personOf(ctx);
  const owner = requireOwner(await seatOf(ctx.db, teamId, person));
  return owner.ok ? { ok: true, person, seatCheck: ownerSeatUnchanged(owner.seat) } : owner;
}

export async function ownedProject(ctx: HandlerContext, projectId: string): Promise<(OwnedTeam & { readonly project: Loaded<ProjectRow>; readonly teamId: Id<"team"> }) | Refused> {
  const project = await loadProject(ctx.db, projectId);
  const teamId = project?.row.current_team_id as Id<"team"> | undefined;
  if (project === null || teamId === undefined) return { ok: false, refused: { result: failed(404, "not_found"), writes: [] } };
  const owned = await ownedTeam(ctx, teamId);
  return owned.ok ? { ...owned, project, teamId } : owned;
}

// プロジェクトの行が読んだときのまま（今の割り当てを含む）であることの書かない照らし。外れたら組み直す
export function projectUnchanged(project: Loaded<ProjectRow>): TransactItem {
  return checkIfVersion({ table: "projects", key: { pk: projectPk(project.row.project_id), sk: "PROJECT" }, expect: project.stored, onConflict: "rebuild" });
}

const CLAIMS = Symbol("projects.repository-claims");

// 要求の中で先に key を取った要素か。組み直しの呼び直しは同じ実行の ID で来るため、取ったままになる
export function claims(ctx: HandlerContext, key: string): boolean {
  const taken = (ctx.requestScope.get(CLAIMS) ?? new Map()) as Map<string, string>;
  ctx.requestScope.set(CLAIMS, taken);
  if (!taken.has(key)) taken.set(key, ctx.attemptId);
  return taken.get(key) === ctx.attemptId;
}

type VisibleProjects = (principal: Principal) => Promise<readonly Id<"prj">[]>;
const VISIBLE_PROJECTS = Symbol("projects.visible-projects");

// 見えるプロジェクト。承認の一覧と通知の既読は 1 回の要求に要素が並ぶので、要素どうしで 1 回だけ読む（席とプロジェクトの行を、要素の数だけ読み直さない）
export function sharedVisibleProjects(visibleProjects: VisibleProjects, ctx: HandlerContext): ReturnType<VisibleProjects> {
  const shared = (ctx.requestScope.get(VISIBLE_PROJECTS) as ReturnType<VisibleProjects> | undefined) ?? visibleProjects(ctx.principal);
  ctx.requestScope.set(VISIBLE_PROJECTS, shared);
  return shared;
}
