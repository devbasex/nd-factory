import { ACCEPTANCE_TEST_OPERATIONS } from "./acceptance-tests.ts";
import { ACCOUNT_GROUP_OPERATIONS, ACCOUNT_GROUPS_HIDDEN_FROM_DELEGATION } from "./account-groups.ts";
import { type OperationDef, OperationDefinitionError } from "../operation.ts";
import { ALLOWED_DOMAIN_OPERATIONS } from "./allowed-domains.ts";
import { BROWSER_CONNECTION_OPERATIONS, BROWSER_CONNECTIONS_HIDDEN_FROM_DELEGATION } from "./browser-connections.ts";
import { CLOUD_SETUP_OPERATIONS } from "./cloud-setups.ts";
import { CONNECTION_TOOL_OPERATIONS, CONNECTION_TOOLS_HIDDEN_FROM_DELEGATION } from "./connection-tools.ts";
import { CONNECTION_OPERATIONS } from "./connections.ts";
import { CONNECTOR_APP_OPERATIONS } from "./connector-apps.ts";
import { CONNECTOR_AUTH_REQUEST_OPERATIONS, CONNECTOR_AUTH_REQUESTS_HIDDEN_FROM_DELEGATION } from "./connector-auth-requests.ts";
import { CONNECTOR_COMPANIES_HIDDEN_FROM_DELEGATION, CONNECTOR_COMPANY_OPERATIONS } from "./connector-companies.ts";
import { CONNECTOR_LIMIT_OPERATIONS } from "./connector-limits.ts";
import { CONNECTOR_CONFIRMATION_OPERATIONS, CONNECTOR_CONFIRMATIONS_HIDDEN_FROM_DELEGATION } from "./connector-confirmations.ts";
import { DECISION_OPERATIONS } from "./decisions.ts";
import { AUDIT_OPERATIONS, DELEGATION_OPERATIONS } from "./delegations.ts";
import { DEV_CONTAINER_OPERATIONS } from "./dev-containers.ts";
import { DOCUMENT_OPERATIONS } from "./documents.ts";
import { FEATURE_FLAG_OPERATIONS } from "./feature-flags.ts";
import { GITHUB_REQUEST_OPERATIONS } from "./github-requests.ts";
import { SESSION_MESSAGE_OPERATIONS } from "./session-messages.ts";
import { SAAS_OPERATIONS } from "./saas.ts";
import { LOCAL_BROWSER_OPERATIONS, LOCAL_BROWSERS_HIDDEN_FROM_DELEGATION } from "./local-browsers.ts";
import { LOCAL_ENV_OPERATIONS } from "./local-envs.ts";
import { MACHINE_STATUS_OPERATIONS } from "./machine-status.ts";
import { LOCAL_OPERATIONS } from "./local.ts";
import { MFA_HIDDEN_FROM_DELEGATION, MFA_OPERATIONS } from "./mfa.ts";
import { MACHINE_ENDPOINT_OPERATIONS } from "./machine-endpoint.ts";
import { MACHINE_REGISTRATION_OPERATIONS } from "./machine-registrations.ts";
import { MACHINE_OPERATIONS } from "./machines.ts";
import { NDF_AUTH_OPERATIONS } from "./ndf-auths.ts";
import { NDF_SETTING_OPERATIONS } from "./ndf-settings.ts";
import { NOTICE_OPERATIONS } from "./notices.ts";
import { ORGANIZER_MACHINE_OPERATIONS, ORGANIZER_OPERATIONS } from "./organizers.ts";

