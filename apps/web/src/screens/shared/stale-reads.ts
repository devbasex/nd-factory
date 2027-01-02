import type { RouteClient } from "../../app/operations.ts";
import type { RouteId } from "../../routes/route-table.ts";

// 書く操作ごとに、済んだ後に古くなる読み出しを決めた表（書いた後の読み直しの表）と、済んだことを開いている読み出しへ知らせる口（web-data.md の「書いた後の読み直し」）。
// ページごとに読み直す対象を手で渡すと漏れても型検査とテストで見つからないので、読み直す対象はこの表の 1 か所で決める

// フロントと枠のクライアントが呼べる操作の名前
type CallableName = Parameters<RouteClient<RouteId | "frame">["call"]>[0];

// 読む操作の動詞。操作の表の access が "read" の操作と同じ組であることは、テストが操作の表と照らす
type ReadVerb = "get" | "get_session" | "image" | "list" | "history" | "search";
type ReadName = Extract<CallableName, `${string}.${ReadVerb}`>;
type WriteName = Exclude<CallableName, ReadName>;

/**
 * 書く操作が済んだ（確定・拒否・結果が分からない）後に、読み直す読み出しの操作。読み直すものが無い操作は空の並びで書く。
 * 呼べる書く操作を 1 つでも書き漏らすと、型検査が落ちる。表が操作の表と合うことをテストが照らすので書き出す @internal
 */
