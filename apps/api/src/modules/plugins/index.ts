import { PLUGINS_MAX } from "@nd-factory/contracts/plugins";
import { PLUGIN_PREFIX, pluginCodec, pluginKey, type PluginRow, userCodec } from "@nd-factory/contracts/rows/users";
import { developerAgentOf, isSelf } from "@nd-factory/core/auth";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { type GithubApp, GithubContentsError } from "../projects/github-app.ts";
import { createProjectsOfTeams, load, loadAll, type Loaded, personOf } from "../projects/rows.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { failed, pageOf } from "../teams/rules.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { type CatalogCopies, type CatalogEntry, type CopiedEntry, copiedManifests, matches, readThroughCopy } from "./catalog.ts";
import { connectorEntries } from "./catalog-connectors.ts";
import { OFFICIAL_REPOSITORY, officialEntries } from "./catalog-official.ts";
import { type FoundPlugin, type ListedManifests, readFolders, readPlugin } from "./contents.ts";
import { repositoryOpener, type RepositoryReader } from "./repository.ts";
import { isInScope, staysWithin, withFuture, withoutUnseen, withProjects } from "./scope.ts";
import { unplacedReasonsOf } from "./unplaced.ts";

// アカウントに入れたプラグインと Skill の選択の操作（docs/nd-factory/plugins.md の「API と記録」）。どれも本人の行だけを読み書きする。
// リポジトリの名前と、見えないプロジェクトがあることは、断る理由にもログにも出さない

// copies は検索の元の写しの置き場。環境変数の無い設置では持たず、公式の一覧は読めない
type PluginModuleDeps = { readonly flags: Pick<FeatureFlags, "isOn" | "valuesFor">; readonly github: GithubApp | null; readonly copies?: CatalogCopies; readonly log: Logger };
type ProjectIds = readonly Id<"prj">[];

const refused = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
const NOT_FOUND = refused(404, "not_found");
const SCOPE_INSUFFICIENT = refused(403, "scope_insufficient");

const changed = ({ plugin_id, name, commit_sha }: Pick<PluginRow, "plugin_id" | "name" | "commit_sha">, version: number) => ({ ok: true as const, item: { plugin_id, name, commit_sha, version } });

// 呼び出した人。visible は本人に見えるプロジェクト、shown はそのうち、委任なら委任の範囲の中のもの
type Caller = { readonly userId: Id<"usr">; readonly isDelegated: boolean; readonly visible: ReadonlySet<string>; readonly shown: ReadonlySet<string> };

async function callerOf(ctx: HandlerContext): Promise<Caller> {
  const { principal, db } = ctx;
  const userId = personOf(ctx);
  const seats = await createSeatsOf(db)(userId);
  const visible = new Set<string>((await createProjectsOfTeams(db)(seats.map((s) => s.teamId))).map((p) => p.projectId));
  const shown = principal.kind === "delegation" ? new Set<string>(principal.scope.projectIds.filter((id) => visible.has(id))) : visible;
  return { userId, isDelegated: !isSelf(principal), visible, shown };
}

const pluginsOf = (db: Db, userId: string): Promise<Loaded<PluginRow>[]> => loadAll(db, pluginCodec, `USER#${userId}`, PLUGIN_PREFIX, "users");

// 委任には、委任の範囲のプロジェクトのどれかで使うものだけがある
const usedIn = ({ scope }: PluginRow, { shown }: Caller): string[] => [...shown].filter((id) => isInScope(scope, id));
const isListed = (row: PluginRow, caller: Caller): boolean => !caller.isDelegated || usedIn(row, caller).length > 0;
const isOwnerOnly = ({ scope }: PluginRow, { isDelegated, visible, shown }: Caller): boolean => isDelegated && !staysWithin(withoutUnseen(scope, visible), shown);