export { IMAGE_MAX_BYTES, SHARED_DOCUMENTS } from "./documents.ts";
export { READERS_MAX } from "./projects.ts";
export { SAMPLE_SELF_ID } from "./organizers.ts";
export { LOCAL_MESSAGES_PAGE_MAX, LOCAL_READ_OPERATIONS } from "./local.ts";
export { catalogEntry } from "./plugins.ts";
export { RUN_TALK_MESSAGES_PAGE_MAX } from "./session-containers.ts";
import { HIDDEN_FROM_DELEGATION as NDF_AUTHS_HIDDEN } from "./ndf-auths.ts";
import { SECRET_SCAN_OPERATIONS, SECRET_SCANS_HIDDEN_FROM_DELEGATION } from "./secret-scans.ts";
import { SECRET_CHECK_OPERATIONS, SECRET_CHECKS_HIDDEN_FROM_DELEGATION } from "./secret-checks.ts";
import { SECRET_TRANSFER_OPERATIONS, SECRET_TRANSFERS_HIDDEN_FROM_DELEGATION } from "./secret-transfers.ts";
export { ND_RUNTIME_MIN_VERSION } from "./machine-endpoint.ts";
import { DEVELOPMENT_CONFIRMATION_OPERATIONS, DEVELOPMENT_CONFIRMATIONS_HIDDEN_FROM_DELEGATION } from "./development-confirmations.ts";
import { SETTING_CHANGE_OPERATIONS, SETTING_CHANGES_HIDDEN_FROM_DELEGATION } from "./setting-changes.ts";
import { SETTING_PLAN_OPERATIONS, SETTING_PLANS_HIDDEN_FROM_DELEGATION } from "./setting-proposals.ts";
import { SETTINGS_BACKUP_OPERATIONS, SETTINGS_BACKUPS_HIDDEN_FROM_DELEGATION } from "./settings-backups.ts";
import { PLUGIN_OPERATIONS } from "./plugins.ts";
import { PROJECT_OPERATIONS } from "./projects.ts";
import { SECRET_OPERATIONS } from "./secrets.ts";

// 委任には在ることも見せない操作（要素ごとの 404 で断る）
export const HIDDEN_FROM_DELEGATION = [...CONNECTOR_AUTH_REQUESTS_HIDDEN_FROM_DELEGATION, ...CONNECTOR_COMPANIES_HIDDEN_FROM_DELEGATION, ...ACCOUNT_GROUPS_HIDDEN_FROM_DELEGATION, ...NDF_AUTHS_HIDDEN, ...SECRET_SCANS_HIDDEN_FROM_DELEGATION, ...SECRET_TRANSFERS_HIDDEN_FROM_DELEGATION, ...SECRET_CHECKS_HIDDEN_FROM_DELEGATION, ...SETTING_PLANS_HIDDEN_FROM_DELEGATION, ...SETTING_CHANGES_HIDDEN_FROM_DELEGATION, ...SETTINGS_BACKUPS_HIDDEN_FROM_DELEGATION, ...LOCAL_BROWSERS_HIDDEN_FROM_DELEGATION, ...BROWSER_CONNECTIONS_HIDDEN_FROM_DELEGATION, ...CONNECTION_TOOLS_HIDDEN_FROM_DELEGATION, ...CONNECTOR_CONFIRMATIONS_HIDDEN_FROM_DELEGATION, ...MFA_HIDDEN_FROM_DELEGATION, ...DEVELOPMENT_CONFIRMATIONS_HIDDEN_FROM_DELEGATION] as const;
import { SESSION_CONTAINER_OPERATIONS } from "./session-containers.ts";
import { TEAM_OPERATIONS } from "./teams.ts";
import { THEME_OPERATIONS } from "./themes.ts";
import { FIRST_GUIDE_OPERATIONS } from "./first-guides.ts";
import { UNDERSTANDING_OPERATIONS } from "./understandings.ts";
import { USAGE_OPERATIONS } from "./usage.ts";
import { USER_OPERATIONS } from "./users.ts";