export const STALE_READS = {
  "account_groups.create": ["account_groups.list"],
  "account_groups.delete": ["account_groups.list"],
  "account_groups.update": ["account_groups.list"],
  "acceptance_tests.start": ["acceptance_tests.list"],
  "allowed_domains.create": ["allowed_domains.list"],
  "allowed_domains.delete": ["allowed_domains.list"],
  "approvals.answer": ["approvals.get", "approvals.list", "waiting_counts.get", "notices.list", "acceptance_tests.list"],
  "browser_connections.choose": ["local_browsers.list"],
  "browser_connections.close": ["browser_connections.list"],
  "browser_connections.extend": [],
  // つなぐと、1 回だけの値も替わる
  "browser_connections.open": ["browser_connections.list", "local_browsers.list"],
  "cloud_federations.update": ["projects.get"],
  "cloud_setups.cancel": ["cloud_setups.get"],
  "cloud_setups.code": ["cloud_setups.get"],
  "cloud_setups.confirm": ["cloud_setups.get"],
  "cloud_setups.create": ["cloud_setups.get"],
  "cloud_setups.target": ["cloud_setups.get"],
  // 認めると、接続の行の版も上がる
  "connection_tools.accept": ["connection_tools.list", "connections.list"],
  "connections.complete": ["connections.list"],
  // 許可のページの URL を出すだけで、接続の行は戻りを受け取るまで変わらない
  "connections.create": [],
  "connections.delete": ["connections.list"],
  "connections.login": ["connections.list"],
  "connections.update": ["connections.list"],
  // 添えた会社のドメインも替わる
  "connector_apps.create": ["connector_apps.list", "connector_companies.get"],
  "connector_apps.delete": ["connector_apps.list"],
  "connector_apps.update": ["connector_apps.list"],
  "connector_companies.update": ["connector_companies.get"],
  "connector_limits.update": ["connector_limits.list"],
  "connector_auth_requests.decline": ["connector_auth_requests.list"],
  "connector_confirmations.answer": ["connector_confirmations.list"],
  "delegations.create": ["delegations.list"],
  "delegations.revoke": ["delegations.list"],
  // ミッションのセッションを始めると、セッションが増える
  "consultations.create": ["session_containers.list", "local_sessions.list"],
  "dev_containers.update": ["dev_containers.list"],
  "first_guides.update": ["first_guides.get"],
  "github_installations.link": ["github_installations.list", "ndf_homes.list"],
  "github_installations.start": [],
  "github_installations.verify": ["github_installations.list"],
  "github_requests.answer": ["github_requests.list"],
  "github_requests.dismiss": ["github_requests.list"],
  "session_messages.dismiss": ["session_messages.list"],
  "invitations.accept": ["teams.list", "teams.get", "invitations.list", "seats.list", "projects.list"],
  "invitations.create": ["invitations.list"],
  "invitations.delete": ["invitations.list"],
  // 画像の置き場の受け口を出すだけで、入力の行は続く local_inputs.create が作る。読み直すものは無い
  "local_input_images.create": [],
  "local_inputs.create": ["local_inputs.list", "local_messages.list"],
  "local_inputs.interrupt": ["local_inputs.list", "local_messages.list"],
  "local_inputs.withdraw": ["local_inputs.list", "local_messages.list", "session_messages.list", "acceptance_tests.list"],
  "local_browsers.create": ["local_browsers.list"],
  "local_browsers.delete": ["local_browsers.list"],
  // 開いていることの知らせ。一覧を出しているページは、自分の間隔で読み直す
  "local_browsers.report": [],
  "local_browsers.update": ["local_browsers.list"],
  "login_links.create": [],
  "logins.create": ["users.get"],
  "logins.delete": ["users.get"],
  "machine_auto_update.update": ["machines.list"],
  "machine_concurrency.update": ["machines.list"],
  "machine_registrations.confirm_code": ["machine_registrations.get", "machines.list"],
  "machine_registrations.create": ["machine_registrations.get", "machines.list"],
  "machine_runtime.update": ["machines.list"],
  // 切ると、この PC のセッションのコピーも消える
  "machine_session_carry.update": ["machines.list", "session_containers.list"],
  "machine_starts.create": ["machines.list"],
  "machine_status.close": [],
  "machine_status.open": [],
  "machine_stops.create": ["machines.list"],
  "machine_storage_alerts.acknowledge": ["machines.list"],
  "machine_teams.update": ["machines.list"],
  // 開いても、状態は変わらない
  "local_envs.open": [],
  "local_envs.remove": ["local_envs.list"],
  "local_envs.start": ["local_envs.list"],
  "local_envs.stop": ["local_envs.list"],
  "machines.create": ["machines.list"],
  "machine_detaches.create": ["machines.list", "ndf_auths.get", "dev_containers.list"],
  "machines.delete": ["machines.list", "ndf_auths.get", "dev_containers.list"],
  "mfa_challenges.create": [],
  // 確かめに使った手段の、最後に使った日時が変わる
  "mfa_confirmations.create": ["mfa_methods.list"],
  "mfa_methods.create": ["mfa_methods.list"],
  "mfa_methods.delete": ["mfa_methods.list"],
  "mfa_methods.update": ["mfa_methods.list"],
  "mfa_recoveries.create": ["mfa_methods.list"],
  "mfa_recovery_codes.create": ["mfa_methods.list"],
  // 確かめのページが答えの結果をその場に出し、依頼は自分で読み直す
  "mfa_phone_answers.create": [],
  // 依頼を出した PC のダイアログも、依頼を自分で読み直す
  "mfa_phone_requests.create": [],
  "mfa_phone_requests.delete": [],
  "ndf_auth_logins.cancel": ["ndf_auths.get"],
  "ndf_auth_logins.code": ["ndf_auths.get"],
  "ndf_auth_logins.create": ["ndf_auths.get"],
  "ndf_auths.delete": ["ndf_auths.get"],
  "ndf_auths.update": ["ndf_auths.get"],
  "ndf_setting_changes.create": ["ndf_setting_changes.get", "ndf_settings.list"],
  "ndf_setting_changes.withdraw": ["ndf_setting_changes.get", "ndf_settings.list"],
  "ndf_setting_pulls.create": ["ndf_setting_changes.get"],
  "notices.mark_read": ["notices.list", "waiting_counts.get"],
  "notification_targets.create": ["notification_targets.list"],
  "notification_targets.delete": ["notification_targets.list"],
  "notification_targets.test": ["notification_targets.list"],
  "notification_targets.update": ["notification_targets.list"],
  "plugins.create": ["plugins.list"],
  "plugins.delete": ["plugins.list"],
  "plugins.update": ["plugins.list"],
  "project_transfers.accept": ["projects.list", "project_transfers.list", "teams.list"],
  "project_transfers.create": ["projects.list", "projects.get", "project_transfers.list"],
  "project_transfers.delete": ["projects.list", "projects.get", "project_transfers.list"],
  "projects.archive": ["projects.list", "projects.get"],
  "projects.create": ["projects.list", "projects.get"],
  "projects.update": ["projects.list", "projects.get"],
  "repositories.add": ["repositories.list", "projects.get", "sub_patrols.get"],
  "repositories.remove": ["repositories.list", "projects.get", "sub_patrols.get"],
  "repositories.update": ["repositories.list", "projects.get"],
  "seats.delete": ["seats.list", "teams.list", "teams.get"],
  "seats.leave": ["seats.list", "teams.list", "teams.get"],
  "seats.update": ["seats.list", "teams.list", "teams.get"],
  // SaaS 管理の変更は、一覧と操作の記録を古くする
  "saas_flags.update": ["saas_flags.list", "saas_audit_records.list"],
  "saas_developer_modes.update": ["saas_developer_modes.list", "saas_audit_records.list"],
  "saas_owners.add": ["saas_owners.list", "saas_audit_records.list"],
  "saas_owners.remove": ["saas_owners.list", "saas_audit_records.list"],
  "secret_checks.create": ["secret_checks.list"],
  "secret_scans.create": ["secret_scans.list"],
  "secret_transfers.create": ["secret_transfers.list", "secrets.list"],
  // 確定した変更の種類ごとに、同じ操作をふだんのページで書いた後と同じ読み出し
  "setting_plans.apply": ["setting_plans.list", "invitations.list", "project_transfers.list", "seats.list", "ndf_auths.get", "dev_containers.list", "settings_backups.get", "notification_targets.list", "ndf_setting_changes.get", "ndf_settings.list", "teams.list", "teams.get", "projects.list", "projects.get", "repositories.list", "machines.list", "users.get", "secret_scans.list", "secret_transfers.list", "secrets.list", "session_containers.list", "local_sessions.list"],
  // 控えが進んでいて断られたときも、差分とコミットを読み直す
  "development_confirmations.create": ["development_confirmations.list"],
  "setting_changes.revert": ["setting_changes.list", "projects.list", "projects.get", "repositories.list"],
  "setting_plans.import": ["setting_plans.list", "settings_backups.get"],
  "secret_shares.delete": ["secrets.list"],
  "secrets.create": ["secrets.list", "given_secrets.list"],
  "secrets.delete": ["secrets.list", "given_secrets.list"],
  "secrets.update": ["secrets.list", "given_secrets.list"],
  "session_containers.create": ["session_containers.list", "local_sessions.list"],
  "session_containers.delete": ["session_containers.list", "local_sessions.list"],
  "session_containers.pause": ["session_containers.list", "local_sessions.list"],
  "session_containers.rename": ["session_containers.list", "local_sessions.list"],
  "session_containers.resume": ["session_containers.list", "local_sessions.list"],
  "session_containers.restart": ["session_containers.list", "local_sessions.list"],
  "session_containers.stop": ["session_containers.list", "local_sessions.list"],
  "session_containers.unpause": ["session_containers.list", "local_sessions.list"],
  "session_context_extensions.answer": ["session_containers.list"],
  "session_secrets.give": ["session_containers.list"],
  // セッションのエディターはフロントのどの読み出しにも出ない（開いたエディターはパネルが持つ）
  "session_editors.close": [],
  "session_editors.extend": [],
  "session_editors.open": [],
  // ターミナルも同じ（開いたタブは terminal-tabs.ts が持つ）
  "session_terminals.close": [],
  "session_terminals.open": [],
  "session_queue_items.dismiss": ["session_queues.list", "waiting_counts.get"],
  // 結果はコンテナの行（queue_order）で、NDF が受けた並びはキューで届く
  "session_queue_order.update": ["session_containers.list", "session_queues.list"],
  "sub_patrols.update": ["sub_patrols.get"],
  // 頼みはコンテナの行（queue_adds）に並び、NDF が受けたらキューに現れる
  "session_queue_issues.add": ["session_containers.list", "session_queues.list"],
  "session_runs.continue": ["session_queues.list", "waiting_counts.get"],
  "session_runs.dismiss": ["session_queues.list", "waiting_counts.get"],
  "sessions.create": ["local_sessions.list", "session_containers.list"],
  // サインアウト。読み直すページは残らない
  "sessions.delete": [],
  // 控えを書ける状態に戻す。断られたときも、控えの今の状態とコミットを読み直す
  "settings_backups.complete_import": ["settings_backups.get"],
  "settings_backups.overwrite": ["settings_backups.get"],
  "shared_document_places.update": ["projects.get"],
  "spend_caps.update": ["usage.get"],
  "teams.create": ["teams.list", "teams.get"],
  "teams.update": ["teams.list", "teams.get"],
  "teams.delete": ["teams.list", "teams.get", "seats.list"],
  "understandings.advance": ["understandings.list"],
  "understandings.revert": ["understandings.list"],
  "users.update": ["users.get"],
  // 退会。この後にサインアウトの手順へ移るので、読み直すページは残らない
  "users.delete": [],
  "work_repositories.create": ["teams.list", "projects.list"],
  "work_repositories.update": ["users.get", "projects.list", "session_containers.list"],
  "work_repositories.delete": ["users.get", "projects.list", "session_containers.list"],
} as const satisfies Record<WriteName, readonly ReadName[]>;

type Listener = (stale: ReadonlySet<string>) => void;
const listeners = new Set<Listener>();

/** 書く操作が済んだことを、開いている読み出しへ知らせる。表に無い操作（読む操作など）では何もしない */
export function announceWritten(op: string): void {
  const stale = (STALE_READS as Readonly<Record<string, readonly string[]>>)[op];
  if (stale === undefined || stale.length === 0) return;
  const set = new Set(stale);
  for (const listener of [...listeners]) listener(set);
}

/** 書いた後に読み直す読み出しを受ける。reads のどれかが古くなったら onStale を呼ぶ。止める関数を返す */
export function onStaleReads(reads: readonly string[], onStale: () => void): () => void {
  const listener: Listener = (stale) => {
    if (reads.some((op) => stale.has(op))) onStale();
  };
  listeners.add(listener);
  return () => listeners.delete(listener);
}