const listHandler = ({ github }: PluginModuleDeps): Handler => async (raw, ctx) => {
  const caller = await callerOf(ctx);
  const rows = (await pluginsOf(ctx.db, caller.userId)).map((p) => p.row).filter((row) => isListed(row, caller));
  const page = pageOf(rows, (r) => r.plugin_id, raw as { readonly limit?: number; readonly cursor?: string });
  // 中身の写しがあっても、返す前に毎回、今読めるリポジトリかを見る。GitHub に届かない間も、選択は変えて消せるように返す
  const open = github === null ? async () => null : repositoryOpener(github, ctx, [...caller.shown]);
  const names = [...new Set(page.items.map((r) => r.repository))];
  const readable = new Set((await Promise.all(names.map(async (name) => ((await open(name).catch(() => null)) === null ? [] : [name])))).flat());
  const unplacedReasons = await unplacedReasonsOf(ctx.db, caller.userId, caller.shown);
  const items = page.items.map((row) => {
    const isReadable = readable.has(row.repository);
    const isNamed = isReadable || !caller.isDelegated;
    const { plugin_id, name, kind, source, commit_sha, enabled, created_at, version } = row;
    return {
      plugin_id, name, kind, source, commit_sha, enabled, created_at, version,
      repository: isNamed ? row.repository : null,
      path: isNamed ? row.path : null,
      previous_commit_sha: row.previous_commit_sha ?? null,
      contents: isReadable ? row.contents : null,
      project_ids: usedIn(row, caller),
      future_projects: caller.isDelegated ? null : row.scope.kind === "all",
      owner_only: isOwnerOnly(row, caller),
      added_by_agent: row.added_via.agent,
      unplaced_reasons: unplacedReasons(row),
    };
  });
  return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
};

type Place = Pick<PluginRow, "repository" | "path" | "commit_sha">;

// 今読めるリポジトリを開いて読む。読めないリポジトリは、無いリポジトリと同じ答えで断る
async function reading<T>({ github }: PluginModuleDeps, ctx: HandlerContext, caller: Caller, repository: string, read: (reader: RepositoryReader) => Promise<T>): Promise<T | HandlerOutput> {
  if (github === null) return refused(409, "github_app_unconfigured");
  try {
    const reader = await repositoryOpener(github, ctx, [...caller.shown])(repository);
    return reader === null ? NOT_FOUND : await read(reader);
  } catch (error) {
    if (error instanceof GithubContentsError) return refused(503, "github_rate_limited");
    throw error;
  }
}

// 公式の一覧の写しにある、このリポジトリの中身の一覧
const listedOf = ({ copies, log }: PluginModuleDeps, repository: string): ListedManifests => async (commitSha) =>
  copies === undefined ? new Map() : await copiedManifests({ copies, log }, "official", repository, commitSha);

// その SHA のプラグインを読む。others は、名前が重なってはならない本人のほかの選択
const find = (deps: PluginModuleDeps, ctx: HandlerContext, caller: Caller, { repository, path, commit_sha }: Place, others: readonly Loaded<PluginRow>[], listed = listedOf(deps, repository)): Promise<FoundPlugin | HandlerOutput> =>
  reading(deps, ctx, caller, repository, async (reader) => {
    const found = await readPlugin(reader, repository, path, commit_sha, listed);
    if (typeof found === "string") return refused(409, found);
    return others.some(({ row }) => row.name === found.name) ? refused(409, "name_taken") : found;
  });

// 追加の前に見せる中身（plugin_catalog.get）。名前の重なりは、足すときに見る
const catalogHandler = (deps: PluginModuleDeps): Handler => async (raw, ctx) => {
  const { repository, path, commit_sha } = raw as Omit<Place, "commit_sha"> & Partial<Place>;
  return await reading(deps, ctx, await callerOf(ctx), repository, async (reader): Promise<HandlerOutput> => {
    const found = await readFolders(reader, repository, path, commit_sha ?? null, listedOf(deps, repository));
    return typeof found === "string" ? refused(409, found) : { result: { ok: true, item: { repository, ...found } }, writes: [] };
  });
};

