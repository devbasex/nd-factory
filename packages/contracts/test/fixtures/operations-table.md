# 操作の表の期待

`operations.test.ts` が、操作の定義（`packages/contracts/src/operations/`）と照らす表である。操作を足すか印を変えるときは、定義とこの表を同じ変更で直す。2 か所に書くのは、印の付け間違いを止めるためである。決まりと理由は `docs/nd-factory/detail/contracts.md` の「操作の表」にある。

## 利用者向けの操作

「`human_only` か」は、`human_only`（いつも人だけ）・—（制限なし）・文（要素によって人だけ）の 3 通りである。「読む / 書く」の括弧は、委任で呼ぶときに要る種類を表す。

| 操作の名前 | HTTP のルート | 機能 | MCP のツールか | `human_only` か | 読む / 書く |
| --- | --- | --- | --- | --- | --- |
| `sessions.create` | `/v1/sessions/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `sessions.delete` | `/v1/sessions/delete` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `users.get` | `/v1/users/get` | F1・F2 | ツール | — | 読む（read） |
| `users.update` | `/v1/users/update` | F2 | ツール | — | 書く（manage） |
| `login_links.create` | `/v1/login_links/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `logins.create` | `/v1/logins/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `logins.delete` | `/v1/logins/delete` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `users.delete` | `/v1/users/delete` | F2 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_methods.list` | `/v1/mfa_methods/list` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 読む |
| `mfa_challenges.create` | `/v1/mfa_challenges/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_methods.create` | `/v1/mfa_methods/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_methods.update` | `/v1/mfa_methods/update` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_methods.delete` | `/v1/mfa_methods/delete` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_recovery_codes.create` | `/v1/mfa_recovery_codes/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_confirmations.create` | `/v1/mfa_confirmations/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_recoveries.create` | `/v1/mfa_recoveries/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_phone_requests.create` | `/v1/mfa_phone_requests/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_phone_requests.list` | `/v1/mfa_phone_requests/list` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 読む |
| `mfa_phone_requests.delete` | `/v1/mfa_phone_requests/delete` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `mfa_phone_answers.create` | `/v1/mfa_phone_answers/create` | F1 | 依頼と材料の読み出しだけ（`users.get`） | `human_only` | 書く |
| `allowed_domains.list` | `/v1/allowed_domains/list` | F2 | ツール | — | 読む（read） |
| `allowed_domains.create` | `/v1/allowed_domains/create` | F2 | 依頼と材料の読み出しだけ（`allowed_domains.list`） | `human_only` | 書く |
| `allowed_domains.delete` | `/v1/allowed_domains/delete` | F2 | ツール | — | 書く（manage） |
| `local_browsers.list` | `/v1/local_browsers/list` | F2 | ツール | — | 読む（read） |
| `local_browsers.create` | `/v1/local_browsers/create` | F2 | 依頼と材料の読み出しだけ（`local_browsers.list`） | `human_only` | 書く |
| `local_browsers.update` | `/v1/local_browsers/update` | F2 | 依頼と材料の読み出しだけ（`local_browsers.list`） | `human_only` | 書く |
| `local_browsers.report` | `/v1/local_browsers/report` | F2 | 依頼と材料の読み出しだけ（`local_browsers.list`） | `human_only` | 書く |
| `local_browsers.delete` | `/v1/local_browsers/delete` | F2 | 依頼と材料の読み出しだけ（`local_browsers.list`） | `human_only` | 書く |
| `plugin_catalog.get` | `/v1/plugin_catalog/get` | F2 | ツール | — | 読む（read） |
| `plugin_catalog.list` | `/v1/plugin_catalog/list` | F2 | ツール | — | 読む（read） |
| `plugins.list` | `/v1/plugins/list` | F2 | ツール | — | 読む（read） |
| `plugins.create` | `/v1/plugins/create` | F2 | ツール | — | 書く（manage） |
| `plugins.update` | `/v1/plugins/update` | F2 | ツール | — | 書く（manage） |
| `plugins.delete` | `/v1/plugins/delete` | F2 | ツール | — | 書く（manage） |
| `connections.list` | `/v1/connections/list` | F2 | ツール | — | 読む（read） |
| `connections.create` | `/v1/connections/create` | F2 | ツール | — | 書く（manage） |
| `connections.complete` | `/v1/connections/complete` | F2 | 依頼と材料の読み出しだけ（`connections.list`） | `human_only` | 書く |
| `connections.login` | `/v1/connections/login` | F2 | 依頼と材料の読み出しだけ（`connections.list`） | `human_only` | 書く |
| `connections.update` | `/v1/connections/update` | F2 | ツール | — | 書く（manage） |
| `connections.delete` | `/v1/connections/delete` | F2 | ツール | — | 書く（manage） |
| `connection_tools.list` | `/v1/connection_tools/list` | F2 | 依頼と材料の読み出しだけ（`connections.list`） | `human_only` | 読む |
| `connection_tools.accept` | `/v1/connection_tools/accept` | F2 | 依頼と材料の読み出しだけ（`connections.list`） | `human_only` | 書く |
| `connector_confirmations.list` | `/v1/connector_confirmations/list` | F2 | ツール | — | 読む（read） |
| `connector_confirmations.get` | `/v1/connector_confirmations/get` | F2 | ツール | — | 読む（read） |
| `connector_confirmations.answer` | `/v1/connector_confirmations/answer` | F2 | 依頼と材料の読み出しだけ（`connector_confirmations.list`） | `human_only` | 書く |
| `connector_auth_requests.list` | `/v1/connector_auth_requests/list` | F2 | ツール | — | 読む（read） |
| `connector_auth_requests.get` | `/v1/connector_auth_requests/get` | F2 | ツール | — | 読む（read） |
| `connector_auth_requests.decline` | `/v1/connector_auth_requests/decline` | F2 | 依頼と材料の読み出しだけ（`connector_auth_requests.list`） | `human_only` | 書く |
| `understandings.list` | `/v1/understandings/list` | F2 | ツール | — | 読む（read） |
| `understandings.advance` | `/v1/understandings/advance` | F2 | ツール | — | 書く（manage） |
| `understandings.revert` | `/v1/understandings/revert` | F2 | ツール | — | 書く（manage） |
| `first_guides.get` | `/v1/first_guides/get` | F37 | ツール | — | 読む（read） |
| `first_guides.update` | `/v1/first_guides/update` | F37 | ツール | — | 書く（manage） |
| `teams.list` | `/v1/teams/list` | F3 | ツール | — | 読む（read） |
| `teams.get` | `/v1/teams/get` | F3 | ツール | — | 読む（read） |
| `teams.create` | `/v1/teams/create` | F3 | 依頼と材料の読み出しだけ（`teams.list`） | `human_only` | 書く |
| `teams.update` | `/v1/teams/update` | F3 | ツール | — | 書く（manage） |
| `seats.list` | `/v1/seats/list` | F3 | ツール | — | 読む（read） |
| `seats.update` | `/v1/seats/update` | F3 | 依頼と材料の読み出しだけ（`seats.list`） | `human_only` | 書く |
| `seats.delete` | `/v1/seats/delete` | F3 | 依頼と材料の読み出しだけ（`seats.list`） | `human_only` | 書く |
| `seats.leave` | `/v1/seats/leave` | F3 | 依頼と材料の読み出しだけ（`teams.list`） | `human_only` | 書く |
| `teams.delete` | `/v1/teams/delete` | F3 | 依頼と材料の読み出しだけ（`teams.get`） | `human_only` | 書く |
| `invitations.list` | `/v1/invitations/list` | F3 | ツール | — | 読む（read） |
| `invitations.create` | `/v1/invitations/create` | F3 | 依頼と材料の読み出しだけ（`invitations.list`） | `human_only` | 書く |
| `invitations.accept` | `/v1/invitations/accept` | F3 | 依頼と材料の読み出しだけ（`invitations.list`） | `human_only` | 書く |
| `invitations.delete` | `/v1/invitations/delete` | F3 | 依頼と材料の読み出しだけ（`invitations.list`） | `human_only` | 書く |
| `connector_apps.list` | `/v1/connector_apps/list` | F3 | ツール | — | 読む（read） |
| `connector_apps.create` | `/v1/connector_apps/create` | F3 | 依頼と材料の読み出しだけ（`connector_apps.list`） | `human_only` | 書く |
| `connector_apps.update` | `/v1/connector_apps/update` | F3 | 依頼と材料の読み出しだけ（`connector_apps.list`） | `human_only` | 書く |
| `connector_apps.delete` | `/v1/connector_apps/delete` | F3 | 依頼と材料の読み出しだけ（`connector_apps.list`） | `human_only` | 書く |
| `connector_companies.get` | `/v1/connector_companies/get` | F3 | ツール | — | 読む（read） |
| `connector_companies.update` | `/v1/connector_companies/update` | F3 | 依頼と材料の読み出しだけ（`connector_companies.get`） | `human_only` | 書く |
| `connector_limits.list` | `/v1/connector_limits/list` | F3 | ツール | — | 読む（read） |
| `connector_limits.update` | `/v1/connector_limits/update` | F3 | 依頼と材料の読み出しだけ（`connector_limits.list`） | `human_only` | 書く |
| `projects.list` | `/v1/projects/list` | F4・F7 | ツール | — | 読む（read） |
| `projects.get` | `/v1/projects/get` | F4 | ツール | — | 読む（read） |
| `projects.create` | `/v1/projects/create` | F4 | 依頼と材料の読み出しだけ（`teams.list`） | `human_only` | 書く（全部か無か） |
| `projects.update` | `/v1/projects/update` | F4 | ツール（`ask_human_only` を変えるアイテムは 403 `human_only`） | `ask_human_only` を変えるアイテムだけ `human_only`。AI エージェントが自分の答えられる範囲を広げないため | 書く（manage） |
| `shared_document_places.update` | `/v1/shared_document_places/update` | F4 | 依頼と材料の読み出しだけ（`projects.get`） | `human_only` | 書く |
| `cloud_federations.update` | `/v1/cloud_federations/update` | F44 | 依頼と材料の読み出しだけ（`projects.get`） | `human_only` | 書く |
| `github_installations.list` | `/v1/github_installations/list` | F5 | ツール | — | 読む（read） |
| `github_installations.start` | `/v1/github_installations/start` | F5 | 依頼と材料の読み出しだけ（`github_installations.list`） | `human_only` | 書く |
| `github_installations.verify` | `/v1/github_installations/verify` | F5 | 依頼と材料の読み出しだけ（`github_installations.list`） | `human_only` | 書く |
| `github_installations.link` | `/v1/github_installations/link` | F5 | 依頼と材料の読み出しだけ（`github_installations.list`） | `human_only` | 書く |
| `repositories.list` | `/v1/repositories/list` | F5 | ツール | — | 読む（read） |
| `repositories.get` | `/v1/repositories/get` | F5 | ツール | — | 読む（read） |
| `repositories.add` | `/v1/repositories/add` | F5 | ツール | — | 書く（manage、全部か無か） |
| `repositories.update` | `/v1/repositories/update` | F5・F38 | ツール | — | 書く（manage） |
| `repositories.remove` | `/v1/repositories/remove` | F5 | ツール | — | 書く（manage） |
| `project_transfers.list` | `/v1/project_transfers/list` | F6 | ツール | — | 読む（read） |
| `project_transfers.create` | `/v1/project_transfers/create` | F6 | 依頼と材料の読み出しだけ（`project_transfers.list`） | `human_only` | 書く |
| `project_transfers.accept` | `/v1/project_transfers/accept` | F6 | 依頼と材料の読み出しだけ（`project_transfers.list`） | `human_only` | 書く |
| `project_transfers.delete` | `/v1/project_transfers/delete` | F6 | 依頼と材料の読み出しだけ（`project_transfers.list`） | `human_only` | 書く |
| `projects.archive` | `/v1/projects/archive` | F6 | 依頼と材料の読み出しだけ（`projects.get`） | `human_only` | 書く |
| `issue_candidates.list` | `/v1/issue_candidates/list` | F8 | ツール | — | 読む（read） |
| `cloud_setups.get` | `/v1/cloud_setups/get` | F44 | ツール | — | 読む（read） |
| `cloud_setups.create` | `/v1/cloud_setups/create` | F44 | 依頼と材料の読み出しだけ（`cloud_setups.get`） | `human_only` | 書く |
| `cloud_setups.code` | `/v1/cloud_setups/code` | F44 | 依頼と材料の読み出しだけ（`cloud_setups.get`） | `human_only` | 書く |
| `cloud_setups.target` | `/v1/cloud_setups/target` | F44 | 依頼と材料の読み出しだけ（`cloud_setups.get`） | `human_only` | 書く |
| `cloud_setups.confirm` | `/v1/cloud_setups/confirm` | F44 | 依頼と材料の読み出しだけ（`cloud_setups.get`） | `human_only` | 書く |
| `cloud_setups.cancel` | `/v1/cloud_setups/cancel` | F44 | 依頼と材料の読み出しだけ（`cloud_setups.get`） | `human_only` | 書く |
| `documents.list` | `/v1/documents/list` | F38 | ツール | — | 読む（read） |
| `documents.get` | `/v1/documents/get` | F38 | ツール | — | 読む（read） |
| `documents.image` | `/v1/documents/image` | F38 | ツール | — | 読む（read） |
| `documents.search` | `/v1/documents/search` | F38 | ツール | — | 読む（read） |
| `documents.history` | `/v1/documents/history` | F38 | ツール | — | 読む（read） |
| `ndf_homes.list` | `/v1/ndf_homes/list` | F43 | ツール | — | 読む（read） |
| `work_repositories.create` | `/v1/work_repositories/create` | F43 | 依頼と材料の読み出しだけ（`teams.list`） | `human_only` | 書く |
| `work_repositories.update` | `/v1/work_repositories/update` | F43 | 依頼と材料の読み出しだけ（`repositories.list`） | `human_only` | 書く |
| `work_repositories.delete` | `/v1/work_repositories/delete` | F43 | 依頼と材料の読み出しだけ（`repositories.list`） | `human_only` | 書く |
| `themes.list` | `/v1/themes/list` | F43 | ツール | — | 読む（read） |
| `themes.get` | `/v1/themes/get` | F43 | ツール | — | 読む（read） |
| `settings_backups.get` | `/v1/settings_backups/get` | F43 | ツール | — | 読む（read） |
| `settings_backups.complete_import` | `/v1/settings_backups/complete_import` | F43 | 依頼と材料の読み出しだけ（`settings_backups.get`） | `human_only` | 書く |
| `settings_backups.overwrite` | `/v1/settings_backups/overwrite` | F43 | 依頼と材料の読み出しだけ（`settings_backups.get`） | `human_only` | 書く |
| `waiting_counts.get` | `/v1/waiting_counts/get` | F7・F14 | ツール | — | 読む（read） |
| `approvals.list` | `/v1/approvals/list` | F7・F11 | ツール | — | 読む（read） |
| `approvals.get` | `/v1/approvals/get` | F11 | ツール（承認資料を含む） | — | 読む（read） |
| `approvals.answer` | `/v1/approvals/answer` | F12 | 依頼と材料の読み出しだけ（`approvals.get`） | `human_only` | 書く |
| `notices.list` | `/v1/notices/list` | F14 | ツール | — | 読む（read） |
| `notices.mark_read` | `/v1/notices/mark_read` | F14 | ツール | — | 書く（run） |
| `notification_targets.list` | `/v1/notification_targets/list` | F15 | ツール | — | 読む（read） |
| `notification_targets.create` | `/v1/notification_targets/create` | F15 | 依頼と材料の読み出しだけ（`notification_targets.list`） | `human_only` | 書く |
| `notification_targets.update` | `/v1/notification_targets/update` | F15 | 依頼と材料の読み出しだけ（`notification_targets.list`） | `human_only` | 書く |
| `notification_targets.test` | `/v1/notification_targets/test` | F15 | ツール | — | 書く（manage） |
| `notification_targets.delete` | `/v1/notification_targets/delete` | F15 | 依頼と材料の読み出しだけ（`notification_targets.list`） | `human_only` | 書く |
| `delegations.list` | `/v1/delegations/list` | F16 | ツール | — | 読む（read） |
| `delegations.create` | `/v1/delegations/create` | F16 | 依頼と材料の読み出しだけ（`delegations.list`） | `human_only` | 書く |
| `delegations.revoke` | `/v1/delegations/revoke` | F16 | 依頼と材料の読み出しだけ（`delegations.list`） | `human_only` | 書く |
| `machines.list` | `/v1/machines/list` | F18 | ツール | — | 読む（read） |
| `machines.create` | `/v1/machines/create` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machines.delete` | `/v1/machines/delete` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_detaches.create` | `/v1/machine_detaches/create` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_teams.update` | `/v1/machine_teams/update` | F35 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_concurrency.update` | `/v1/machine_concurrency/update` | F35 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_runtime.update` | `/v1/machine_runtime/update` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_auto_update.update` | `/v1/machine_auto_update/update` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_session_carry.update` | `/v1/machine_session_carry/update` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_stops.create` | `/v1/machine_stops/create` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_starts.create` | `/v1/machine_starts/create` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_storage_alerts.acknowledge` | `/v1/machine_storage_alerts/acknowledge` | F18 | ツール | — | 書く（run） |
| `machine_registrations.get` | `/v1/machine_registrations/get` | F33 | ツール | — | 読む（read） |
| `machine_registrations.create` | `/v1/machine_registrations/create` | F33 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_registrations.confirm_code` | `/v1/machine_registrations/confirm_code` | F33 | 依頼と材料の読み出しだけ（`machine_registrations.get`） | `human_only` | 書く |
| `machine_downloads.list` | `/v1/machine_downloads/list` | F18 | ツール | — | 読む（read） |
| `local_sessions.list` | `/v1/local_sessions/list` | F27 | ツール | — | 読む（read） |
| `local_messages.list` | `/v1/local_messages/list` | F27 | ツール | — | 読む（read） |
| `change_marks.get` | `/v1/change_marks/get` | F27 | ツール | — | 読む（read） |
| `local_inputs.list` | `/v1/local_inputs/list` | F28 | ツール | — | 読む（read） |
| `local_inputs.create` | `/v1/local_inputs/create` | F28 | 依頼と材料の読み出しだけ（`local_inputs.list`） | `human_only` | 書く |
| `local_input_images.create` | `/v1/local_input_images/create` | F28 | 依頼と材料の読み出しだけ（`local_inputs.list`） | `human_only` | 書く |
| `local_inputs.withdraw` | `/v1/local_inputs/withdraw` | F28 | 依頼と材料の読み出しだけ（`local_inputs.list`） | `human_only` | 書く |
| `local_inputs.interrupt` | `/v1/local_inputs/interrupt` | F28 | 依頼と材料の読み出しだけ（`local_inputs.list`） | `human_only` | 書く |
| `session_containers.list` | `/v1/session_containers/list` | F30 | ツール | — | 読む（read） |
| `session_queues.list` | `/v1/session_queues/list` | F31 | ツール | — | 読む（read） |
| `session_own_issues.get` | `/v1/session_own_issues/get` | F31 | ツール | — | 読む（read） |
| `run_talk_messages.list` | `/v1/run_talk_messages/list` | F31 | ツール | — | 読む（read） |
| `session_handoffs.list` | `/v1/session_handoffs/list` | F30 | ツール | — | 読む（read） |
| `session_containers.create` | `/v1/session_containers/create` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.stop` | `/v1/session_containers/stop` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.resume` | `/v1/session_containers/resume` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.restart` | `/v1/session_containers/restart` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.pause` | `/v1/session_containers/pause` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.unpause` | `/v1/session_containers/unpause` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.rename` | `/v1/session_containers/rename` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_containers.delete` | `/v1/session_containers/delete` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_runs.continue` | `/v1/session_runs/continue` | F31 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_runs.dismiss` | `/v1/session_runs/dismiss` | F31 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_queue_items.dismiss` | `/v1/session_queue_items/dismiss` | F31 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_queue_order.update` | `/v1/session_queue_order/update` | F31 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_queue_issues.add` | `/v1/session_queue_issues/add` | F31 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_context_extensions.answer` | `/v1/session_context_extensions/answer` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `consultations.create` | `/v1/consultations/create` | F43 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `consultations.push` | `/v1/consultations/push` | F43 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `consultations.hand` | `/v1/consultations/hand` | F43 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `consultation_diffs.list` | `/v1/consultation_diffs/list` | F43 | ツール | — | 読む（read） |
| `session_editors.open` | `/v1/session_editors/open` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_editors.close` | `/v1/session_editors/close` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_editors.extend` | `/v1/session_editors/extend` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_terminals.open` | `/v1/session_terminals/open` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_terminals.close` | `/v1/session_terminals/close` | F30 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `acceptance_tests.list` | `/v1/acceptance_tests/list` | F31 | ツール | — | 読む（read） |
| `acceptance_tests.start` | `/v1/acceptance_tests/start` | F31 | 依頼と材料の読み出しだけ（`acceptance_tests.list`） | `human_only` | 書く |
| `local_envs.list` | `/v1/local_envs/list` | F49 | ツール | — | 読む（read） |
| `local_envs.open` | `/v1/local_envs/open` | F49 | 依頼と材料の読み出しだけ（`local_envs.list`） | `human_only` | 書く |
| `local_envs.start` | `/v1/local_envs/start` | F49 | 依頼と材料の読み出しだけ（`local_envs.list`） | `human_only` | 書く |
| `local_envs.stop` | `/v1/local_envs/stop` | F49 | 依頼と材料の読み出しだけ（`local_envs.list`） | `human_only` | 書く |
| `local_envs.serve` | `/v1/local_envs/serve` | F49 | 依頼と材料の読み出しだけ（`local_envs.list`） | `human_only` | 書く |
| `local_envs.remove` | `/v1/local_envs/remove` | F49 | 依頼と材料の読み出しだけ（`local_envs.list`） | `human_only` | 書く |
| `machine_status.open` | `/v1/machine_status/open` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_status.close` | `/v1/machine_status/close` | F18 | 依頼と材料の読み出しだけ（`machines.list`） | `human_only` | 書く |
| `machine_status.read` | `/v1/machine_status/read` | F18 | ツール | — | 読む（read） |
| `browser_connections.list` | `/v1/browser_connections/list` | F30 | ツール | — | 読む（read） |
| `browser_connections.get_session` | `/v1/browser_connections/get_session` | F30 | ツール | — | 読む（read） |
| `browser_connections.open` | `/v1/browser_connections/open` | F30 | 依頼と材料の読み出しだけ（`browser_connections.list`） | `human_only` | 書く |
| `browser_connections.choose` | `/v1/browser_connections/choose` | F30 | 依頼と材料の読み出しだけ（`browser_connections.list`） | `human_only` | 書く |
| `browser_connections.extend` | `/v1/browser_connections/extend` | F30 | 依頼と材料の読み出しだけ（`browser_connections.list`） | `human_only` | 書く |
| `browser_connections.close` | `/v1/browser_connections/close` | F30 | 依頼と材料の読み出しだけ（`browser_connections.list`） | `human_only` | 書く |
| `github_requests.list` | `/v1/github_requests/list` | F43 | ツール | — | 読む（read） |
| `github_requests.answer` | `/v1/github_requests/answer` | F43 | 依頼と材料の読み出しだけ（`github_requests.list`） | `human_only` | 書く |
| `github_requests.dismiss` | `/v1/github_requests/dismiss` | F43 | 依頼と材料の読み出しだけ（`github_requests.list`） | `human_only` | 書く |
| `session_messages.list` | `/v1/session_messages/list` | F43 | ツール | — | 読む（read） |
| `session_messages.dismiss` | `/v1/session_messages/dismiss` | F43 | 依頼と材料の読み出しだけ（`session_messages.list`） | `human_only` | 書く |
| `ndf_auths.get` | `/v1/ndf_auths/get` | F34 | ツール | — | 読む（read） |
| `ndf_auths.delete` | `/v1/ndf_auths/delete` | F34 | 依頼と材料の読み出しだけ（`ndf_auths.get`） | `human_only` | 書く |
| `ndf_auths.update` | `/v1/ndf_auths/update` | F34 | 依頼と材料の読み出しだけ（`ndf_auths.get`） | `human_only` | 書く |
| `ndf_auth_logins.create` | `/v1/ndf_auth_logins/create` | F34 | 依頼と材料の読み出しだけ（`ndf_auths.get`） | `human_only` | 書く |
| `ndf_auth_logins.code` | `/v1/ndf_auth_logins/code` | F34 | 依頼と材料の読み出しだけ（`ndf_auths.get`） | `human_only` | 書く |
| `ndf_auth_logins.cancel` | `/v1/ndf_auth_logins/cancel` | F34 | 依頼と材料の読み出しだけ（`ndf_auths.get`） | `human_only` | 書く |
| `dev_containers.list` | `/v1/dev_containers/list` | F40 | ツール | — | 読む（read） |
| `dev_containers.update` | `/v1/dev_containers/update` | F40 | 依頼と材料の読み出しだけ（`dev_containers.list`） | `human_only` | 書く |
| `ndf_settings.list` | `/v1/ndf_settings/list` | F39 | ツール | — | 読む（read） |
| `ndf_setting_changes.get` | `/v1/ndf_setting_changes/get` | F39 | ツール | — | 読む（read） |
| `ndf_setting_changes.create` | `/v1/ndf_setting_changes/create` | F39 | 依頼と材料の読み出しだけ（`ndf_setting_changes.get`） | `human_only` | 書く |
| `ndf_setting_changes.withdraw` | `/v1/ndf_setting_changes/withdraw` | F39 | 依頼と材料の読み出しだけ（`ndf_setting_changes.get`） | `human_only` | 書く |
| `ndf_setting_pulls.create` | `/v1/ndf_setting_pulls/create` | F39 | 依頼と材料の読み出しだけ（`ndf_setting_changes.get`） | `human_only` | 書く |
| `sub_patrols.get` | `/v1/sub_patrols/get` | F39 | ツール | — | 読む（read） |
| `sub_patrols.update` | `/v1/sub_patrols/update` | F39 | 依頼と材料の読み出しだけ（`sub_patrols.get`） | `human_only` | 書く |
| `secrets.list` | `/v1/secrets/list` | F44 | ツール | — | 読む（read） |
| `secrets.create` | `/v1/secrets/create` | F44 | 依頼と材料の読み出しだけ（`secrets.list`） | `human_only` | 書く |
| `secrets.update` | `/v1/secrets/update` | F44 | 依頼と材料の読み出しだけ（`secrets.list`） | `human_only` | 書く |
| `secrets.delete` | `/v1/secrets/delete` | F44 | 依頼と材料の読み出しだけ（`secrets.list`） | `human_only` | 書く |
| `secret_values.get` | `/v1/secret_values/get` | F44 | 依頼と材料の読み出しだけ（`secrets.list`） | `human_only` | 読む |
| `secret_shares.create` | `/v1/secret_shares/create` | F44 | 依頼と材料の読み出しだけ（`secrets.list`） | `human_only` | 書く |
| `secret_shares.delete` | `/v1/secret_shares/delete` | F44 | 依頼と材料の読み出しだけ（`secrets.list`） | `human_only` | 書く |
| `session_secrets.list` | `/v1/session_secrets/list` | F44 | ツール | — | 読む（read） |
| `session_secrets.give` | `/v1/session_secrets/give` | F44 | 依頼と材料の読み出しだけ（`session_containers.list`） | `human_only` | 書く |
| `session_clouds.list` | `/v1/session_clouds/list` | F44 | ツール | — | 読む（read） |
| `given_secrets.list` | `/v1/given_secrets/list` | F44 | ツール | — | 読む（read） |
| `account_groups.list` | `/v1/account_groups/list` | F44 | ツール | — | 読む（read） |
| `account_groups.create` | `/v1/account_groups/create` | F44 | 依頼と材料の読み出しだけ（`account_groups.list`） | `human_only` | 書く |
| `account_groups.update` | `/v1/account_groups/update` | F44 | 依頼と材料の読み出しだけ（`account_groups.list`） | `human_only` | 書く |
| `account_groups.delete` | `/v1/account_groups/delete` | F44 | 依頼と材料の読み出しだけ（`account_groups.list`） | `human_only` | 書く |
| `secret_scans.list` | `/v1/secret_scans/list` | F44 | ツール | — | 読む（read） |
| `secret_scans.create` | `/v1/secret_scans/create` | F44 | 依頼と材料の読み出しだけ（`secret_scans.list`） | `human_only` | 書く |
| `secret_transfers.list` | `/v1/secret_transfers/list` | F44 | ツール | — | 読む（read） |
| `secret_transfers.create` | `/v1/secret_transfers/create` | F44 | 依頼と材料の読み出しだけ（`secret_transfers.list`） | `human_only` | 書く |
| `secret_checks.list` | `/v1/secret_checks/list` | F44 | ツール | — | 読む（read） |
| `secret_checks.create` | `/v1/secret_checks/create` | F44 | 依頼と材料の読み出しだけ（`secret_checks.list`） | `human_only` | 書く |
| `setting_plans.list` | `/v1/setting_plans/list` | F43 | ツール | — | 読む（read） |
| `setting_plans.apply` | `/v1/setting_plans/apply` | F43 | 依頼と材料の読み出しだけ（`setting_plans.list`） | `human_only` | 書く |
| `setting_plans.import` | `/v1/setting_plans/import` | F43 | 依頼と材料の読み出しだけ（`setting_plans.list`） | `human_only` | 書く |
| `setting_changes.list` | `/v1/setting_changes/list` | F43 | ツール | — | 読む（read） |
| `setting_changes.revert` | `/v1/setting_changes/revert` | F43 | 依頼と材料の読み出しだけ（`setting_changes.list`） | `human_only` | 書く |
| `development_confirmations.list` | `/v1/development_confirmations/list` | F43 | ツール | — | 読む（read） |
| `development_confirmations.create` | `/v1/development_confirmations/create` | F43 | 依頼と材料の読み出しだけ（`development_confirmations.list`） | `human_only` | 書く |
| `usage.get` | `/v1/usage/get` | F19 | ツール | — | 読む（read） |
| `usage_records.list` | `/v1/usage_records/list` | F19 | ツール | — | 読む（read） |
| `spend_caps.update` | `/v1/spend_caps/update` | F19 | 依頼と材料の読み出しだけ（`usage.get`） | `human_only` | 書く |
| `audit_records.list` | `/v1/audit_records/list` | F20 | ツール | — | 読む（read） |
| `feature_flags.get` | `/v1/feature_flags/get` | F46 | ツール | — | 読む（read） |
| `saas_users.get` | `/v1/saas_users/get` | F47 | ツール | — | 読む（read） |
| `saas_flags.list` | `/v1/saas_flags/list` | F47 | ツール | — | 読む（read） |
| `saas_flags.update` | `/v1/saas_flags/update` | F47 | 依頼と材料の読み出しだけ（`saas_flags.list`） | `human_only` | 書く |
| `saas_owners.list` | `/v1/saas_owners/list` | F47 | ツール | — | 読む（read） |
| `saas_owners.add` | `/v1/saas_owners/add` | F47 | 依頼と材料の読み出しだけ（`saas_owners.list`） | `human_only` | 書く |
| `saas_owners.remove` | `/v1/saas_owners/remove` | F47 | 依頼と材料の読み出しだけ（`saas_owners.list`） | `human_only` | 書く |
| `saas_developer_modes.list` | `/v1/saas_developer_modes/list` | F47 | ツール | — | 読む（read） |
| `saas_developer_modes.update` | `/v1/saas_developer_modes/update` | F47 | 依頼と材料の読み出しだけ（`saas_developer_modes.list`） | `human_only` | 書く |
| `saas_audit_records.list` | `/v1/saas_audit_records/list` | F47 | ツール | — | 読む（read） |
| `saas_feature_usage.get` | `/v1/saas_feature_usage/get` | F47 | ツール | — | 読む（read） |
| `organizers.list` | `/v1/organizers/list` | F24 | ツール | — | 読む（read） |
| `organizers.get` | `/v1/organizers/get` | F24 | ツール | — | 読む（read） |
| `organizers.create` | `/v1/organizers/create` | F24 | 依頼と材料の読み出しだけ（`organizers.list`） | `human_only` | 書く |
| `organizers.close` | `/v1/organizers/close` | F24 | 依頼と材料の読み出しだけ（`organizers.get`） | `human_only` | 書く |
| `organizers.resume` | `/v1/organizers/resume` | F24 | 依頼と材料の読み出しだけ（`organizers.get`） | `human_only` | 書く |
| `organizer_messages.list` | `/v1/organizer_messages/list` | F25 | ツール | — | 読む（read） |
| `organizer_messages.create` | `/v1/organizer_messages/create` | F25 | ツール | — | 書く（run） |
| `organizer_messages.withdraw` | `/v1/organizer_messages/withdraw` | F25 | ツール | — | 書く（run） |
| `issue_requests.create` | `/v1/issue_requests/create` | F25 | ツール | — | 書く（run） |

## ミッションの証明に閉じる操作

理由は `docs/nd-factory/mission-freedom.md` の「人に限る操作を 1 つずつ見た結果」にある。ここに無い人だけの操作は、ミッションのセッションの AI も本人と同じに呼べる。「要素ごと」は、要素の中身で閉じるかを決める。

| 操作の名前 | 閉じ方 | 本人が押すページ |
| --- | --- | --- |
| `approvals.answer` | 閉じる | `/approvals?item=approval:{approval_id}` |
| `sessions.create` | 閉じる | `/signin` |
| `login_links.create` | 閉じる | `/me?item=logins` |
| `logins.create` | 閉じる | `/me?item=logins` |
| `mfa_methods.list` | 閉じる | `/me?item=mfa` |
| `mfa_challenges.create` | 閉じる | `/me?item=mfa` |
| `mfa_methods.create` | 閉じる | `/me?item=mfa` |
| `mfa_methods.update` | 閉じる | `/me?item=mfa` |
| `mfa_methods.delete` | 閉じる | `/me?item=mfa` |
| `mfa_recovery_codes.create` | 閉じる | `/me?item=mfa` |
| `mfa_confirmations.create` | 閉じる | `/me?item=mfa` |
| `mfa_recoveries.create` | 閉じる | `/me?item=mfa` |
| `mfa_phone_requests.create` | 閉じる | `/me?item=mfa` |
| `mfa_phone_requests.list` | 閉じる | `/me?item=mfa` |
| `mfa_phone_requests.delete` | 閉じる | `/me?item=mfa` |
| `mfa_phone_answers.create` | 閉じる | `/me?item=mfa` |
| `projects.create` | 要素ごと | `/projects?team={team_id}&new=1` |
| `project_transfers.create` | 閉じる | `/p/{project_id}/settings?item=assignment` |
| `project_transfers.accept` | 閉じる | `/projects?team={team_id}` |
| `projects.archive` | 閉じる | `/p/{project_id}/settings?item=danger` |
| `invitations.create` | 閉じる | `/t/{team_id}?item=members` |
| `shared_document_places.update` | 閉じる | `/p/{project_id}/settings?item=shared-documents` |
| `work_repositories.create` | 閉じる | `/me?item=work` |
| `work_repositories.update` | 閉じる | `/me?item=work` |
| `work_repositories.delete` | 閉じる | `/me?item=work` |
| `users.delete` | 閉じる | `/me?item=delete` |
| `teams.delete` | 閉じる | `/t/{team_id}?item=delete` |
| `machines.delete` | 閉じる | `/me/machines?machine={machine_id}` |
| `machine_detaches.create` | 閉じる | `/me/machines?machine={machine_id}` |
| `session_containers.pause` | 閉じる | `/sessions` |
| `session_containers.unpause` | 閉じる | `/sessions` |
| `session_containers.delete` | 要素ごと | `/sessions` |
| `session_editors.open` | 要素ごと | `/sessions` |
| `session_editors.close` | 要素ごと | `/sessions` |
| `session_editors.extend` | 要素ごと | `/sessions` |
| `session_terminals.open` | 閉じる | `/sessions` |
| `session_terminals.close` | 閉じる | `/sessions` |
| `local_inputs.create` | 要素ごと | `/m/{machine_id}/c/{container_id}/sessions/{session_id}` |
| `secret_values.get` | 閉じる | `/` |
| `secret_shares.create` | 閉じる | `/` |
| `secret_shares.delete` | 閉じる | `/p/{project_id}/settings?item=secrets` |
| `account_groups.create` | 閉じる | `/me?item=secrets` |
| `account_groups.update` | 閉じる | `/me?item=secrets` |
| `account_groups.delete` | 閉じる | `/me?item=secrets` |
| `saas_developer_modes.update` | 閉じる | `/admin?item=developer` |
| `browser_connections.choose` | 閉じる | `/m/{machine_id}/c/{session_id}/sessions/{session_id}` |
| `acceptance_tests.start` | 閉じる | `/m/{machine_id}/c/{session_id}/sessions/{session_id}` |
| `local_envs.open` | 閉じる | `/me/machines?machine={machine_id}` |
| `local_envs.serve` | 閉じる | `/me/machines?machine={machine_id}` |
| `local_envs.remove` | 閉じる | `/me/machines?machine={machine_id}` |
| `machine_status.open` | 閉じる | `/me/machines?machine={machine_id}` |
| `machine_status.close` | 閉じる | `/me/machines?machine={machine_id}` |
| `connections.login` | 閉じる | `/me?item=plugins` |
| `connection_tools.list` | 閉じる | `/me?item=plugins` |
| `connection_tools.accept` | 閉じる | `/me?item=plugins` |
| `connector_confirmations.answer` | 閉じる | `/approvals` |
| `connector_auth_requests.decline` | 閉じる | `/approvals` |
| `connector_apps.create` | 要素ごと | `/t/{team_id}?item=connectors` |
| `connector_companies.update` | 閉じる | `/t/{team_id}?item=connectors` |
| `consultations.push` | 閉じる | `/` |
| `consultations.hand` | 閉じる | `/` |
| `github_requests.answer` | 閉じる | `/` |
| `github_requests.dismiss` | 閉じる | `/` |
| `session_messages.dismiss` | 閉じる | `/` |
| `setting_plans.apply` | 閉じる | `/` |
| `setting_plans.import` | 閉じる | `/me?item=work` |
| `setting_changes.revert` | 閉じる | `/` |
| `development_confirmations.create` | 閉じる | `/` |
| `cloud_setups.create` | 閉じる | `/p/{project_id}/settings?item=cloud-federation` |
| `cloud_setups.code` | 閉じる | `/p/{project_id}/settings?item=cloud-federation` |
| `cloud_setups.target` | 閉じる | `/p/{project_id}/settings?item=cloud-federation` |
| `cloud_setups.confirm` | 閉じる | `/p/{project_id}/settings?item=cloud-federation` |
| `cloud_setups.cancel` | 閉じる | `/p/{project_id}/settings?item=cloud-federation` |

## 自分向けのルート

| HTTP のルート |
| --- |
| `/v1/machine/acceptance_tests/create` |
| `/v1/machine/approval_triages/create` |
| `/v1/machine/approvals/create` |
| `/v1/machine/approval_answers/list` |
| `/v1/machine/approval_answer_results/create` |
| `/v1/machine/auth_logins/list` |
| `/v1/machine/auth_reports/create` |
| `/v1/machine/browser_connections/create` |
| `/v1/machine/browser_connections/get` |
| `/v1/machine/cloud_setups/list` |
| `/v1/machine/cloud_setup_reports/create` |
| `/v1/machine/cloud_tokens/list` |
| `/v1/machine/connector_proofs/create` |
| `/v1/machine/consultation_diffs/create` |
| `/v1/machine/local_messages/create` |
| `/v1/machine/feature_usage/get` |
| `/v1/machine/github_requests/update` |
| `/v1/machine/heartbeats/create` |
| `/v1/machine/local_inputs/list` |
| `/v1/machine/local_input_results/create` |
| `/v1/machine/detach_changes/update` |
| `/v1/machine/registrations/delete` |
| `/v1/machine/mission_tokens/create` |
| `/v1/machine/ndf_setting_reports/create` |
| `/v1/machine/ndf_settings/list` |
| `/v1/machine/ndf_setting_results/create` |
| `/v1/machine/receiving_keys/create` |
| `/v1/machine/receiving_keys/list` |
| `/v1/machine/registrations/create` |
| `/v1/machine/registration_confirmations/create` |
| `/v1/machine/run_talk_messages/create` |
| `/v1/machine/runtime_updates/create` |
| `/v1/machine/secret_checks/list` |
| `/v1/machine/secret_checks/update` |
| `/v1/machine/secret_scans/list` |
| `/v1/machine/secret_scans/update` |
| `/v1/machine/secret_transfers/list` |
| `/v1/machine/secret_transfers/deliver` |
| `/v1/machine/secret_transfer_plans/create` |
| `/v1/machine/session_carries/claim` |
| `/v1/machine/session_carries/create` |
| `/v1/machine/session_carries/complete` |
| `/v1/machine/session_carries/get` |
| `/v1/machine/session_carries/settle` |
| `/v1/machine/session_handoffs/create` |
| `/v1/machine/session_handoffs/get` |
| `/v1/machine/session_instructions/list` |
| `/v1/machine/session_reports/create` |
| `/v1/machine/session_messages/create` |
| `/v1/machine/session_messages/get` |
| `/v1/machine/session_secrets/list` |
| `/v1/machine/setting_plans/create` |
| `/v1/machine/settings_backups/get` |
| `/v1/machine/settings_backups/update` |
| `/v1/machine/organizer_wipes/create` |

## 受け持つ課題

定義の `owner` と照らす。ルートを名指しした行を先に引く。

| 操作とルート | 課題 |
| --- | --- |
| F1〜F3（`sessions.*`・`users.*`・`login_links.*`・`logins.*`・`teams.*`・`seats.*`・`invitations.*`） | #4 |
| F1 の多要素認証（`mfa_methods.*`・`mfa_challenges.*`・`mfa_recovery_codes.*`・`mfa_confirmations.*`・`mfa_recoveries.*`・`mfa_phone_requests.*`・`mfa_phone_answers.*`） | #3499 |
| F2 の許可されたドメイン（`allowed_domains.*`） | #770 |
| F2 の手元の Chrome の登録（`local_browsers.*`） | #2206 |
| F2 の入れたプラグインの選択（`plugins.*`）と、追加の前に見せる中身（`plugin_catalog.*`） | #2968 |
| F2 のコネクタの接続（`connections.*`） | #2417 |
| F2 のコネクタの道具を認める操作（`connection_tools.*`） | #3777 |
| F2 のコネクタの書き込みの確認（`connector_confirmations.*`） | #2419 |
| F2 のコネクタの認証の依頼（`connector_auth_requests.*`） | #4090 |
| F2 の理解の記録（`understandings.*`） | #1710 |
| F37 の最初の 1 件の案内（`first_guides.*`） | #4002 |
| F3 のチームが登録するコネクタのアプリ（`connector_apps.*`） | #3404 |
| F3 のチームの会社のドメインと使ってよい先（`connector_companies.*`） | #4088 |
| F3 のコネクタのチームの上限（`connector_limits.*`） | #2421 |
| F4〜F6・F8（`projects.*`・`shared_document_places.*`・`github_installations.*`・`repositories.*`・`project_transfers.*`・`issue_candidates.list`） | #5 |
| F38（`documents.*`） | #721 |
| F43（`ndf_homes.*`・`work_repositories.*`・`themes.*`） | #813 |
| F43 の書く前の差分（`consultation_diffs.*`）と、差分を受け取るルート `/v1/machine/consultation_diffs/create` | #819 |
| F43 の GitHub への書き込みの依頼（`github_requests.*`）と、依頼と答えを受け渡すルート `/v1/machine/github_requests/update` | #1597 |
| F43 の別のセッションへ送った指示（`session_messages.*`）と、指示を送るルートと渡ったかを読むルート（`/v1/machine/session_messages/create`・`/v1/machine/session_messages/get`） | #1983 |
| F43 の控えとの差分から選んだ項目を設定の案にする（`setting_plans.import`） | #2165 |
| F43 の設定の控えとの差分（`settings_backups.get`） | #2120 |
| F43 の止めた設定の控えを選ぶ操作（`settings_backups.complete_import`・`settings_backups.overwrite`） | #2140 |
| F43 の設定の控えの中身を渡し、書いた結果を受ける 2 つのルート（`/v1/machine/settings_backups/get`・`/v1/machine/settings_backups/update`） | #2119 |
| F43 の既存のプロジェクトへ伝える（`consultations.hand`） | #821 |
| F43（`consultations.*`） | #818 |
| F18（`machines.*`）と手元のマシンのハートビートのルート（`/v1/machine/heartbeats/create`） | #7 |
| F18 の配布物と F27（`machine_downloads.list`・`local_sessions.*`・`local_messages.*`）と手元の会話を送るルート `/v1/machine/local_messages/create` | #399 |
| F28（`local_inputs.*`・`local_input_images.create`）と手元の入力を受け渡す 2 つのルート（`/v1/machine/local_inputs/list`・`/v1/machine/local_input_results/create`） | #400 |
| F30（`session_containers.*`）とセッションのコンテナの指示を受け渡す 2 つのルート（`/v1/machine/session_instructions/list`・`/v1/machine/session_reports/create`） | #617 |
| F33（`machine_registrations.*`）と、マシンが登録コードで登録する 2 つのルート（`/v1/machine/registrations/create`・`/v1/machine/registration_confirmations/create`） | #619 |
| F34（`ndf_auths.*`・`ndf_auth_logins.*`）と、NDF の認証のログインを受け渡す 2 つのルート（`/v1/machine/auth_logins/list`・`/v1/machine/auth_reports/create`） | #626 |
| F35 の使用するチーム（`machine_teams.*`） | #620 |
| F35 の同時実行の上限（`machine_concurrency.*`） | #628 |
| F18 の nd ランタイムの更新（`machine_runtime.*`・`machine_auto_update.*`）と、更新を受け渡すルート `/v1/machine/runtime_updates/create` | #700 |
| F18 の停止したときの再開用のコピーの切り替え（`machine_session_carry.*`） | #2251 |
| F18 の PC を休ませる・戻す指示（`machine_stops.*`・`machine_starts.*`） | #1923 |
| F18 の無くした・壊れた PC の切り離し（`machine_detaches.*`） | #2814 |
| F18 のつながっている PC の切り離しで、変更の一覧と登録の解除の頼みを受ける 2 つのルート（`/v1/machine/detach_changes/update`・`/v1/machine/registrations/delete`） | #2815 |
| F18 のストレージの通知（`machine_storage_alerts.*`） | #1763 |
| F31 のセッションのキュー（`session_queues.*`） | #625 |
| F31 の止まった実行（`session_runs.*`） | #865 |
| F31 の実行の無い止まった項目（`session_queue_items.*`） | #974 |
| F31 の順番待ちの並び順（`session_queue_order.*`） | #1580 |
| F31 の計画に無い自分の Issue / チケット（`session_own_issues.*`・`session_queue_issues.*`） | #2275 |
| F31 の受け入れテスト（`acceptance_tests.*`）と、一覧を受けるルート `/v1/machine/acceptance_tests/create` | #2520 |
| F49 のローカル検証環境（`local_envs.*`） | #2792 |
| F18 の「ステータス」パネルの中継（`machine_status.open`・`machine_status.close`） | #3553 |
| F18 の「ステータス」パネルの数値を 1 回分読む操作（`machine_status.read`） | #3839 |
| F30 の会話の量の上限の延長（`session_context_extensions.*`） | #2333 |
| F31 の実行の会話の履歴（`run_talk_messages.*`）と、会話ログを受けるルート `/v1/machine/run_talk_messages/create` | #1458 |
| F30 のセッションのエディター（`session_editors.*`） | #681 |
| F30 のターミナルパネル（`session_terminals.*`） | #2047 |
| F30 の手元の Chrome への接続（`browser_connections.*`）と、接続を頼むルートと切れた理由を読むルート（`/v1/machine/browser_connections/create`・`/v1/machine/browser_connections/get`） | #2261 |
| F47 の機能の使われ方を、SaaS オーナーの PC のセッションの中で読むルート（`/v1/machine/feature_usage/get`） | #2635 |
| F40 の開発コンテナの一覧（`dev_containers.list`） | #792 |
| F40 の開発コンテナの会話の表示（`dev_containers.update`） | #793 |
| F39 の ndf設定（`ndf_settings.*`・`ndf_setting_changes.*`・`ndf_setting_pulls.create`・`sub_patrols.*`）と、読み取りを受け、変更を受け渡す 3 つのルート（`/v1/machine/ndf_setting_reports/create`・`/v1/machine/ndf_settings/list`・`/v1/machine/ndf_setting_results/create`） | #752 |
| F44 のシークレット（`secrets.*`・`secret_values.*`・`session_secrets.*`・`session_clouds.*`・`given_secrets.*`・`secret_shares.*`）と、セッションへ渡すルート `/v1/machine/session_secrets/list` | #754 |
| F44 のアカウントグループ（`account_groups.*`） | #3253 |
| F44 の PC の認証情報の候補を探す（`secret_scans.*`）と転送の確定（`secret_transfers.*`）と、探す依頼を受け渡し候補を受ける 2 つのルート（`/v1/machine/secret_scans/list`・`/v1/machine/secret_scans/update`）と、確定を渡し値を受ける 2 つのルート（`/v1/machine/secret_transfers/list`・`/v1/machine/secret_transfers/deliver`）と、相談しながら送る転送の案を受けるルート（`/v1/machine/secret_transfer_plans/create`） | #1505 |
| F44 のシークレットの接続の確認（`secret_checks.*`）と、依頼を渡し結果を受ける 2 つのルート（`/v1/machine/secret_checks/list`・`/v1/machine/secret_checks/update`） | #2186 |
| F43 の設定の案（`setting_plans.*`）と、案を受けるルート `/v1/machine/setting_plans/create` | #1598 |
| F43 の確認なしで変えた設定の変更の記録と「元に戻す」（`setting_changes.*`） | #4119 |
| F43 の渡してよい印（`development_confirmations.*`） | #3763 |
| F44 のクラウドの連携（`cloud_federations.*`）と、1 時間の証明を渡すルート `/v1/machine/cloud_tokens/list` | #1019 |
| F44 のクラウドの自動設定（`cloud_setups.*`） | #4208 |
| クラウドの自動設定の指示を渡し知らせを受ける 2 つのルート（`/v1/machine/cloud_setups/list`・`/v1/machine/cloud_setup_reports/create`） | #4220 |
| F30 の [ミッションの証明](../../../../docs/nd-factory/mission-freedom.md#証明の発行) を発行するルート `/v1/machine/mission_tokens/create` | #2498 |
| F30 の [コネクタの証明](../../../../docs/nd-factory/connectors.md#コネクタの証明) を発行するルート `/v1/machine/connector_proofs/create` | #2537 |
| 前のセッションから続ける（`session_handoffs.*`）と、引継ぎ文書の写しを受け渡す 2 つのルート（`/v1/machine/session_handoffs/create`・`/v1/machine/session_handoffs/get`） | #1162 |
| F30 の別の PC で再開するときに、起こしてよいかを確かめるルート `/v1/machine/session_carries/claim` | #2256 |
| F30 の再開用のコピーを受け渡す 4 つのルート（`/v1/machine/session_carries/create`・`/v1/machine/session_carries/complete`・`/v1/machine/session_carries/get`・`/v1/machine/session_carries/settle`） | #2257 |
| F30 の受け取りキーの公開鍵を登録し、同じ持ち主のほかの所有PC の公開鍵を読む 2 つのルート（`/v1/machine/receiving_keys/create`・`/v1/machine/receiving_keys/list`） | #2248 |
| F7・F11・F12（`waiting_counts.get`・`approvals.*`）と、承認資料を送るルート `/v1/machine/approvals/create`、答えを受け渡す 2 つのルート（`/v1/machine/approval_answers/list`・`/v1/machine/approval_answer_results/create`）、オーガナイザーの返しを受けるルート `/v1/machine/approval_triages/create` | #8 |
| F14・F15（`notices.*`・`notification_targets.*`） | #286 |
| F16・F20（`delegations.*`・`audit_records.list`） | #11 |
| F46 のフィーチャートグル（`feature_flags.*`） | #1750 |
| F47 の SaaS 管理（`saas_flags.*`・`saas_owners.*`・`saas_audit_records.list`） | #1751 |
| F47 の開発者モード（`saas_developer_modes.*`） | #2209 |
| F47 の、SaaS 管理ページが利用者を指す読み出し（`saas_users.get`） | #1752 |
| F47 の、機能の使われ方の読み出し（`saas_feature_usage.get`） | #2580 |
| F19（`usage.get`・`usage_records.list`・`spend_caps.update`） | #29 |
| F24・F25（`organizers.*`・`organizer_messages.*`・`issue_requests.create`）とオーガナイザーの手元のマシン向けの HTTP のルート（`/v1/machine/organizer_wipes/create`） | #10（全体の開発計画のステージ 5 と課題 #10 の対象範囲。フロントは #28） |
| DB セットアップ関数が呼ぶ 3 つの処理（`db_prep.is_current`・`db_prep.read_target`・`db_prep.record`）の本番の実装（終わりの記録のインタフェース）・DB セットアップ関数を非同期で呼ぶ API の側と定期ジョブ・インタフェースを DB セットアップ関数のエントリポイントへつなぐこと | #6（関数そのもの・呼び出しの値と終了結果の形・インタフェースの型は #13） |
| F26〜F29（`machines.*` を利用者本人が自分のマシンに対して呼ぶ形・`local_sessions.list`・`local_messages.list`・`change_marks.get`・`local_inputs.*`）と、手元の会話向けの `/v1/machine/…` のルート（`local_messages/create`・`local_inputs/list`・`local_input_results/create`。ハートビートにも項目を足す） | #399（登録・読み出し・送信）・#400（答え）・#401（会話を送る・取り下げる） |

## 冪等キーを持つ操作

新しいものを作る操作（create・add）のほかに、冪等キーを必ず持つ操作と、その代表である。

| 操作 |
| --- |
| `approvals.answer` |
| `delegations.create` |
| `machines.create` |
| `logins.delete` |
| `users.delete` |

## 定期の通信の印を持つ操作

決まりと理由は `docs/nd-factory/detail/contracts.md` の「定期の通信の印」にある。

| 操作 | 送るもの |
| --- | --- |
| `local_browsers.report` | フロントの、手元の Chrome の状態の報告 |
| `machine_status.open` | フロントの、「ステータス」パネルの中継を開くこと |
| `machine_status.close` | フロントの、「ステータス」パネルの中継を切ること |
| `machine.heartbeats.create` | ハートビート |
| `machine.local_inputs.list` | 送る文の受け取り |
| `machine.local_input_results.create` | 送る文の結果 |
| `machine.local_messages.create` | 会話の本文 |
| `machine.ndf_setting_reports.create` | 設定の読み取りの報告 |
| `machine.ndf_settings.list` | NDF の設定の一覧 |
| `machine.settings_backups.get` | 設定の控えの受け取り |
| `machine.session_instructions.list` | 指示の受け取り |
| `machine.session_reports.create` | セッションの状態の報告 |
| `machine.runtime_updates.create` | 更新の報告 |
| `machine.approval_answers.list` | 承認の答えの受け取り |
| `machine.auth_reports.create` | 認証の状態の報告 |
| `machine.cloud_setup_reports.create` | クラウドの自動設定の段の知らせ |
| `machine.consultation_diffs.create` | 相談の差分 |
| `machine.receiving_keys.create` | 受け取りキーの登録 |
| `machine.browser_connections.get` | 接続の状態の読み取り |
| `machine.session_messages.get` | 送った文が渡ったかの読み取り |
| `machine.feature_usage.get` | 使われ方の読み取り |
