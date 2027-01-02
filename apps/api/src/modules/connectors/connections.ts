import { cookiesOf, type ServiceCookie } from "@nd-factory/contracts/connector-login";
import { CONNECTORS, customConnectorOf, type OauthConnector } from "@nd-factory/contracts/connectors";
import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { connectorConnectionCodec, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorFlowCodec, connectorFlowKey, type ConnectorFlowRow, connectorLimitCodec, connectorLimitKey, connectorLoginCodec, connectorLoginKey, connectorValueCodec, connectorValueKey, isChosenProject } from "@nd-factory/contracts/rows/connectors";
import type { PluginScope } from "@nd-factory/contracts/rows/users";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newCodeVerifier, newId, newOauthState } from "@nd-factory/core/ids";
import { errorNameOf } from "@nd-factory/core/log";
import { type Caller, callerOf, isListed, isOwnerOnly, oneByOne, usedIn } from "../plugins/caller.ts";
import { withFuture, withoutUnseen, withProjects } from "../plugins/scope.ts";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { ownSessionOf } from "../local/consultations.ts";
import { refOf } from "../secrets/account-group-choices.ts";
import { isOpenProject, type PrivateRepositoryCheck } from "../secrets/delivery.ts";
import { failed, pageOf } from "../teams/rules.ts";
import { readTeam } from "../teams/teams.ts";
import { readApp } from "./apps.ts";
import { settleAuthRequest } from "./auth-asks.ts";
import type { TellDeps } from "./auth-tells.ts";
import { authorizeUrlOf, type ConnectorAccount, type Exchange, exchangeCode, isIssuer, registerClient, type ReturnedCode } from "./authorization.ts";
import type { ConnectorCipher, ConnectorTokens } from "./cipher.ts";
import { companyDomainsOf } from "./companies.ts";
import { companyFit, connectionsOf, inTeam, settleConnections } from "./connection-teams.ts";
import { customIdOf, customUrlOf, discoverCustom } from "./custom.ts";
import { hasEndpoint, type PeerDeps } from "./endpoints.ts";
import { isOffered, NOT_FOUND, OFF, type Offer, type OfferHandle, refused, whenOffered } from "./gate.ts";
import { type DisconnectTarget, type Removal, revokeTokens } from "./removal.ts";
import { expiryOf } from "./tokens.ts";

// 本人のコネクタの接続の操作（docs/nd-factory/connector-connections.md の「接続の操作」）。どれも呼んだ人の行だけを読み書きする。
// 相手の token は、認可コードと交換したとき（チームのアプリなら、中継の関数が交換して返したとき）だけここを通り、暗号化して保存する。サービスの Cookie は、本人の Chrome から受け取ったときだけ通る。
// 保存した token と Cookie は、この関数では復号できない

/** チームのアプリで受けた認可コード */
export type TeamCode = ReturnedCode & { readonly connector: string; readonly app: TeamApp };
type TeamApp = Extract<ConnectorFlowRow["app"], { kind: "team" }>;
/** チームのアプリで受け取り、保存しない token */
export type TeamTokens = { readonly connector: string; readonly app: TeamApp; readonly tokens: ConnectorTokens };

export type ConnectionModuleDeps = PeerDeps & Pick<TellDeps, "connections"> & {
  readonly flags: Pick<FeatureFlags, "isOn" | "valuesFor">;
  readonly webOrigin: string;
  // 呼ぶたびに、まとめて確かめる間だけ使う判定を返す
  readonly privateRepositories: () => PrivateRepositoryCheck;
  readonly seal: ConnectorCipher["seal"];
  readonly sealCookies: ConnectorCipher["sealCookies"];
  // token を復号できる中継の関数に、取り消しと削除を頼む
  readonly disconnect: (target: DisconnectTarget) => Promise<Removal>;
  // アプリの秘密を復号できる中継の関数に、認可コードの交換を頼む
  readonly exchangeTeamCode: (code: TeamCode) => Promise<Exchange>;
  // 同じ関数に、保存しない token の取り消しを頼む
  readonly revokeTeamTokens: (tokens: TeamTokens) => Promise<boolean>;
};

const TABLE = "connectors";
// 許可のページを開いてから戻るまでに待つ長さ
const FLOW_LIFETIME_MS = 10 * 60_000;

const SCOPE_INSUFFICIENT = refused(403, "scope_insufficient");
const TAKEN = refused(409, "connection_taken");
const APP_MISSING = refused(409, "connector_app_missing");
const ITEM_INVALID = refused(400, "item_invalid");
const URL_UNSUPPORTED = refused(409, "connector_url_unsupported");
const UNREACHABLE = refused(503, "connector_unreachable");
const FLOW_INVALID = refused(409, "connection_flow_invalid");
const CODE_REJECTED = refused(409, "connection_code_rejected");
const DENIED = refused(409, "connection_denied");
const scopeMissing = (missing_scopes: readonly string[]): HandlerOutput => ({ result: { ...failed(409, "connection_scope_missing"), missing_scopes }, writes: [] });
const TEAM_REQUIRED = refused(400, "connection_team_required");
const TEAM_FIXED = refused(409, "connection_team_fixed");
const DOMAIN_MISSING = refused(409, "domain_missing");
const companyMismatch = (account: string | null, company_domains: readonly string[]): HandlerOutput => ({ result: { ...failed(409, "connection_company_mismatch"), account, company_domains }, writes: [] });

