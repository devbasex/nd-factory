import { discriminatorOf } from "@nd-factory/contracts/after-pool";
import devContainersList from "@nd-factory/contracts/generated/dummy/dev_containers.list.json";
import devContainersUpdate from "@nd-factory/contracts/generated/dummy/dev_containers.update.json";
import {
  type AfterEntry,
  createDummyTransport,
  createOperationClient,
  type DummyDoc,
  type DummyPick,
  type DummyReplay,
  type DummyRole,
  type DummyScenario,
  dummyReplayOf,
  type Transport,
} from "@nd-factory/contracts/client";
import approvalsAnswer from "@nd-factory/contracts/generated/dummy/approvals.answer.json";
import approvalsGet from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import connectorAppsCreate from "@nd-factory/contracts/generated/dummy/connector_apps.create.json";
import connectorAppsDelete from "@nd-factory/contracts/generated/dummy/connector_apps.delete.json";
import connectorAppsList from "@nd-factory/contracts/generated/dummy/connector_apps.list.json";
import connectorAppsUpdate from "@nd-factory/contracts/generated/dummy/connector_apps.update.json";
import connectorAuthRequestsDecline from "@nd-factory/contracts/generated/dummy/connector_auth_requests.decline.json";
import connectorAuthRequestsGet from "@nd-factory/contracts/generated/dummy/connector_auth_requests.get.json";
import connectorAuthRequestsList from "@nd-factory/contracts/generated/dummy/connector_auth_requests.list.json";
import connectorCompaniesGet from "@nd-factory/contracts/generated/dummy/connector_companies.get.json";
import connectorCompaniesUpdate from "@nd-factory/contracts/generated/dummy/connector_companies.update.json";
import connectorLimitsList from "@nd-factory/contracts/generated/dummy/connector_limits.list.json";
import connectorLimitsUpdate from "@nd-factory/contracts/generated/dummy/connector_limits.update.json";
import connectorConfirmationsAnswer from "@nd-factory/contracts/generated/dummy/connector_confirmations.answer.json";
import connectorConfirmationsGet from "@nd-factory/contracts/generated/dummy/connector_confirmations.get.json";
import connectorConfirmationsList from "@nd-factory/contracts/generated/dummy/connector_confirmations.list.json";
import connectionsComplete from "@nd-factory/contracts/generated/dummy/connections.complete.json";
import connectionsCreate from "@nd-factory/contracts/generated/dummy/connections.create.json";
import connectionsDelete from "@nd-factory/contracts/generated/dummy/connections.delete.json";
import connectionsList from "@nd-factory/contracts/generated/dummy/connections.list.json";
import connectionsLogin from "@nd-factory/contracts/generated/dummy/connections.login.json";
import connectionsUpdate from "@nd-factory/contracts/generated/dummy/connections.update.json";
import approvalsList from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import auditRecordsList from "@nd-factory/contracts/generated/dummy/audit_records.list.json";
import delegationsCreate from "@nd-factory/contracts/generated/dummy/delegations.create.json";
import featureFlagsGet from "@nd-factory/contracts/generated/dummy/feature_flags.get.json";
import delegationsList from "@nd-factory/contracts/generated/dummy/delegations.list.json";
import delegationsRevoke from "@nd-factory/contracts/generated/dummy/delegations.revoke.json";
import githubInstallationsLink from "@nd-factory/contracts/generated/dummy/github_installations.link.json";
import githubInstallationsList from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import githubInstallationsStart from "@nd-factory/contracts/generated/dummy/github_installations.start.json";
import githubInstallationsVerify from "@nd-factory/contracts/generated/dummy/github_installations.verify.json";
import invitationsAccept from "@nd-factory/contracts/generated/dummy/invitations.accept.json";
import invitationsCreate from "@nd-factory/contracts/generated/dummy/invitations.create.json";
import invitationsDelete from "@nd-factory/contracts/generated/dummy/invitations.delete.json";
import invitationsList from "@nd-factory/contracts/generated/dummy/invitations.list.json";
import documentsImage from "@nd-factory/contracts/generated/dummy/documents.image.json";
import documentsGet from "@nd-factory/contracts/generated/dummy/documents.get.json";
import documentsHistory from "@nd-factory/contracts/generated/dummy/documents.history.json";
import documentsList from "@nd-factory/contracts/generated/dummy/documents.list.json";
import themesGet from "@nd-factory/contracts/generated/dummy/themes.get.json";
import ndfHomesList from "@nd-factory/contracts/generated/dummy/ndf_homes.list.json";
import settingsBackupsCompleteImport from "@nd-factory/contracts/generated/dummy/settings_backups.complete_import.json";
import settingsBackupsGet from "@nd-factory/contracts/generated/dummy/settings_backups.get.json";
import settingsBackupsOverwrite from "@nd-factory/contracts/generated/dummy/settings_backups.overwrite.json";
import themesList from "@nd-factory/contracts/generated/dummy/themes.list.json";
import workRepositoriesCreate from "@nd-factory/contracts/generated/dummy/work_repositories.create.json";
import workRepositoriesUpdate from "@nd-factory/contracts/generated/dummy/work_repositories.update.json";
import workRepositoriesDelete from "@nd-factory/contracts/generated/dummy/work_repositories.delete.json";
import documentsSearch from "@nd-factory/contracts/generated/dummy/documents.search.json";
import issueCandidatesList from "@nd-factory/contracts/generated/dummy/issue_candidates.list.json";
import loginsDelete from "@nd-factory/contracts/generated/dummy/logins.delete.json";
import localMessagesList from "@nd-factory/contracts/generated/dummy/local_messages.list.json";
import localSessionsList from "@nd-factory/contracts/generated/dummy/local_sessions.list.json";
import machineDownloadsList from "@nd-factory/contracts/generated/dummy/machine_downloads.list.json";
import machineRegistrationsConfirmCode from "@nd-factory/contracts/generated/dummy/machine_registrations.confirm_code.json";
import machineRegistrationsCreate from "@nd-factory/contracts/generated/dummy/machine_registrations.create.json";
import machineRegistrationsGet from "@nd-factory/contracts/generated/dummy/machine_registrations.get.json";
import mfaChallengesCreate from "@nd-factory/contracts/generated/dummy/mfa_challenges.create.json";
import mfaConfirmationsCreate from "@nd-factory/contracts/generated/dummy/mfa_confirmations.create.json";
import mfaMethodsCreate from "@nd-factory/contracts/generated/dummy/mfa_methods.create.json";
import mfaMethodsDelete from "@nd-factory/contracts/generated/dummy/mfa_methods.delete.json";
import mfaMethodsList from "@nd-factory/contracts/generated/dummy/mfa_methods.list.json";
import mfaMethodsUpdate from "@nd-factory/contracts/generated/dummy/mfa_methods.update.json";
import mfaPhoneAnswersCreate from "@nd-factory/contracts/generated/dummy/mfa_phone_answers.create.json";
import mfaPhoneRequestsCreate from "@nd-factory/contracts/generated/dummy/mfa_phone_requests.create.json";
import mfaPhoneRequestsDelete from "@nd-factory/contracts/generated/dummy/mfa_phone_requests.delete.json";
import mfaPhoneRequestsList from "@nd-factory/contracts/generated/dummy/mfa_phone_requests.list.json";
import mfaRecoveriesCreate from "@nd-factory/contracts/generated/dummy/mfa_recoveries.create.json";
import mfaRecoveryCodesCreate from "@nd-factory/contracts/generated/dummy/mfa_recovery_codes.create.json";
import ndfAuthLoginsCancel from "@nd-factory/contracts/generated/dummy/ndf_auth_logins.cancel.json";
import ndfAuthLoginsCode from "@nd-factory/contracts/generated/dummy/ndf_auth_logins.code.json";
import ndfAuthLoginsCreate from "@nd-factory/contracts/generated/dummy/ndf_auth_logins.create.json";
import ndfAuthsDelete from "@nd-factory/contracts/generated/dummy/ndf_auths.delete.json";
import ndfAuthsGet from "@nd-factory/contracts/generated/dummy/ndf_auths.get.json";
import ndfAuthsUpdate from "@nd-factory/contracts/generated/dummy/ndf_auths.update.json";
import ndfSettingChangesCreate from "@nd-factory/contracts/generated/dummy/ndf_setting_changes.create.json";
import ndfSettingChangesGet from "@nd-factory/contracts/generated/dummy/ndf_setting_changes.get.json";
import ndfSettingChangesWithdraw from "@nd-factory/contracts/generated/dummy/ndf_setting_changes.withdraw.json";
import ndfSettingPullsCreate from "@nd-factory/contracts/generated/dummy/ndf_setting_pulls.create.json";
import subPatrolsGet from "@nd-factory/contracts/generated/dummy/sub_patrols.get.json";
import subPatrolsUpdate from "@nd-factory/contracts/generated/dummy/sub_patrols.update.json";
import secretScansCreate from "@nd-factory/contracts/generated/dummy/secret_scans.create.json";
import secretScansList from "@nd-factory/contracts/generated/dummy/secret_scans.list.json";
import secretChecksCreate from "@nd-factory/contracts/generated/dummy/secret_checks.create.json";
import secretChecksList from "@nd-factory/contracts/generated/dummy/secret_checks.list.json";
import secretTransfersCreate from "@nd-factory/contracts/generated/dummy/secret_transfers.create.json";
import secretTransfersList from "@nd-factory/contracts/generated/dummy/secret_transfers.list.json";
import settingChangesList from "@nd-factory/contracts/generated/dummy/setting_changes.list.json";
import settingChangesRevert from "@nd-factory/contracts/generated/dummy/setting_changes.revert.json";
import settingPlansImport from "@nd-factory/contracts/generated/dummy/setting_plans.import.json";
import settingPlansApply from "@nd-factory/contracts/generated/dummy/setting_plans.apply.json";
import settingPlansList from "@nd-factory/contracts/generated/dummy/setting_plans.list.json";
import ndfSettingsList from "@nd-factory/contracts/generated/dummy/ndf_settings.list.json";
import machinesCreate from "@nd-factory/contracts/generated/dummy/machines.create.json";
import machineDetachesCreate from "@nd-factory/contracts/generated/dummy/machine_detaches.create.json";
import machinesDelete from "@nd-factory/contracts/generated/dummy/machines.delete.json";
import machineAutoUpdateUpdate from "@nd-factory/contracts/generated/dummy/machine_auto_update.update.json";
import machineSessionCarryUpdate from "@nd-factory/contracts/generated/dummy/machine_session_carry.update.json";
import machineStartsCreate from "@nd-factory/contracts/generated/dummy/machine_starts.create.json";
import machineStopsCreate from "@nd-factory/contracts/generated/dummy/machine_stops.create.json";
import machineStorageAlertsAcknowledge from "@nd-factory/contracts/generated/dummy/machine_storage_alerts.acknowledge.json";
import machineRuntimeUpdate from "@nd-factory/contracts/generated/dummy/machine_runtime.update.json";
import machineConcurrencyUpdate from "@nd-factory/contracts/generated/dummy/machine_concurrency.update.json";
import machineTeamsUpdate from "@nd-factory/contracts/generated/dummy/machine_teams.update.json";
import machinesList from "@nd-factory/contracts/generated/dummy/machines.list.json";
import noticesList from "@nd-factory/contracts/generated/dummy/notices.list.json";
import allowedDomainsCreate from "@nd-factory/contracts/generated/dummy/allowed_domains.create.json";
import allowedDomainsDelete from "@nd-factory/contracts/generated/dummy/allowed_domains.delete.json";
import allowedDomainsList from "@nd-factory/contracts/generated/dummy/allowed_domains.list.json";
import localBrowsersCreate from "@nd-factory/contracts/generated/dummy/local_browsers.create.json";
import localBrowsersDelete from "@nd-factory/contracts/generated/dummy/local_browsers.delete.json";
import localBrowsersList from "@nd-factory/contracts/generated/dummy/local_browsers.list.json";
import localBrowsersReport from "@nd-factory/contracts/generated/dummy/local_browsers.report.json";
import localBrowsersUpdate from "@nd-factory/contracts/generated/dummy/local_browsers.update.json";
import noticesMarkRead from "@nd-factory/contracts/generated/dummy/notices.mark_read.json";
import notificationTargetsCreate from "@nd-factory/contracts/generated/dummy/notification_targets.create.json";
import notificationTargetsDelete from "@nd-factory/contracts/generated/dummy/notification_targets.delete.json";
import notificationTargetsList from "@nd-factory/contracts/generated/dummy/notification_targets.list.json";
import notificationTargetsTest from "@nd-factory/contracts/generated/dummy/notification_targets.test.json";
import notificationTargetsUpdate from "@nd-factory/contracts/generated/dummy/notification_targets.update.json";
import organizerMessagesCreate from "@nd-factory/contracts/generated/dummy/organizer_messages.create.json";
import organizerMessagesList from "@nd-factory/contracts/generated/dummy/organizer_messages.list.json";
import organizerMessagesWithdraw from "@nd-factory/contracts/generated/dummy/organizer_messages.withdraw.json";
import organizersClose from "@nd-factory/contracts/generated/dummy/organizers.close.json";
import organizersCreate from "@nd-factory/contracts/generated/dummy/organizers.create.json";
import organizersGet from "@nd-factory/contracts/generated/dummy/organizers.get.json";
import organizersList from "@nd-factory/contracts/generated/dummy/organizers.list.json";
import organizersResume from "@nd-factory/contracts/generated/dummy/organizers.resume.json";
import projectTransfersAccept from "@nd-factory/contracts/generated/dummy/project_transfers.accept.json";
import projectTransfersCreate from "@nd-factory/contracts/generated/dummy/project_transfers.create.json";
import projectTransfersDelete from "@nd-factory/contracts/generated/dummy/project_transfers.delete.json";
import projectTransfersList from "@nd-factory/contracts/generated/dummy/project_transfers.list.json";
import projectsClose from "@nd-factory/contracts/generated/dummy/projects.archive.json";
import projectsCreate from "@nd-factory/contracts/generated/dummy/projects.create.json";
import projectsGet from "@nd-factory/contracts/generated/dummy/projects.get.json";
import projectsList from "@nd-factory/contracts/generated/dummy/projects.list.json";
import projectsUpdate from "@nd-factory/contracts/generated/dummy/projects.update.json";
import cloudFederationsUpdate from "@nd-factory/contracts/generated/dummy/cloud_federations.update.json";
import cloudSetupsCancel from "@nd-factory/contracts/generated/dummy/cloud_setups.cancel.json";
import cloudSetupsCode from "@nd-factory/contracts/generated/dummy/cloud_setups.code.json";
import cloudSetupsConfirm from "@nd-factory/contracts/generated/dummy/cloud_setups.confirm.json";
import cloudSetupsCreate from "@nd-factory/contracts/generated/dummy/cloud_setups.create.json";
import cloudSetupsGet from "@nd-factory/contracts/generated/dummy/cloud_setups.get.json";
import cloudSetupsTarget from "@nd-factory/contracts/generated/dummy/cloud_setups.target.json";
import sharedDocumentPlacesUpdate from "@nd-factory/contracts/generated/dummy/shared_document_places.update.json";
import repositoriesAdd from "@nd-factory/contracts/generated/dummy/repositories.add.json";
import repositoriesGet from "@nd-factory/contracts/generated/dummy/repositories.get.json";
import repositoriesList from "@nd-factory/contracts/generated/dummy/repositories.list.json";
import repositoriesRemove from "@nd-factory/contracts/generated/dummy/repositories.remove.json";
import repositoriesUpdate from "@nd-factory/contracts/generated/dummy/repositories.update.json";
import pluginCatalogGet from "@nd-factory/contracts/generated/dummy/plugin_catalog.get.json";
import pluginCatalogList from "@nd-factory/contracts/generated/dummy/plugin_catalog.list.json";
import pluginsCreate from "@nd-factory/contracts/generated/dummy/plugins.create.json";
import pluginsDelete from "@nd-factory/contracts/generated/dummy/plugins.delete.json";
import pluginsList from "@nd-factory/contracts/generated/dummy/plugins.list.json";
import pluginsUpdate from "@nd-factory/contracts/generated/dummy/plugins.update.json";
import secretsCreate from "@nd-factory/contracts/generated/dummy/secrets.create.json";
import secretsDelete from "@nd-factory/contracts/generated/dummy/secrets.delete.json";
import secretValuesGet from "@nd-factory/contracts/generated/dummy/secret_values.get.json";
import secretSharesCreate from "@nd-factory/contracts/generated/dummy/secret_shares.create.json";
import secretSharesDelete from "@nd-factory/contracts/generated/dummy/secret_shares.delete.json";
import secretsList from "@nd-factory/contracts/generated/dummy/secrets.list.json";
import secretsUpdate from "@nd-factory/contracts/generated/dummy/secrets.update.json";
import sessionCloudsList from "@nd-factory/contracts/generated/dummy/session_clouds.list.json";
import sessionHandoffsList from "@nd-factory/contracts/generated/dummy/session_handoffs.list.json";
import sessionSecretsList from "@nd-factory/contracts/generated/dummy/session_secrets.list.json";
import givenSecretsList from "@nd-factory/contracts/generated/dummy/given_secrets.list.json";
import sessionContainersCreate from "@nd-factory/contracts/generated/dummy/session_containers.create.json";
import sessionContextExtensionsAnswer from "@nd-factory/contracts/generated/dummy/session_context_extensions.answer.json";
import sessionContainersList from "@nd-factory/contracts/generated/dummy/session_containers.list.json";
import sessionContainersResume from "@nd-factory/contracts/generated/dummy/session_containers.resume.json";
import sessionContainersRestart from "@nd-factory/contracts/generated/dummy/session_containers.restart.json";
import sessionContainersStop from "@nd-factory/contracts/generated/dummy/session_containers.stop.json";
import sessionContainersPause from "@nd-factory/contracts/generated/dummy/session_containers.pause.json";
import sessionContainersUnpause from "@nd-factory/contracts/generated/dummy/session_containers.unpause.json";
import sessionContainersRename from "@nd-factory/contracts/generated/dummy/session_containers.rename.json";
import sessionContainersDelete from "@nd-factory/contracts/generated/dummy/session_containers.delete.json";
import sessionRunsContinue from "@nd-factory/contracts/generated/dummy/session_runs.continue.json";
import sessionRunsDismiss from "@nd-factory/contracts/generated/dummy/session_runs.dismiss.json";
import sessionQueueItemsDismiss from "@nd-factory/contracts/generated/dummy/session_queue_items.dismiss.json";
import consultationsCreate from "@nd-factory/contracts/generated/dummy/consultations.create.json";
import consultationsPush from "@nd-factory/contracts/generated/dummy/consultations.push.json";
import consultationsHand from "@nd-factory/contracts/generated/dummy/consultations.hand.json";
import githubRequestsAnswer from "@nd-factory/contracts/generated/dummy/github_requests.answer.json";
import githubRequestsDismiss from "@nd-factory/contracts/generated/dummy/github_requests.dismiss.json";
import githubRequestsList from "@nd-factory/contracts/generated/dummy/github_requests.list.json";
import sessionMessagesDismiss from "@nd-factory/contracts/generated/dummy/session_messages.dismiss.json";
import sessionMessagesList from "@nd-factory/contracts/generated/dummy/session_messages.list.json";
import consultationDiffsList from "@nd-factory/contracts/generated/dummy/consultation_diffs.list.json";
import browserConnectionsList from "@nd-factory/contracts/generated/dummy/browser_connections.list.json";
import browserConnectionsGetSession from "@nd-factory/contracts/generated/dummy/browser_connections.get_session.json";
import browserConnectionsOpen from "@nd-factory/contracts/generated/dummy/browser_connections.open.json";
import browserConnectionsChoose from "@nd-factory/contracts/generated/dummy/browser_connections.choose.json";
import browserConnectionsExtend from "@nd-factory/contracts/generated/dummy/browser_connections.extend.json";
import browserConnectionsClose from "@nd-factory/contracts/generated/dummy/browser_connections.close.json";
import sessionEditorsOpen from "@nd-factory/contracts/generated/dummy/session_editors.open.json";
import sessionEditorsClose from "@nd-factory/contracts/generated/dummy/session_editors.close.json";
import sessionEditorsExtend from "@nd-factory/contracts/generated/dummy/session_editors.extend.json";
import sessionTerminalsOpen from "@nd-factory/contracts/generated/dummy/session_terminals.open.json";
import sessionTerminalsClose from "@nd-factory/contracts/generated/dummy/session_terminals.close.json";
import localEnvsList from "@nd-factory/contracts/generated/dummy/local_envs.list.json";
import localEnvsOpen from "@nd-factory/contracts/generated/dummy/local_envs.open.json";
import localEnvsStart from "@nd-factory/contracts/generated/dummy/local_envs.start.json";
import localEnvsServe from "@nd-factory/contracts/generated/dummy/local_envs.serve.json";
import localEnvsStop from "@nd-factory/contracts/generated/dummy/local_envs.stop.json";
import localEnvsRemove from "@nd-factory/contracts/generated/dummy/local_envs.remove.json";
import machineStatusOpen from "@nd-factory/contracts/generated/dummy/machine_status.open.json";
import machineStatusClose from "@nd-factory/contracts/generated/dummy/machine_status.close.json";
import machineStatusRead from "@nd-factory/contracts/generated/dummy/machine_status.read.json";
import sessionQueuesList from "@nd-factory/contracts/generated/dummy/session_queues.list.json";
import acceptanceTestsList from "@nd-factory/contracts/generated/dummy/acceptance_tests.list.json";
import acceptanceTestsStart from "@nd-factory/contracts/generated/dummy/acceptance_tests.start.json";
import sessionOwnIssuesGet from "@nd-factory/contracts/generated/dummy/session_own_issues.get.json";
import sessionQueueIssuesAdd from "@nd-factory/contracts/generated/dummy/session_queue_issues.add.json";
import runTalkMessagesList from "@nd-factory/contracts/generated/dummy/run_talk_messages.list.json";
import seatsDelete from "@nd-factory/contracts/generated/dummy/seats.delete.json";
import seatsLeave from "@nd-factory/contracts/generated/dummy/seats.leave.json";
import teamsDelete from "@nd-factory/contracts/generated/dummy/teams.delete.json";
import usersDelete from "@nd-factory/contracts/generated/dummy/users.delete.json";
import seatsList from "@nd-factory/contracts/generated/dummy/seats.list.json";
import seatsUpdate from "@nd-factory/contracts/generated/dummy/seats.update.json";
import spendCapsUpdate from "@nd-factory/contracts/generated/dummy/spend_caps.update.json";
import teamsCreate from "@nd-factory/contracts/generated/dummy/teams.create.json";
import teamsGet from "@nd-factory/contracts/generated/dummy/teams.get.json";
import teamsList from "@nd-factory/contracts/generated/dummy/teams.list.json";
import teamsUpdate from "@nd-factory/contracts/generated/dummy/teams.update.json";
import usageGet from "@nd-factory/contracts/generated/dummy/usage.get.json";
import usageRecordsList from "@nd-factory/contracts/generated/dummy/usage_records.list.json";
import usersGet from "@nd-factory/contracts/generated/dummy/users.get.json";
import saasAuditRecordsList from "@nd-factory/contracts/generated/dummy/saas_audit_records.list.json";
import saasFeatureUsageGet from "@nd-factory/contracts/generated/dummy/saas_feature_usage.get.json";
import saasFlagsList from "@nd-factory/contracts/generated/dummy/saas_flags.list.json";
import saasDeveloperModesList from "@nd-factory/contracts/generated/dummy/saas_developer_modes.list.json";
import saasDeveloperModesUpdate from "@nd-factory/contracts/generated/dummy/saas_developer_modes.update.json";
import saasFlagsUpdate from "@nd-factory/contracts/generated/dummy/saas_flags.update.json";
import saasOwnersAdd from "@nd-factory/contracts/generated/dummy/saas_owners.add.json";
import saasOwnersList from "@nd-factory/contracts/generated/dummy/saas_owners.list.json";
import saasOwnersRemove from "@nd-factory/contracts/generated/dummy/saas_owners.remove.json";
import saasUsersGet from "@nd-factory/contracts/generated/dummy/saas_users.get.json";
import waitingCounts from "@nd-factory/contracts/generated/dummy/waiting_counts.get.json";
import {
  AFTER_ROWS,
  afterKindOf,
  afterPathOf,
  afterSampleKey,
  afterTargetIdOf,
  createdIdsOf,
  listRowIdFieldOf,
  type OperationDef,
  rowIdOf,
} from "@nd-factory/contracts/operation";
import { OPERATIONS, SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import { requestProblem } from "@nd-factory/contracts/reasons";
import type { Clock } from "@nd-factory/core/clock";
import { fromBase64, toBase64 } from "@nd-factory/core/editor-relay";
import type { AppDeps } from "../app/App.tsx";
import type { AuthClient, BootDeps } from "../app/boot.ts";
import type { ApiSender } from "../offline/api-transport.ts";
import { type Connectivity, createConnectivity } from "../offline/connectivity.ts";
import { type Sealed, seal, unseal } from "../offline/crypto.ts";
import type { LinkFlow, LinkLogin, UnlinkCurrent } from "../screens/me.tsx";
import { DUMMY_SESSION, type DummyKeys, openDummyDevice, prepareDummyKeys } from "./device.ts";

// ダミーの mode だけが読むモジュール。クエリパラメータ scenario・connection・role・failure を読むのはここだけで、値は作り物だけを使う

/** 本番の成果物に混じっていないことを、ビルドの検査がこの文字列で確かめる @internal */
export const DUMMY_MARK = "nd-factory:dummy-client";

const SLOW_MS = 2000;

/** ダミーの時計の基準の時刻 @internal */
const DUMMY_EPOCH = "2026-01-02T03:04:05.000Z";

// sessionStorage の鍵。書いた後の記録・再送の記録・冪等キーごとの送信回数は、1 つの値にまとめて暗号化して AFTER_KEY に置く
const AFTER_KEY = "nd.dummy.after";
const PARAMS_KEY = "nd.dummy.params";
const CLOCK_OFFSET_KEY = "nd.dummy.clockOffsetMs";

// 形の決まった操作の、生成したサンプル。ここに無い操作は送り手が 503 を返す
const DOCS: Readonly<Record<string, DummyDoc | null>> = {
  "teams.list": teamsList as DummyDoc,
  "teams.get": teamsGet as DummyDoc,
  "teams.create": teamsCreate as DummyDoc,
  "teams.update": teamsUpdate as DummyDoc,
  "seats.list": seatsList as DummyDoc,
  "seats.update": seatsUpdate as DummyDoc,
  "seats.delete": seatsDelete as DummyDoc,
  "seats.leave": seatsLeave as DummyDoc,
  "teams.delete": teamsDelete as DummyDoc,
  "users.delete": usersDelete as DummyDoc,
  "invitations.list": invitationsList as DummyDoc,
  "invitations.create": invitationsCreate as DummyDoc,
  "invitations.accept": invitationsAccept as DummyDoc,
  "invitations.delete": invitationsDelete as DummyDoc,
  "project_transfers.list": projectTransfersList as DummyDoc,
  "project_transfers.accept": projectTransfersAccept as DummyDoc,
  "projects.list": projectsList as DummyDoc,
  "projects.get": projectsGet as DummyDoc,
  "projects.create": projectsCreate as DummyDoc,
  "projects.update": projectsUpdate as DummyDoc,
  "cloud_federations.update": cloudFederationsUpdate as DummyDoc,
  "cloud_setups.get": cloudSetupsGet as DummyDoc,
  "cloud_setups.create": cloudSetupsCreate as DummyDoc,
  "cloud_setups.code": cloudSetupsCode as DummyDoc,
  "cloud_setups.target": cloudSetupsTarget as DummyDoc,
  "cloud_setups.confirm": cloudSetupsConfirm as DummyDoc,
  "cloud_setups.cancel": cloudSetupsCancel as DummyDoc,
  "shared_document_places.update": sharedDocumentPlacesUpdate as DummyDoc,
  "projects.archive": projectsClose as DummyDoc,
  "github_installations.list": githubInstallationsList as DummyDoc,
  "github_installations.start": githubInstallationsStart as DummyDoc,
  "github_installations.verify": githubInstallationsVerify as DummyDoc,
  "github_installations.link": githubInstallationsLink as DummyDoc,
  "repositories.get": repositoriesGet as DummyDoc,
  "repositories.list": repositoriesList as DummyDoc,
  "repositories.add": repositoriesAdd as DummyDoc,
  "repositories.update": repositoriesUpdate as DummyDoc,
  "repositories.remove": repositoriesRemove as DummyDoc,
  "project_transfers.create": projectTransfersCreate as DummyDoc,
  "project_transfers.delete": projectTransfersDelete as DummyDoc,
  "waiting_counts.get": waitingCounts as DummyDoc,
  "organizers.list": organizersList as DummyDoc,
  "organizers.get": organizersGet as DummyDoc,
  "organizers.create": organizersCreate as DummyDoc,
  "organizers.close": organizersClose as DummyDoc,
  "organizers.resume": organizersResume as DummyDoc,
  "organizer_messages.list": organizerMessagesList as DummyDoc,
  "organizer_messages.create": organizerMessagesCreate as DummyDoc,
  "organizer_messages.withdraw": organizerMessagesWithdraw as DummyDoc,
  "approvals.list": approvalsList as DummyDoc,
  "approvals.get": approvalsGet as DummyDoc,
  "approvals.answer": approvalsAnswer as DummyDoc,
  "usage_records.list": usageRecordsList as DummyDoc,
  "issue_candidates.list": issueCandidatesList as DummyDoc,
  "documents.list": documentsList as DummyDoc,
  "documents.get": documentsGet as DummyDoc,
  "documents.image": documentsImage as DummyDoc,
  "documents.search": documentsSearch as DummyDoc,
  "documents.history": documentsHistory as DummyDoc,
  "ndf_homes.list": ndfHomesList as DummyDoc,
  "work_repositories.create": workRepositoriesCreate as DummyDoc,
  "work_repositories.update": workRepositoriesUpdate as DummyDoc,
  "work_repositories.delete": workRepositoriesDelete as DummyDoc,
  "themes.list": themesList as DummyDoc,
  "themes.get": themesGet as DummyDoc,
  "settings_backups.get": settingsBackupsGet as DummyDoc,
  "settings_backups.complete_import": settingsBackupsCompleteImport as DummyDoc,
  "settings_backups.overwrite": settingsBackupsOverwrite as DummyDoc,
  "users.get": usersGet as DummyDoc,
  "saas_users.get": saasUsersGet as DummyDoc,
  "saas_flags.list": saasFlagsList as DummyDoc,
  "saas_flags.update": saasFlagsUpdate as DummyDoc,
  "saas_owners.list": saasOwnersList as DummyDoc,
  "saas_owners.add": saasOwnersAdd as DummyDoc,
  "saas_owners.remove": saasOwnersRemove as DummyDoc,
  "saas_developer_modes.list": saasDeveloperModesList as DummyDoc,
  "saas_developer_modes.update": saasDeveloperModesUpdate as DummyDoc,
  "saas_audit_records.list": saasAuditRecordsList as DummyDoc,
  "saas_feature_usage.get": saasFeatureUsageGet as DummyDoc,
  "logins.delete": loginsDelete as DummyDoc,
  "allowed_domains.list": allowedDomainsList as DummyDoc,
  "allowed_domains.create": allowedDomainsCreate as DummyDoc,
  "allowed_domains.delete": allowedDomainsDelete as DummyDoc,
  "local_browsers.create": localBrowsersCreate as DummyDoc,
  "local_browsers.delete": localBrowsersDelete as DummyDoc,
  "local_browsers.list": localBrowsersList as DummyDoc,
  "local_browsers.report": localBrowsersReport as DummyDoc,
  "local_browsers.update": localBrowsersUpdate as DummyDoc,
  "plugin_catalog.get": pluginCatalogGet as DummyDoc,
  "plugin_catalog.list": pluginCatalogList as DummyDoc,
  "connections.complete": connectionsComplete as DummyDoc,
  "connections.login": connectionsLogin as DummyDoc,
  "connections.create": connectionsCreate as DummyDoc,
  "connections.delete": connectionsDelete as DummyDoc,
  "connections.list": connectionsList as DummyDoc,
  "connections.update": connectionsUpdate as DummyDoc,
  "connector_apps.create": connectorAppsCreate as DummyDoc,
  "connector_apps.delete": connectorAppsDelete as DummyDoc,
  "connector_apps.list": connectorAppsList as DummyDoc,
  "connector_apps.update": connectorAppsUpdate as DummyDoc,
  "connector_companies.get": connectorCompaniesGet as DummyDoc,
  "connector_companies.update": connectorCompaniesUpdate as DummyDoc,
  "connector_limits.list": connectorLimitsList as DummyDoc,
  "connector_limits.update": connectorLimitsUpdate as DummyDoc,
  "mfa_challenges.create": mfaChallengesCreate as DummyDoc,
  "mfa_confirmations.create": mfaConfirmationsCreate as DummyDoc,
  "mfa_methods.create": mfaMethodsCreate as DummyDoc,
  "mfa_methods.delete": mfaMethodsDelete as DummyDoc,
  "mfa_methods.list": mfaMethodsList as DummyDoc,
  "mfa_methods.update": mfaMethodsUpdate as DummyDoc,
  "mfa_phone_answers.create": mfaPhoneAnswersCreate as DummyDoc,
  "mfa_phone_requests.create": mfaPhoneRequestsCreate as DummyDoc,
  "mfa_phone_requests.delete": mfaPhoneRequestsDelete as DummyDoc,
  "mfa_phone_requests.list": mfaPhoneRequestsList as DummyDoc,
  "mfa_recoveries.create": mfaRecoveriesCreate as DummyDoc,
  "mfa_recovery_codes.create": mfaRecoveryCodesCreate as DummyDoc,
  "connector_auth_requests.decline": connectorAuthRequestsDecline as DummyDoc,
  "connector_auth_requests.get": connectorAuthRequestsGet as DummyDoc,
  "connector_auth_requests.list": connectorAuthRequestsList as DummyDoc,
  "connector_confirmations.answer": connectorConfirmationsAnswer as DummyDoc,
  "connector_confirmations.get": connectorConfirmationsGet as DummyDoc,
  "connector_confirmations.list": connectorConfirmationsList as DummyDoc,
  "plugins.create": pluginsCreate as DummyDoc,
  "plugins.delete": pluginsDelete as DummyDoc,
  "plugins.list": pluginsList as DummyDoc,
  "plugins.update": pluginsUpdate as DummyDoc,
  "secrets.list": secretsList as DummyDoc,
  "secrets.create": secretsCreate as DummyDoc,
  "secrets.update": secretsUpdate as DummyDoc,
  "secrets.delete": secretsDelete as DummyDoc,
  "secret_values.get": secretValuesGet as DummyDoc,
  "secret_shares.create": secretSharesCreate as DummyDoc,
  "secret_shares.delete": secretSharesDelete as DummyDoc,
  "session_clouds.list": sessionCloudsList as DummyDoc,
  "session_handoffs.list": sessionHandoffsList as DummyDoc,
  "session_secrets.list": sessionSecretsList as DummyDoc,
  "given_secrets.list": givenSecretsList as DummyDoc,
  "delegations.list": delegationsList as DummyDoc,
  "delegations.create": delegationsCreate as DummyDoc,
  "delegations.revoke": delegationsRevoke as DummyDoc,
  "usage.get": usageGet as DummyDoc,
  "machines.list": machinesList as DummyDoc,
  "local_sessions.list": localSessionsList as DummyDoc,
  "local_messages.list": localMessagesList as DummyDoc,
  "session_context_extensions.answer": sessionContextExtensionsAnswer as DummyDoc,
  "session_containers.list": sessionContainersList as DummyDoc,
  "session_containers.create": sessionContainersCreate as DummyDoc,
  "session_containers.resume": sessionContainersResume as DummyDoc,
  "session_containers.restart": sessionContainersRestart as DummyDoc,
  "session_containers.stop": sessionContainersStop as DummyDoc,
  "session_containers.pause": sessionContainersPause as DummyDoc,
  "session_containers.unpause": sessionContainersUnpause as DummyDoc,
  "session_containers.rename": sessionContainersRename as DummyDoc,
  "session_containers.delete": sessionContainersDelete as DummyDoc,
  "session_runs.continue": sessionRunsContinue as DummyDoc,
  "session_runs.dismiss": sessionRunsDismiss as DummyDoc,
  "session_queue_items.dismiss": sessionQueueItemsDismiss as DummyDoc,
  "consultations.create": consultationsCreate as DummyDoc,
  "consultations.push": consultationsPush as DummyDoc,
  "consultations.hand": consultationsHand as DummyDoc,
  "consultation_diffs.list": consultationDiffsList as DummyDoc,
  "browser_connections.list": browserConnectionsList as DummyDoc,
  "browser_connections.get_session": browserConnectionsGetSession as DummyDoc,
  "browser_connections.open": browserConnectionsOpen as DummyDoc,
  "browser_connections.choose": browserConnectionsChoose as DummyDoc,
  "browser_connections.extend": browserConnectionsExtend as DummyDoc,
  "browser_connections.close": browserConnectionsClose as DummyDoc,
  "session_editors.open": sessionEditorsOpen as DummyDoc,
  "session_editors.close": sessionEditorsClose as DummyDoc,
  "session_editors.extend": sessionEditorsExtend as DummyDoc,
  "session_terminals.open": sessionTerminalsOpen as DummyDoc,
  "session_terminals.close": sessionTerminalsClose as DummyDoc,
  "local_envs.list": localEnvsList as DummyDoc,
  "local_envs.open": localEnvsOpen as DummyDoc,
  "local_envs.start": localEnvsStart as DummyDoc,
  "local_envs.serve": localEnvsServe as DummyDoc,
  "local_envs.stop": localEnvsStop as DummyDoc,
  "local_envs.remove": localEnvsRemove as DummyDoc,
  "machine_status.open": machineStatusOpen as DummyDoc,
  "machine_status.close": machineStatusClose as DummyDoc,
  "machine_status.read": machineStatusRead as DummyDoc,
  "github_requests.list": githubRequestsList as DummyDoc,
  "github_requests.answer": githubRequestsAnswer as DummyDoc,
  "github_requests.dismiss": githubRequestsDismiss as DummyDoc,
  "session_messages.list": sessionMessagesList as DummyDoc,
  "session_messages.dismiss": sessionMessagesDismiss as DummyDoc,
  "session_queues.list": sessionQueuesList as DummyDoc,
  "acceptance_tests.list": acceptanceTestsList as DummyDoc,
  "acceptance_tests.start": acceptanceTestsStart as DummyDoc,
  "session_own_issues.get": sessionOwnIssuesGet as DummyDoc,
  "session_queue_issues.add": sessionQueueIssuesAdd as DummyDoc,
  "run_talk_messages.list": runTalkMessagesList as DummyDoc,
  "machines.create": machinesCreate as DummyDoc,
  "machines.delete": machinesDelete as DummyDoc,
  "machine_detaches.create": machineDetachesCreate as DummyDoc,
  "machine_teams.update": machineTeamsUpdate as DummyDoc,
  "machine_concurrency.update": machineConcurrencyUpdate as DummyDoc,
  "machine_runtime.update": machineRuntimeUpdate as DummyDoc,
  "machine_auto_update.update": machineAutoUpdateUpdate as DummyDoc,
  "machine_session_carry.update": machineSessionCarryUpdate as DummyDoc,
  "machine_stops.create": machineStopsCreate as DummyDoc,
  "machine_starts.create": machineStartsCreate as DummyDoc,
  "machine_storage_alerts.acknowledge": machineStorageAlertsAcknowledge as DummyDoc,
  "machine_downloads.list": machineDownloadsList as DummyDoc,
  "machine_registrations.confirm_code": machineRegistrationsConfirmCode as DummyDoc,
  "machine_registrations.create": machineRegistrationsCreate as DummyDoc,
  "machine_registrations.get": machineRegistrationsGet as DummyDoc,
  "dev_containers.list": devContainersList as DummyDoc,
  "dev_containers.update": devContainersUpdate as DummyDoc,
  "ndf_settings.list": ndfSettingsList as DummyDoc,
  "ndf_setting_changes.get": ndfSettingChangesGet as DummyDoc,
  "ndf_setting_changes.create": ndfSettingChangesCreate as DummyDoc,
  "ndf_setting_changes.withdraw": ndfSettingChangesWithdraw as DummyDoc,
  "ndf_setting_pulls.create": ndfSettingPullsCreate as DummyDoc,
  "sub_patrols.get": subPatrolsGet as DummyDoc,
  "sub_patrols.update": subPatrolsUpdate as DummyDoc,
  "secret_scans.list": secretScansList as DummyDoc,
  "secret_scans.create": secretScansCreate as DummyDoc,
  "secret_checks.list": secretChecksList as DummyDoc,
  "secret_transfers.list": secretTransfersList as DummyDoc,
  "setting_plans.list": settingPlansList as DummyDoc,
  "setting_plans.apply": settingPlansApply as DummyDoc,
  "setting_plans.import": settingPlansImport as DummyDoc,
  "setting_changes.list": settingChangesList as DummyDoc,
  "setting_changes.revert": settingChangesRevert as DummyDoc,
  "secret_checks.create": secretChecksCreate as DummyDoc,
  "secret_transfers.create": secretTransfersCreate as DummyDoc,
  "ndf_auths.get": ndfAuthsGet as DummyDoc,
  "ndf_auths.delete": ndfAuthsDelete as DummyDoc,
  "ndf_auths.update": ndfAuthsUpdate as DummyDoc,
  "ndf_auth_logins.create": ndfAuthLoginsCreate as DummyDoc,
  "ndf_auth_logins.code": ndfAuthLoginsCode as DummyDoc,
  "ndf_auth_logins.cancel": ndfAuthLoginsCancel as DummyDoc,
  "spend_caps.update": spendCapsUpdate as DummyDoc,
  "audit_records.list": auditRecordsList as DummyDoc,
  "feature_flags.get": featureFlagsGet as DummyDoc,
  "notices.list": noticesList as DummyDoc,
  "notices.mark_read": noticesMarkRead as DummyDoc,
  "notification_targets.list": notificationTargetsList as DummyDoc,
  "notification_targets.create": notificationTargetsCreate as DummyDoc,
  "notification_targets.update": notificationTargetsUpdate as DummyDoc,
  "notification_targets.test": notificationTargetsTest as DummyDoc,
  "notification_targets.delete": notificationTargetsDelete as DummyDoc,
};

const SCENARIO_VALUES: readonly DummyScenario[] = ["normal", "empty", "error", "slow", "notFound"];
const CONNECTION_VALUES = ["online", "offline", "pending"] as const;
const ROLE_VALUES: readonly DummyRole[] = ["owner", "member"];
// failure は理由のコードの形の値だけを受ける。操作の failures に無い理由は、選ぶ側（pickDummy）が何も変えない
const FAILURE_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

type DummyConnection = (typeof CONNECTION_VALUES)[number];

type DummyParams = { scenario: DummyScenario; connection: DummyConnection; role: DummyRole; failure: string | null };

const oneOf = <T extends string>(values: readonly T[], value: string | null, fallback: T): T =>
  value !== null && (values as readonly string[]).includes(value) ? (value as T) : fallback;

/** URL のクエリパラメータを読み、知らない値を既定に倒す @internal */
export function readDummyParams(url: URL): DummyParams {
  const q = url.searchParams;
  const failure = q.get("failure");
  return {
    scenario: oneOf(SCENARIO_VALUES, q.get("scenario"), "normal"),
    connection: oneOf(CONNECTION_VALUES, q.get("connection"), "online"),
    role: oneOf(ROLE_VALUES, q.get("role"), "owner"),
    failure: failure !== null && FAILURE_SHAPE.test(failure) ? failure : null,
  };
}

/** 作り物の基準の時刻に、sessionStorage の進めた量（ミリ秒）を足した時刻を返す。読めない量は 0 にする @internal */
function createDummyClock(storage: Pick<Storage, "getItem">): Clock {
  const offsetOf = (): number => {
    try {
      const raw = storage.getItem(CLOCK_OFFSET_KEY);
      const offset = raw === null ? 0 : Number(raw);
      return Number.isFinite(offset) ? offset : 0;
    } catch {
      return 0;
    }
  };
  const read = (): number => Date.parse(DUMMY_EPOCH) + offsetOf();
  return { now: () => new Date(read()), iso: () => new Date(read()).toISOString(), epochMs: read };
}

type Reply = { status: number; body: unknown };

// 書いた後の記録の 1 件と、その組（読み出しの名前と対象の ID）
type LoggedEntry = { read: string; targetId: string; entry: AfterEntry };

// 選び方のうち、記録から読む部分
type LogView = Pick<DummyPick, "after" | "afterAll" | "attempt" | "replay">;

type DocTable = Readonly<Record<string, DummyDoc | null>>;

type DummyContext = { ops: readonly OperationDef[]; docs: DocTable };

// 暗号化して置く値の全体。after の鍵は [読み出しの名前, 対象の ID]、replay の鍵は [操作の名前, 冪等キー] の JSON
type LogState = { after: Record<string, AfterEntry[]>; replay: Record<string, DummyReplay>; attempts: Record<string, number> };

type AfterLog = {
  /** 確定した記録から読む選び方の部分 */
  view: () => LogView;
  /**
   * 書き込みの要求 1 回を、同じタブのほかの書き込みと重ねずに通す。冪等キーごとの送信回数を足した選び方で send を呼び、
   * 成功したアイテムの書いた後の記録と再送の記録を足して、全体を暗号化して 1 回で保存してから応答を返す。
   * 見本の上限で処理できないか、保存できなければ、記録を変えずに要求全体の 503 を返す
   */
  write: (op: OperationDef, items: readonly unknown[], ctx: DummyContext, send: (view: LogView) => Promise<Reply>) => Promise<Reply>;
  /** 確定した記録に added を足しても、見本の上限で処理できるか */
  accepts: (added: readonly LoggedEntry[], ctx: DummyContext) => boolean;
};

const UNAVAILABLE = requestProblem("unavailable");
const emptyState = (): LogState => ({ after: {}, replay: {}, attempts: {} });
const pairKey = (a: string, b: string) => JSON.stringify([a, b]);
// after の鍵の読み出しの名前。鍵の形が違えば null
const readOfPair = (key: string): string | null => {
  const pair: unknown = JSON.parse(key);
  return Array.isArray(pair) && typeof pair[0] === "string" ? pair[0] : null;
};

function isRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const keyOf = (item: unknown): string | null => (isRow(item) && typeof item["idempotency_key"] === "string" ? item["idempotency_key"] : null);

// seal の IV（Uint8Array）と暗号文（ArrayBuffer）は JSON にすると中身を失うので、どちらも Base64 の文字列にする
const encodeSealed = (sealed: Sealed) => JSON.stringify({ iv: toBase64(sealed.iv), data: toBase64(new Uint8Array(sealed.data)) });

function decodeSealed(text: string): Sealed {
  const parsed: unknown = JSON.parse(text);
  if (!isRow(parsed) || typeof parsed["iv"] !== "string" || typeof parsed["data"] !== "string") throw new TypeError("記録の形でない");
  return { iv: fromBase64(parsed["iv"]), data: fromBase64(parsed["data"]).buffer };
}

function isState(value: unknown): value is LogState {
  return isRow(value) && isRow(value["after"]) && isRow(value["replay"]) && isRow(value["attempts"]);
}

// 成功した書き込みのアイテム 1 件が、操作の定義の反映先（after）ごとに足す記録。
// 行を作る反映先は組の中の何件目かと成功の結果が作る ID を、既にある行を変える反映先は変える行の ID を持つ
function entriesOf(op: OperationDef, item: unknown, result: unknown, ctx: DummyContext, state: LogState): LoggedEntry[] {
  return op.after.flatMap((target): LoggedEntry[] => {
    const path = afterPathOf(target.target);
    if (path === null) return [];
    const readOp = ctx.ops.find((o) => o.name === target.read);
    const list = readOp === undefined ? target.read.endsWith(".list") : readOp.verb === "list";
    const rowField = readOp === undefined ? null : listRowIdFieldOf(readOp);
    const discriminator = discriminatorOf(item, target.discriminator);
    const sample = ctx.docs[target.read]?.after[afterSampleKey(op.name, discriminator)];
    const targetId = afterTargetIdOf(path, item, result);
    if (targetId === null) return [];
    const base = { write: op.name, ...(discriminator === undefined ? {} : { discriminator }) };
    if (afterKindOf(list, path, sample ?? []) === "create") {
      const nth = (state.after[pairKey(target.read, targetId)] ?? []).filter((e) => e.kind === "create" && e.write === op.name).length + 1;
      const resultId = createdIdsOf(list, rowField, path).made(result) ?? `#${nth}`;
      return [{ read: target.read, targetId, entry: { ...base, kind: "create", nth, resultId } }];
    }
    const rowId = list ? rowIdOf(item, rowField) : targetId;
    return rowId === null ? [] : [{ read: target.read, targetId, entry: { ...base, kind: "modify", rowId } }];
  });
}

// state に added を足しても、見本の上限で処理できるか。行を作る書き込みは組ごとに AFTER_ROWS 件まで、
// 既にある行を変える書き込みは、行の ID を鍵にした変えた後の見本にその行があるときだけ
function acceptsOn(state: LogState, added: readonly LoggedEntry[], ctx: DummyContext): boolean {
  const counts = new Map<string, number>();
  for (const { read, targetId, entry } of added) {
    if (entry.kind === "create") {
      const key = pairKey(read, targetId);
      const before = counts.get(key) ?? (state.after[key] ?? []).filter((e) => e.kind === "create" && e.write === entry.write).length;
      if (before + 1 > AFTER_ROWS) return false;
      counts.set(key, before + 1);
      continue;
    }
    const sample = ctx.docs[read]?.after[afterSampleKey(entry.write, entry.discriminator)];
    if (sample !== undefined && !Array.isArray(sample) && !Object.hasOwn(sample, entry.rowId)) return false;
  }
  return true;
}

function viewOf(state: LogState): LogView {
  return {
    after: (op, targetId) => state.after[pairKey(op, targetId)] ?? [],
    afterAll: (op) => Object.entries(state.after).flatMap(([k, entries]) => (readOfPair(k) === op ? entries : [])),
    attempt: (key) => state.attempts[key] ?? 1,
    replay: (op, key) => state.replay[pairKey(op, key)] ?? null,
  };
}

// 前に開いた URL の値と同じか。違えば記録を消す（failure は記録を消す値に含めない）
function sameParams(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, params: DummyParams): boolean {
  const now = JSON.stringify([params.scenario, params.connection, params.role]);
  try {
    if (storage.getItem(PARAMS_KEY) === now) return true;
    storage.setItem(PARAMS_KEY, now);
  } catch {
    // 残せなければ、次に開いたときも記録を消す
  }
  return false;
}

async function loadState(storage: Pick<Storage, "getItem" | "removeItem">, key: CryptoKey): Promise<LogState> {
  try {
    const raw = storage.getItem(AFTER_KEY);
    if (raw === null) return emptyState();
    const state = await unseal<unknown>(key, decodeSealed(raw));
    if (isState(state)) return state;
  } catch {
    // 壊れているか、端末のデータベースを消して鍵が替わった。既定値で続ける
  }
  try {
    storage.removeItem(AFTER_KEY);
  } catch {
    // 消せなくても、次の保存で上書きする
  }
  return emptyState();
}

/**
 * 書き込みの成功を、書いた後の反映先の組ごとに成功した順に記録する。冪等キーごとの再送の記録と送信回数も同じ値に持ち、
 * 全体を端末の暗号化（seal）を通して sessionStorage の 1 つの鍵に置く。URL の値が前と違えば記録を消す。
 * 置いてある記録を復号して読み込み終えてから返す @internal
 */
export async function createAfterLog(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  params: DummyParams,
  key: CryptoKey,
): Promise<AfterLog> {
  if (!sameParams(storage, params)) {
    try {
      storage.removeItem(AFTER_KEY);
    } catch {
      // 消せなければ、読み込みの復号か形の照らしで外す
    }
  }
  let committed = await loadState(storage, key);
  // 同じタブの書き込みを 1 本の鎖につなぐ。前の要求が成功しても失敗しても、次の要求は確定した状態から始める
  let tail: Promise<unknown> = Promise.resolve();

  async function run(op: OperationDef, items: readonly unknown[], ctx: DummyContext, send: (view: LogView) => Promise<Reply>): Promise<Reply> {
    const base = committed;
    const draft: LogState = { after: { ...base.after }, replay: { ...base.replay }, attempts: { ...base.attempts } };
    const keys = op.idempotencyKey ? items.map(keyOf) : [];
    for (const k of new Set(keys)) if (k !== null) draft.attempts[k] = (base.attempts[k] ?? 0) + 1;
    const reply = await send({ ...viewOf(base), attempt: (k) => draft.attempts[k] ?? 1 });
    const added: LoggedEntry[] = [];
    if (reply.status === 200 && Array.isArray(reply.body)) {
      const bodies: unknown[] = reply.body;
      for (const [i, body] of bodies.entries()) {
        if (!isRow(body) || body["ok"] !== true) continue;
        const k = keys[i] ?? null;
        // 前の要求で確定した結果の再送は、記録も件数も増やさない
        if (k !== null && Object.hasOwn(base.replay, pairKey(op.name, k))) continue;
        const entries = entriesOf(op, items[i], body, ctx, { ...draft, after: withAdded(draft.after, added) });
        added.push(...entries);
        if (k !== null) draft.replay[pairKey(op.name, k)] = await dummyReplayOf(op, items[i], body);
      }
    }
    if (!acceptsOn(base, added, ctx)) return UNAVAILABLE;
    draft.after = withAdded(draft.after, added);
    try {
      const sealed = await seal(key, draft);
      storage.setItem(AFTER_KEY, encodeSealed(sealed));
    } catch {
      // 保存できなかった操作に成功を返すと、再読み込みの後に結果が消え、同じキーの送り直しでも元の結果を受け取れない
      return UNAVAILABLE;
    }
    committed = draft;
    return reply;
  }

  return {
    view: () => viewOf(committed),
    write(op, items, ctx, send) {
      const result = tail.then(() => run(op, items, ctx, send));
      tail = result.catch(() => undefined);
      return result;
    },
    accepts: (added, ctx) => acceptsOn(committed, added, ctx),
  };
}

function withAdded(after: LogState["after"], added: readonly LoggedEntry[]): LogState["after"] {
  const next = { ...after };
  for (const { read, targetId, entry } of added) {
    const k = pairKey(read, targetId);
    next[k] = [...(next[k] ?? []), entry];
  }
  return next;
}

const NO_LOG: LogView = { after: () => [], afterAll: () => [], attempt: () => 1, replay: () => null };

/**
 * URL の値と書いた後の記録から見本の選び方を組む送り手。読み出しは確定した記録を読み、書き込みは記録を通して送る。
 * 記録を用意できなければ（端末のデータベースを開けない）、読み出しは記録の無いものとして選び、書き込みは要求全体の 503 にする @internal
 */
export function createLoggedTransport(
  params: DummyParams,
  log: () => Promise<AfterLog | null>,
  docs: DocTable = DOCS,
  ops: readonly OperationDef[] = OPERATIONS,
): Transport {
  const pickOf = (view: LogView): DummyPick => ({ scenario: params.scenario, role: params.role, failure: params.failure, offline: false, ...view });
  return async (op, items) => {
    const ready = await log();
    const send = (view: LogView) => createDummyTransport(docs, () => pickOf(view), ops)(op, items);
    if (op.access !== "write") return send(ready?.view() ?? NO_LOG);
    return ready === null ? UNAVAILABLE : ready.write(op, items, { ops, docs }, send);
  };
}

const SESSION = DUMMY_SESSION;

// 生成したサンプルを返す送信の口。つながっていなければ送らない。応答の Date はダミーの時計の時刻
function dummySender(connectivity: Connectivity, params: DummyParams, transport: Transport, clock: Clock): ApiSender {
  const client = createOperationClient(transport);
  return async (call) => {
    if (!connectivity.online()) return { kind: "network", owner: SESSION };
    if (params.scenario === "slow") await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
    const result = await client.call(call.name as never, call.items as never);
    return {
      kind: "response",
      status: result.ok ? 200 : result.status,
      result,
      retryAfter: null,
      date: new Date(clock.epochMs()).toUTCString(),
      owner: SESSION,
    };
  };
}

export type DummyApp = {
  connectivity: Connectivity;
  seedPending: boolean;
  offlineData: NonNullable<AppDeps["offlineData"]>;
  frameSend: ApiSender;
  // フロントの時計と認証の扱い。応答の Date と同じダミーの時計で、どのセッションの照合もダミーのセッションに合わせる
  clock: Clock;
  screenAuth: NonNullable<AppDeps["screenAuth"]>;
  fetch: typeof fetch;
  createAuth: () => AuthClient;
  loginStore: BootDeps["loginStore"];
  signoutFlag: BootDeps["signoutFlag"];
  linkLogin: LinkLogin;
  unlinkCurrent: UnlinkCurrent;
};

const LINK_KEY = "nd.dummy.link";
const LINK_FLOW_ID = "dummy-link-flow";

// R14 のサインインの手段をつなぐ入口のダミー。IdP へ移る代わりに、IdP から戻った状態（照合したアカウントの確認を待つ段）を
// 作り物の値で sessionStorage に置き、ページを読み込み直す。確定は送らず、結んだ段を返す
function createDummyLink(win: Pick<Window, "sessionStorage"> & Partial<Pick<Window, "location">>, connectivity: Connectivity): LinkLogin {
  const read = (): LinkFlow | null => {
    const raw = win.sessionStorage.getItem(LINK_KEY);
    return raw === null ? null : (JSON.parse(raw) as LinkFlow);
  };
  const done = (flow: LinkFlow): LinkFlow => {
    win.sessionStorage.removeItem(LINK_KEY);
    return flow;
  };
  return {
    start: async (idp) => {
      if (!connectivity.online()) return "unavailable";
      const flow: LinkFlow = { id: LINK_FLOW_ID, stage: "confirm_ready", idp, accountLabel: "ops@example.com" };
      win.sessionStorage.setItem(LINK_KEY, JSON.stringify(flow));
      win.location?.reload();
      return "redirected";
    },
    // 確定待ちの段で読み込み直したときは、送り直した確定が通った扱いにする
    resume: async () => {
      const flow = read();
      return flow?.stage === "confirming" ? done({ id: flow.id, stage: "linked" }) : flow;
    },
    confirm: async (flowId) => {
      win.sessionStorage.setItem(LINK_KEY, JSON.stringify({ id: flowId, stage: "confirming" } satisfies LinkFlow));
      return done({ id: flowId, stage: "linked" });
    },
    cancel: async () => {
      win.sessionStorage.removeItem(LINK_KEY);
    },
  };
}

// R14 の今のログインを外す入口のダミー。サーバーへは送らず、確認の後にダミーのセッションの記録（つなぐ流れ・書いた後の記録）を
// 片づけてサインインのページへ移る。つながっていなければ使えないと返す（#28 の設計文書の「今のログインの連携の解除」）
function createDummyUnlink(win: Pick<Window, "sessionStorage"> & Partial<Pick<Window, "location">>, connectivity: Connectivity): UnlinkCurrent {
  return async () => {
    if (!connectivity.online()) return { kind: "unavailable" };
    win.sessionStorage.removeItem(LINK_KEY);
    win.sessionStorage.removeItem(AFTER_KEY);
    win.location?.assign("/signin");
    return { kind: "signed_out" };
  };
}

const CONFIG = {
  api_url: "https://api.example.com",
  authority: "https://acme-test.auth.example.com",
  client_id: "example-app-client",
  login_ready: true,
  idps: ["google", "github"],
  service_version: "2027.01.05-0903+0123456789ab",
};

// サインインした利用者。見本のオーガナイザーを立てた人と同じ ID にする。設定の「SaaS 管理」を見られるよう、SaaS オーナーにする
const SELF = { ...(usersGet as { normal: { item: object }[] }).normal[0]!.item, user_id: SAMPLE_SELF_ID, created_at: DUMMY_EPOCH, saas_admin: { environment_kind: "development" } };

// 起動が読むログインのキャッシュのダミー。いつもサインイン済みで、端末には何も置かない
const DUMMY_LOGIN: BootDeps["loginStore"] = {
  readSession: async () => ({ userId: SAMPLE_SELF_ID, refreshExpiresAt: Number.MAX_SAFE_INTEGER }),
  readFingerprintTag: async () => "dummy",
  writeRefreshed: async () => "written",
  purgeExpiredLogin: async () => false,
  compareSession: async () => "none",
  confirmSignin: async () => {},
  deleteLoginRow: async () => "deleted",
};

export function createDummyApp(url: URL, win: Pick<Window, "sessionStorage" | "document"> & Partial<Pick<Window, "location">>): DummyApp {
  win.document.documentElement.dataset["nd"] = DUMMY_MARK;
  const params = readDummyParams(url);
  const seedPending = params.connection === "pending";
  const user = { access_token: "dummy", refresh_token: "dummy", expired: false };
  // connection=offline のほかは、ブラウザーのつながりに従う
  const connectivity: Connectivity =
    params.connection === "offline" ? { online: () => false, subscribe: () => () => {} } : createConnectivity(window);
  // 端末のデータベースの鍵の用意は 1 回だけ行い、端末のデータと書いた後の記録の暗号化が共有する
  let keys: Promise<DummyKeys> | undefined;
  const prepared = () => (keys ??= prepareDummyKeys());
  let log: Promise<AfterLog | null> | undefined;
  const afterLog = () =>
    (log ??= prepared().then(
      ({ keys: k }) => createAfterLog(win.sessionStorage, params, k.key),
      () => null,
    ));
  const clock = createDummyClock(win.sessionStorage);
  const frameSend = dummySender(connectivity, params, createLoggedTransport(params, afterLog), clock);
  return {
    connectivity,
    seedPending,
    offlineData: { open: () => openDummyDevice(connectivity, seedPending, prepared(), frameSend) },
    frameSend,
    clock,
    screenAuth: () => ({
      current: () => SESSION,
      isCurrent: async (owner) => owner.userId === SESSION.userId && owner.fingerprint === SESSION.fingerprint,
      refresh: async () => false,
      signin: async () => {},
      sessionEnded: async () => {},
    }),
    // 設定の値と利用者の読み出しだけに答え、外へは何も送らない
    fetch: async (input) => Response.json(String(input) === "/config.json" ? CONFIG : [{ ok: true, item: SELF }]),
    loginStore: DUMMY_LOGIN,
    signoutFlag: { present: () => false, watch: () => () => {} },
    linkLogin: createDummyLink(win, connectivity),
    unlinkCurrent: createDummyUnlink(win, connectivity),
    createAuth: () =>
      ({
        getUser: async () => user,
        signinRedirect: async () => {},
        signinRedirectCallback: async () => user,
        signinSilent: async () => user,
        removeUser: async () => {},
      }) as unknown as AuthClient,
  };
}