// 検索の元ごとに、読んで同じ形の一覧にする部品。読めず、前の写しも無ければ null
const CATALOG_SOURCES: Readonly<Record<CatalogEntry["source"], (deps: PluginModuleDeps, ctx: HandlerContext) => Promise<readonly CopiedEntry[] | null>>> = {
  connectors: async ({ flags }, ctx) => connectorEntries(await flags.valuesFor(personOf(ctx))),
  official: async ({ github, copies, log }, ctx) => {
    if (github === null || copies === undefined) return null;
    return readThroughCopy({ copies, log, nowMs: ctx.clock.epochMs() }, "official", async () => {
      const { shown } = await callerOf(ctx);
      const reader = await repositoryOpener(github, ctx, [...shown])(OFFICIAL_REPOSITORY);
      if (reader === null) throw new Error("公式の一覧のリポジトリを読めない");
      return officialEntries(reader);
    });
  },
};

type Search = { readonly source: CatalogEntry["source"]; readonly query?: string; readonly kind?: CatalogEntry["kind"]; readonly limit?: number; readonly cursor?: string };

const searchHandler = (deps: PluginModuleDeps): Handler => async (raw, ctx) => {
  const { source, query = "", kind, ...paging } = raw as Search;
  const entries = await CATALOG_SOURCES[source](deps, ctx);
  if (entries === null) return refused(503, "catalog_unavailable");
  const found = entries.filter((entry) => (kind === undefined || entry.kind === kind) && matches(entry, query)).map(({ manifest: _manifest, ...entry }) => entry);
  return { result: { ok: true, ...pageOf(found, (entry) => entry.name, paging) }, writes: [] };
};

// 足すか更新する要素の書き込みに入れる件。利用者の行の版を上げ、並んだ追加と更新を片方ずつ通す（同じ名前を 2 つ入れない・上限を超えない）
async function oneByOne(db: Db, userId: string): Promise<TransactItem> {
  const user = await load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users");
  if (user === null) throw new Error("利用者の行が無い");
  return replaceRead({ table: "users", codec: userCodec, read: user, next: user.row, onConflict: "rebuild" });
}

const audited = ({ name, repository, path, commit_sha }: Place & Pick<PluginRow, "name">, before: string | null) => ({ name, repository, path, before_commit_sha: before, after_commit_sha: commit_sha });

// 足した入口。サーバーの中からの呼び出しは、この操作には無い
const viaOf = ({ channel, principal }: HandlerContext): PluginRow["added_via"] => {
  if (channel !== "screen" && channel !== "api" && channel !== "mcp") throw new Error("利用者の入口でない");
  return { channel, agent: principal.kind !== "human" || developerAgentOf(principal) !== null };
};

const createHandler = (deps: PluginModuleDeps): Handler => async (raw, ctx) => {
  const { repository, path, commit_sha } = raw as Place;
  const caller = await callerOf(ctx);
  // 使えるプロジェクトの無い委任からは足せない
  if (caller.isDelegated && caller.shown.size === 0) return SCOPE_INSUFFICIENT;
  const serial = await oneByOne(ctx.db, caller.userId);
  const plugins = await pluginsOf(ctx.db, caller.userId);
  if (plugins.length >= PLUGINS_MAX) return refused(409, "plugin_limit");
  const found = await find(deps, ctx, caller, { repository, path, commit_sha }, plugins);
  if ("result" in found) return found;
  const row = {
    version: 1,
    plugin_id: newId("plg", ctx.clock),
    user_id: caller.userId,
    ...found,
    source: "github" as const,
    repository,
    path,
    commit_sha,
    enabled: true,
    scope: caller.isDelegated ? { kind: "selected" as const, project_ids: [...caller.shown] } : { kind: "all" as const, excluded_project_ids: [] },
    added_via: viaOf(ctx),
    created_at: ctx.clock.iso(),
  };
  return { result: changed(row, 1), writes: [putIfAbsent({ table: "users", item: rowToCreate(pluginCodec, row), onConflict: "rebuild" }), serial], auditPlugin: audited(row, null) };
};

type Change = Pick<PluginRow, "plugin_id" | "version"> & {
  readonly enabled?: boolean;
  readonly commit_sha?: string;
  readonly future_projects?: boolean;
  readonly add_project_ids?: ProjectIds;
  readonly remove_project_ids?: ProjectIds;
};