type Read = Loaded<ConnectorConnectionRow>;
const scopeOf = ({ scope }: Pick<ConnectorConnectionRow, "scope">): { readonly scope: PluginScope } => ({ scope: scope ?? { kind: "all", excluded_project_ids: [] } });
type TeamId = Id<"team">;

/** ミッションのセッションの AI なら、そのセッションがコネクタに使うチーム（選んでいなければ undefined）。ほかの主体なら null */
async function teamOfMission({ principal, db }: HandlerContext): Promise<{ readonly teamId: TeamId | undefined } | null> {
  if (principal.kind !== "mission") return null;
  const session = principal.sessionId === null ? undefined : await ownSessionOf(db, principal.userId, principal.sessionId);
  return { teamId: session?.connector_team_id as TeamId | undefined };
}

/** 呼び出した主体に見える接続。委任には委任の範囲で使うもの、ミッションのセッションの AI にはそのセッションのチームのものだけ。前からの接続は、ここでチームに入れてから読む */
async function readVisible({ log }: ConnectionModuleDeps, ctx: HandlerContext): Promise<{ readonly caller: Caller; readonly shown: Read[] }> {
  const caller = await callerOf(ctx);
  await settleConnections(ctx.db, log, caller.userId);
  const [all, mission] = await Promise.all([connectionsOf(ctx.db, caller.userId), teamOfMission(ctx)]);
  const isVisible = ({ team_id }: ConnectorConnectionRow): boolean => {
    if (mission !== null) return team_id !== undefined && team_id === mission.teamId;
    return !caller.isDelegated || shownTeam(team_id, caller) !== null;
  };
  return { caller, shown: all.filter(({ row }) => isListed(scopeOf(row), caller) && isVisible(row)) };
}

/** 呼び出した人に見せるチーム。席を外れたか消えたチームは、まだ決まっていないのと同じに null */
const shownTeam = (teamId: ConnectorConnectionRow["team_id"], { shownTeams }: Caller): TeamId | null => [...shownTeams].find((one) => one === teamId) ?? null;

const shownGroup = (row: ConnectorConnectionRow, isDelegated: boolean): HeldAccountGroupRef | null => (isDelegated ? null : refOf(row.account_group));
const changed = (row: ConnectorConnectionRow, caller: Caller, version: number): HandlerOutput["result"] => {
  const { connection_id, connector, state, enabled = true } = row;
  return { ok: true, item: { connection_id, connector, team_id: shownTeam(row.team_id, caller), account_group: shownGroup(row, caller.isDelegated), state, enabled, version } };
};

/** 種類を止めているチーム。呼び出した人に見えるものだけ */
async function stoppedTeams(db: Db, { shownTeams }: Caller): Promise<(connector: string) => { team_id: Id<"team">; name: string }[]> {
  const stopped = await Promise.all(
    [...shownTeams].map(async (team_id) => {
      const limits = await loadAll(db, connectorLimitCodec, connectorLimitKey({ holder_id: team_id, connector: "" }).pk, "LIMIT#", TABLE);
      const connectors = limits.filter(({ row }) => row.limit === "stopped").map(({ row }) => row.connector);
      const name = connectors.length === 0 ? undefined : (await readTeam(db, team_id))?.row.name;
      return name === undefined ? [] : connectors.map((connector) => ({ connector, team: { team_id, name } }));
    }),
  );
  return (connector) => stopped.flat().flatMap((one) => (one.connector === connector ? [one.team] : []));
}

/** 公開のリポジトリを含むか、含まないと確かめられないプロジェクト */
async function openProjects({ privateRepositories }: ConnectionModuleDeps, db: Db, projectIds: ReadonlySet<string>): Promise<ReadonlySet<string>> {
  const isPrivate = privateRepositories();
  const open = await Promise.all([...projectIds].map(async (id) => ((await isOpenProject(db, isPrivate, id)) ? [id] : [])));
  return new Set(open.flat());
}

const list = (deps: ConnectionModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const { caller, shown } = await readVisible(deps, ctx);
  const rows = shown.map(({ row }) => row).filter((row) => isOffered(on, row.connector));
  const page = pageOf(rows, (row) => row.connection_id, raw as { readonly limit?: number; readonly cursor?: string });
  // 中継と同じく、公開のリポジトリを含むプロジェクトは、選んだものだけを使うものとして出す
  const unchosen = new Set(page.items.flatMap((row) => usedIn(scopeOf(row), caller).filter((id) => !isChosenProject(row, id))));
  const [stopped, open] = await Promise.all([stoppedTeams(ctx.db, caller), openProjects(deps, ctx.db, unchosen)]);
  const items = page.items.map((row) => {
    const { connection_id, connector, state, access, enabled = true, connected_at, version } = row;
    return {
      connection_id, connector, state, access, enabled, connected_at, version,
      host: row.custom === undefined ? null : new URL(row.custom.url).hostname,
      team_id: shownTeam(row.team_id, caller),
      account_group: shownGroup(row, caller.isDelegated),
      stopped_teams: stopped(connector),
      project_ids: usedIn(scopeOf(row), caller).filter((id) => isChosenProject(row, id) || !open.has(id)),
      future_projects: caller.isDelegated ? null : scopeOf(row).scope.kind === "all",
      owner_only: isOwnerOnly(scopeOf(row), caller),
    };
  });
  return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
};

type Entering = { readonly ok: true; readonly teamId: TeamId; readonly guards: readonly TransactItem[] } | { readonly ok: false; readonly refusal: HandlerOutput };

