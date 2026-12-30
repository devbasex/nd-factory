import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { connectorLimitCodec, connectorLimitKey, type ConnectorLimitRow } from "@nd-factory/contracts/rows/connectors";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load, loadAll, type Loaded, ownedTeam } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { pageOf } from "../teams/rules.ts";
import { type Handle, OFF, refused, whenConnectorsOn } from "./gate.ts";

// チームの上限の操作（docs/nd-factory/connector-connections.md の「チームの上限の操作」）。
// 中継が呼び出しのたびに同じ行を読むので、変えた上限は次の呼び出しから効く

type LimitOp<N extends string> = ItemOf<Extract<(typeof OPERATIONS)[number], { name: `connector_limits.${N}` }>>;
type Limit = ConnectorLimitRow["limit"] | null;

const TABLE = "connectors";
const onConflict = "version_mismatch" as const;
const MISMATCH = refused(409, "version_mismatch");

const viewOf = (connector: string, limit: Limit, version: number | null) => ({ connector, limit, version: limit === null ? null : version });

const list: Handle = async (raw, ctx, on) => {
  const { team_id, ...paging } = raw as LimitOp<"list">;
  const limits = await loadAll(ctx.db, connectorLimitCodec, connectorLimitKey({ holder_id: team_id as Id<"team">, connector: "" }).pk, "LIMIT#", TABLE);
  const page = pageOf(on, ({ id }) => id, paging);
  const items = page.items.map(({ id }) => {
    const row = limits.find((limit) => limit.row.connector === id)?.row;
    return viewOf(id, row?.limit ?? null, row?.version ?? null);
  });
  return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
};

/** 上限の行を作る・変える・消す件。無い上限を外すなら、変えるものが無い */
function limitWrites(read: Loaded<ConnectorLimitRow> | null, limit: Limit, next: Omit<ConnectorLimitRow, "limit" | "version" | "incarnation" | "schema_version">): TransactItem[] {
  if (limit === null) return read === null ? [] : [deleteIfVersion({ table: TABLE, key: connectorLimitKey(read.row), expect: read.stored, onConflict })];
  if (read === null) return [putIfAbsent({ table: TABLE, item: rowToCreate(connectorLimitCodec, { version: 1, ...next, limit }), onConflict })];
  return [replaceRead({ table: TABLE, codec: connectorLimitCodec, read, next: { ...read.row, ...next, limit }, onConflict })];
}

const update: Handle = async (raw, ctx, on) => {
  const { team_id, connector, limit, version } = raw as LimitOp<"update">;
  if (!on.some(({ id }) => id === connector)) return OFF;
  const holder_id = team_id as Id<"team">;
  const owned = await ownedTeam(ctx, holder_id);
  if (!owned.ok) return owned.refused;
  const read = await load(ctx.db, connectorLimitCodec, connectorLimitKey({ holder_id, connector }), TABLE);
  if ((read?.row.version ?? null) !== version) return MISMATCH;
  return {
    result: { ok: true, item: viewOf(connector, limit, (version ?? 0) + 1) },
    writes: [owned.seatCheck, ...limitWrites(read, limit, { holder_id, connector, updated_by: owned.person, updated_at: ctx.clock.iso() })],
  };
};

export function createConnectorLimitHandlers({ flags }: { readonly flags: Pick<FeatureFlags, "valuesFor"> }): Readonly<Record<string, Handler>> {
  return {
    "connector_limits.list": whenConnectorsOn(flags, list),
    "connector_limits.update": whenConnectorsOn(flags, update),
  };
}
