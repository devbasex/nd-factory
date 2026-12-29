import { createClock } from "@nd-factory/core/clock";
import { type SessionManager, type SessionManagerDeps } from "./session-containers.ts";
import { createSessionHost, type ManagerDeps } from "./session-manager/host.ts";
import { createInstructionQueue } from "./session-manager/queue.ts";
import { createImageBuilder, createSessionImages } from "./session-manager/images.ts";
import { createProjectBuilds, createProjectImages } from "./session-manager/project-images.ts";
import { createImageUpkeep } from "./session-manager/image-upkeep.ts";
import { createContainerFiles } from "./session-manager/container-files.ts";
import { createContainerTools } from "./session-manager/container-tools.ts";
import { createHooks } from "./session-manager/hooks.ts";
import { createStandbys } from "./session-manager/standby.ts";
import { createPlacedLists } from "./session-manager/placed-lists.ts";
import { createPlacedProjects } from "./session-manager/placed-projects.ts";
import { createPlacedPlugins } from "./session-manager/placed-plugins.ts";
import { createCollector } from "./session-manager/collector.ts";
import { createSidecars } from "./session-manager/sidecar.ts";
import { createSecretPlacer } from "./session-manager/secrets.ts";
import { createTokenPlacer } from "./session-manager/tokens.ts";
import { createMaterials } from "./session-manager/materials.ts";
import { createConsultations } from "./session-manager/consultations.ts";
import { createMissionPlacer } from "./session-manager/missions.ts";
import { createContainers } from "./session-manager/container.ts";
import { createPauses } from "./session-manager/pause.ts";
import { createStops } from "./session-manager/stop.ts";
import { createRemoval } from "./session-manager/remove.ts";
import { createPreparation } from "./session-manager/preparation.ts";
import { createStart } from "./session-manager/start.ts";
import { createInstructions } from "./session-manager/instructions.ts";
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

  const builder = createImageBuilder(deps, host);
  const images = createSessionImages(deps, host, builder);
  const projectImages = createProjectImages(deps, host, images, createProjectBuilds(deps, host, builder));
  const upkeep = createImageUpkeep(deps, host, images, projectImages);

  const files = createContainerFiles(deps, host);
  const tools = createContainerTools(deps, host, files);
  const hooks = createHooks(deps, host, files);
  const standbys = createStandbys(deps, host, queue);
  const placedLists = createPlacedLists(deps, host, files);
  const placedProjects = createPlacedProjects(deps, host, queue, files);
  const placedPlugins = createPlacedPlugins(deps, host);
  const secrets = createSecretPlacer(deps, host, queue);
  const tokens = createTokenPlacer(deps, files, secrets);
  const collector = createCollector(deps, host);
  const sidecars = createSidecars(deps, host, secrets);

  const consultations = createConsultations(deps, host, images);
  const pauses = createPauses(host);
  const stops = createStops(deps, host, queue, files, pauses);
  const start = createStart(deps, {
    host, queue, images, projectImages, files, placedLists, placedProjects, placedPlugins, sidecars, secrets, tokens, hooks,
    preparation: createPreparation(deps, host, files, tools, collector),
    containers: createContainers(deps, host, stops),
    materials: createMaterials(deps, host),
    missions: createMissionPlacer(deps, files, tokens),
  });
  const removal = createRemoval(deps, host, images, stops, pauses);
  const instructions = createInstructions(deps, host, queue, files, secrets, { start, stops, pauses, removal, consultations });
  const running = createRunning(deps, host, standbys, secrets);

  return {
    ...running,
    ...createOneOffArgs(deps, host, images),
    missions: consultations.missions,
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
      report: queue.report,
      imageProgress: (progress) => (progress === null ? builder.settle() : builder.advance(progress)),
    },
    giveSecrets: secrets.giveSecrets,
    accept: instructions.accept,
    reports: queue.reports,
    sent: queue.sent,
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
    placeSessionProjects: placedProjects.placeSessionProjects,
    placeSessionPlugins: placedPlugins.placeSessionPlugins,
    placedPlugins: placedPlugins.unreported,
    placedPluginsSent: placedPlugins.sent,
    unplacedPlugins: placedPlugins.unplacedNow,
    keepCollector: collector.keepCollector,
    restoreCollector: collector.restoreCollector,
    removeCollector: collector.removeCollector,
    checkSidecars: sidecars.checkSidecars,
  };
}