/** 接続を入れるチーム。ミッションのセッションの AI は、そのセッションのチームにだけ入れられる。見えないチームは、在ることも教えずに 404 で断る。省けるのは、見えるチームが 1 つの人だけ */
async function teamToEnter(ctx: HandlerContext, { shownTeams }: Caller, wanted: TeamId | undefined): Promise<TeamId | HandlerOutput> {
  const mission = await teamOfMission(ctx);
  const usable = mission === null ? [...shownTeams] : [...shownTeams].filter((one) => one === mission.teamId);
  if (wanted !== undefined) return usable.includes(wanted) ? wanted : NOT_FOUND;
  const [only, ...others] = usable;
  return only === undefined || others.length > 0 ? TEAM_REQUIRED : only;
}

/**
 * 接続を入れる先を確かめる。1 つのチームに、同じ種類の接続は 1 つだけ。guards は、並んだ入れる操作を片方ずつ通す書き込み。
 * 見逃しが無いよう、接続は、版を上げる行より後に読む
 */
async function enter({ log }: ConnectionModuleDeps, ctx: HandlerContext, caller: Caller, connector: string, wanted: TeamId | undefined): Promise<Entering> {
  const serial = await oneByOne(ctx.db, caller.userId);
  const teamId = await teamToEnter(ctx, caller, wanted);
  if (typeof teamId !== "string") return { ok: false, refusal: teamId };
  await settleConnections(ctx.db, log, caller.userId);
  const connections = await connectionsOf(ctx.db, caller.userId);
  if (connections.some(({ row }) => row.connector === connector && row.team_id === teamId)) return { ok: false, refusal: TAKEN };
  return { ok: true, teamId, guards: [serial] };
}

type Create = { readonly connector?: string; readonly url?: string; readonly connection_id?: string; readonly team_id?: Id<"team">; readonly project_ids?: readonly Id<"prj">[]; readonly access?: ConnectorConnectionRow["access"] };

type Client = { readonly ok: true; readonly app: ConnectorFlowRow["app"]; readonly clientId: string } | { readonly ok: false; readonly refusal: HandlerOutput };

/** 許可を受けるアプリ。相手へ自動で登録するか、チームの登録（teamId は、本人が席を持つチーム）を使う */
async function clientToAsk(deps: ConnectionModuleDeps, ctx: HandlerContext, connector: OauthConnector, teamId: Id<"team"> | undefined): Promise<Client> {
  if (teamId === undefined) {
    const clientId = await registerClient(deps, connector, deps.webOrigin);
    return clientId === null ? { ok: false, refusal: UNREACHABLE } : { ok: true, app: { kind: "auto", client_id: clientId }, clientId };
  }
  const registered = await readApp(ctx, { holder_id: teamId, connector: connector.id });
  if (registered === null) return { ok: false, refusal: APP_MISSING };
  return { ok: true, app: { kind: "team", team_id: teamId, app_id: registered.row.app_id }, clientId: registered.row.client_id };
}

type Asking = { readonly ok: true; readonly connector: OauthConnector; readonly custom?: ConnectorFlowRow["custom"] } | { readonly ok: false; readonly refusal: HandlerOutput };

/** 許可を受ける相手。自分で足したコネクタ（url は、入れた URL）は、始めるたびに許可の先を見つけ直す */
async function connectorToAsk(deps: ConnectionModuleDeps, on: Offer, id: string, url: string | undefined): Promise<Asking> {
  if (url === undefined) return { ok: true, connector: on.types.find((one) => one.id === id) as OauthConnector };
  const found = await discoverCustom(deps, id, url);
  if (found.kind === "found") return { ok: true, connector: found.connector, custom: found.custom };
  return { ok: false, refusal: found.kind === "unsupported" ? URL_UNSUPPORTED : UNREACHABLE };
}

/** 要求の項目の組が、つなぎ方に合わないときの答え。合えば null */
function refusalToCreate({ connector: given, url, connection_id, team_id, project_ids, access }: Create, id: string, on: Offer): HandlerOutput | null {
  if ((given === undefined) === (url === undefined)) return ITEM_INVALID;
  // つなぎ直しは、使う範囲を変えない
  if (access !== undefined && connection_id !== undefined) return ITEM_INVALID;
  if (!isOffered(on, id)) return OFF;
  const type = on.types.find((one) => one.id === id);
  // 自分で足したコネクタは、足すなら URL を、つなぎ直すなら接続を指す
  if (type === undefined) return (url === undefined) === (connection_id === undefined) || (url === undefined && team_id !== undefined) || (url === undefined && project_ids !== undefined) ? ITEM_INVALID : null;
  // ログインの型は、許可のページへ移らず、connections.login でつなぐ
  if (type.type !== "oauth") return ITEM_INVALID;
  // つなぎ直しは、チームを変えない。チームのアプリでつなぐときは、アプリを登録したチームをいつも指す
  const isTeamMisplaced = connection_id === undefined ? type.app === "team" && team_id === undefined : team_id !== undefined;
  return isTeamMisplaced || project_ids !== undefined ? ITEM_INVALID : null;
}

/** 新しい接続を使うプロジェクト。本人が選ばなければ、公開のリポジトリを含まないもの。使えるものが 1 つも無い委任なら null（つないだ委任からも見えない） */
async function usageOfNew(deps: ConnectionModuleDeps, db: Db, caller: Caller, chosen: Create["project_ids"]): Promise<Pick<ConnectorFlowRow, "scope" | "chosen_project_ids"> | null> {
  if (chosen !== undefined) {
    const project_ids = [...new Set(chosen)];
    return { scope: { kind: "selected", project_ids }, chosen_project_ids: project_ids };
  }
  const open = await openProjects(deps, db, caller.shown);
  if (!caller.isDelegated) return { scope: { kind: "all", excluded_project_ids: [...open] as Id<"prj">[] } };
  const project_ids = [...caller.shown].filter((one) => !open.has(one)) as Id<"prj">[];
  return project_ids.length === 0 ? null : { scope: { kind: "selected", project_ids } };
}

