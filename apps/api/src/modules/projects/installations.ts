import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { githubFlowCodec, githubFlowKey, type GithubFlowRow, githubInstallationCodec, githubInstallationKey, type GithubInstallationRow } from "@nd-factory/contracts/rows/projects";
import { type Principal, selfOf } from "@nd-factory/core/auth";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { READERS_MAX } from "@nd-factory/contracts/operations";
import { areRepositoriesDeferred, isPlanning } from "../operate.ts";
import { failed, failedAtLimit, pageOf } from "../teams/rules.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { type GithubApp, GithubContentsError, type Installation } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { load, loadAll, type Loaded, loadProject, ownedTeam, personOf, repositoriesOf } from "./rows.ts";

// GitHub App の導入の 4 操作。結ぶ流れは 始める → 戻りを確かめる → 結ぶ（docs/nd-factory/detail/projects.md の「プロジェクトとリポジトリ」）。
// ログには結果の種類だけを出す（認可コード・token・リポジトリの名前は出さない）

// 取引の期限。GitHub で組織を選んで App を入れる間を含む
export const GITHUB_FLOW_TTL_MS = 1_800_000;
// 1 つの取引に控える候補のリポジトリの合計の上限。取引の行を DynamoDB の 1 行の上限に収める
const CANDIDATES_MAX = 1000;

const refuse = (reason: string): HandlerOutput => ({ result: failed(409, reason), writes: [] });
const FLOW_INVALID = { result: failed(409, "github_flow_invalid") };

type FlowItem = { readonly team_id: Id<"team">; readonly state: string };

// 流れを始めたセッションの列。ミッションの証明はサインインを持たないので、ミッションのセッションに結ぶ（Cognito の sub は UUID で、"mission" と重ならない）
function flowSessionOf(principal: Principal): Pick<GithubFlowRow, "user_id" | "session_sub" | "session_id"> {
  const self = selfOf(principal);
  return { user_id: self.userId, session_sub: self.kind === "human" ? self.cognitoSub : "mission", session_id: self.sessionId ?? "unknown" };
}

// 始めた人の、始めたセッションの、そのチームの、期限の内の取引だけを返す
async function openFlow(deps: ProjectModuleDeps, ctx: HandlerContext, { team_id, state }: FlowItem): Promise<Loaded<GithubFlowRow> | null> {
  const mine = flowSessionOf(ctx.principal);
  const flow = await load(ctx.db, githubFlowCodec, githubFlowKey({ team_id, flow_id: state }));
  if (flow === null || flow.row.user_id !== mine.user_id || flow.row.session_sub !== mine.session_sub || flow.row.session_id !== mine.session_id) return null;
  return Date.parse(flow.row.expires_at) > deps.clock.epochMs() ? flow : null;
}

export const installationsStartHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const { team_id } = raw as { team_id: Id<"team"> };
    if (deps.github === null) return refuse("github_app_unconfigured");
    const owned = await ownedTeam(ctx, team_id);
    if (!owned.ok) return owned.refused;
    const state = newIdempotencyKey(deps.clock);
    const expiresMs = deps.clock.epochMs() + GITHUB_FLOW_TTL_MS;
    const row = rowToCreate(githubFlowCodec, {
      flow_id: state,
      team_id,
      ...flowSessionOf(ctx.principal),
      expires_at: new Date(expiresMs).toISOString(),
      expire_at: expireAtSeconds(expiresMs),
      version: 1,
    });
    const install = new URLSearchParams({ state });
    const authorize = new URLSearchParams({ client_id: deps.github.clientId, redirect_uri: `${deps.webOrigin}/github/return`, state });
    deps.log?.info("GitHub App を結ぶ流れを始めた", { result: "started" });
    return {
      result: {
        ok: true,
        item: {
          state,
          install_url: `https://github.com/apps/${deps.github.slug}/installations/new?${install.toString()}`,
          authorize_url: `https://github.com/login/oauth/authorize?${authorize.toString()}`,
        },
      },
      writes: [putIfAbsent({ table: "projects", item: row, onConflict: "fail" }), owned.seatCheck],
    };
  };

