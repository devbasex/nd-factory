import { connectorAuthRequestCodec, type ConnectorAuthRequestRow, type ConnectorConnectionRow, customConnectorId } from "@nd-factory/contracts/rows/connectors";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readContainers } from "../local/consultations.ts";
import { isMovedAway } from "../local/rows.ts";
import { isLive } from "../local/session-givable.ts";
import { readOwnerMachines } from "../machines/rows.ts";
import { loadAll, type Loaded, personOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { pageOf } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import { authBlockOf, declineWrite } from "./auth-asks.ts";
import { connectionsOf } from "./connection-teams.ts";
import { isOffered, NOT_FOUND, type Offer, type OfferHandle, whenOffered } from "./gate.ts";

// 認証の依頼を本人が読み、「今回は認証しない」と答える操作（docs/nd-factory/connector-auth-requests.md）。依頼を作るのは中継で、認証が済んだ依頼はつなぐ操作が消す

type AuthRequestModuleDeps = { readonly flags: Pick<FeatureFlags, "valuesFor">; readonly log: Pick<Logger, "warn"> };
type Read = Loaded<ConnectorAuthRequestRow>;
type Target = Pick<ConnectorAuthRequestRow, "request_id">;

/** 本人だけに通す。委任は認可が先に断るが、ミッションの証明は読む操作を通るので、ここで断る */
const forPerson =
  (handle: OfferHandle): OfferHandle =>
  async (item, ctx, on) => (ctx.principal.kind === "human" ? handle(item, ctx, on) : NOT_FOUND);

const ownRequests = async (ctx: HandlerContext, on: Offer): Promise<Read[]> =>
  (await loadAll(ctx.db, connectorAuthRequestCodec, `HOLDER#${personOf(ctx)}`, "AUTH_REQUEST#", "connectors")).filter(({ row }) => isOffered(on, row.connector));

/** 動いているか、始める途中の本人のセッション */
async function liveSessions({ db }: HandlerContext, userId: Id<"usr">): Promise<ReadonlySet<string>> {
  const machines = await readOwnerMachines(db, userId);
  const rows = (await Promise.all(machines.map(({ machine_id }) => readContainers(db, machine_id)))).flat();
  return new Set(rows.filter((row) => isLive(row) && !isMovedAway(row)).map(({ session_id }) => session_id));
}

/** 本人に見せる依頼。今認証しても進むものが無ければ null */
async function shownOf({ log }: AuthRequestModuleDeps, ctx: HandlerContext, { row }: Read, live: ReadonlySet<string>, connections: readonly ConnectorConnectionRow[]) {
  const { request_id, connector, team_id, created_at } = row;
  const waiting = row.waiting.filter(({ session_id }) => live.has(session_id));
  const connection = connections.find((one) => one.connector === connector && one.team_id === team_id);
  // 自分で足したコネクタは、接続を消すと、つなぐ先の URL も無くなる
  const isGone = connection === undefined && customConnectorId.safeParse(connector).success;
  if (waiting.length === 0 || isGone) return null;
  const teamId = team_id as Id<"team">;
  if ((await seatOf(ctx.db, teamId, personOf(ctx))) === null || (await authBlockOf({ db: ctx.db, log }, connector, teamId)) !== null) return null;
  return { request_id, connector, team_id, connection_id: connection?.connection_id ?? null, host: connection?.custom === undefined ? null : new URL(connection.custom.url).hostname, waiting, created_at };
}

async function shownRequests(deps: AuthRequestModuleDeps, ctx: HandlerContext, on: Offer) {
  const reads = (await ownRequests(ctx, on)).filter(({ row }) => row.waiting.length > 0);
  // 依頼が無ければ、ほかの行を読まない
  if (reads.length === 0) return [];
  const userId = personOf(ctx);
  const [live, connections] = await Promise.all([liveSessions(ctx, userId), connectionsOf(ctx.db, userId)]);
  const rows = connections.map(({ row }) => row);
  return (await Promise.all(reads.map((read) => shownOf(deps, ctx, read, live, rows)))).filter((one) => one !== null);
}

const list =
  (deps: AuthRequestModuleDeps): OfferHandle =>
  async (raw, ctx, on) => {
    const page = pageOf(await shownRequests(deps, ctx, on), ({ request_id }) => request_id, raw as { readonly limit?: number; readonly cursor?: string });
    return { result: { ok: true, items: page.items, next_cursor: page.next_cursor }, writes: [] };
  };

const get =
  (deps: AuthRequestModuleDeps): OfferHandle =>
  async (raw, ctx, on) => {
    const item = (await shownRequests(deps, ctx, on)).find(({ request_id }) => request_id === (raw as Target).request_id);
    return item === undefined ? NOT_FOUND : { result: { ok: true, item }, writes: [] };
  };

const decline: OfferHandle = async (raw, ctx, on) => {
  const { request_id } = raw as Target;
  const read = (await ownRequests(ctx, on)).find(({ row }) => row.request_id === request_id);
  if (read === undefined) return NOT_FOUND;
  // 待つセッションが無ければ、同じ答えの送り直し
  return { result: { ok: true, item: { request_id } }, writes: read.row.waiting.length === 0 ? [] : [declineWrite(read, ctx.clock)] };
};

export function createAuthRequestHandlers(deps: AuthRequestModuleDeps): Readonly<Record<string, Handler>> {
  const guarded = (handle: OfferHandle): Handler => whenOffered(deps.flags, forPerson(handle));
  return {
    "connector_auth_requests.list": guarded(list(deps)),
    "connector_auth_requests.get": guarded(get(deps)),
    "connector_auth_requests.decline": guarded(decline),
  };
}