type FlowTarget = Pick<ConnectorFlowRow, "connection_id" | "reconnects" | "access" | "team_id" | "scope" | "chosen_project_ids">;
/** つなぐ先の接続と、許可を受けるアプリのチーム（appTeamId。チームのアプリでつなぐときだけ）、自分で足したコネクタの URL */
type Destination = { readonly ok: true; readonly target: FlowTarget; readonly appTeamId: TeamId | undefined; readonly customUrl: string | undefined } | { readonly ok: false; readonly refusal: HandlerOutput };

/** つなぎ直す接続。アプリのチームと URL は、接続のものを使う */
function destinationToReconnect({ connection_id }: Create, id: string, caller: Caller, shown: readonly Read[]): Destination {
  const row = shown.find((one) => one.row.connection_id === connection_id && one.row.connector === id)?.row;
  if (row === undefined) return { ok: false, refusal: NOT_FOUND };
  if (isOwnerOnly(scopeOf(row), caller)) return { ok: false, refusal: SCOPE_INSUFFICIENT };
  const appTeamId = row.app.kind === "team" ? (row.app.team_id as TeamId) : undefined;
  return { ok: true, target: { connection_id: row.connection_id, reconnects: true, access: row.access }, appTeamId, customUrl: row.custom?.url };
}

/** 本人が範囲を選ばなかった新しい接続で使える範囲。書く範囲を選べるのは、変えるときと同じく本人のログインだけ */
function startingAccess(id: string, { principal }: HandlerContext): ConnectorConnectionRow["access"] {
  const declared = CONNECTORS.find((one) => one.id === id);
  return principal.kind === "human" && declared?.type === "oauth" && declared.starts_writable === true ? "write" : "read";
}

/** 新しく足す接続 */
async function destinationToAdd(deps: ConnectionModuleDeps, ctx: HandlerContext, { team_id, project_ids, access }: Create, id: string, on: Offer, customUrl: string | undefined, caller: Caller): Promise<Destination> {
  if (caller.isDelegated && caller.shown.size === 0) return { ok: false, refusal: SCOPE_INSUFFICIENT };
  const entering = await enter(deps, ctx, caller, id, team_id);
  if (!entering.ok) return entering;
  const usage = await usageOfNew(deps, ctx.db, caller, project_ids);
  if (usage === null) return { ok: false, refusal: SCOPE_INSUFFICIENT };
  const target = { connection_id: newId("cnn", ctx.clock), reconnects: false, access: access ?? startingAccess(id, ctx), ...usage, team_id: entering.teamId };
  const type = on.types.find((one) => one.id === id);
  return { ok: true, target, appTeamId: type?.type === "oauth" && type.app === "team" ? entering.teamId : undefined, customUrl };
}

/** 許可のページの URL を作り、戻りを待つ途中の行を残す */
function startFlow({ webOrigin }: ConnectionModuleDeps, ctx: HandlerContext, { connector, custom }: Extract<Asking, { ok: true }>, { app, clientId }: Extract<Client, { ok: true }>, of: FlowTarget & Pick<ConnectorFlowRow, "holder_id" | "connector">): HandlerOutput {
  const expiresAtMs = ctx.clock.epochMs() + FLOW_LIFETIME_MS;
  const flow = {
    version: 1,
    state: newOauthState(),
    ...of,
    ...(custom === undefined ? {} : { custom }),
    app,
    code_verifier: newCodeVerifier(),
    expires_at: new Date(expiresAtMs).toISOString(),
    expire_at: expireAtSeconds(expiresAtMs),
  };
  return {
    result: { ok: true, item: { state: flow.state, authorize_url: authorizeUrlOf(connector, { ...flow, clientId }, webOrigin), expires_at: flow.expires_at } },
    writes: [putIfAbsent({ table: TABLE, item: rowToCreate(connectorFlowCodec, flow), onConflict: "fail" })],
  };
}

const create = (deps: ConnectionModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const item = raw as Create;
  const { connection_id, project_ids, access } = item;
  const givenUrl = item.url === undefined ? undefined : customUrlOf(item.url);
  const id = givenUrl === undefined ? (item.connector ?? "") : customIdOf(givenUrl);
  const refusal = refusalToCreate(item, id, on);
  if (refusal !== null) return refusal;
  // 審査していない相手を使うプロジェクトと、書く範囲は、本人のログインだけが選ぶ
  if ((project_ids !== undefined || access !== undefined) && ctx.principal.kind !== "human") return SCOPE_INSUFFICIENT;
  const { caller, shown } = await readVisible(deps, ctx);
  if (project_ids?.some((one) => !caller.shown.has(one)) === true) return NOT_FOUND;

  const destination = connection_id === undefined ? await destinationToAdd(deps, ctx, item, id, on, givenUrl, caller) : destinationToReconnect(item, id, caller, shown);
  if (!destination.ok) return destination.refusal;
  const { target, appTeamId, customUrl } = destination;
  if (appTeamId !== undefined && !caller.shownTeams.has(appTeamId)) return NOT_FOUND;
  const asking = await connectorToAsk(deps, on, id, customUrl);
  if (!asking.ok) return asking.refusal;
  const client = await clientToAsk(deps, ctx, asking.connector, appTeamId);
  if (!client.ok) return client.refusal;
  return startFlow(deps, ctx, asking, client, { holder_id: caller.userId, connector: id, ...target });
};

