import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { itemWith, okItem } from "../operation.ts";
import { companyDomains, connectorCompanyColumns } from "../rows/connectors.ts";
import { version } from "./fields.ts";
import { missionClosed, OWNER_ONLY, ownedBy } from "./marks.ts";
import { one } from "./samples.ts";
import { TEAM_A, teamScopeItem } from "./team-scope.ts";

// チームの会社のドメインと、使ってよい先（docs/nd-factory/connector-connections.md の「チームの会社の操作」）。メンバーは読め、変えられるのはオーナーだけ。
// どの操作も、フィーチャートグル connectors か種類のトグルが Off の間は 404 feature_disabled で断る
const { read, human } = ownedBy("#4088");

// まだ決めていないチームは、どの一覧も空で、version は null
const company = z.strictObject({ ...teamScopeItem.shape, ...connectorCompanyColumns, company_domains: z.array(companyDomains.element), version: version.nullable() });
type Company = z.infer<typeof company>;

const UNSET: Company = { team_id: TEAM_A, company_domains: [], google_cloud_projects: [], aws_accounts: [], version: null };
const ACME: Company = { ...UNSET, company_domains: ["example.com", "example.org"], google_cloud_projects: ["acme-prod"], aws_accounts: ["123456789012"], version: 1 };
const CHANGED: Company = { ...ACME, company_domains: ["example.com"], version: 2 };

// フロントの入力欄
const FIELDS = z.strictObject(connectorCompanyColumns);

// 会社の値は、委任に在ることも見せない（issues/4052/design.md の「横断の関心事」）
export const CONNECTOR_COMPANIES_HIDDEN_FROM_DELEGATION = ["connector_companies.get"] as const;

export const CONNECTOR_COMPANY_OPERATIONS = [
  read("connector_companies.get", ["F3"], {
    item: teamScopeItem,
    result: okItem(company),
    reasons: [FEATURE_DISABLED],
    examples: { normal: [one(ACME)], edge: [one(UNSET)], after: { "connector_companies.update": [one(CHANGED)] } },
  }),
  // 3 つの一覧をまとめて置き換える。version は読んだ行の版で、まだ決めていなければ null。AI の書き込みを止める値なので、ミッションの証明に閉じる
  human("connector_companies.update", ["F3"], "connector_companies.get", { ...OWNER_ONLY, auditKeys: ["team_id"], ...missionClosed("/t/{team_id}?item=connectors") }, {
    fields: FIELDS,
    item: itemWith(FIELDS, { ...teamScopeItem.shape, version: version.nullable() }),
    sameTarget: ["team_id"],
    reasons: [FEATURE_DISABLED],
    result: okItem(company),
    after: [{ read: "connector_companies.get", target: "item.team_id" }],
    examples: { normal: [one(CHANGED)], edge: [] },
  }),
] as const;