export const installationsVerifyHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as FlowItem & { readonly code: string; readonly installation_id?: number };
    if (deps.github === null) return refuse("github_app_unconfigured");
    const flow = await openFlow(deps, ctx, item);
    if (flow === null) return refuse("github_flow_invalid");
    const userToken = await deps.github.exchangeCode(item.code);
    if (userToken === null) return refuse("github_code_rejected");
    const installations = await deps.github.installationsOfUser(userToken, item.installation_id, CANDIDATES_MAX);
    if ("atLeast" in installations) return { result: failedAtLimit(409, "github_repositories_too_many", installations.atLeast, CANDIDATES_MAX), writes: [] };
    if (installations.length === 0) return refuse("github_installation_not_visible");
    const candidates = installations.map((i) => ({ installation_id: i.installation_id, repository_ids: i.repositories.map((r) => r.repository_id) }));
    const person = personOf(ctx);
    const [links, uses, elsewhere] = await Promise.all([linksOf(ctx.db, item.team_id, person), usesInTeam(deps, ctx, item.team_id), linkedElsewhere(ctx.db, item.team_id, person)]);
    const shown = installations.map((i) => {
      const link = links.find((l) => l.row.installation_id === i.installation_id)?.row;
      const allowed = new Set(link?.repository_ids);
      const repositories = i.repositories.map((r) => ({ ...r, linked: allowed.has(r.repository_id), elsewhere: elsewhere.has(r.repository_id), uses: uses.get(r.name.toLowerCase()) ?? [] }));
      return { ...i, linked: link !== undefined, repositories };
    });
    deps.log?.info("GitHub App の導入の戻りを確かめた", { result: "verified", installations: installations.length });
    return {
      result: { ok: true, item: { state: item.state, installations: shown } },
      // 認可コードは 1 回だけ使えるため、外れても組み直さない（持ち主のままかは、結ぶ操作が照らす）
      writes: [replaceRead({ table: "projects", codec: githubFlowCodec, read: flow, next: { ...flow.row, candidates }, onConflict: "state_mismatch" })],
      conflicts: [FLOW_INVALID],
    };
  };

export const installationsLinkHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as FlowItem & { readonly installation_id: number; readonly repository_ids: readonly number[] };
    const owned = await ownedTeam(ctx, item.team_id);
    if (!owned.ok) return owned.refused;
    const flow = await openFlow(deps, ctx, item);
    if (flow === null || flow.row.candidates === undefined) return refuse("github_flow_invalid");
    // 入力でなく、取引に控えた候補だけで判定する
    const readable = new Set(flow.row.candidates.find((c) => c.installation_id === item.installation_id)?.repository_ids);
    if (!item.repository_ids.every((id) => readable.has(id))) return refuse("github_repository_not_readable");
    const next = {
      team_id: item.team_id,
      user_id: owned.person,
      installation_id: item.installation_id,
      repository_ids: [...new Set(item.repository_ids)],
      linked_at: deps.clock.iso(),
    };
    const before = await load(ctx.db, githubInstallationCodec, githubInstallationKey(next));
    const installation =
      before === null
        ? putIfAbsent({ table: "projects", item: rowToCreate(githubInstallationCodec, { ...next, version: 1 }), onConflict: "rebuild" })
        : replaceRead({ table: "projects", codec: githubInstallationCodec, read: before, next: { ...before.row, ...next }, onConflict: "rebuild" });
    deps.log?.info("GitHub App の導入を結んだ", { result: "linked" });
    return {
      result: { ok: true, item: { team_id: item.team_id, installation_id: item.installation_id } },
      writes: [deleteIfVersion({ table: "projects", key: githubFlowKey(flow.row), expect: flow.stored, onConflict: "state_mismatch" }), installation, owned.seatCheck],
      conflicts: [FLOW_INVALID],
    };
  };

const linksOf = (db: Db, teamId: string, person: string): Promise<Loaded<GithubInstallationRow>[]> => loadAll(db, githubInstallationCodec, `TEAM#${teamId}`, `GHINST#${person}#`);

// その人が、自分の席のあるほかのチームへ結んだリポジトリの ID。席の無いチームと、ほかの人の結びは見ない（見えないチームの存在を出さない）
async function linkedElsewhere(db: Db, teamId: string, person: Id<"usr">): Promise<ReadonlySet<number>> {
  const others = (await createSeatsOf(db)(person)).filter((seat) => seat.teamId !== teamId);
  const links = await Promise.all(others.map((seat) => linksOf(db, seat.teamId, person)));
  return new Set(links.flat().flatMap(({ row }) => row.repository_ids));
}

type Use = { readonly project: string; readonly as: "repository" | "shared_documents" };

