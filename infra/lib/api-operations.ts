// api-fn へ POST の経路をつなぐ操作の一覧。アプリのスタック（app-stack.ts）が routes.json から経路を作る

import { OPERATIONS } from "@nd-factory/contracts/operations";

// api-fn へ経路をつなぐ操作。利用者とログインの 7 つと、チーム・席・招待の 12 の、#4 が処理を持つ 19 の操作。
// 形の正本の操作の表で #4 が持つ操作から引き、手で書かない。経路は形の正本の生成物 routes.json から作り、手で書かない
export const SIGNIN_TEAM_OPERATIONS: readonly string[] = OPERATIONS.filter((op) => op.owner === "#4").map((op) => op.name);

// 同じく api-fn へ経路をつなぐ、人が呼ぶ手元のマシンと手元の会話の操作（#399・#400・#402）と、セッションのコンテナの操作（#617）と、セッションのキューの読み出し（#625）と止まった実行の操作（#865）と、相談の差分の読み出し（#819）と、既存のプロジェクトへ伝える操作（#821）と、コマンド 1 つの登録（#619）と、NDF の認証（#626）と、開発コンテナの一覧（#792）
export const LOCAL_USER_OPERATIONS: readonly string[] = [
  "machines.list",
  "machines.create",
  "machines.delete",
  "machine_detaches.create",
  "machine_teams.update",
  "machine_concurrency.update",
  "machine_runtime.update",
  "machine_auto_update.update",
  "machine_session_carry.update",
  "machine_stops.create",
  "machine_starts.create",
  "machine_storage_alerts.acknowledge",
  "machine_downloads.list",
  "machine_registrations.create",
  "machine_registrations.get",
  "machine_registrations.confirm_code",
  "local_sessions.list",
  "local_messages.list",
  "change_marks.get",
  "local_inputs.list",
  "local_input_images.create",
  "local_inputs.create",
  "local_inputs.withdraw",
  "local_inputs.interrupt",
  "session_containers.list",
  "session_queues.list",
  "session_handoffs.list",
  "session_containers.create",
  "session_containers.stop",
  "session_containers.resume",
  "session_containers.restart",
  "session_containers.pause",
  "session_containers.unpause",
  "session_containers.delete",
  "session_runs.continue",
  "session_runs.dismiss",
  "session_queue_items.dismiss",
  "session_queue_order.update",
  "session_own_issues.get",
  "session_queue_issues.add",
  "session_context_extensions.answer",
  "run_talk_messages.list",
  "session_containers.rename",
  "consultations.create",
  "consultations.push",
  "consultations.hand",
  "consultation_diffs.list",
  "session_editors.open",
  "session_editors.close",
  "session_editors.extend",
  "session_terminals.open",
  "session_terminals.close",
  "local_envs.list",
  "local_envs.open",
  "local_envs.start",
  "local_envs.stop",
  "local_envs.serve",
  "local_envs.remove",
  "machine_status.open",
  "machine_status.close",
  "machine_status.read",
  "acceptance_tests.list",
  "acceptance_tests.start",
  "browser_connections.list",
  "browser_connections.get_session",
  "browser_connections.open",
  "browser_connections.choose",
  "browser_connections.extend",
  "browser_connections.close",
  "github_requests.list",
  "github_requests.answer",
  "github_requests.dismiss",
  "session_messages.list",
  "session_messages.dismiss",
  "ndf_auths.get",
  "ndf_auths.delete",
  "ndf_auths.update",
  "ndf_auth_logins.create",
  "ndf_auth_logins.code",
  "ndf_auth_logins.cancel",
  "dev_containers.list",
  "dev_containers.update",
  "ndf_settings.list",
  "ndf_setting_changes.get",
  "ndf_setting_changes.create",
  "ndf_setting_changes.withdraw",
  "ndf_setting_pulls.create",
  "sub_patrols.get",
  "sub_patrols.update",
  "secret_scans.list",
  "secret_scans.create",
  "secret_transfers.list",
  "secret_transfers.create",
  "secret_checks.list",
  "secret_checks.create",
  "setting_plans.list",
  "setting_plans.apply",
  "setting_plans.import",
  "setting_changes.list",
  "setting_changes.revert",
  "development_confirmations.list",
  "development_confirmations.create",
];

