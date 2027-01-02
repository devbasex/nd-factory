// 翻訳のファイルから scripts/build-messages.ts が作る。手で直さない

import enCommonAccount from "./messages/en/common/account.json";
import enCommonCommon from "./messages/en/common/common.json";
import enCommonDocuments from "./messages/en/common/documents.json";
import enCommonFrame from "./messages/en/common/frame.json";
import enCommonGuide from "./messages/en/common/guide.json";
import enCommonInstantSave from "./messages/en/common/instant-save.json";
import enCommonMachineStatus from "./messages/en/common/machine-status.json";
import enCommonMachines from "./messages/en/common/machines.json";
import enCommonMfa from "./messages/en/common/mfa.json";
import enCommonOrganizers from "./messages/en/common/organizers.json";
import enCommonPcDiagnosis from "./messages/en/common/pc-diagnosis.json";
import enCommonPlugins from "./messages/en/common/plugins.json";
import enCommonProject from "./messages/en/common/project.json";
import enCommonReport from "./messages/en/common/report.json";
import enCommonRequests from "./messages/en/common/requests.json";
import enCommonSecrets from "./messages/en/common/secrets.json";
import enCommonSessions from "./messages/en/common/sessions.json";
import enCommonSignin from "./messages/en/common/signin.json";
import enCommonStorage from "./messages/en/common/storage.json";
import enCommonSystemMessages from "./messages/en/common/system-messages.json";
import enCommonTeam from "./messages/en/common/team.json";
import enCommonWrite from "./messages/en/common/write.json";
import enLocalApproval from "./messages/en/local/approval.json";
import enLocalAsk from "./messages/en/local/ask.json";
import enLocalBrowser from "./messages/en/local/browser.json";
import enLocalControl from "./messages/en/local/control.json";
import enLocalEditor from "./messages/en/local/editor.json";
import enLocalEnv from "./messages/en/local/env.json";
import enLocalFiles from "./messages/en/local/files.json";
import enLocalGithub from "./messages/en/local/github.json";
import enLocalGuide from "./messages/en/local/guide.json";
import enLocalHandoff from "./messages/en/local/handoff.json";
import enLocalHeldEntry from "./messages/en/local/held-entry.json";
import enLocalLearn from "./messages/en/local/learn.json";
import enLocalList from "./messages/en/local/list.json";
import enLocalMachines from "./messages/en/local/machines.json";
import enLocalMessage from "./messages/en/local/message.json";
import enLocalMove from "./messages/en/local/move.json";
import enLocalOutline from "./messages/en/local/outline.json";
import enLocalPanel from "./messages/en/local/panel.json";
import enLocalProgress from "./messages/en/local/progress.json";
import enLocalQueue from "./messages/en/local/queue.json";
import enLocalRender from "./messages/en/local/render.json";
import enLocalRequirements from "./messages/en/local/requirements.json";
import enLocalSafety from "./messages/en/local/safety.json";
import enLocalSecretEntry from "./messages/en/local/secret-entry.json";
import enLocalSessionActions from "./messages/en/local/session-actions.json";
import enLocalSessionMessages from "./messages/en/local/session-messages.json";
import enLocalSession from "./messages/en/local/session.json";
import enLocalSettingChanges from "./messages/en/local/setting-changes.json";
import enLocalSettingPlans from "./messages/en/local/setting-plans.json";
import enLocalStart from "./messages/en/local/start.json";
import enLocalStatus from "./messages/en/local/status.json";
import enLocalTerminal from "./messages/en/local/terminal.json";
import enLocalVerify from "./messages/en/local/verify.json";
import enScreensAccountGroups from "./messages/en/screens/account-groups.json";
import enScreensApprovalDetail from "./messages/en/screens/approval-detail.json";
import enScreensApprovals from "./messages/en/screens/approvals.json";
import enScreensAudit from "./messages/en/screens/audit.json";
import enScreensCloudFederation from "./messages/en/screens/cloud-federation.json";
import enScreensConnectGoogle from "./messages/en/screens/connect-google.json";
import enScreensConnectors from "./messages/en/screens/connectors.json";
import enScreensDecision from "./messages/en/screens/decision.json";
import enScreensDocumentPlaces from "./messages/en/screens/document-places.json";
import enScreensDocuments from "./messages/en/screens/documents.json";
import enScreensHelp from "./messages/en/screens/help.json";
import enScreensHome from "./messages/en/screens/home.json";
import enScreensMe from "./messages/en/screens/me.json";
import enScreensMission from "./messages/en/screens/mission.json";
import enScreensPlugins from "./messages/en/screens/plugins.json";
import enScreensProjectNew from "./messages/en/screens/project-new.json";
import enScreensProjectSettings from "./messages/en/screens/project-settings.json";
import enScreensProjects from "./messages/en/screens/projects.json";
import enScreensSecretTransfer from "./messages/en/screens/secret-transfer.json";
import enScreensSecretValue from "./messages/en/screens/secret-value.json";
import enScreensSecrets from "./messages/en/screens/secrets.json";
import enScreensSetup from "./messages/en/screens/setup.json";
import enScreensSharedDocuments from "./messages/en/screens/shared-documents.json";
import enScreensStart from "./messages/en/screens/start.json";
import enScreensSubPatrols from "./messages/en/screens/sub-patrols.json";
import enScreensTeam from "./messages/en/screens/team.json";
import enScreensUsage from "./messages/en/screens/usage.json";
import enScreensWork from "./messages/en/screens/work.json";
import enSettingsAuthSetup from "./messages/en/settings/auth-setup.json";
import enSettingsCommon from "./messages/en/settings/common.json";
import enSettingsMachines from "./messages/en/settings/machines.json";
import enSettingsMe from "./messages/en/settings/me.json";
import enSettingsNdf from "./messages/en/settings/ndf.json";
import enSettingsSaas from "./messages/en/settings/saas.json";
import enSettingsTabs from "./messages/en/settings/tabs.json";
import enSettingsTeam from "./messages/en/settings/team.json";
import jaCommonAccount from "./messages/ja/common/account.json";
import jaCommonCommon from "./messages/ja/common/common.json";
import jaCommonDocuments from "./messages/ja/common/documents.json";
import jaCommonFrame from "./messages/ja/common/frame.json";
import jaCommonGuide from "./messages/ja/common/guide.json";
import jaCommonInstantSave from "./messages/ja/common/instant-save.json";
import jaCommonMachineStatus from "./messages/ja/common/machine-status.json";
import jaCommonMachines from "./messages/ja/common/machines.json";
import jaCommonMfa from "./messages/ja/common/mfa.json";
import jaCommonOrganizers from "./messages/ja/common/organizers.json";
import jaCommonPcDiagnosis from "./messages/ja/common/pc-diagnosis.json";
import jaCommonPlugins from "./messages/ja/common/plugins.json";
import jaCommonProject from "./messages/ja/common/project.json";
import jaCommonReport from "./messages/ja/common/report.json";
import jaCommonRequests from "./messages/ja/common/requests.json";
import jaCommonSecrets from "./messages/ja/common/secrets.json";
import jaCommonSessions from "./messages/ja/common/sessions.json";
import jaCommonSignin from "./messages/ja/common/signin.json";
import jaCommonStorage from "./messages/ja/common/storage.json";
import jaCommonSystemMessages from "./messages/ja/common/system-messages.json";
import jaCommonTeam from "./messages/ja/common/team.json";
import jaCommonWrite from "./messages/ja/common/write.json";
import jaLocalApproval from "./messages/ja/local/approval.json";
import jaLocalAsk from "./messages/ja/local/ask.json";
import jaLocalBrowser from "./messages/ja/local/browser.json";
import jaLocalControl from "./messages/ja/local/control.json";
import jaLocalEditor from "./messages/ja/local/editor.json";
import jaLocalEnv from "./messages/ja/local/env.json";
import jaLocalFiles from "./messages/ja/local/files.json";
import jaLocalGithub from "./messages/ja/local/github.json";
import jaLocalGuide from "./messages/ja/local/guide.json";
import jaLocalHandoff from "./messages/ja/local/handoff.json";
import jaLocalHeldEntry from "./messages/ja/local/held-entry.json";
import jaLocalLearn from "./messages/ja/local/learn.json";
import jaLocalList from "./messages/ja/local/list.json";
import jaLocalMachines from "./messages/ja/local/machines.json";
import jaLocalMessage from "./messages/ja/local/message.json";
import jaLocalMove from "./messages/ja/local/move.json";
import jaLocalOutline from "./messages/ja/local/outline.json";
import jaLocalPanel from "./messages/ja/local/panel.json";
import jaLocalProgress from "./messages/ja/local/progress.json";
import jaLocalQueue from "./messages/ja/local/queue.json";
import jaLocalRender from "./messages/ja/local/render.json";
import jaLocalRequirements from "./messages/ja/local/requirements.json";
import jaLocalSafety from "./messages/ja/local/safety.json";
import jaLocalSecretEntry from "./messages/ja/local/secret-entry.json";
import jaLocalSessionActions from "./messages/ja/local/session-actions.json";
import jaLocalSessionMessages from "./messages/ja/local/session-messages.json";
import jaLocalSession from "./messages/ja/local/session.json";
import jaLocalSettingChanges from "./messages/ja/local/setting-changes.json";
import jaLocalSettingPlans from "./messages/ja/local/setting-plans.json";
import jaLocalStart from "./messages/ja/local/start.json";
import jaLocalStatus from "./messages/ja/local/status.json";
import jaLocalTerminal from "./messages/ja/local/terminal.json";
import jaLocalVerify from "./messages/ja/local/verify.json";
import jaScreensAccountGroups from "./messages/ja/screens/account-groups.json";
import jaScreensApprovalDetail from "./messages/ja/screens/approval-detail.json";
import jaScreensApprovals from "./messages/ja/screens/approvals.json";
import jaScreensAudit from "./messages/ja/screens/audit.json";
import jaScreensCloudFederation from "./messages/ja/screens/cloud-federation.json";
import jaScreensConnectGoogle from "./messages/ja/screens/connect-google.json";
import jaScreensConnectors from "./messages/ja/screens/connectors.json";
import jaScreensDecision from "./messages/ja/screens/decision.json";
import jaScreensDocumentPlaces from "./messages/ja/screens/document-places.json";
import jaScreensDocuments from "./messages/ja/screens/documents.json";
import jaScreensHelp from "./messages/ja/screens/help.json";
import jaScreensHome from "./messages/ja/screens/home.json";
import jaScreensMe from "./messages/ja/screens/me.json";
import jaScreensMission from "./messages/ja/screens/mission.json";
import jaScreensPlugins from "./messages/ja/screens/plugins.json";
import jaScreensProjectNew from "./messages/ja/screens/project-new.json";
import jaScreensProjectSettings from "./messages/ja/screens/project-settings.json";
import jaScreensProjects from "./messages/ja/screens/projects.json";
import jaScreensSecretTransfer from "./messages/ja/screens/secret-transfer.json";
import jaScreensSecretValue from "./messages/ja/screens/secret-value.json";
import jaScreensSecrets from "./messages/ja/screens/secrets.json";
import jaScreensSetup from "./messages/ja/screens/setup.json";
import jaScreensSharedDocuments from "./messages/ja/screens/shared-documents.json";
import jaScreensStart from "./messages/ja/screens/start.json";
import jaScreensSubPatrols from "./messages/ja/screens/sub-patrols.json";
import jaScreensTeam from "./messages/ja/screens/team.json";
import jaScreensUsage from "./messages/ja/screens/usage.json";
import jaScreensWork from "./messages/ja/screens/work.json";
import jaSettingsAuthSetup from "./messages/ja/settings/auth-setup.json";
import jaSettingsCommon from "./messages/ja/settings/common.json";
import jaSettingsMachines from "./messages/ja/settings/machines.json";
import jaSettingsMe from "./messages/ja/settings/me.json";
import jaSettingsNdf from "./messages/ja/settings/ndf.json";
import jaSettingsSaas from "./messages/ja/settings/saas.json";
import jaSettingsTabs from "./messages/ja/settings/tabs.json";
import jaSettingsTeam from "./messages/ja/settings/team.json";