// そのチームのプロジェクトのうち呼び出した人に見えるものが、リポジトリをどう使うか。鍵は小文字の名前（登録は名前で持つ）
async function usesInTeam(deps: ProjectModuleDeps, ctx: HandlerContext, teamId: string): Promise<ReadonlyMap<string, readonly Use[]>> {
  const projects = await Promise.all((await deps.visibleProjects(ctx.principal)).map((id) => loadProject(ctx.db, id)));
  const uses = new Map<string, Use[]>();
  const add = (name: string, use: Use) => uses.set(name.toLowerCase(), [...(uses.get(name.toLowerCase()) ?? []), use]);
  for (const project of projects) {
    if (project?.row.current_team_id !== teamId) continue;
    const { name, project_id: projectId, shared_documents: place } = project.row;
    for (const { row } of await repositoriesOf(ctx.db, projectId)) add(row.github_repo, { project: name, as: "repository" });
    if (place !== undefined) add(place.github_repo, { project: name, as: "shared_documents" });
  }
  return uses;
}

// 結んだ導入の、今の状態と、許したリポジトリの今の名前。GitHub で消えた導入は null
async function currentOf(github: GithubApp, link: GithubInstallationRow): Promise<Installation | null> {
  const found = await github.installation(link.installation_id);
  if (found === null) return null;
  const allowed = new Set(link.repository_ids);
  return { ...found, repositories: found.repositories.filter((r) => allowed.has(r.repository_id)) };
}

// リポジトリを GitHub で読める人の数。数を読む権限が App に無ければ null
async function readersOf(github: GithubApp, installationId: number, repository: string): Promise<number | null> {
  try {
    const people = await (await github.contents(installationId, repository, "contents")).get(`/collaborators?per_page=${READERS_MAX}`);
    return Array.isArray(people) ? people.length : null;
  } catch (error) {
    if (error instanceof GithubContentsError) return null;
    throw error;
  }
}

// 呼び出した人（委任なら委任した人）がそのチームに結んだ導入だけを返す
export const installationsListHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly team_id: Id<"team">; readonly readers_of?: string; readonly limit?: number; readonly cursor?: string };
    const { github } = deps;
    if (github === null) return { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    const page = pageOf(await linksOf(ctx.db, item.team_id, personOf(ctx)), (l) => String(l.row.installation_id), item);
    const items = await Promise.all(
      page.items.map(async ({ row }) => {
        const current = await currentOf(github, row);
        if (current === null) return [];
        const asked = current.repositories.find((r) => r.name.toLowerCase() === item.readers_of?.toLowerCase());
        return [
          {
            installation_id: row.installation_id,
            team_id: row.team_id,
            account: current.account,
            state: current.state,
            repositories: current.repositories.map((r) => r.name),
            private_repositories: current.repositories.filter((r) => r.private).map((r) => r.name),
            readers: asked === undefined ? null : await readersOf(github, row.installation_id, asked.name),
          },
        ];
      }),
    );
    return { result: { ok: true, items: items.flat(), next_cursor: page.next_cursor }, writes: [] };
  };

export type AllowedRepository = { readonly installationId: number; readonly repositoryId: number; readonly name: string; readonly private: boolean };

const ALLOWED = Symbol("projects.allowed-repositories");

/**
 * リポジトリの確かめを確定に任せるか。セッションの AI が出した案を受けるときと、GitHub App の無い設置で案を受けるときは、
 * 導入もリポジトリの名前も確かめず、確定のときに同じ操作が確かめる
 */
export const defersRepositories = ({ github }: Pick<ProjectModuleDeps, "github">, ctx: HandlerContext): boolean => areRepositoriesDeferred(ctx) || (github === null && isPlanning(ctx));

// その人がそのチームへ登録できるリポジトリ。鍵は小文字の名前（GitHub は名前の大文字小文字を区別しない）。1 つの要求の要素どうしで使い回す
export function allowedRepositories(deps: Pick<ProjectModuleDeps, "github">, ctx: HandlerContext, teamId: string, person: string): Promise<ReadonlyMap<string, AllowedRepository>> {
  const { github } = deps;
  if (github === null || defersRepositories(deps, ctx)) return Promise.resolve(new Map());
  const shared = (ctx.requestScope.get(ALLOWED) ?? new Map()) as Map<string, Promise<ReadonlyMap<string, AllowedRepository>>>;
  ctx.requestScope.set(ALLOWED, shared);
  const key = `${teamId}/${person}`;
  const read = async (): Promise<ReadonlyMap<string, AllowedRepository>> => {
    const links = await linksOf(ctx.db, teamId, person);
    const currents = await Promise.all(links.map(async ({ row }) => ({ installationId: row.installation_id, current: await currentOf(github, row) })));
    return new Map(currents.flatMap(({ installationId, current }) => (current?.repositories ?? []).map((r) => [r.name.toLowerCase(), { installationId, repositoryId: r.repository_id, name: r.name, private: r.private }] as const)));
  };
  const found = shared.get(key) ?? read();
  shared.set(key, found);
  return found;
}
