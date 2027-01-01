import { createClock } from "@nd-factory/core/clock";
import { type SessionManager, type SessionManagerDeps } from "./session-containers.ts";
import { createSessionHost, type ManagerDeps } from "./session-manager/host.ts";
import { createInstructionQueue } from "./session-manager/queue.ts";
import { createInstructionHandling, type KeptParts } from "./session-manager/instruction-handling.ts";
import { createImageBuilder, createSessionImages } from "./session-manager/images.ts";
import { createProjectBuilds, createProjectImages, createProjectUpkeep } from "./session-manager/project-images.ts";
import { createImageUpkeep } from "./session-manager/image-upkeep.ts";
import { createContainerFiles } from "./session-manager/container-files.ts";
import { createHooks } from "./session-manager/hooks.ts";
import { createStandbys } from "./session-manager/standby.ts";
import { createPlacedLists } from "./session-manager/placed-lists.ts";
import { createPlacedMembers } from "./session-manager/placed-members.ts";
import { createPlacedProjects } from "./session-manager/placed-projects.ts";
import { createPlacedPlugins } from "./session-manager/placed-plugins.ts";
import { createCollector } from "./session-manager/collector.ts";
import { createSidecarChecks } from "./session-manager/sidecar.ts";
import { createSecretPlacer } from "./session-manager/secrets.ts";
import { createTokenPlacer } from "./session-manager/tokens.ts";
import { createValuePlacement } from "./session-manager/value-placement.ts";
import { createOneOffArgs } from "./session-manager/one-off-args.ts";
import { createRunning } from "./session-manager/running.ts";

// フロントからの指示で、セッションのコンテナを作り、止め、起こし直し、消す（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）。
// どの手順も「済んでいれば飛ばす」形で、同じ指示を何度受けても、途中で落ちても、コンテナは 1 つのままになる。
// 登録の token と端末キーは、この部品に渡さない（I29）。触れるのは、自分のラベルの付いたコンテナとボリュームだけ

/** セッションの管理の部品を組み立てる。手順の中身は session-manager/ の下にある */
export function createSessionManager(given: SessionManagerDeps): SessionManager {
  const deps: ManagerDeps = { ...given, now: given.now ?? createClock().epochMs, wait: given.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) };
  const host = createSessionHost(deps);
  const queue = createInstructionQueue(deps);

  const files = createContainerFiles(deps, host);
  const values = createValuePlacement(deps, host, files);
  const hooks = createHooks(deps, host, files);
  const standbys = createStandbys(deps, host, queue);
  const placedLists = createPlacedLists(deps, host, files);
  const placedMembers = createPlacedMembers(deps, host, files);
  const placedProjects = createPlacedProjects(deps, host, queue, files);
  const placedPlugins = createPlacedPlugins(deps, host);
  const secrets = createSecretPlacer(deps, host, queue);
  const tokens = createTokenPlacer(deps, files, values);
  const builder = createImageBuilder(deps, host);

  const images = createSessionImages(deps, host, builder);
  const projectImages = createProjectImages(deps, host, createProjectBuilds(deps, host, builder));
  const kept: KeptParts = {
    masked: secrets.masked,
    maskOf: secrets.maskOf,
    placeForStart: placedPlugins.placeForStart,
    placeReceivedProject: placedProjects.placeReceivedProject,
    forgetPlaced: (sessionId) => {
      placedLists.forget(sessionId);
      placedMembers.forget(sessionId);
    },
    refreshHook: hooks.refreshHook,
  };
  const { instructions, collectorSetup, sidecarMemory } = createInstructionHandling(deps, { operations: host, queue, files, values, images: { ensureImage: images.ensureImage, projectImageOf: projectImages.projectImageOf } }, kept, deps.instructionPart);
  const { entrusted } = instructions;

  const upkeep = createImageUpkeep(deps, host, images, createProjectUpkeep(deps, host, images, projectImages));
  const collector = createCollector(deps, host, collectorSetup);
  const sidecars = createSidecarChecks(deps, host, sidecarMemory);
  const running = createRunning(deps, host, standbys, secrets);

  return {
    ...running,
    ...createOneOffArgs(deps, host, images),
    placeCloudTokens: tokens.renewCloudTokens,
    placeMissionToken: tokens.placeMissionToken,
    placeConnectorProof: tokens.placeConnectorProof,
    maskOf: secrets.maskOf,
    screenMask: secrets.screenMask,
    startOf: instructions.startOf,
    underway: instructions.underway,
    values: {
      takeSecrets: secrets.takeSecrets,
      takeGivenSecrets: secrets.takeGivenSecrets,
      secretsPlaced: (sessionId) => deps.onSecretsPlaced?.(sessionId),
      takeCloudTokens: tokens.takeCloudTokens,
      receivedCloudTokens: tokens.receivedCloudTokens,
      missionApi: () => deps.missionApi?.() ?? null,
    },
    instructionParts: {
      ...deps,
      report: entrusted.receive,
      ensureImage: images.ensureImage,
      projectImageOf: projectImages.projectImageOf,
      kept,
      stopOutput: entrusted.stopOutput,
      onSessionStopped: async (sessionId, isRestarting) => {
        entrusted.stopped(sessionId);
        return (await deps.onSessionStopped?.(sessionId, isRestarting)) ?? null;
      },
      beforeSidecar: async (sessionId) => {
        // 起こすのはコンテナの部分で、強制終了の数を数えるのは本体の見回り
        sidecarMemory.started(sessionId);
        await deps.beforeSidecar?.(sessionId);
      },
    },
    giveSecrets: secrets.giveSecrets,
    accept: instructions.accept,
    reports: queue.reports,
    sent: (reports) => {
      queue.sent(reports);
      entrusted.sent(reports);
    },
    entrusting: entrusted.entrusting,
    idle: queue.idle,
    busy: () => queue.working() || upkeep.preparing(),
    prepareImage: upkeep.prepareImage,
    cleanup: upkeep.cleanup,
    refreshHooks: hooks.refreshHooks,
    keepButlers: standbys.keepButlers,
    standby: standbys.standby,
    wake: standbys.wake,
    placeDocuments: placedLists.placeDocuments,
    placeSessionNumbers: placedLists.placeSessionNumbers,
    placeSessionFeatures: placedLists.placeSessionFeatures,
    membersAsk: placedMembers.membersAsk,
    placeSessionMembers: placedMembers.placeSessionMembers,
    placeSessionProjects: placedProjects.placeSessionProjects,
    placeSessionPlugins: placedPlugins.placeSessionPlugins,
    placedPlugins: placedPlugins.unreported,
    placedPluginsSent: placedPlugins.sent,
    unplacedPlugins: () => placedPlugins.unplacedNow().plugins,
    unplacedPluginsRemaining: () => placedPlugins.unplacedNow().remaining,
    keepCollector: collector.keepCollector,
    restoreCollector: collector.restoreCollector,
    removeCollector: collector.removeCollector,
    checkSidecars: sidecars.checkSidecars,
  };
}