export const en = {
  ...enCommonAccount,
  ...enCommonCommon,
  ...enCommonDocuments,
  ...enCommonFrame,
  ...enCommonGuide,
  ...enCommonInstantSave,
  ...enCommonMachineStatus,
  ...enCommonMachines,
  ...enCommonMfa,
  ...enCommonOrganizers,
  ...enCommonPcDiagnosis,
  ...enCommonPlugins,
  ...enCommonProject,
  ...enCommonReport,
  ...enCommonRequests,
  ...enCommonSecrets,
  ...enCommonSessions,
  ...enCommonSignin,
  ...enCommonStorage,
  ...enCommonSystemMessages,
  ...enCommonTeam,
  ...enCommonWrite,
  ...enLocalApproval,
  ...enLocalAsk,
  ...enLocalBrowser,
  ...enLocalControl,
  ...enLocalEditor,
  ...enLocalEnv,
  ...enLocalFiles,
  ...enLocalGithub,
  ...enLocalGuide,
  ...enLocalHandoff,
  ...enLocalHeldEntry,
  ...enLocalLearn,
  ...enLocalList,
  ...enLocalMachines,
  ...enLocalMessage,
  ...enLocalMove,
  ...enLocalOutline,
  ...enLocalPanel,
  ...enLocalProgress,
  ...enLocalQueue,
  ...enLocalRender,
  ...enLocalRequirements,
  ...enLocalSafety,
  ...enLocalSecretEntry,
  ...enLocalSessionActions,
  ...enLocalSessionMessages,
  ...enLocalSession,
  ...enLocalSettingChanges,
  ...enLocalSettingPlans,
  ...enLocalStart,
  ...enLocalStatus,
  ...enLocalTerminal,
  ...enLocalVerify,
  ...enScreensAccountGroups,
  ...enScreensApprovalDetail,
  ...enScreensApprovals,
  ...enScreensAudit,
  ...enScreensCloudFederation,
  ...enScreensConnectGoogle,
  ...enScreensConnectors,
  ...enScreensDecision,
  ...enScreensDocumentPlaces,
  ...enScreensDocuments,
  ...enScreensHelp,
  ...enScreensHome,
  ...enScreensMe,
  ...enScreensMission,
  ...enScreensPlugins,
  ...enScreensProjectNew,
  ...enScreensProjectSettings,
  ...enScreensProjects,
  ...enScreensSecretTransfer,
  ...enScreensSecretValue,
  ...enScreensSecrets,
  ...enScreensSetup,
  ...enScreensSharedDocuments,
  ...enScreensStart,
  ...enScreensSubPatrols,
  ...enScreensTeam,
  ...enScreensUsage,
  ...enScreensWork,
  ...enSettingsAuthSetup,
  ...enSettingsCommon,
  ...enSettingsMachines,
  ...enSettingsMe,
  ...enSettingsNdf,
  ...enSettingsSaas,
  ...enSettingsTabs,
  ...enSettingsTeam,
  "errors": {
    ...enCommonAccount["errors"],
    ...enCommonDocuments["errors"],
    ...enCommonMachines["errors"],
    ...enCommonOrganizers["errors"],
    ...enCommonPlugins["errors"],
    ...enCommonProject["errors"],
    ...enCommonRequests["errors"],
    ...enCommonSecrets["errors"],
    ...enCommonSessions["errors"],
    ...enCommonStorage["errors"],
    ...enCommonTeam["errors"],
    "reason": {
      ...enCommonAccount["errors"]["reason"],
      ...enCommonDocuments["errors"]["reason"],
      ...enCommonMachines["errors"]["reason"],
      ...enCommonOrganizers["errors"]["reason"],
      ...enCommonPlugins["errors"]["reason"],
      ...enCommonProject["errors"]["reason"],
      ...enCommonRequests["errors"]["reason"],
      ...enCommonSecrets["errors"]["reason"],
      ...enCommonSessions["errors"]["reason"],
      ...enCommonStorage["errors"]["reason"],
      ...enCommonTeam["errors"]["reason"],
    },
  },
  "operations": {
    ...enCommonAccount["operations"],
    ...enCommonOrganizers["operations"],
    ...enCommonProject["operations"],
    ...enCommonRequests["operations"],
    ...enCommonStorage["operations"],
    ...enCommonTeam["operations"],
  },
  "fields": {
    ...enCommonAccount["fields"],
    ...enCommonDocuments["fields"],
    ...enCommonMachines["fields"],
    ...enCommonOrganizers["fields"],
    ...enCommonProject["fields"],
    ...enCommonSecrets["fields"],
    ...enCommonSessions["fields"],
    ...enCommonTeam["fields"],
  },
  "beginner": {
    ...enCommonGuide["beginner"],
    ...enLocalRequirements["beginner"],
    ...enScreensProjectSettings["beginner"],
    ...enScreensSetup["beginner"],
    "screens": {
      ...enScreensProjectSettings["beginner"]["screens"],
      ...enScreensSetup["beginner"]["screens"],
    },
  },
  "local": {
    ...enLocalApproval["local"],
    ...enLocalAsk["local"],
    ...enLocalBrowser["local"],
    ...enLocalControl["local"],
    ...enLocalEditor["local"],
    ...enLocalEnv["local"],
    ...enLocalFiles["local"],
    ...enLocalGithub["local"],
    ...enLocalGuide["local"],
    ...enLocalHandoff["local"],
    ...enLocalHeldEntry["local"],
    ...enLocalLearn["local"],
    ...enLocalList["local"],
    ...enLocalMachines["local"],
    ...enLocalMessage["local"],
    ...enLocalMove["local"],
    ...enLocalOutline["local"],
    ...enLocalPanel["local"],
    ...enLocalProgress["local"],
    ...enLocalQueue["local"],
    ...enLocalRender["local"],
    ...enLocalRequirements["local"],
    ...enLocalSafety["local"],
    ...enLocalSecretEntry["local"],
    ...enLocalSessionActions["local"],
    ...enLocalSessionMessages["local"],
    ...enLocalSession["local"],
    ...enLocalSettingChanges["local"],
    ...enLocalSettingPlans["local"],
    ...enLocalStart["local"],
    ...enLocalStatus["local"],
    ...enLocalTerminal["local"],
    ...enLocalVerify["local"],
  },
  "screens": {
    ...enScreensAccountGroups["screens"],
    ...enScreensApprovalDetail["screens"],
    ...enScreensApprovals["screens"],
    ...enScreensAudit["screens"],
    ...enScreensCloudFederation["screens"],
    ...enScreensConnectGoogle["screens"],
    ...enScreensConnectors["screens"],
    ...enScreensDecision["screens"],
    ...enScreensDocumentPlaces["screens"],
    ...enScreensDocuments["screens"],
    ...enScreensHome["screens"],
    ...enScreensMe["screens"],
    ...enScreensMission["screens"],
    ...enScreensPlugins["screens"],
    ...enScreensProjectNew["screens"],
    ...enScreensProjectSettings["screens"],
    ...enScreensProjects["screens"],
    ...enScreensSecretTransfer["screens"],
    ...enScreensSecretValue["screens"],
    ...enScreensSecrets["screens"],
    ...enScreensSetup["screens"],
    ...enScreensSharedDocuments["screens"],
    ...enScreensStart["screens"],
    ...enScreensSubPatrols["screens"],
    ...enScreensTeam["screens"],
    ...enScreensUsage["screens"],
    ...enScreensWork["screens"],
  },
  "settings": {
    ...enSettingsAuthSetup["settings"],
    ...enSettingsCommon["settings"],
    ...enSettingsMachines["settings"],
    ...enSettingsMe["settings"],
    ...enSettingsNdf["settings"],
    ...enSettingsSaas["settings"],
    ...enSettingsTabs["settings"],
    ...enSettingsTeam["settings"],
  },
};

