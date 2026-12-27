import type { SessionOutcome, SessionPart } from "@nd-factory/contracts/runtime-channel/session-containers";
import { readDockerMemory } from "../concurrency.ts";
import { PROJECT_DOCKERFILE_NONE } from "../project-image.ts";
import { LONG_MS, sessionNames, sidecarMemory } from "../session-containers.ts";
import { SIDECAR_DOCKER_CONFIG, SIDECAR_DOCKER_CONFIG_PATH } from "../session-image.ts";
import { sessionContainerArgs } from "../session-manager/container.ts";
import { memoryArgs, sidecarArgs } from "../session-manager/sidecar.ts";
import { placeNarrowIds } from "../sidecar-ids.ts";
import { type AreaOperations, type DockerOperationDeps, ownContainerId, refuse, SESSION_USER } from "./area.ts";
import { FILE_OPERATIONS, placeFile } from "./session-files.ts";
import { commonImage, DONE, hostOf, mustBeAllowed, mustOwnAuth, mustOwnVolume, projectImage, settled } from "./session-host.ts";
import { IMAGE_OPERATIONS } from "./session-images.ts";
import { ONE_OFF_OPERATIONS } from "./session-one-offs.ts";
import { VALUE_OPERATIONS } from "./session-values.ts";
import { ownSessionId } from "./sessions.ts";

// セッションのコンテナの範囲の、Docker の決めた操作（docs/nd-factory/detail/session-containers.md の「セッションのコンテナの決めた操作」）。
// このファイルはコンテナ・サイドカー・ボリュームを作り、始め、止め、消す。一時のコンテナ・イメージ・ファイル・値は、隣のファイルが持つ

/** セッションの部品の、コンテナの名前とラベルの役目 */
const PARTS = { session: { name: "container", role: "session" }, sidecar: { name: "sidecar", role: "docker" } } as const satisfies Record<SessionPart, object>;

const partId = async (deps: DockerOperationDeps, sessionId: string, part: SessionPart): Promise<string> =>
  (await ownContainerId(deps, sessionNames(sessionId, deps.machineId)[PARTS[part].name], PARTS[part].role)) ?? refuse("このマシンのセッションのコンテナではありません");

/** セッションの部品 1 つに打つ操作 */
const onPart =
  (command: readonly string[]) =>
  async (deps: DockerOperationDeps, { session_id, part }: { session_id: string; part: SessionPart }): Promise<SessionOutcome> =>
    await settled(async () => await hostOf(deps).run([...command, await partId(deps, session_id, part)]));

const CONTAINER_OPERATIONS = {
  session_container_create: async (deps, { session_id, project_image, ...spec }) =>
    await settled(async () => {
      mustBeAllowed(deps);
      const { ensureVolume, labels, launch } = hostOf(deps);
      const names = sessionNames(session_id, deps.machineId);
      await mustOwnAuth(deps);
      await ensureVolume(names.work, session_id);
      const image = project_image === null ? await commonImage(deps) : projectImage(project_image.image);
      return await launch(sessionContainerArgs(names, labels(session_id, "session"), { ...spec, session_id, image, dockerfile: project_image?.dockerfile ?? PROJECT_DOCKERFILE_NONE }));
    }),
  sidecar_create: async (deps, { session_id }) =>
    await settled(async () => {
      mustBeAllowed(deps);
      const { ensureVolume, labels, launch } = hostOf(deps);
      const names = sessionNames(session_id, deps.machineId);
      // ネットワークを共有する相手
      await ownSessionId(deps, session_id);
      await mustOwnVolume(deps, names.work, session_id);
      await ensureVolume(names.images, session_id);
      return await launch(sidecarArgs(names, labels(session_id, "docker"), await readDockerMemory(deps.docker, deps.signal)), LONG_MS);
    }),
  sidecar_settings_place: async (deps, { session_id, narrow_ids }) =>
    await settled(async () => {
      const sidecar = await partId(deps, session_id, "sidecar");
      const placed = await placeFile(deps, session_id, SIDECAR_DOCKER_CONFIG_PATH, SIDECAR_DOCKER_CONFIG, SESSION_USER);
      if (placed.code !== 0 || !narrow_ids) return placed;
      return (await placeNarrowIds(hostOf(deps).run, sidecar)) ?? placed;
    }),
  sidecar_memory_fit: async (deps, { session_id }) =>
    await settled(async () => {
      const sidecar = await partId(deps, session_id, "sidecar");
      const memory = await readDockerMemory(deps.docker, deps.signal);
      return memory === null ? null : await hostOf(deps).run(["update", ...memoryArgs(sidecarMemory(memory)), sidecar]);
    }),
  session_part_start: async (deps, params) =>
    await settled(async () => {
      mustBeAllowed(deps);
      return await onPart(["start"])(deps, params);
    }),
  session_part_stop: onPart(["stop"]),
  session_part_remove: onPart(["rm", "--force"]),
  exchange_volume_create: async (deps, { session_id }) =>
    await settled(async () => {
      await hostOf(deps).ensureVolume(sessionNames(session_id, deps.machineId).exchange, session_id);
      return DONE;
    }),
  session_volume_remove: async (deps, { session_id, volume }) =>
    await settled(async () => {
      const { inspect, run } = hostOf(deps);
      const name = sessionNames(session_id, deps.machineId)[volume];
      return (await inspect("volume", name, session_id)) === null ? DONE : await run(["volume", "rm", name]);
    }),
} satisfies Partial<AreaOperations<"session_containers">>;

export const OPERATIONS: AreaOperations<"session_containers"> = { ...CONTAINER_OPERATIONS, ...ONE_OFF_OPERATIONS, ...IMAGE_OPERATIONS, ...FILE_OPERATIONS, ...VALUE_OPERATIONS };
