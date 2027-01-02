// 書き込みの操作の、つながっていないときの扱いの 3 つの区分（web-data.md の「操作の 3 つの扱い」。#12 の決定 5）。
// 冪等キーを受けるかは操作の表が正で、ここには写さない

export type OperationClass =
  | { class: "queued"; resendableWithoutKey: boolean; keepsInput: boolean }
  | { class: "confirm"; check: readonly ("version" | "material_digest")[] }
  | { class: "online" };

const ONLINE: OperationClass = { class: "online" };
const CONFIRM: OperationClass = { class: "confirm", check: ["version"] };
const queued = (resendableWithoutKey: boolean, keepsInput: boolean): OperationClass => ({
  class: "queued",
  resendableWithoutKey,
  keepsInput,
});

/** @internal */
export const OPERATION_CLASSES: Record<string, OperationClass> = {
  "users.update": queued(true, true),
  "notices.mark_read": queued(true, false),
  "organizer_messages.create": queued(false, true),
  "organizer_messages.withdraw": queued(true, false),

  "approvals.answer": { class: "confirm", check: ["version", "material_digest"] },
  "project_transfers.create": CONFIRM,
  "project_transfers.accept": CONFIRM,
  "project_transfers.delete": CONFIRM,
  "projects.archive": CONFIRM,

  "sessions.create": ONLINE,
  "sessions.delete": ONLINE,
  "login_links.create": ONLINE,
  "logins.create": ONLINE,
  "logins.delete": ONLINE,
  // 確かめも登録も、つながっているときだけ
  "mfa_challenges.create": ONLINE,
  "mfa_confirmations.create": ONLINE,
  "mfa_methods.create": ONLINE,
  "mfa_methods.delete": ONLINE,
  "mfa_methods.update": ONLINE,
  "mfa_phone_answers.create": ONLINE,
  "mfa_phone_requests.create": ONLINE,
  "mfa_phone_requests.delete": ONLINE,
  "mfa_recoveries.create": ONLINE,
  "mfa_recovery_codes.create": ONLINE,
  "teams.create": ONLINE,
  "teams.update": ONLINE,
  "connector_apps.create": ONLINE,
  "connector_apps.update": ONLINE,
  "connector_apps.delete": ONLINE,
  "connector_companies.update": ONLINE,
  "connector_limits.update": ONLINE,
  "seats.update": ONLINE,
  "seats.delete": ONLINE,
  "seats.leave": ONLINE,
  // 取り消せない削除（#131）。つながっていないときは確定させない
  "teams.delete": ONLINE,
  "users.delete": ONLINE,
  "invitations.create": ONLINE,
  "invitations.accept": ONLINE,
  "invitations.delete": ONLINE,
  "projects.create": ONLINE,
  "projects.update": ONLINE,
  "shared_document_places.update": ONLINE,
  "cloud_federations.update": ONLINE,
  "cloud_setups.create": ONLINE,
  "cloud_setups.code": ONLINE,
  "cloud_setups.target": ONLINE,
  "cloud_setups.confirm": ONLINE,
  "cloud_setups.cancel": ONLINE,
  "github_installations.start": ONLINE,
  "github_installations.verify": ONLINE,
  "github_installations.link": ONLINE,
  "repositories.add": ONLINE,
  "repositories.update": ONLINE,
  "repositories.remove": ONLINE,
  "work_repositories.create": ONLINE,
  "work_repositories.update": ONLINE,
  "settings_backups.complete_import": ONLINE,
  "settings_backups.overwrite": ONLINE,
  "work_repositories.delete": ONLINE,
  "notification_targets.create": ONLINE,
  "notification_targets.update": ONLINE,
  "notification_targets.test": ONLINE,
  "notification_targets.delete": ONLINE,
  "account_groups.create": ONLINE,
  "account_groups.update": ONLINE,
  "account_groups.delete": ONLINE,
  "allowed_domains.create": ONLINE,
  "allowed_domains.delete": ONLINE,
  "local_browsers.create": ONLINE,
  "local_browsers.update": ONLINE,
  "local_browsers.report": ONLINE,
  "local_browsers.delete": ONLINE,
  "plugins.create": ONLINE,
  "plugins.update": ONLINE,
  "plugins.delete": ONLINE,
  "connections.create": ONLINE,
  "connections.complete": ONLINE,
  "connections.login": ONLINE,
  "connections.update": ONLINE,
  "connections.delete": ONLINE,
  "connection_tools.accept": ONLINE,
  "connector_confirmations.answer": ONLINE,
  "connector_auth_requests.decline": ONLINE,
  "understandings.advance": ONLINE,
  "understandings.revert": ONLINE,
  "first_guides.update": ONLINE,
  "delegations.create": ONLINE,
  "delegations.revoke": ONLINE,
  "machines.create": ONLINE,
  "machines.delete": ONLINE,
  "machine_detaches.create": ONLINE,
  "machine_registrations.create": ONLINE,
  "machine_registrations.confirm_code": ONLINE,
  "machine_teams.update": ONLINE,
  "machine_concurrency.update": ONLINE,
  "machine_runtime.update": ONLINE,
  "machine_auto_update.update": ONLINE,
  "machine_session_carry.update": ONLINE,
  "machine_stops.create": ONLINE,
  "machine_starts.create": ONLINE,
  "machine_storage_alerts.acknowledge": ONLINE,
  "dev_containers.update": ONLINE,
  "ndf_setting_changes.create": ONLINE,
  "ndf_setting_changes.withdraw": ONLINE,
  "ndf_setting_pulls.create": ONLINE,
  "sub_patrols.update": ONLINE,
  "secret_scans.create": ONLINE,
  "secret_transfers.create": ONLINE,
  "secret_checks.create": ONLINE,
  "setting_plans.apply": ONLINE,
  "setting_plans.import": ONLINE,
  "setting_changes.revert": ONLINE,
  "development_confirmations.create": ONLINE,
  "local_inputs.create": ONLINE,
  "local_input_images.create": ONLINE,
  "local_inputs.withdraw": ONLINE,
  "local_inputs.interrupt": ONLINE,
  "session_containers.create": ONLINE,
  "session_containers.stop": ONLINE,
  "session_containers.resume": ONLINE,
  "session_containers.restart": ONLINE,
  "session_containers.pause": ONLINE,
  "session_containers.unpause": ONLINE,
  "session_containers.rename": ONLINE,
  "session_containers.delete": ONLINE,
  "session_secrets.give": ONLINE,
  "session_runs.continue": ONLINE,
  "session_runs.dismiss": ONLINE,
  "session_queue_items.dismiss": ONLINE,
  "session_queue_order.update": ONLINE,
  "session_queue_issues.add": ONLINE,
  "acceptance_tests.start": ONLINE,
  "session_context_extensions.answer": ONLINE,
  "consultations.create": ONLINE,
  "consultations.push": ONLINE,
  "consultations.hand": ONLINE,
  "github_requests.answer": ONLINE,
  "github_requests.dismiss": ONLINE,
  "session_messages.dismiss": ONLINE,
  "session_editors.open": ONLINE,
  "session_editors.close": ONLINE,
  "session_editors.extend": ONLINE,
  "session_terminals.open": ONLINE,
  "session_terminals.close": ONLINE,
  "local_envs.open": ONLINE,
  "local_envs.start": ONLINE,
  "local_envs.stop": ONLINE,
  "local_envs.serve": ONLINE,
  "local_envs.remove": ONLINE,
  "machine_status.open": ONLINE,
  "machine_status.close": ONLINE,
  "browser_connections.open": ONLINE,
  "browser_connections.choose": ONLINE,
  "browser_connections.extend": ONLINE,
  "browser_connections.close": ONLINE,
  "ndf_auths.delete": ONLINE,
  "ndf_auths.update": ONLINE,
  "ndf_auth_logins.create": ONLINE,
  "ndf_auth_logins.code": ONLINE,
  "ndf_auth_logins.cancel": ONLINE,
  "secrets.create": ONLINE,
  "secrets.update": ONLINE,
  "secrets.delete": ONLINE,
  "secret_shares.create": ONLINE,
  "secret_shares.delete": ONLINE,
  "spend_caps.update": ONLINE,
  "organizers.create": ONLINE,
  "organizers.close": ONLINE,
  "organizers.resume": ONLINE,
  "issue_requests.create": ONLINE,
  // SaaS 管理の書く操作は、確定の直前の SaaS オーナーの確かめに頼るので、つながってから押す（feature-toggles.md の「権限と記録」）
  "saas_owners.add": ONLINE,
  "saas_owners.remove": ONLINE,
  "saas_flags.update": ONLINE,
  "saas_developer_modes.update": ONLINE,
};

// 表に無い操作は、つながっていないと押せない側に倒す
export function operationClassOf(operation: string): OperationClass {
  return Object.hasOwn(OPERATION_CLASSES, operation) ? OPERATION_CLASSES[operation]! : ONLINE;
}

// 確定待ちの照合の値のうち、無いか形の違う項目。version は整数、material_digest は空でない文字列
export function missingChecks(operation: string, check: Readonly<Record<string, unknown>> | undefined): string[] {
  const cls = operationClassOf(operation);
  if (cls.class !== "confirm") return [];
  return cls.check.filter((name) => {
    const value = check?.[name];
    return name === "version" ? !Number.isInteger(value) : typeof value !== "string" || value === "";
  });
}

// 照合の値がそろわない確定待ちは保存しない。フロントは対象を読み直すよう求める
export class MissingCheckError extends Error {
  override name = "MissingCheckError";
  readonly operation: string;
  readonly missing: readonly string[];
  constructor(operation: string, missing: readonly string[]) {
    super(`照合の値が無い: ${operation}`);
    this.operation = operation;
    this.missing = missing;
  }
}
