// 翻訳のファイルから scripts/build-messages.ts が作る。手で直さない

import enRest from "./en.json";
import jaRest from "./ja.json";
import jaLocalApproval from "./messages/ja/local/approval.json";
import jaLocalAsk from "./messages/ja/local/ask.json";
import jaLocalControl from "./messages/ja/local/control.json";
import jaLocalEditor from "./messages/ja/local/editor.json";
import jaLocalGithub from "./messages/ja/local/github.json";
import jaLocalList from "./messages/ja/local/list.json";
import jaLocalMachines from "./messages/ja/local/machines.json";
import jaLocalMessage from "./messages/ja/local/message.json";
import jaLocalOutline from "./messages/ja/local/outline.json";
import jaLocalPanel from "./messages/ja/local/panel.json";
import jaLocalQueue from "./messages/ja/local/queue.json";
import jaLocalRender from "./messages/ja/local/render.json";
import jaLocalSafety from "./messages/ja/local/safety.json";
import jaLocalSessionActions from "./messages/ja/local/session-actions.json";
import jaLocalSession from "./messages/ja/local/session.json";
import jaLocalStart from "./messages/ja/local/start.json";
import jaLocalStatus from "./messages/ja/local/status.json";
import jaLocalVerify from "./messages/ja/local/verify.json";
import jaScreensApprovalDetail from "./messages/ja/screens/approval-detail.json";
import jaScreensApprovals from "./messages/ja/screens/approvals.json";
import jaScreensAudit from "./messages/ja/screens/audit.json";
import jaScreensCloudFederation from "./messages/ja/screens/cloud-federation.json";
import jaScreensDecision from "./messages/ja/screens/decision.json";
import jaScreensDocumentPlaces from "./messages/ja/screens/document-places.json";
import jaScreensDocuments from "./messages/ja/screens/documents.json";
import jaScreensHome from "./messages/ja/screens/home.json";
import jaScreensMe from "./messages/ja/screens/me.json";
import jaScreensMission from "./messages/ja/screens/mission.json";
import jaScreensProjectNew from "./messages/ja/screens/project-new.json";
import jaScreensProjectSettings from "./messages/ja/screens/project-settings.json";
import jaScreensSecretTransfer from "./messages/ja/screens/secret-transfer.json";
import jaScreensSecrets from "./messages/ja/screens/secrets.json";
import jaScreensSetup from "./messages/ja/screens/setup.json";
import jaScreensSharedDocuments from "./messages/ja/screens/shared-documents.json";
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
  ...enRest,
};

export const ja = {
  ...jaRest,
  ...jaLocalApproval,
  ...jaLocalAsk,
  ...jaLocalControl,
  ...jaLocalEditor,
  ...jaLocalGithub,
  ...jaLocalList,
  ...jaLocalMachines,
  ...jaLocalMessage,
  ...jaLocalOutline,
  ...jaLocalPanel,
  ...jaLocalQueue,
  ...jaLocalRender,
  ...jaLocalSafety,
  ...jaLocalSessionActions,
  ...jaLocalSession,
  ...jaLocalStart,
  ...jaLocalStatus,
  ...jaLocalVerify,
  ...jaScreensApprovalDetail,
  ...jaScreensApprovals,
  ...jaScreensAudit,
  ...jaScreensCloudFederation,
  ...jaScreensDecision,
  ...jaScreensDocumentPlaces,
  ...jaScreensDocuments,
  ...jaScreensHome,
  ...jaScreensMe,
  ...jaScreensMission,
  ...jaScreensProjectNew,
  ...jaScreensProjectSettings,
  ...jaScreensSecretTransfer,
  ...jaScreensSecrets,
  ...jaScreensSetup,
  ...jaScreensSharedDocuments,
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
  "local": {
    ...jaLocalApproval["local"],
    ...jaLocalAsk["local"],
    ...jaLocalControl["local"],
    ...jaLocalEditor["local"],
    ...jaLocalGithub["local"],
    ...jaLocalList["local"],
    ...jaLocalMachines["local"],
    ...jaLocalMessage["local"],
    ...jaLocalOutline["local"],
    ...jaLocalPanel["local"],
    ...jaLocalQueue["local"],
    ...jaLocalRender["local"],
    ...jaLocalSafety["local"],
    ...jaLocalSessionActions["local"],
    ...jaLocalSession["local"],
    ...jaLocalStart["local"],
    ...jaLocalStatus["local"],
    ...jaLocalVerify["local"],
  },
  "screens": {
    ...jaScreensApprovalDetail["screens"],
    ...jaScreensApprovals["screens"],
    ...jaScreensAudit["screens"],
    ...jaScreensCloudFederation["screens"],
    ...jaScreensDecision["screens"],
    ...jaScreensDocumentPlaces["screens"],
    ...jaScreensDocuments["screens"],
    ...jaScreensHome["screens"],
    ...jaScreensMe["screens"],
    ...jaScreensMission["screens"],
    ...jaScreensProjectNew["screens"],
    ...jaScreensProjectSettings["screens"],
    ...jaScreensSecretTransfer["screens"],
    ...jaScreensSecrets["screens"],
    ...jaScreensSetup["screens"],
    ...jaScreensSharedDocuments["screens"],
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
