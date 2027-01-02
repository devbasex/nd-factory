import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { AFTER_ROWS, type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { companyDomains, connectorAppRow, connectorId } from "../rows/connectors.ts";
import { DOMAIN_MISSING } from "./connections.ts";
import { at, version } from "./fields.ts";
import { missionClosed, OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one } from "./samples.ts";
import { teamScopeItem } from "./team-scope.ts";

// チームが登録する、コネクタの OAuth のアプリ（docs/nd-factory/connector-connections.md の「チームのアプリの操作」）。変えられるのはオーナーだけ。
// どの操作も、フィーチャートグル connectors か種類のトグルが Off の間は 404 feature_disabled で断る。秘密は入力にだけあり、結果の形・見本・操作の記録には現れない
const { read, human } = ownedBy("#3404");

// 登録がある種類だけの行。メンバーも読むので、登録の有無と日時のほかは返さない
const listedRow = z.strictObject({ connector: connectorId, updated_at: at, version });
type ListedRow = z.infer<typeof listedRow>;

const app = (connector: string): ListedRow => ({ connector, updated_at: "2026-01-01T00:00:00.000Z", version: 1 });
const APPS = [app("acme_drive")];
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => app(`acme_new_${k + 1}`));
const replaced = (row: ListedRow): ListedRow => ({ ...row, version: row.version + 1 });
const REPLACED: Record<string, AfterChange> = Object.fromEntries([...APPS, ...CREATED].map((row) => [row.connector, { row: replaced(row) }]));

const { client_id } = connectorAppRow.shape;
// 相手が出した値。空白と改行は、写すときの取り違えなので受けない
const client_secret = z.string().min(1).max(4_096).regex(/^[\x21-\x7e]+$/);

// フロントの入力欄。入れ替えでは、クライアントの ID を省ける
const CREATE_FIELDS = z.strictObject({ client_id, client_secret, company_domains: companyDomains.optional() });
const UPDATE_FIELDS = z.strictObject({ client_id: client_id.optional(), client_secret });

const target = { ...teamScopeItem.shape, connector: connectorId };
const sameTarget = ["team_id", "connector"] as const;
const AUDITED = { auditKeys: ["team_id"] } as const;

export const CONNECTOR_APP_OPERATIONS = [
  read("connector_apps.list", ["F3"], {
    item: z.strictObject({ ...teamScopeItem.shape, ...pageItem }),
    result: okList(listedRow),
    rowId: "connector",
    reasons: [FEATURE_DISABLED],
    examples: { normal: [list(APPS)], edge: [list([])], after: { "connector_apps.create": CREATED, "connector_apps.update": REPLACED } },
  }),
  // company_domains は、チームの会社のドメイン（connector_companies の同じ行）を書き換える。省けば変えないが、会社を見分ける種類（宣言の company_claim）では、ドメインが空のチームは省けない。
  // 添えた要素は、connector_companies.update と同じ理由でミッションの証明に閉じる
  human("connector_apps.create", ["F3"], "connector_apps.list", { ...OWNER_ONLY_IDEMPOTENT, ...AUDITED, secretInput: true, ...missionClosed("/t/{team_id}?item=connectors", "per_item") }, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { ...target, idempotency_key: uuidValue }),
    sameTarget,
    secretFields: ["client_secret"],
    reasons: [
      FEATURE_DISABLED,
      // 相手へ自動で登録する種類で、チームの登録が要らない
      { code: "connector_app_unneeded", status: 400, when: "always", ground: "corruption" },
      { code: "connector_app_taken", status: 409, when: "always", ground: "corruption" },
      DOMAIN_MISSING,
    ],
    result: okItem(listedRow),
    after: [{ read: "connector_apps.list", target: "result.item.connector" }],
    examples: { normal: CREATED.map(one), edge: [] },
  }),
  // client_id を省くか今と同じなら秘密だけを入れ替え、結んだ接続はそのまま使える。違えば別のアプリになり、前のアプリで結んだ接続は使えなくなる
  human("connector_apps.update", ["F3"], "connector_apps.list", { ...OWNER_ONLY, ...AUDITED, secretInput: true }, {
    fields: UPDATE_FIELDS,
    item: itemWith(UPDATE_FIELDS, { ...target, version }),
    sameTarget,
    reasons: [FEATURE_DISABLED],
    result: okItem(listedRow),
    after: [{ read: "connector_apps.list", target: "item.connector" }],
    examples: { normal: APPS.map((row) => one(replaced(row))), edge: [] },
  }),
  // 登録と秘密を消す。そのアプリで結んだ接続は、次の呼び出しから、どのセッションでも使えない
  human("connector_apps.delete", ["F3"], "connector_apps.list", { ...OWNER_ONLY, ...AUDITED }, {
    item: z.strictObject({ ...target, version }),
    sameTarget,
    reasons: [FEATURE_DISABLED],
    result: okItem(z.strictObject({ connector: connectorId })),
    examples: { normal: [one({ connector: APPS[0]!.connector })], edge: [] },
  }),
] as const;
