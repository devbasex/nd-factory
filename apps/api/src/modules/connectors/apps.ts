import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { connectorAppCodec, connectorAppKey, type ConnectorAppRow, connectorValueCodec, connectorValueKey } from "@nd-factory/contracts/rows/connectors";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { load, loadAll, ownedTeam } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { pageOf } from "../teams/rules.ts";
import type { ConnectorCipher } from "./cipher.ts";
import { companyDomainsWrite, hasCompanyDomains } from "./companies.ts";
import { type Handle, NOT_FOUND, OFF, refused, whenConnectorsOn } from "./gate.ts";

// チームのアプリの登録の操作（docs/nd-factory/connector-connections.md の「チームのアプリの操作」）。
// 秘密は暗号化して、登録とは別の行に置く。この関数では復号できず、応答・操作の記録・ログにも出さない

export type ConnectorAppModuleDeps = { readonly flags: Pick<FeatureFlags, "valuesFor">; readonly sealAppSecret: ConnectorCipher["sealAppSecret"] };

type AppOp<N extends string> = ItemOf<Extract<(typeof OPERATIONS)[number], { name: `connector_apps.${N}` }>>;
type AppRef = Pick<ConnectorAppRow, "holder_id" | "connector">;

const TABLE = "connectors";
const TAKEN = refused(409, "connector_app_taken");
const UNNEEDED = refused(400, "connector_app_unneeded");
const DOMAIN_MISSING = refused(409, "domain_missing");
const MISMATCH = refused(409, "version_mismatch");

const refOf = ({ team_id, connector }: { readonly team_id: string; readonly connector: string }): AppRef => ({ holder_id: team_id as Id<"team">, connector });
/** チームのアプリの登録。無ければ null */
export const readApp = (ctx: HandlerContext, ref: AppRef) => load(ctx.db, connectorAppCodec, connectorAppKey(ref), TABLE);
const readSecret = (ctx: HandlerContext, { holder_id, app_id }: ConnectorAppRow) => load(ctx.db, connectorValueCodec, connectorValueKey({ holder_id, target_id: app_id }), TABLE);
type ReadSecret = NonNullable<Awaited<ReturnType<typeof readSecret>>>;

const viewOf = ({ connector, updated_at }: ConnectorAppRow, version: number) => ({ ok: true as const, item: { connector, updated_at, version } });

const newSecret = async ({ sealAppSecret }: ConnectorAppModuleDeps, { holder_id, connector, app_id, updated_at }: Omit<ConnectorAppRow, "incarnation" | "schema_version">, secret: string): Promise<TransactItem> => {
  const ref = { holder_id, target_id: app_id };
  return putIfAbsent({ table: TABLE, item: rowToCreate(connectorValueCodec, { version: 1, ...ref, ciphertext: await sealAppSecret(secret, { ...ref, connector }), updated_at }), onConflict: "rebuild" });
};
const deleteSecret = ({ row, stored }: ReadSecret): TransactItem => deleteIfVersion({ table: TABLE, key: connectorValueKey(row), expect: stored, onConflict: "rebuild" });

const list: Handle = async (raw, ctx, on) => {
  const { team_id, ...paging } = raw as AppOp<"list">;
  const apps = await loadAll(ctx.db, connectorAppCodec, connectorAppKey(refOf({ team_id, connector: "" })).pk, "APP#", TABLE);
  const page = pageOf(apps.map(({ row }) => row).filter(({ connector }) => on.some(({ id }) => id === connector)), ({ connector }) => connector, paging);
  return { result: { ok: true, items: page.items.map((row) => viewOf(row, row.version).item), next_cursor: page.next_cursor }, writes: [] };
};

