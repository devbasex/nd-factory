// src/operations/machine/ と data/runtime-features/ から scripts/build-machine-endpoint.ts が作る。手で直さない

import { ACCEPTANCE_TESTS_OPERATIONS } from "./machine/acceptance-tests.ts";
import { APPROVAL_TRIAGES_OPERATIONS } from "./machine/approval-triages.ts";
import { APPROVALS_OPERATIONS } from "./machine/approvals.ts";
import { AUTH_LOGINS_OPERATIONS } from "./machine/auth-logins.ts";
import { BROWSER_CONNECTIONS_OPERATIONS } from "./machine/browser-connections.ts";
import { CLOUD_SETUPS_OPERATIONS } from "./machine/cloud-setups.ts";
import { CLOUD_TOKENS_OPERATIONS } from "./machine/cloud-tokens.ts";
import { CONNECTOR_PROOFS_OPERATIONS } from "./machine/connector-proofs.ts";
import { CONSULTATION_DIFFS_OPERATIONS } from "./machine/consultation-diffs.ts";
import { CONVERSATIONS_OPERATIONS } from "./machine/conversations.ts";
import { FEATURE_USAGE_OPERATIONS } from "./machine/feature-usage.ts";
import { GITHUB_REQUESTS_OPERATIONS } from "./machine/github-requests.ts";
import { HEARTBEATS_OPERATIONS } from "./machine/heartbeats.ts";
import { LOCAL_INPUTS_OPERATIONS } from "./machine/local-inputs.ts";
import { MACHINE_DETACHES_OPERATIONS } from "./machine/machine-detaches.ts";
import { MISSION_TOKENS_OPERATIONS } from "./machine/mission-tokens.ts";
import { NDF_SETTINGS_OPERATIONS } from "./machine/ndf-settings.ts";
import { RECEIVING_KEYS_OPERATIONS } from "./machine/receiving-keys.ts";
import { REGISTRATIONS_OPERATIONS } from "./machine/registrations.ts";
import { RUN_TALKS_OPERATIONS } from "./machine/run-talks.ts";
import { RUNTIME_UPDATES_OPERATIONS } from "./machine/runtime-updates.ts";
import { SECRET_CHECKS_OPERATIONS } from "./machine/secret-checks.ts";
import { SECRET_SCANS_OPERATIONS } from "./machine/secret-scans.ts";
import { SECRET_TRANSFERS_OPERATIONS } from "./machine/secret-transfers.ts";
import { SESSION_CARRIES_OPERATIONS } from "./machine/session-carries.ts";
import { SESSION_HANDOFFS_OPERATIONS } from "./machine/session-handoffs.ts";
import { SESSION_INSTRUCTIONS_OPERATIONS } from "./machine/session-instructions.ts";
import { SESSION_MESSAGES_OPERATIONS } from "./machine/session-messages.ts";
import { SESSION_SECRETS_OPERATIONS } from "./machine/session-secrets.ts";
import { SETTING_PROPOSALS_OPERATIONS } from "./machine/setting-proposals.ts";
import { SETTINGS_BACKUPS_OPERATIONS } from "./machine/settings-backups.ts";

export * from "./machine/acceptance-tests.ts";
export * from "./machine/approval-triages.ts";
export * from "./machine/approvals.ts";
export * from "./machine/auth-logins.ts";
export * from "./machine/browser-connections.ts";
export * from "./machine/cloud-setups.ts";
export * from "./machine/cloud-tokens.ts";
export * from "./machine/collector.ts";
export * from "./machine/connector-proofs.ts";
export * from "./machine/consultation-diffs.ts";
export * from "./machine/context-extensions.ts";
export * from "./machine/conversations.ts";
export * from "./machine/default-branches.ts";
export * from "./machine/feature-usage.ts";
export * from "./machine/github-requests.ts";
export * from "./machine/heartbeats.ts";
export * from "./machine/local-envs.ts";
export * from "./machine/local-inputs.ts";
export * from "./machine/machine-detaches.ts";
export * from "./machine/mission-tokens.ts";
export * from "./machine/ndf-settings.ts";
export * from "./machine/protocol.ts";
export * from "./machine/receiving-keys.ts";
export * from "./machine/registrations.ts";
export * from "./machine/run-talks.ts";
export * from "./machine/runtime-updates.ts";
export * from "./machine/secret-checks.ts";
export * from "./machine/secret-scans.ts";
export * from "./machine/secret-transfers.ts";
export * from "./machine/session-carries.ts";
export * from "./machine/session-handoffs.ts";
export * from "./machine/session-instructions.ts";
export * from "./machine/session-messages.ts";
export * from "./machine/session-projects.ts";
export * from "./machine/session-queues.ts";
export * from "./machine/session-secrets.ts";
export * from "./machine/setting-proposals.ts";
export * from "./machine/settings-backups.ts";
export * from "./machine/shared.ts";
export * from "./machine/socket.ts";

