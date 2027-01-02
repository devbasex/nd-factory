// src/modules/local/parts/ から scripts/build-local-parts.ts が作る。手で直さない

import type { Handler } from "@nd-factory/core/dispatch";
import type { LocalDeps } from "./deps.ts";
import * as acceptanceTests from "./parts/acceptance-tests.ts";
import * as browserConnections from "./parts/browser-connections.ts";
import * as cloudSetups from "./parts/cloud-setups.ts";
import * as cloudTokens from "./parts/cloud-tokens.ts";
import * as connectorProofs from "./parts/connector-proofs.ts";
import * as consultationDiffs from "./parts/consultation-diffs.ts";
import * as contextExtensions from "./parts/context-extensions.ts";
import * as conversations from "./parts/conversations.ts";
import * as devContainers from "./parts/dev-containers.ts";
import * as developmentConfirmations from "./parts/development-confirmations.ts";
import * as editors from "./parts/editors.ts";
import * as firstGuideViews from "./parts/first-guide-views.ts";
import * as githubRequests from "./parts/github-requests.ts";
import * as inputs from "./parts/inputs.ts";
import * as localEnvs from "./parts/local-envs.ts";
import * as machineStatus from "./parts/machine-status.ts";
import * as machines from "./parts/machines.ts";
import * as missionTokens from "./parts/mission-tokens.ts";
import * as ndfAuths from "./parts/ndf-auths.ts";
import * as ndfSettingChanges from "./parts/ndf-setting-changes.ts";
import * as ndfSettings from "./parts/ndf-settings.ts";
import * as ownIssues from "./parts/own-issues.ts";
import * as runTalks from "./parts/run-talks.ts";
import * as secretChecks from "./parts/secret-checks.ts";
import * as secretScans from "./parts/secret-scans.ts";
import * as secretTransfers from "./parts/secret-transfers.ts";
import * as sessionCarries from "./parts/session-carries.ts";
import * as sessionContainers from "./parts/session-containers.ts";
import * as sessionHandoffs from "./parts/session-handoffs.ts";
import * as sessionMessages from "./parts/session-messages.ts";
import * as sessionMoves from "./parts/session-moves.ts";
import * as sessionRefusals from "./parts/session-refusals.ts";
import * as sessionSecrets from "./parts/session-secrets.ts";
import * as settingPlans from "./parts/setting-plans.ts";
import * as settingsBackups from "./parts/settings-backups.ts";
import * as subPatrols from "./parts/sub-patrols.ts";
import * as terminals from "./parts/terminals.ts";

export const machineRoutes = (deps: LocalDeps) => ({
  ...acceptanceTests.machineRoutes(deps),
  ...browserConnections.machineRoutes(deps),
  ...cloudSetups.machineRoutes(deps),
  ...cloudTokens.machineRoutes(deps),
  ...connectorProofs.machineRoutes(deps),
  ...consultationDiffs.machineRoutes(deps),
  ...contextExtensions.machineRoutes(deps),
  ...conversations.machineRoutes(deps),
  ...devContainers.machineRoutes(deps),
  ...editors.machineRoutes(deps),
  ...firstGuideViews.machineRoutes(deps),
  ...githubRequests.machineRoutes(deps),
  ...inputs.machineRoutes(deps),
  ...localEnvs.machineRoutes(deps),
  ...machineStatus.machineRoutes(deps),
  ...missionTokens.machineRoutes(deps),
  ...ndfAuths.machineRoutes(deps),
  ...ndfSettingChanges.machineRoutes(deps),
  ...ndfSettings.machineRoutes(deps),
  ...ownIssues.machineRoutes(deps),
  ...runTalks.machineRoutes(deps),
  ...secretChecks.machineRoutes(deps),
  ...secretScans.machineRoutes(deps),
  ...secretTransfers.machineRoutes(deps),
  ...sessionCarries.machineRoutes(deps),
  ...sessionContainers.machineRoutes(deps),
  ...sessionHandoffs.machineRoutes(deps),
  ...sessionMessages.machineRoutes(deps),
  ...sessionMoves.machineRoutes(deps),
  ...sessionRefusals.machineRoutes(deps),
  ...sessionSecrets.machineRoutes(deps),
  ...settingPlans.machineRoutes(deps),
  ...settingsBackups.machineRoutes(deps),
  ...terminals.machineRoutes(deps),
});

export const handlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  ...acceptanceTests.handlers(deps),
  ...browserConnections.handlers(deps),
  ...cloudSetups.handlers(deps),
  ...consultationDiffs.handlers(deps),
  ...contextExtensions.handlers(deps),
  ...conversations.handlers(deps),
  ...devContainers.handlers(deps),
  ...developmentConfirmations.handlers(deps),
  ...editors.handlers(deps),
  ...firstGuideViews.handlers(deps),
  ...githubRequests.handlers(deps),
  ...inputs.handlers(deps),
  ...localEnvs.handlers(deps),
  ...machineStatus.handlers(deps),
  ...machines.handlers(deps),
  ...ndfAuths.handlers(deps),
  ...ndfSettingChanges.handlers(deps),
  ...ndfSettings.handlers(deps),
  ...ownIssues.handlers(deps),
  ...runTalks.handlers(deps),
  ...secretChecks.handlers(deps),
  ...secretScans.handlers(deps),
  ...secretTransfers.handlers(deps),
  ...sessionContainers.handlers(deps),
  ...sessionHandoffs.handlers(deps),
  ...sessionMessages.handlers(deps),
  ...settingPlans.handlers(deps),
  ...subPatrols.handlers(deps),
  ...terminals.handlers(deps),
});

export const TARGETLESS_OPERATIONS: readonly string[] = [
  ...acceptanceTests.TARGETLESS_OPERATIONS,
  ...browserConnections.TARGETLESS_OPERATIONS,
  ...consultationDiffs.TARGETLESS_OPERATIONS,
  ...contextExtensions.TARGETLESS_OPERATIONS,
  ...conversations.TARGETLESS_OPERATIONS,
  ...devContainers.TARGETLESS_OPERATIONS,
  ...developmentConfirmations.TARGETLESS_OPERATIONS,
  ...editors.TARGETLESS_OPERATIONS,
  ...firstGuideViews.TARGETLESS_OPERATIONS,
  ...githubRequests.TARGETLESS_OPERATIONS,
  ...inputs.TARGETLESS_OPERATIONS,
  ...localEnvs.TARGETLESS_OPERATIONS,
  ...machineStatus.TARGETLESS_OPERATIONS,
  ...machines.TARGETLESS_OPERATIONS,
  ...ndfAuths.TARGETLESS_OPERATIONS,
  ...ndfSettingChanges.TARGETLESS_OPERATIONS,
  ...ndfSettings.TARGETLESS_OPERATIONS,
  ...ownIssues.TARGETLESS_OPERATIONS,
  ...runTalks.TARGETLESS_OPERATIONS,
  ...secretChecks.TARGETLESS_OPERATIONS,
  ...secretScans.TARGETLESS_OPERATIONS,
  ...secretTransfers.TARGETLESS_OPERATIONS,
  ...sessionContainers.TARGETLESS_OPERATIONS,
  ...sessionHandoffs.TARGETLESS_OPERATIONS,
  ...sessionMessages.TARGETLESS_OPERATIONS,
  ...settingPlans.TARGETLESS_OPERATIONS,
  ...terminals.TARGETLESS_OPERATIONS,
];
