// 画面の文書の「画面一覧」の表から scripts/build-route-operations.ts が作る。手で直さない

export const ROUTE_OPERATIONS = {
  R1: ["sessions.create"],
  R2: ["teams.list", "projects.list", "repositories.list", "machines.list", "machine_runtime.update", "local_sessions.list", "session_containers.list", "session_containers.create", "session_containers.stop", "session_containers.resume", "session_containers.delete", "session_queues.list", "ndf_auths.get", "approvals.list", "allowed_domains.list", "allowed_domains.create"],
  R6: ["approvals.get", "approvals.answer", "notices.mark_read"],
  R9: ["teams.get", "teams.update", "teams.create", "seats.list", "seats.update", "seats.delete", "invitations.list", "invitations.create", "invitations.delete", "invitations.accept", "projects.list", "project_transfers.list", "project_transfers.accept", "projects.get", "projects.update", "repositories.list", "repositories.add", "repositories.update", "repositories.remove", "github_installations.list", "project_transfers.create", "project_transfers.delete", "projects.archive", "github_installations.start", "github_installations.verify", "github_installations.link", "projects.create", "execution_settings.get", "execution_settings.update", "model_keys.list", "model_keys.create", "model_keys.delete", "usage.get", "usage_records.list", "spend_caps.update", "audit_records.list", "secrets.list", "secrets.create", "secrets.update", "secrets.delete"],
  R14: ["users.get", "users.update", "login_links.create", "logins.create", "logins.delete", "notification_targets.list", "notification_targets.create", "notification_targets.update", "notification_targets.test", "notification_targets.delete", "allowed_domains.list", "allowed_domains.create", "allowed_domains.delete", "delegations.list", "delegations.create", "delegations.revoke", "sessions.delete", "teams.create", "seats.leave", "github_installations.list", "work_repositories.create", "themes.list", "secrets.list", "secrets.create", "secrets.update", "secrets.delete"],
  R16: ["approvals.list", "approvals.get", "approvals.answer", "local_messages.list", "local_inputs.list", "local_inputs.create", "local_inputs.withdraw", "waiting_counts.get", "notices.list", "notices.mark_read"],
  R17: ["machines.list", "machine_runtime.update", "local_sessions.list", "local_messages.list", "local_inputs.list", "local_inputs.create", "local_inputs.withdraw", "local_inputs.interrupt", "session_containers.list", "session_containers.stop", "session_containers.resume", "session_containers.delete", "session_queues.list", "issue_candidates.list", "approvals.list", "approvals.get", "approvals.answer", "notices.mark_read"],
  R18: ["teams.create", "github_installations.list", "ndf_auths.get"],
  R19: ["machines.list", "machines.delete", "machine_teams.update", "machine_concurrency.update", "machine_runtime.update", "machine_auto_update.update", "machine_downloads.list", "local_sessions.list", "ndf_auths.get", "ndf_auths.delete", "ndf_auth_logins.create", "ndf_auth_logins.code", "ndf_auth_logins.cancel", "dev_containers.list", "dev_containers.update"],
  R20: ["machine_downloads.list", "machines.create", "machine_registrations.create", "machine_registrations.get", "machine_registrations.confirm_code"],
  R22: ["repositories.list", "documents.list", "documents.get", "documents.search"],
  R23: ["ndf_settings.list"],
  R24: ["themes.get"],
} as const;