export const MACHINE_ENDPOINT_OPERATIONS = [
  ...ACCEPTANCE_TESTS_OPERATIONS,
  ...APPROVAL_TRIAGES_OPERATIONS,
  ...APPROVALS_OPERATIONS,
  ...AUTH_LOGINS_OPERATIONS,
  ...BROWSER_CONNECTIONS_OPERATIONS,
  ...CLOUD_SETUPS_OPERATIONS,
  ...CLOUD_TOKENS_OPERATIONS,
  ...CONNECTOR_PROOFS_OPERATIONS,
  ...CONSULTATION_DIFFS_OPERATIONS,
  ...CONVERSATIONS_OPERATIONS,
  ...FEATURE_USAGE_OPERATIONS,
  ...GITHUB_REQUESTS_OPERATIONS,
  ...HEARTBEATS_OPERATIONS,
  ...LOCAL_INPUTS_OPERATIONS,
  ...MACHINE_DETACHES_OPERATIONS,
  ...MISSION_TOKENS_OPERATIONS,
  ...NDF_SETTINGS_OPERATIONS,
  ...RECEIVING_KEYS_OPERATIONS,
  ...REGISTRATIONS_OPERATIONS,
  ...RUN_TALKS_OPERATIONS,
  ...RUNTIME_UPDATES_OPERATIONS,
  ...SECRET_CHECKS_OPERATIONS,
  ...SECRET_SCANS_OPERATIONS,
  ...SECRET_TRANSFERS_OPERATIONS,
  ...SESSION_CARRIES_OPERATIONS,
  ...SESSION_HANDOFFS_OPERATIONS,
  ...SESSION_INSTRUCTIONS_OPERATIONS,
  ...SESSION_MESSAGES_OPERATIONS,
  ...SESSION_SECRETS_OPERATIONS,
  ...SETTING_PROPOSALS_OPERATIONS,
  ...SETTINGS_BACKUPS_OPERATIONS,
] as const;

/** nd ランタイムが知らせる、使える機能の名前 */
export const RUNTIME_FEATURES = [
  "account_secrets",
  "approval_evidence",
  "approval_refusals",
  "ask_revision",
  "authored_issues",
  "browser_finished",
  "carry_list",
  "cloud_setup",
  "cloud_tokens",
  "consultation",
  "consultation_diff",
  "consultation_materials",
  "context_extension",
  "continue_run",
  "current_settings",
  "default_branch_read",
  "direct_github",
  "direct_transfer",
  "editor",
  "editor_rename",
  "front_check",
  "handoff",
  "handoff_refusals",
  "handover",
  "held_secrets",
  "images",
  "local_environment",
  "local_environment_serve",
  "machine_detach",
  "machine_quit",
  "machine_status",
  "machine_status_read",
  "machine_stop",
  "message_cancel",
  "message_wake",
  "mission",
  "mission_development",
  "mission_token",
  "own_issues",
  "pause",
  "pc_diagnosis",
  "refusal_result",
  "release_manifest",
  "repository_prepare",
  "repository_settings",
  "runtime_container",
  "runtime_update",
  "secret_check",
  "secret_transfer",
  "session_dockerfile",
  "session_move",
  "session_settings",
  "settings_backup",
  "stopped_session_reading",
  "sub_patrols",
  "terminal",
] as const;

/** API が見る機能の名前。今の nd ランタイムが知らせない名前も入る */
export type RuntimeFeature =
  | (typeof RUNTIME_FEATURES)[number]
  | "github_check";
