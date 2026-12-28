import type { CollectorFound } from "@nd-factory/contracts/runtime-channel/session-containers";
import { RELAY_ROOT } from "../collect.ts";
import { FORMER_COLLECTOR_IMAGE, LONG_MS, RELAY_VOLUME, SessionFailure, textOf, volume } from "../session-containers.ts";
import { COLLECTOR_IMAGE } from "../session-image.ts";
import { missing } from "../session-manager/host.ts";
import { type AreaOperations, type DockerOperationDeps, refuse } from "./area.ts";
import { hostOf, mustBeAllowed, settled } from "./session-host.ts";

// 会話ログの収集コンテナ（docs/operations/nd-runtime-setup.md）の、Docker の決めた操作。名前とイメージは本体が決める。作り直すかの判断は session-manager/collector.ts が持つ

const collectorArgs = (name: string): string[] => ["run", "--detach", "--name", name, "--restart", "no", "--network", "none", ...volume(RELAY_VOLUME, RELAY_ROOT), COLLECTOR_IMAGE, "sh", "-c", `chmod 1777 ${RELAY_ROOT} && mkdir -p /opt/nd-runtime && exec sleep infinity`];

const findCollector = async (deps: DockerOperationDeps): Promise<CollectorFound> => {
  const state = await hostOf(deps).run(["container", "inspect", "--format", "{{.State.Running}} {{.Image}} {{.Config.Image}}", deps.sessionParts.collectorName]);
  if (state.code !== 0) {
    if (missing(state)) return null;
    throw new SessionFailure("docker_unavailable", textOf(state), state.code);
  }
  const [running, image = "", from] = state.stdout.trim().split(" ");
  return { running: running === "true", image_id: image, own_image: from === COLLECTOR_IMAGE || from === FORMER_COLLECTOR_IMAGE };
};

export const COLLECTOR_OPERATIONS = {
  collector_image_pull: async (deps) => await settled(async () => await hostOf(deps).run(["pull", COLLECTOR_IMAGE], LONG_MS)),
  collector_find: async (deps) => await settled(async () => await findCollector(deps)),
  collector_create: async (deps) =>
    await settled(async () => {
      mustBeAllowed(deps);
      return await hostOf(deps).launch(collectorArgs(deps.sessionParts.collectorName), LONG_MS);
    }),
  collector_start: async (deps) =>
    await settled(async () => {
      mustBeAllowed(deps);
      return await hostOf(deps).run(["start", deps.sessionParts.collectorName]);
    }),
  collector_remove: async (deps) =>
    await settled(async () => {
      if ((await findCollector(deps))?.own_image !== true) return refuse("nd ランタイムの収集コンテナではありません");
      return await hostOf(deps).run(["rm", "--force", deps.sessionParts.collectorName]);
    }),
} satisfies Partial<AreaOperations<"session_containers">>;