// 同じく api-fn へ経路をつなぐ、プロジェクト・GitHub App の導入・リポジトリの操作（#5）と、割り当てを移す・プロジェクトを永久にアーカイブする操作（#285）と、Issue の候補の一覧と、文書ビューアの読み出し（#721）と、仕事のリポジトリの登録とテーマの読み出し（#813）と、共有文書の置き場（#860）と版の一覧（#861）と、クラウドの連携（#1019）
export const PROJECT_OPERATIONS: readonly string[] = [
  "projects.list",
  "projects.get",
  "projects.create",
  "projects.update",
  "shared_document_places.update",
  "cloud_federations.update",
  "github_installations.list",
  "github_installations.start",
  "github_installations.verify",
  "github_installations.link",
  "repositories.list",
  "repositories.get",
  "repositories.add",
  "repositories.update",
  "repositories.remove",
  "project_transfers.list",
  "project_transfers.create",
  "project_transfers.accept",
  "project_transfers.delete",
  "projects.archive",
  "issue_candidates.list",
  "documents.list",
  "documents.get",
  "documents.image",
  "documents.search",
  "documents.history",
  "ndf_homes.list",
  "work_repositories.create",
  "work_repositories.update",
  "work_repositories.delete",
  "themes.list",
  "themes.get",
  "settings_backups.get",
  "settings_backups.complete_import",
  "settings_backups.overwrite",
];
// 同じく api-fn へ経路をつなぐ、人を待つものの数と承認の依頼の操作（#8）
export const DECISION_OPERATIONS: readonly string[] = ["waiting_counts.get", "approvals.list", "approvals.get", "approvals.answer"];
// 同じく api-fn へ経路をつなぐ、通知と通知先の操作（#286）
export const NOTICE_OPERATIONS: readonly string[] = [
  "notices.list",
  "notices.mark_read",
  "notification_targets.list",
  "notification_targets.create",
  "notification_targets.update",
  "notification_targets.test",
  "notification_targets.delete",
];
// 同じく api-fn へ経路をつなぐ、シークレットの操作（#754）と、動いているセッションへ後から渡す操作（#1440）と、渡すクラウドの一覧（#1008）
export const SECRET_OPERATIONS: readonly string[] = ["secrets.list", "secrets.create", "secrets.update", "secrets.delete", "secret_shares.create", "secret_shares.delete", "session_secrets.list", "session_secrets.give", "session_clouds.list", "given_secrets.list"];
// 同じく api-fn へ経路をつなぐ、アカウントグループの操作（#3253）
export const ACCOUNT_GROUP_OPERATIONS: readonly string[] = ["account_groups.list", "account_groups.create", "account_groups.update", "account_groups.delete"];
// 同じく api-fn へ経路をつなぐ、許可されたドメインの操作（#770）
export const ALLOWED_DOMAIN_OPERATIONS: readonly string[] = ["allowed_domains.list", "allowed_domains.create", "allowed_domains.delete"];
// 同じく api-fn へ経路をつなぐ、多要素認証の操作（#3499）
export const MFA_OPERATIONS: readonly string[] = ["mfa_methods.list", "mfa_challenges.create", "mfa_methods.create", "mfa_methods.update", "mfa_methods.delete", "mfa_recovery_codes.create", "mfa_confirmations.create", "mfa_recoveries.create", "mfa_phone_requests.create", "mfa_phone_requests.list", "mfa_phone_requests.delete", "mfa_phone_answers.create"];
// 同じく api-fn へ経路をつなぐ、手元の Chrome の登録の操作（#2206）
export const LOCAL_BROWSER_OPERATIONS: readonly string[] = ["local_browsers.list", "local_browsers.create", "local_browsers.update", "local_browsers.report", "local_browsers.delete"];
// 同じく api-fn へ経路をつなぐ、入れたプラグインの選択の操作（#2968）と、追加の前に中身を見る操作（#2962）、足すものを探す操作（#2963）
export const PLUGIN_OPERATIONS: readonly string[] = ["plugin_catalog.get", "plugin_catalog.list", "plugins.list", "plugins.create", "plugins.update", "plugins.delete"];
// 同じく api-fn へ経路をつなぐ、コネクタの接続の操作（#3319）
export const CONNECTION_OPERATIONS: readonly string[] = ["connections.list", "connections.create", "connections.complete", "connections.login", "connections.update", "connections.delete", "connection_tools.list", "connection_tools.accept"];
// 同じく api-fn へ経路をつなぐ、コネクタの書き込みの確認の操作（#2419）
export const CONNECTOR_CONFIRMATION_OPERATIONS: readonly string[] = ["connector_confirmations.list", "connector_confirmations.get", "connector_confirmations.answer"];
// 同じく api-fn へ経路をつなぐ、チームが登録するコネクタのアプリの操作（#3404）
export const CONNECTOR_APP_OPERATIONS: readonly string[] = ["connector_apps.list", "connector_apps.create", "connector_apps.update", "connector_apps.delete"];
// 同じく api-fn へ経路をつなぐ、チームの会社のドメインと使ってよい先の操作（#4088）
export const CONNECTOR_COMPANY_OPERATIONS: readonly string[] = ["connector_companies.get", "connector_companies.update"];
// 同じく api-fn へ経路をつなぐ、コネクタのチームの上限の操作（#2421）
export const CONNECTOR_LIMIT_OPERATIONS: readonly string[] = ["connector_limits.list", "connector_limits.update"];
// 同じく api-fn へ経路をつなぐ、理解の記録の操作（#1710）
export const UNDERSTANDING_OPERATIONS: readonly string[] = ["understandings.list", "understandings.advance", "understandings.revert"];
// 同じく api-fn へ経路をつなぐ、最初の 1 件の案内の操作（#4002）
export const FIRST_GUIDE_OPERATIONS: readonly string[] = ["first_guides.get", "first_guides.update"];
// 同じく api-fn へ経路をつなぐ、フィーチャートグルの操作（#1750）と SaaS 管理の操作（#1751）
export const FEATURE_FLAG_OPERATIONS: readonly string[] = ["feature_flags.get", "saas_users.get", "saas_flags.list", "saas_flags.update", "saas_owners.list", "saas_owners.add", "saas_owners.remove", "saas_developer_modes.list", "saas_developer_modes.update", "saas_audit_records.list", "saas_feature_usage.get"];
export const API_FN_OPERATIONS: readonly string[] = [...SIGNIN_TEAM_OPERATIONS, ...LOCAL_USER_OPERATIONS, ...PROJECT_OPERATIONS, ...DECISION_OPERATIONS, ...NOTICE_OPERATIONS, ...ALLOWED_DOMAIN_OPERATIONS, ...MFA_OPERATIONS, ...LOCAL_BROWSER_OPERATIONS, ...PLUGIN_OPERATIONS, ...CONNECTION_OPERATIONS, ...CONNECTOR_CONFIRMATION_OPERATIONS, ...CONNECTOR_APP_OPERATIONS, ...CONNECTOR_COMPANY_OPERATIONS, ...CONNECTOR_LIMIT_OPERATIONS, ...UNDERSTANDING_OPERATIONS, ...FIRST_GUIDE_OPERATIONS, ...SECRET_OPERATIONS, ...ACCOUNT_GROUP_OPERATIONS, ...FEATURE_FLAG_OPERATIONS];
