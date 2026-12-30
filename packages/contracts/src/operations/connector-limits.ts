import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { connectorId, connectorLimitRow } from "../rows/connectors.ts";
import { version } from "./fields.ts";
import { OWNER_ONLY, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one } from "./samples.ts";
import { teamScopeItem } from "./team-scope.ts";

// コネクタの種類ごとの、チームの上限（docs/nd-factory/connector-connections.md の「チームの上限の操作」）。変えられるのはオーナーだけ。
// どの操作も、フィーチャートグル connectors か種類のトグルが Off の間は 404 feature_disabled で断る
const { read, human } = ownedBy("#2421");

// 上限が無ければ limit は null
const LIMIT_FIELDS = z.strictObject({ limit: connectorLimitRow.shape.limit.nullable() });
// version は、上限が無ければ null
const listedRow = z.strictObject({ connector: connectorId, ...LIMIT_FIELDS.shape, version: version.nullable() });
type ListedRow = z.infer<typeof listedRow>;

const LIMITS: readonly ListedRow[] = [
  { connector: "acme_drive", limit: null, version: null },
  { connector: "acme_chat", limit: "read_only", version: 1 },
];
const stopped = (row: ListedRow): ListedRow => ({ ...row, limit: "stopped", version: (row.version ?? 0) + 1 });
const STOPPED: Record<string, AfterChange> = Object.fromEntries(LIMITS.map((row) => [row.connector, { row: stopped(row) }]));

export const CONNECTOR_LIMIT_OPERATIONS = [
  // 出してよい種類を、上限の無いものも含めて 1 行ずつ返す
  read("connector_limits.list", ["F3"], {
    item: z.strictObject({ ...teamScopeItem.shape, ...pageItem }),
    result: okList(listedRow),
    rowId: "connector",
    reasons: [FEATURE_DISABLED],
    examples: { normal: [list([...LIMITS])], edge: [list([])], after: { "connector_limits.update": STOPPED } },
  }),
  // version は読んだ行の版。上限が無かったときは null
  human("connector_limits.update", ["F3"], "connector_limits.list", { ...OWNER_ONLY, auditKeys: ["team_id"] }, {
    fields: LIMIT_FIELDS,
    item: itemWith(LIMIT_FIELDS, { ...teamScopeItem.shape, connector: connectorId, version: version.nullable() }),
    sameTarget: ["team_id", "connector"],
    reasons: [FEATURE_DISABLED],
    result: okItem(listedRow),
    after: [{ read: "connector_limits.list", target: "item.connector" }],
    examples: { normal: LIMITS.map((row) => one(stopped(row))), edge: [] },
  }),
] as const;