export const ja = {
  ...jaCommonAccount,
  ...jaCommonCommon,
  ...jaCommonDocuments,
  ...jaCommonFrame,
  ...jaCommonGuide,
  ...jaCommonInstantSave,
  ...jaCommonMachineStatus,
  ...jaCommonMachines,
  ...jaCommonMfa,
  ...jaCommonOrganizers,
  ...jaCommonPcDiagnosis,
  ...jaCommonPlugins,
  ...jaCommonProject,
  ...jaCommonReport,
  ...jaCommonRequests,
  ...jaCommonSecrets,
  ...jaCommonSessions,
  ...jaCommonSignin,
  ...jaCommonStorage,
  ...jaCommonSystemMessages,
  ...jaCommonTeam,
  ...jaCommonWrite,
  ...jaLocalApproval,
  ...jaLocalAsk,
  ...jaLocalBrowser,
  ...jaLocalControl,
  ...jaLocalEditor,
  ...jaLocalEnv,
  ...jaLocalFiles,
  ...jaLocalGithub,
  ...jaLocalGuide,
  ...jaLocalHandoff,
  ...jaLocalHeldEntry,
  ...jaLocalLearn,
  ...jaLocalList,
  ...jaLocalMachines,
  ...jaLocalMessage,
  ...jaLocalMove,
  ...jaLocalOutline,
  ...jaLocalPanel,
  ...jaLocalProgress,
  ...jaLocalQueue,
  ...jaLocalRender,
  ...jaLocalRequirements,
  ...jaLocalSafety,
  ...jaLocalSecretEntry,
  ...jaLocalSessionActions,
  ...jaLocalSessionMessages,
  ...jaLocalSession,
  ...jaLocalSettingChanges,
  ...jaLocalSettingPlans,
  ...jaLocalStart,
  ...jaLocalStatus,
  ...jaLocalTerminal,
  ...jaLocalVerify,
  ...jaScreensAccountGroups,
  ...jaScreensApprovalDetail,
  ...jaScreensApprovals,
  ...jaScreensAudit,
  ...jaScreensCloudFederation,
  ...jaScreensConnectGoogle,
  ...jaScreensConnectors,
  ...jaScreensDecision,
  ...jaScreensDocumentPlaces,
  ...jaScreensDocuments,
  ...jaScreensHelp,
  ...jaScreensHome,
  ...jaScreensMe,
  ...jaScreensMission,
  ...jaScreensPlugins,
  ...jaScreensProjectNew,
  ...jaScreensProjectSettings,
  ...jaScreensProjects,
  ...jaScreensSecretTransfer,
  ...jaScreensSecretValue,
  ...jaScreensSecrets,
  ...jaScreensSetup,
  ...jaScreensSharedDocuments,
  ...jaScreensStart,
  ...jaScreensSubPatrols,
  ...jaScreensTeam,
  ...jaScreensUsage,
  ...jaScreensWork,
  ...jaSettingsAuthSetup,
  ...jaSettingsCommon,
  ...jaSettingsMachines,
  ...jaSettingsMe,
  ...jaSettingsNdf,
  ...jaSettingsSaas,
  ...jaSettingsTabs,
  ...jaSettingsTeam,
  "errors": {
    ...jaCommonAccount["errors"],
    ...jaCommonDocuments["errors"],
    ...jaCommonMachines["errors"],
    ...jaCommonOrganizers["errors"],
    ...jaCommonPlugins["errors"],
    ...jaCommonProject["errors"],
    ...jaCommonRequests["errors"],
    ...jaCommonSecrets["errors"],
    ...jaCommonSessions["errors"],
    ...jaCommonStorage["errors"],
    ...jaCommonTeam["errors"],
    "reason": {
      ...jaCommonAccount["errors"]["reason"],
      ...jaCommonDocuments["errors"]["reason"],
      ...jaCommonMachines["errors"]["reason"],
      ...jaCommonOrganizers["errors"]["reason"],
      ...jaCommonPlugins["errors"]["reason"],
      ...jaCommonProject["errors"]["reason"],
      ...jaCommonRequests["errors"]["reason"],
      ...jaCommonSecrets["errors"]["reason"],
      ...jaCommonSessions["errors"]["reason"],
      ...jaCommonStorage["errors"]["reason"],
      ...jaCommonTeam["errors"]["reason"],
    },
  },
  "operations": {
    ...jaCommonAccount["operations"],
    ...jaCommonOrganizers["operations"],
    ...jaCommonProject["operations"],
    ...jaCommonRequests["operations"],
    ...jaCommonStorage["operations"],
    ...jaCommonTeam["operations"],
  },
  "fields": {
    ...jaCommonAccount["fields"],
    ...jaCommonDocuments["fields"],
    ...jaCommonMachines["fields"],
    ...jaCommonOrganizers["fields"],
    ...jaCommonProject["fields"],
    ...jaCommonSecrets["fields"],
    ...jaCommonSessions["fields"],
    ...jaCommonTeam["fields"],
  },
  "beginner": {
    ...jaCommonGuide["beginner"],
    ...jaLocalRequirements["beginner"],
    ...jaScreensProjectSettings["beginner"],
    ...jaScreensSetup["beginner"],
    "screens": {
      ...jaScreensProjectSettings["beginner"]["screens"],
      ...jaScreensSetup["beginner"]["screens"],
    },
  },
  "local": {
    ...jaLocalApproval["local"],
    ...jaLocalAsk["local"],
    ...jaLocalBrowser["local"],
    ...jaLocalControl["local"],
    ...jaLocalEditor["local"],
    ...jaLocalEnv["local"],
    ...jaLocalFiles["local"],
    ...jaLocalGithub["local"],
    ...jaLocalGuide["local"],
    ...jaLocalHandoff["local"],
    ...jaLocalHeldEntry["local"],
    ...jaLocalLearn["local"],
    ...jaLocalList["local"],
    ...jaLocalMachines["local"],
    ...jaLocalMessage["local"],
    ...jaLocalMove["local"],
    ...jaLocalOutline["local"],
    ...jaLocalPanel["local"],
    ...jaLocalProgress["local"],
    ...jaLocalQueue["local"],
    ...jaLocalRender["local"],
    ...jaLocalRequirements["local"],
    ...jaLocalSafety["local"],
    ...jaLocalSecretEntry["local"],
    ...jaLocalSessionActions["local"],
    ...jaLocalSessionMessages["local"],
    ...jaLocalSession["local"],
    ...jaLocalSettingChanges["local"],
    ...jaLocalSettingPlans["local"],
    ...jaLocalStart["local"],
    ...jaLocalStatus["local"],
    ...jaLocalTerminal["local"],
    ...jaLocalVerify["local"],
  },
  "screens": {
    ...jaScreensAccountGroups["screens"],
    ...jaScreensApprovalDetail["screens"],
    ...jaScreensApprovals["screens"],
    ...jaScreensAudit["screens"],
    ...jaScreensCloudFederation["screens"],
    ...jaScreensConnectGoogle["screens"],
    ...jaScreensConnectors["screens"],
    ...jaScreensDecision["screens"],
    ...jaScreensDocumentPlaces["screens"],
    ...jaScreensDocuments["screens"],
    ...jaScreensHome["screens"],
    ...jaScreensMe["screens"],
    ...jaScreensMission["screens"],
    ...jaScreensPlugins["screens"],
    ...jaScreensProjectNew["screens"],
    ...jaScreensProjectSettings["screens"],
    ...jaScreensProjects["screens"],
    ...jaScreensSecretTransfer["screens"],
    ...jaScreensSecretValue["screens"],
    ...jaScreensSecrets["screens"],
    ...jaScreensSetup["screens"],
    ...jaScreensSharedDocuments["screens"],
    ...jaScreensStart["screens"],
    ...jaScreensSubPatrols["screens"],
    ...jaScreensTeam["screens"],
    ...jaScreensUsage["screens"],
    ...jaScreensWork["screens"],
  },
  "settings": {
    ...jaSettingsAuthSetup["settings"],
    ...jaSettingsCommon["settings"],
    ...jaSettingsMachines["settings"],
    ...jaSettingsMe["settings"],
    ...jaSettingsNdf["settings"],
    ...jaSettingsSaas["settings"],
    ...jaSettingsTabs["settings"],
    ...jaSettingsTeam["settings"],
  },
};