/** 相手と交換し終えた許可。確定の組み直しで呼び直されても、1 回しか使えない認可コードを送り直さない */
type Granted = { readonly flow: ConnectorFlowRow; readonly connector: OauthConnector; readonly tokens: ConnectorTokens; readonly ciphertext: Uint8Array<ArrayBuffer>; readonly expiresIn: number | undefined; readonly account: ConnectorAccount | undefined };
const GRANTED = Symbol("交換し終えた許可");
function grantedOf({ requestScope }: HandlerContext): Map<string, Granted> {
  const found = (requestScope.get(GRANTED) as Map<string, Granted> | undefined) ?? new Map<string, Granted>();
  requestScope.set(GRANTED, found);
  return found;
}

/** 保存しない token の取り消しを求める。取り消しの URL を持たない種類（Figma）と、取り消すと今つながっている接続まで無効になる種類（Google Workspace）では送らない。チームのアプリの秘密はこの関数では復号できないので、中継の関数に頼む */
async function discard(deps: ConnectionModuleDeps, { flow: { app }, connector, tokens }: Granted): Promise<void> {
  if (!hasEndpoint(connector, "revoke") || connector.revokes_all === true) return;
  const revoking = app.kind === "team" ? deps.revokeTeamTokens({ connector: connector.id, app, tokens }) : revokeTokens({ ...deps, policy: "http-connector-connect" }, connector, { client_id: app.client_id }, tokens);
  await revoking.catch((error: unknown) => deps.log.warn("保存しないコネクタの token を取り消せない", { error: errorNameOf(error), connector: connector.id }));
}

/** 書く接続。before は、つなぎ直す今の行 */
type Placing = Pick<ConnectorFlowRow, "holder_id" | "connector" | "connection_id" | "access" | "team_id" | "scope" | "chosen_project_ids" | "custom"> & Pick<ConnectorConnectionRow, "app">;
type Written = { readonly row: ConnectorConnectionRow | Omit<ConnectorConnectionRow, "incarnation" | "schema_version">; readonly write: TransactItem };

type Place = { readonly ok: true; readonly before: Read | null; readonly guards: readonly TransactItem[] } | { readonly ok: false; readonly refusal: HandlerOutput };

/** 始めたときのチームのアプリを、本人が今も使えるか。登録が替わったか、席を外れていれば使えない */
async function holdsApp(ctx: HandlerContext, connector: string, { team_id, app_id }: TeamApp): Promise<boolean> {
  const holder_id = team_id as Id<"team">;
  const [{ shownTeams }, registered] = await Promise.all([callerOf(ctx), readApp(ctx, { holder_id, connector })]);
  return shownTeams.has(holder_id) && registered?.row.app_id === app_id;
}

/** 認可コードを交換する。チームのアプリの秘密はこの関数では復号できないので、中継の関数に頼む */
async function exchangeWith(deps: ConnectionModuleDeps, connector: OauthConnector, app: ConnectorFlowRow["app"], returned: ReturnedCode): Promise<Exchange> {
  if (app.kind === "auto") return exchangeCode(deps, connector, { client_id: app.client_id }, returned, deps.webOrigin);
  try {
    return await deps.exchangeTeamCode({ ...returned, connector: connector.id, app });
  } catch (error) {
    deps.log.warn("コネクタの中継に認可コードの交換を頼めない", { error: errorNameOf(error), connector: connector.id });
    return { kind: "unreachable" };
  }
}

/** 許可を終えた接続を、今も書けるか。始めた後に、つなぎ直す接続が消えたか、入れるチームの席を外れていれば、初めからつなぎ直す */
async function placeOf(deps: ConnectionModuleDeps, ctx: HandlerContext, flow: ConnectorFlowRow): Promise<Place> {
  if (flow.reconnects) {
    const before = (await readVisible(deps, ctx)).shown.find(({ row }) => row.connection_id === flow.connection_id);
    return before === undefined ? { ok: false, refusal: FLOW_INVALID } : { ok: true, before, guards: [] };
  }
  // チームを持たない途中の行は、チームで分ける前の版が始めた
  if (flow.team_id === undefined) return { ok: false, refusal: FLOW_INVALID };
  const place = await enter(deps, ctx, await callerOf(ctx), flow.connector, flow.team_id as TeamId);
  if (place.ok) return { ok: true, before: null, guards: place.guards };
  return { ok: false, refusal: place.refusal === TAKEN ? TAKEN : FLOW_INVALID };
}

type Company = Pick<ConnectorConnectionRow, "company_domain">;

/** 許可したアカウントの会社を、つなぐアプリのチームの会社のドメインと照らす。会社を見分けない種類では照らさず、行にも残さない */
async function companyOf({ log }: ConnectionModuleDeps, ctx: HandlerContext, { flow: { app }, connector, account }: Granted): Promise<{ readonly ok: true; readonly company: Company } | { readonly ok: false; readonly refusal: HandlerOutput }> {
  if (connector.company_claim === undefined) return { ok: true, company: {} };
  const domains = app.kind === "team" ? ((await companyDomainsOf(ctx, log, app.team_id as TeamId)) ?? []) : [];
  if (domains.length === 0) return { ok: false, refusal: DOMAIN_MISSING };
  const company_domain = domains.find((domain) => domain === account?.company);
  return company_domain === undefined ? { ok: false, refusal: companyMismatch(account?.email ?? null, domains) } : { ok: true, company: { company_domain } };
}

