import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { readRow } from "@nd-factory/contracts/row-codec";
import { connectorCompanyCodec, connectorCompanyKey, type ConnectorCompanyRow } from "@nd-factory/contracts/rows/connectors";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { load, type Loaded, ownedTeam } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { type Handle, refused, whenConnectorsOn } from "./gate.ts";

// チームの会社のドメインと、使ってよい先の操作（docs/nd-factory/connector-connections.md の「チームの会社の操作」）。
// 会社のドメインは、つないだアカウントの会社との照合（connections.ts）にも使う。使ってよい先は保存するだけで、まだ照合に使わない

type CompanyOp<N extends string> = ItemOf<Extract<(typeof OPERATIONS)[number], { name: `connector_companies.${N}` }>>;
type Values = Pick<ConnectorCompanyRow, "company_domains" | "google_cloud_projects" | "aws_accounts">;
type Written = Pick<ConnectorCompanyRow, "holder_id" | "updated_by" | "updated_at">;

const TABLE = "connectors";
const MISMATCH = refused(409, "version_mismatch");

const readCompany = (ctx: HandlerContext, holder_id: ConnectorCompanyRow["holder_id"]) => load(ctx.db, connectorCompanyCodec, connectorCompanyKey({ holder_id }), TABLE);

const companyWrite = (read: Loaded<ConnectorCompanyRow> | null, next: Values & Written, onConflict: "rebuild" | "version_mismatch"): TransactItem =>
  read === null
    ? putIfAbsent({ table: TABLE, item: rowToCreate(connectorCompanyCodec, { version: 1, ...next }), onConflict })
    : replaceRead({ table: TABLE, codec: connectorCompanyCodec, read, next: { ...read.row, ...next }, onConflict });

/** 照合に使う、チームの会社のドメイン。まだ決めていなければ空、行を読めなければ null */
export async function companyDomainsOf({ db }: Pick<HandlerContext, "db">, log: Pick<Logger, "warn">, holder_id: ConnectorCompanyRow["holder_id"]): Promise<readonly string[] | null> {
  const raw = await db.get(TABLE, connectorCompanyKey({ holder_id }), true);
  if (raw === null) return [];
  const read = readRow(connectorCompanyCodec, raw);
  if (read.ok) return read.row.company_domains;
  log.warn("チームの会社の行を読めない", { reason: read.reason });
  return null;
}

/** チームが、会社のドメインを決めているか。行は 1 つ以上のドメインを持つときだけある */
export const hasCompanyDomains = async (ctx: HandlerContext, holder_id: ConnectorCompanyRow["holder_id"]): Promise<boolean> => (await readCompany(ctx, holder_id)) !== null;

const valuesOf = (read: Loaded<ConnectorCompanyRow> | null) => ({
  company_domains: read?.row.company_domains ?? [],
  google_cloud_projects: read?.row.google_cloud_projects ?? [],
  aws_accounts: read?.row.aws_accounts ?? [],
});

/** 会社のドメインだけを置き換える件。使ってよい先は、今の値のままにする */
export async function companyDomainsWrite(ctx: HandlerContext, written: Written, company_domains: Values["company_domains"]): Promise<TransactItem> {
  const read = await readCompany(ctx, written.holder_id);
  return companyWrite(read, { ...valuesOf(read), company_domains, ...written }, "rebuild");
}

const get: Handle = async (raw, ctx) => {
  const { team_id } = raw as CompanyOp<"get">;
  const read = await readCompany(ctx, team_id);
  return { result: { ok: true, item: { team_id, ...valuesOf(read), version: read?.row.version ?? null } }, writes: [] };
};

const update: Handle = async (raw, ctx) => {
  const { team_id, version, ...values } = raw as CompanyOp<"update">;
  const owned = await ownedTeam(ctx, team_id as Id<"team">);
  if (!owned.ok) return owned.refused;
  const read = await readCompany(ctx, team_id);
  if ((read?.row.version ?? null) !== version) return MISMATCH;
  return {
    result: { ok: true, item: { team_id, ...values, version: (version ?? 0) + 1 } },
    writes: [owned.seatCheck, companyWrite(read, { ...values, holder_id: team_id, updated_by: owned.person, updated_at: ctx.clock.iso() }, "version_mismatch")],
  };
};

export function createConnectorCompanyHandlers({ flags }: { readonly flags: Pick<FeatureFlags, "valuesFor"> }): Readonly<Record<string, Handler>> {
  return {
    "connector_companies.get": whenConnectorsOn(flags, get),
    "connector_companies.update": whenConnectorsOn(flags, update),
  };
}
