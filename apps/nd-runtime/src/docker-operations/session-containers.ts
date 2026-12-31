import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import type { SessionOutcome, SessionPart } from "@nd-factory/contracts/runtime-channel/session-containers";
import { readDockerMemory } from "../concurrency.ts";
import { RELAY_ROOT } from "../collect.ts";
import { PROJECT_DOCKERFILE_LABEL, PROJECT_DOCKERFILE_NONE, projectImage } from "../project-image.ts";
import { ASK_SCREEN_ENV, authMounts, CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, hostDiskFile, LONG_MS, RELAY_VOLUME, REPOSITORY_LABEL, sessionNames, sidecarMemory, volume, WORK } from "../session-containers.ts";
import { SIDECAR_DOCKER_CONFIG, SIDECAR_DOCKER_CONFIG_LABEL, SIDECAR_DOCKER_CONFIG_PATH, SIDECAR_DOCKER_CONFIG_VERSION, SIDECAR_IMAGE } from "../session-image.ts";
import type { Names } from "../session-manager/host.ts";
import { SECRETS_TMPFS } from "../session-secrets.ts";
import { placeNarrowIds } from "../sidecar-ids.ts";
import { type AreaOperations, type DockerOperationDeps, SESSION_USER } from "./area.ts";
import { FILE_OPERATIONS, placeFile } from "./session-files.ts";
import { commonImage, DONE, hostOf, mustBeAllowed, mustOwnAuth, mustOwnVolume, partId, settled } from "./session-host.ts";
import { COLLECTOR_OPERATIONS } from "./session-collector.ts";
import { IMAGE_OPERATIONS } from "./session-images.ts";
import { INSTRUCTION_OPERATIONS } from "./session-instructions.ts";
import { ONE_OFF_OPERATIONS } from "./session-one-offs.ts";
import { READ_OPERATIONS } from "./session-reads.ts";
import { STEP_OPERATIONS } from "./session-steps.ts";
import { VALUE_OPERATIONS } from "./session-values.ts";
import { ownSessionId } from "./sessions.ts";

// セッションのコンテナの範囲の、Docker の決めた操作（docs/nd-factory/detail/session-container-operations.md の「セッションのコンテナの決めた操作」）。
// このファイルはコンテナ・サイドカー・ボリュームを作り、始め、止め、消す。読み取り・収集コンテナ・一時のコンテナ・イメージ・手順・ファイル・値・指示の手順が本体に頼むものは、隣のファイルが持つ

/** `docker create` と `docker update` に渡すメモリの上限。スワップは、メモリと同じ量を足す */
const memoryArgs = (memory: number): string[] => ["--memory", String(memory), "--memory-swap", String(memory * 2)];

/** サイドカーを作る `docker` の引数 */
const sidecarArgs = (names: Names, labels: readonly string[], dockerMemory: number | null): string[] => [
  "create",
  "--name",
  names.sidecar,
  ...labels,
  "--label",
  `${SIDECAR_DOCKER_CONFIG_LABEL}=${SIDECAR_DOCKER_CONFIG_VERSION}`,
  // テストが localhost のポートにつなげるよう、セッションのコンテナとネットワークを共有する
  "--network",
  `container:${names.container}`,
  // 特権の無い Docker に要る緩め（サイドカーだけに掛ける）
  ...["seccomp", "apparmor", "systempaths"].flatMap((name) => ["--security-opt", `${name}=unconfined`]),
  "--device",
  "/dev/net/tun",
  // 中の cgroup は使えないので、外から全体に掛ける
  ...memoryArgs(sidecarMemory(dockerMemory)),
  ...volume(names.work, WORK),
  ...volume(names.images, "/home/rootless/.local/share/docker"),
  SIDECAR_IMAGE,
  "dockerd",
  `--host=unix://${WORK}/.nd/run/docker.sock`,
  `--config-file=${SIDECAR_DOCKER_CONFIG_PATH}`,
];

/** 作るコンテナの中身。kind は、開発・ミッション・テーマの相談のどのセッションか */
type SessionContainerSpec = Pick<Extract<DockerOperation, { name: "session_container_create" }>, "session_id" | "repository" | "branch" | "kind" | "secrets"> & { readonly image: string; readonly dockerfile: string };

/** セッションのコンテナを作る `docker` の引数 */
const sessionContainerArgs = (names: Names, labels: readonly string[], spec: SessionContainerSpec): string[] => [
  "create",
  "--name",
  names.container,
  "--hostname",
  names.host,
  ...labels,
  ...(spec.kind === "development" ? [] : ["--label", `${CONSULT_REPO_LABEL}=${spec.repository}`, "--label", `${CONSULT_BRANCH_LABEL}=${spec.branch ?? ""}`]),
  "--label",
  `${REPOSITORY_LABEL}=${spec.repository}`,
  "--label",
  `${PROJECT_DOCKERFILE_LABEL}=${spec.dockerfile}`,
  "--init",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--env",
  `NDF_MACHINE=${names.host}`,
  "--env",
  `ND_RELAY_CONTAINER_NAME=${spec.repository.slice(spec.repository.indexOf("/") + 1)}`,
  "--env",
  `NDF_HOST_DISK_FILE=${hostDiskFile(spec.session_id)}`,
  // テーマの相談では、会話のほかに写しを残さないよう渡さない。シークレットの置き場は、アカウントのものを受け取るミッションのセッションには付ける
  ...(spec.kind === "theme_talk" ? [] : ["--env", ASK_SCREEN_ENV]),
  ...(spec.kind === "development" || spec.secrets ? ["--tmpfs", SECRETS_TMPFS] : []),
  ...volume(names.work, WORK),
  ...authMounts(names.auth),
  ...volume(RELAY_VOLUME, `${RELAY_ROOT}/${spec.session_id}`, `,volume-subpath=${spec.session_id}`),
  spec.image,
];

/** セッションの部品 1 つに打つ操作 */
const onPart =
  (command: readonly string[]) =>
  async (deps: DockerOperationDeps, { session_id, part }: { session_id: string; part: SessionPart }): Promise<SessionOutcome> =>
    await settled(async () => await hostOf(deps).run([...command, await partId(deps, session_id, part)]));

/** セッションの部品 1 つを動かす操作。通常のコンテナを動かせない間は断る */
const onAllowedPart =
  (command: readonly string[]) =>
  async (deps: DockerOperationDeps, params: { session_id: string; part: SessionPart }): Promise<SessionOutcome> =>
    await settled(async () => {
      mustBeAllowed(deps);
      return await onPart(command)(deps, params);
    });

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
      if (memory === null) return null;
      const { inspectContainer, run } = hostOf(deps);
      const fitted = sidecarMemory(memory);
      const found = await inspectContainer(sessionNames(session_id, deps.machineId).sidecar, session_id);
      return found?.memory === fitted ? DONE : await run(["update", ...memoryArgs(fitted), sidecar]);
    }),
  session_part_start: onAllowedPart(["start"]),
  session_part_stop: onPart(["stop"]),
  session_part_remove: onPart(["rm", "--force"]),
  session_part_pause: onPart(["pause"]),
  session_part_unpause: onAllowedPart(["unpause"]),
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

export const OPERATIONS: AreaOperations<"session_containers"> = { ...READ_OPERATIONS, ...CONTAINER_OPERATIONS, ...COLLECTOR_OPERATIONS, ...ONE_OFF_OPERATIONS, ...IMAGE_OPERATIONS, ...STEP_OPERATIONS, ...FILE_OPERATIONS, ...VALUE_OPERATIONS, ...INSTRUCTION_OPERATIONS };