/** 許可かログインを受けた接続の行 */
function connectionWrite({ holder_id, connection_id, connector, app, access, team_id, scope, chosen_project_ids, custom }: Placing, before: Read | null, now: string, company: Company = {}): Written {
  if (before !== null) {
    const next: ConnectorConnectionRow = { ...before.row, ...company, app, state: "connected", ...(custom === undefined || before.row.custom === undefined ? {} : { custom: { ...before.row.custom, ...custom } }), connected_at: now, updated_at: now };
    return { row: next, write: replaceRead({ table: TABLE, codec: connectorConnectionWriterOf(next), read: before, next, onConflict: "rebuild" }) };
  }
  const row = {
    version: 1, connection_id, holder_id, connector, app, access, state: "connected" as const,
    ...(scope === undefined ? {} : { scope }),
    ...(chosen_project_ids === undefined ? {} : { chosen_project_ids }),
    // 本人が名前と説明を見て認めるまで、道具を 1 つも出さない
    ...(custom === undefined ? {} : { custom: { ...custom, tools: [] } }),
    ...(team_id === undefined ? {} : { team_id }),
    ...company,
    connected_at: now, updated_at: now,
  };
  return { row, write: putIfAbsent({ table: TABLE, item: rowToCreate(connectorConnectionCodec, row), onConflict: "rebuild" }) };
}

/** 相手の token の暗号文の行 */
async function valueWrite(ctx: HandlerContext, { flow: { holder_id, connection_id }, ciphertext, expiresIn }: Granted, now: string): Promise<TransactItem> {
  const read = await load(ctx.db, connectorValueCodec, connectorValueKey({ holder_id, target_id: connection_id }), TABLE);
  const value = { version: 1, target_id: connection_id, holder_id, ciphertext, ...expiryOf(expiresIn, ctx.clock), updated_at: now };
  // 前の token の「更新中」の印は引き継がない
  return read === null
    ? putIfAbsent({ table: TABLE, item: rowToCreate(connectorValueCodec, value), onConflict: "rebuild" })
    : replaceRead({ table: TABLE, codec: connectorValueCodec, read, next: { ...value, schema_version: read.row.schema_version, incarnation: read.row.incarnation }, onConflict: "rebuild" });
}

/** サービスの Cookie の暗号文の行。版が上がるので、動いている手順は、替わった Cookie をこの行に上書きできない */
async function loginWrite(ctx: HandlerContext, { holder_id, connection_id }: Placing, ciphertext: Uint8Array<ArrayBuffer>, now: string): Promise<TransactItem> {
  const read = await load(ctx.db, connectorLoginCodec, connectorLoginKey({ holder_id, connection_id }), TABLE);
  return read === null
    ? putIfAbsent({ table: TABLE, item: rowToCreate(connectorLoginCodec, { version: 1, connection_id, holder_id, ciphertext, updated_at: now }), onConflict: "rebuild" })
    : replaceRead({ table: TABLE, codec: connectorLoginCodec, read, next: { ...read.row, ciphertext, updated_at: now }, onConflict: "rebuild" });
}

type Complete = { readonly state: string; readonly code?: string; readonly error?: string; readonly iss?: string };
type Returned = Complete & { readonly code: string };

/** 本人が始め、期限の内にある途中の行。無ければ null */
async function flowOf({ db, clock }: HandlerContext, userId: Id<"usr">, state: string): Promise<Loaded<ConnectorFlowRow> | null> {
  const read = await load(db, connectorFlowCodec, connectorFlowKey({ holder_id: userId, state }), TABLE);
  // TTL の削除は遅れるので、期限はこの列で照らす
  return read === null || Date.parse(read.row.expires_at) <= clock.epochMs() ? null : read;
}

const endFlow = ({ row, stored }: Loaded<ConnectorFlowRow>): TransactItem => deleteIfVersion({ table: TABLE, key: connectorFlowKey(row), expect: stored, onConflict: "state_mismatch" });

/** 許可しなかった戻り。途中の行を消し、同じ state の戻りをもう受け取らない */
async function deny(ctx: HandlerContext, userId: Id<"usr">, state: string): Promise<HandlerOutput> {
  const read = await flowOf(ctx, userId, state);
  if (read === null) return FLOW_INVALID;
  const ended = await ctx.checkRequester([endFlow(read)]);
  return ended.kind === "committed" ? DENIED : FLOW_INVALID;
}

/** 途中の行を消してから、認可コードを token に交換する。戻りは 1 回しか使えない */
async function exchange(deps: ConnectionModuleDeps, ctx: HandlerContext, on: Offer, { state, code, iss }: Returned, userId: Id<"usr">): Promise<Granted | HandlerOutput> {
  const read = await flowOf(ctx, userId, state);
  if (read === null) return FLOW_INVALID;
  const flow = read.row;
  const connector = isOffered(on, flow.connector) ? (customConnectorOf(flow) ?? on.types.find(({ id }) => id === flow.connector)) : undefined;
  if (connector?.type !== "oauth") return OFF;
  if (flow.app.kind === "team" && !(await holdsApp(ctx, flow.connector, flow.app))) return FLOW_INVALID;
  const place = await placeOf(deps, ctx, flow);
  if (!place.ok) return place.refusal;

  const taken = await ctx.checkRequester([endFlow(read)]);
  if (taken.kind !== "committed") return FLOW_INVALID;
  if (!isIssuer(connector, iss)) return CODE_REJECTED;
  const answer = await exchangeWith(deps, connector, flow.app, { code, code_verifier: flow.code_verifier, access: flow.access });
  if (answer.kind === "rejected") return CODE_REJECTED;
  if (answer.kind === "insufficient") return scopeMissing(answer.missing);
  // 届かなかっただけなら、同じ戻りでもう一度試せるよう、途中の行を戻す
  if (answer.kind === "unreachable") return { ...UNREACHABLE, writes: [putIfAbsent({ table: TABLE, item: rowToCreate(connectorFlowCodec, flow), onConflict: "fail" })] };
  const { tokens, expiresIn, account } = answer;
  const ciphertext = await deps.seal(tokens, { holder_id: flow.holder_id, target_id: flow.connection_id, connector: connector.id });
  return { flow, connector, tokens, ciphertext, expiresIn, account };
}