// 操作の表。全体の設計の操作の一覧の表の順（F1〜F20・F24・F25 の表の上から、続けて手元のマシン）に並べる
export const OPERATIONS = [
  ...USER_OPERATIONS,
  ...MFA_OPERATIONS,
  ...ALLOWED_DOMAIN_OPERATIONS,
  ...LOCAL_BROWSER_OPERATIONS,
  ...PLUGIN_OPERATIONS,
  ...CONNECTION_OPERATIONS,
  ...CONNECTION_TOOL_OPERATIONS,
  ...CONNECTOR_CONFIRMATION_OPERATIONS,
  ...CONNECTOR_AUTH_REQUEST_OPERATIONS,
  ...UNDERSTANDING_OPERATIONS,
  ...FIRST_GUIDE_OPERATIONS,
  ...TEAM_OPERATIONS,
  ...CONNECTOR_APP_OPERATIONS,
  ...CONNECTOR_COMPANY_OPERATIONS,
  ...CONNECTOR_LIMIT_OPERATIONS,
  ...PROJECT_OPERATIONS,
  ...CLOUD_SETUP_OPERATIONS,
  ...DOCUMENT_OPERATIONS,
  ...THEME_OPERATIONS,
  ...SETTINGS_BACKUP_OPERATIONS,
  ...DECISION_OPERATIONS,
  ...NOTICE_OPERATIONS,
  ...DELEGATION_OPERATIONS,
  ...MACHINE_OPERATIONS,
  ...MACHINE_REGISTRATION_OPERATIONS,
  ...LOCAL_OPERATIONS,
  ...SESSION_CONTAINER_OPERATIONS,
  ...ACCEPTANCE_TEST_OPERATIONS,
  ...LOCAL_ENV_OPERATIONS,
  ...MACHINE_STATUS_OPERATIONS,
  ...BROWSER_CONNECTION_OPERATIONS,
  ...GITHUB_REQUEST_OPERATIONS,
  ...SESSION_MESSAGE_OPERATIONS,
  ...NDF_AUTH_OPERATIONS,
  ...DEV_CONTAINER_OPERATIONS,
  ...NDF_SETTING_OPERATIONS,
  ...SECRET_OPERATIONS,
  ...ACCOUNT_GROUP_OPERATIONS,
  ...SECRET_SCAN_OPERATIONS,
  ...SECRET_TRANSFER_OPERATIONS,
  ...SECRET_CHECK_OPERATIONS,
  ...SETTING_PLAN_OPERATIONS,
  ...SETTING_CHANGE_OPERATIONS,
  ...DEVELOPMENT_CONFIRMATION_OPERATIONS,
  ...USAGE_OPERATIONS,
  ...AUDIT_OPERATIONS,
  ...FEATURE_FLAG_OPERATIONS,
  ...SAAS_OPERATIONS,
  ...ORGANIZER_OPERATIONS,
  ...MACHINE_ENDPOINT_OPERATIONS,
  ...ORGANIZER_MACHINE_OPERATIONS,
] as const;

export type Operation = (typeof OPERATIONS)[number];
export type OperationName = Operation["name"];

// 利用者が呼ぶ操作のうち、サーバーの側（apps/api）に受けるコードがまだ無いもの。フロントはこれを呼ぶ項目と入口を出さない（#958）。
// 受けるコードを作ったら、ここから外す。過不足は apps/api/test/api-fn.test.ts が、実際のハンドラーの表と照らして落とす
export const UNSERVED_OPERATIONS = [
  "delegations.list",
  "delegations.create",
  "delegations.revoke",
  "usage.get",
  "usage_records.list",
  "spend_caps.update",
  "organizers.list",
  "organizers.get",
  "organizers.create",
  "organizers.close",
  "organizers.resume",
  "organizer_messages.list",
  "organizer_messages.create",
  "organizer_messages.withdraw",
  "issue_requests.create",
] as const satisfies readonly OperationName[];

// 利用者が呼ぶ操作のうち、api-fn が外から受けないもの。受けるコードの無い操作と、受けるコードだけがあり、まだ外へ開かない操作の記録の読み出しと、
// 値の表示の関数（secret-view-fn）だけが受けるシークレットの値の読み出し。
// api-fn への経路は操作ごとに分けないので、ここにある操作は api-fn が 404 で断る
export const UNROUTED_OPERATIONS = [...UNSERVED_OPERATIONS, "audit_records.list", "secret_values.get"] as const satisfies readonly OperationName[];

export type OperationIndex = {
  readonly byName: ReadonlyMap<string, OperationDef>;
  readonly byRoute: ReadonlyMap<string, OperationDef>;
};

// 名前と経路の引き当てを作る。どちらかが重なれば投げる（モジュールの読み込みで落ちる）
export function indexOperations(ops: readonly OperationDef[]): OperationIndex {
  const byName = new Map<string, OperationDef>();
  const byRoute = new Map<string, OperationDef>();
  for (const op of ops) {
    if (byName.has(op.name)) throw new OperationDefinitionError(`操作の名前が重なる: ${op.name}`);
    if (byRoute.has(op.route)) throw new OperationDefinitionError(`操作の経路が重なる: ${op.route}`);
    byName.set(op.name, op);
    byRoute.set(op.route, op);
  }
  return { byName, byRoute };
}

const INDEX = indexOperations(OPERATIONS);

export function operationByName(name: string): OperationDef | undefined {
  return INDEX.byName.get(name);
}

// /v1/... の経路で引く（readHttpCall が使う）
export function operationByRoute(path: string): OperationDef | undefined {
  return INDEX.byRoute.get(path);
}