const updateHandler = (deps: PluginModuleDeps): Handler => async (raw, ctx) => {
  const { plugin_id, version, enabled, commit_sha, future_projects, add_project_ids: add = [], remove_project_ids: remove = [] } = raw as Change;
  const caller = await callerOf(ctx);
  // 名前の重なりを見る前に、利用者の行の版を読む
  const serial = commit_sha === undefined ? null : await oneByOne(ctx.db, caller.userId);
  const plugins = await pluginsOf(ctx.db, caller.userId);
  const read = plugins.find((p) => p.row.plugin_id === plugin_id);
  if (read === undefined || !isListed(read.row, caller) || ![...add, ...remove].every((id) => caller.shown.has(id))) return NOT_FOUND;
  const { row } = read;
  if (row.version !== version) return refused(409, "version_mismatch");
  // 「すべて」の形にするのは本人だけ。行の全部に効く変更は、範囲の外にも効くものにはできない
  if (caller.isDelegated && future_projects !== undefined) return SCOPE_INSUFFICIENT;
  if ((enabled !== undefined || commit_sha !== undefined) && isOwnerOnly(row, caller)) return SCOPE_INSUFFICIENT;

  const seen = withoutUnseen(row.scope, caller.visible);
  const scope = withProjects(future_projects === undefined ? seen : withFuture(seen, future_projects, caller.visible), [...add], [...remove]);
  const kept = { ...row, enabled: enabled ?? row.enabled, scope };
  if (serial === null || commit_sha === undefined || commit_sha === row.commit_sha) {
    return { result: changed(kept, version + 1), writes: [replaceRead({ table: "users", codec: pluginCodec, read, next: kept, onConflict: "version_mismatch" })] };
  }
  // 前の SHA の中身の一覧は、写しからは消えていることがあるので、行に残したものを使う
  const { previous_manifest: previous } = row;
  const listed: ListedManifests | undefined = commit_sha === row.previous_commit_sha && previous !== undefined ? async () => new Map([[row.path, previous]]) : undefined;
  const found = await find(deps, ctx, caller, { ...row, commit_sha }, plugins.filter((p) => p !== read), listed);
  if ("result" in found) return found;
  // 見つけていた新しい SHA は、前の SHA から見たものなので残さない
  const { latest: _latest, manifest, previous_manifest: _previous, ...rest } = kept;
  const next = { ...rest, ...found, commit_sha, previous_commit_sha: row.commit_sha, ...(manifest === undefined ? {} : { previous_manifest: manifest }) };
  return {
    result: changed(next, version + 1),
    writes: [replaceRead({ table: "users", codec: pluginCodec, read, next, onConflict: "version_mismatch" }), serial],
    auditPlugin: audited(next, row.commit_sha),
  };
};

const deleteHandler: Handler = async (raw, ctx) => {
  const { plugin_id } = raw as Pick<PluginRow, "plugin_id">;
  const caller = await callerOf(ctx);
  const read = await load(ctx.db, pluginCodec, pluginKey({ user_id: caller.userId, plugin_id }), "users");
  if (read === null || !isListed(read.row, caller)) return NOT_FOUND;
  if (isOwnerOnly(read.row, caller)) return SCOPE_INSUFFICIENT;
  return { result: { ok: true, item: { plugin_id } }, writes: [deleteIfVersion({ table: "users", key: pluginKey(read.row), expect: read.stored, onConflict: "rebuild" })] };
};

export function createPluginHandlers(deps: PluginModuleDeps): Readonly<Record<string, Handler>> {
  const guarded = (handler: Handler): Handler => whenFlagOn(deps.flags, "plugins", handler);
  return {
    "plugin_catalog.get": guarded(catalogHandler(deps)),
    "plugin_catalog.list": guarded(searchHandler(deps)),
    "plugins.list": guarded(listHandler(deps)),
    "plugins.create": guarded(createHandler(deps)),
    "plugins.update": guarded(updateHandler(deps)),
    "plugins.delete": guarded(deleteHandler),
  };
}