const complete = (deps: ConnectionModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const { code, ...item } = raw as Complete;
  if ((code === undefined) === (item.error === undefined)) return ITEM_INVALID;
  const caller = await callerOf(ctx);
  const { userId } = caller;
  if (code === undefined) return deny(ctx, userId, item.state);
  const grants = grantedOf(ctx);
  const granted = grants.get(item.state) ?? (await exchange(deps, ctx, on, { ...item, code }, userId));
  if ("result" in granted) return granted;
  grants.set(item.state, granted);
  const place = await placeOf(deps, ctx, granted.flow);
  if (!place.ok) {
    // 交換している間に、同じ種類をつないだか、つなぎ直す先が消えた。保存しない token を、相手に残さない
    await discard(deps, granted);
    return place.refusal;
  }
  const checked = await companyOf(deps, ctx, granted);
  if (!checked.ok) {
    await discard(deps, granted);
    return checked.refusal;
  }
  const now = ctx.clock.iso();
  const { row, write } = connectionWrite(granted.flow, place.before, now, checked.company);
  const settled = await settleAuthRequest(deps, ctx, row as ConnectorConnectionRow);
  return { ...settled, result: changed(row as ConnectorConnectionRow, caller, (place.before?.row.version ?? 0) + 1), writes: [write, await valueWrite(ctx, granted, now), ...place.guards, ...settled.writes] };
};

type Login = { readonly connector: string; readonly cookies: readonly ServiceCookie[]; readonly team_id?: TeamId; readonly connection_id?: string };

/** ログインの型の種類を、本人の Chrome から受け取った Cookie でつなぐか、つなぎ直す */
const login = (deps: ConnectionModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const { connector: id, cookies: given, team_id, connection_id } = raw as Login;
  const connector = on.types.find((one) => one.id === id);
  if (connector === undefined) return OFF;
  if (connector.type !== "login" || (connection_id !== undefined && team_id !== undefined)) return ITEM_INVALID;
  // 拡張機能も絞るが、宣言のオリジンのほかの Cookie は、届いても預からない
  const cookies = cookiesOf(connector.origin, given);
  if (cookies.length === 0) return ITEM_INVALID;

  const { caller, shown } = await readVisible(deps, ctx);
  const common = { holder_id: caller.userId, connector: id, app: { kind: "login" } } as const;
  let placing: Placing;
  let before: Read | null = null;
  let guards: readonly TransactItem[] = [];
  if (connection_id !== undefined) {
    const found = shown.find(({ row }) => row.connection_id === connection_id && row.connector === id);
    if (found === undefined) return NOT_FOUND;
    before = found;
    placing = { ...common, connection_id: found.row.connection_id, access: found.row.access };
  } else {
    const place = await enter(deps, ctx, caller, id, team_id);
    if (!place.ok) return place.refusal;
    ({ guards } = place);
    // 本人のログインには、いつも範囲がある
    placing = { ...common, connection_id: newId("cnn", ctx.clock), access: "read", ...(await usageOfNew(deps, ctx.db, caller, undefined)), team_id: place.teamId };
  }
  const now = ctx.clock.iso();
  const ciphertext = await deps.sealCookies(cookies, { holder_id: placing.holder_id, target_id: placing.connection_id, connector: id });
  const { row, write } = connectionWrite(placing, before, now);
  const settled = await settleAuthRequest(deps, ctx, row as ConnectorConnectionRow);
  return { ...settled, result: changed(row as ConnectorConnectionRow, caller, (before?.row.version ?? 0) + 1), writes: [write, await loginWrite(ctx, placing, ciphertext, now), ...guards, ...settled.writes] };
};

type Update = {
  readonly connection_id: string;
  readonly version: number;
  readonly enabled?: boolean;
  readonly access?: ConnectorConnectionRow["access"];
  readonly team_id?: TeamId;
  readonly future_projects?: boolean;
  readonly add_project_ids?: readonly Id<"prj">[];
  readonly remove_project_ids?: readonly Id<"prj">[];
};

/** 指したプロジェクトが、どれも呼び出した主体に見えるか */
const pointsAtShown = ({ add_project_ids: add = [], remove_project_ids: remove = [] }: Update, caller: Caller): boolean => [...add, ...remove].every((id) => caller.shown.has(id));