const create = (deps: ConnectorAppModuleDeps): Handle => async (raw, ctx, on) => {
  const item = raw as AppOp<"create">;
  const connector = on.find(({ id }) => id === item.connector);
  if (connector === undefined) return OFF;
  if (connector.type !== "oauth" || connector.app !== "team") return UNNEEDED;
  const owned = await ownedTeam(ctx, item.team_id as Id<"team">);
  if (!owned.ok) return owned.refused;
  const ref = refOf(item);
  if ((await readApp(ctx, ref)) !== null) return TAKEN;
  // 会社を見分ける種類は、照らす会社のドメインが空のまま登録させない
  if (connector.company_claim !== undefined && item.company_domains === undefined && !(await hasCompanyDomains(ctx, ref.holder_id))) return DOMAIN_MISSING;
  const written = { holder_id: ref.holder_id, updated_by: owned.person, updated_at: ctx.clock.iso() };
  const row = { version: 1, ...ref, ...written, app_id: newId("cap", ctx.clock), client_id: item.client_id };
  const domainWrites = item.company_domains === undefined ? [] : [await companyDomainsWrite(ctx, written, item.company_domains)];
  return {
    result: { ok: true, item: { connector: row.connector, updated_at: row.updated_at, version: 1 } },
    writes: [owned.seatCheck, putIfAbsent({ table: TABLE, item: rowToCreate(connectorAppCodec, row), onConflict: "rebuild" }), await newSecret(deps, row, item.client_secret), ...domainWrites],
  };
};

const update = (deps: ConnectorAppModuleDeps): Handle => async (raw, ctx, on) => {
  const item = raw as AppOp<"update">;
  if (!on.some(({ id }) => id === item.connector)) return OFF;
  const owned = await ownedTeam(ctx, item.team_id as Id<"team">);
  if (!owned.ok) return owned.refused;
  const read = await readApp(ctx, refOf(item));
  if (read === null) return NOT_FOUND;
  const { row } = read;
  if (row.version !== item.version) return MISMATCH;
  // クライアントの ID が同じなら、同じアプリの秘密の入れ替えである。登録の ID を変えず、結んだ接続を使い続けられるようにする
  const isSameApp = item.client_id === undefined || item.client_id === row.client_id;
  const next: ConnectorAppRow = { ...row, ...(isSameApp ? {} : { app_id: newId("cap", ctx.clock), client_id: item.client_id! }), updated_by: owned.person, updated_at: ctx.clock.iso() };
  const secret = await readSecret(ctx, row);
  const secretWrites =
    isSameApp && secret !== null
      ? [replaceRead({ table: TABLE, codec: connectorValueCodec, read: secret, next: { ...secret.row, ciphertext: await deps.sealAppSecret(item.client_secret, { ...secret.row, connector: row.connector }), updated_at: next.updated_at }, onConflict: "rebuild" })]
      : [...(secret === null ? [] : [deleteSecret(secret)]), await newSecret(deps, next, item.client_secret)];
  return {
    result: viewOf(next, row.version + 1),
    writes: [owned.seatCheck, replaceRead({ table: TABLE, codec: connectorAppCodec, read, next, onConflict: "version_mismatch" }), ...secretWrites],
  };
};

const remove: Handle = async (raw, ctx, on) => {
  const item = raw as AppOp<"delete">;
  if (!on.some(({ id }) => id === item.connector)) return OFF;
  const owned = await ownedTeam(ctx, item.team_id as Id<"team">);
  if (!owned.ok) return owned.refused;
  const read = await readApp(ctx, refOf(item));
  if (read === null) return NOT_FOUND;
  if (read.row.version !== item.version) return MISMATCH;
  const secret = await readSecret(ctx, read.row);
  return {
    result: { ok: true, item: { connector: read.row.connector } },
    writes: [owned.seatCheck, deleteIfVersion({ table: TABLE, key: connectorAppKey(read.row), expect: read.stored, onConflict: "version_mismatch" }), ...(secret === null ? [] : [deleteSecret(secret)])],
  };
};

export function createConnectorAppHandlers(deps: ConnectorAppModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "connector_apps.list": whenConnectorsOn(deps.flags, list),
    "connector_apps.create": whenConnectorsOn(deps.flags, create(deps)),
    "connector_apps.update": whenConnectorsOn(deps.flags, update(deps)),
    "connector_apps.delete": whenConnectorsOn(deps.flags, remove),
  };
}