/** 見える接続を変えられないときの答え。変えてよければ null */
function refusalToUpdate({ version, enabled, access, team_id, future_projects, add_project_ids, remove_project_ids }: Update, row: ConnectorConnectionRow, caller: Caller, ctx: HandlerContext, on: Offer): HandlerOutput | null {
  if (!isOffered(on, row.connector)) return OFF;
  if (row.version !== version) return refused(409, "version_mismatch");
  // 書く範囲は、確認に答えられる本人のログインだけが選ぶ。使うチームも、どの会社の仕事に使うかを決めるので同じにする。委任にもミッションの証明にも変えさせない
  if ((access !== undefined || team_id !== undefined) && ctx.principal.kind !== "human") return SCOPE_INSUFFICIENT;
  // 審査していない相手を使うプロジェクトも、本人のログインだけが選ぶ
  const choosesProjects = [future_projects, add_project_ids, remove_project_ids].some((one) => one !== undefined);
  if (row.custom !== undefined && choosesProjects && ctx.principal.kind !== "human") return SCOPE_INSUFFICIENT;
  // 「すべて」の形にするのは本人だけ。行の全部に効く変更は、範囲の外にも効くものにはできない
  if (caller.isDelegated && (future_projects !== undefined || (enabled !== undefined && isOwnerOnly(scopeOf(row), caller)))) return SCOPE_INSUFFICIENT;
  return null;
}

/** 変えた後に使うプロジェクト。もう見えないものは落とす */
function usageAfter({ future_projects, add_project_ids: add = [], remove_project_ids: remove = [] }: Update, row: ConnectorConnectionRow, { visible }: Caller): Pick<ConnectorConnectionRow, "scope" | "chosen_project_ids"> {
  const seen = withoutUnseen(scopeOf(row).scope, visible);
  const scope = withProjects(future_projects === undefined ? seen : withFuture(seen, future_projects, visible), [...add], [...remove]);
  const chosen = (row.chosen_project_ids ?? []).filter((id) => visible.has(id) && remove.every((one) => one !== id));
  return { scope, chosen_project_ids: [...new Set([...chosen, ...add])] };
}

/** 今ある接続を、本人が選んだチームへ入れてよいか。認証はやり直さないので、つないだアプリと、覚えている会社で確かめる */
async function moveTo(deps: ConnectionModuleDeps, ctx: HandlerContext, caller: Caller, row: ConnectorConnectionRow, teamId: TeamId): Promise<Entering> {
  const place = await enter(deps, ctx, caller, row.connector, teamId);
  if (!place.ok) return place;
  if (row.app.kind === "team" && row.app.team_id !== teamId) return { ok: false, refusal: TEAM_FIXED };
  const fit = await companyFit(ctx.db, deps.log, row, teamId);
  if (fit.kind === "mismatch") return { ok: false, refusal: companyMismatch(null, fit.domains) };
  return fit.kind === "unreadable" ? { ok: false, refusal: DOMAIN_MISSING } : place;
}

const update = (deps: ConnectionModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const item = raw as Update;
  const { connection_id, version, enabled, access, team_id } = item;
  const { caller, shown } = await readVisible(deps, ctx);
  const read = shown.find(({ row }) => row.connection_id === connection_id);
  if (read === undefined || !pointsAtShown(item, caller)) return NOT_FOUND;
  const { row } = read;
  const refusal = refusalToUpdate(item, row, caller, ctx, on);
  if (refusal !== null) return refusal;

  const place = team_id === undefined || team_id === row.team_id ? null : await moveTo(deps, ctx, caller, row, team_id);
  if (place?.ok === false) return place.refusal;

  const next: ConnectorConnectionRow = { ...(place === null ? row : inTeam(row, place.teamId)), enabled: enabled ?? row.enabled ?? true, access: access ?? row.access, ...usageAfter(item, row, caller), updated_at: ctx.clock.iso() };
  // 使える接続をチームに入れると、そのチームの認証の依頼は済む
  const settled = place === null || next.state !== "connected" ? { writes: [] } : await settleAuthRequest(deps, ctx, next);
  return {
    ...settled,
    result: changed(next, caller, version + 1),
    writes: [replaceRead({ table: TABLE, codec: connectorConnectionWriterOf(next), read, next, onConflict: "version_mismatch" }), ...(place?.guards ?? []), ...settled.writes],
  };
};

// 確かめてから頼むまでに接続の行が変わったら（token の更新の印・道具の一覧の読み直しなど）、確かめ直す回数
const DELETE_ATTEMPTS = 3;

const remove = (deps: ConnectionModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const { connection_id } = raw as Pick<ConnectorConnectionRow, "connection_id">;
  for (let attempt = 0; attempt < DELETE_ATTEMPTS; attempt += 1) {
    const { caller, shown } = await readVisible(deps, ctx);
    const row = shown.find((one) => one.row.connection_id === connection_id)?.row;
    if (row === undefined) return NOT_FOUND;
    if (!isOffered(on, row.connector)) return OFF;
    if (isOwnerOnly(scopeOf(row), caller)) return SCOPE_INSUFFICIENT;
    const mismatch = refused(409, "state_mismatch");
    if (!(await ctx.checkRequester())) return mismatch;
    const { holder_id, version, incarnation, connector } = row;
    const removal = await deps.disconnect({ holder_id, connection_id, version, incarnation });
    if (removal !== "changed") return { result: { ok: true, item: { connection_id, connector, revoked: removal === "revoked" } }, writes: [] };
  }
  return refused(409, "state_mismatch");
};

export function createConnectionHandlers(deps: ConnectionModuleDeps): Readonly<Record<string, Handler>> {
  const guarded = (handle: OfferHandle): Handler => whenOffered(deps.flags, handle);
  return {
    "connections.list": guarded(list(deps)),
    "connections.create": guarded(create(deps)),
    "connections.complete": guarded(complete(deps)),
    "connections.login": guarded(login(deps)),
    "connections.update": guarded(update(deps)),
    "connections.delete": guarded(remove(deps)),
  };
}
