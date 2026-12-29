import type { FoundImage, ImageFound } from "@nd-factory/contracts/runtime-channel/session-containers";
import { COLLECTOR_IMAGE, sessionImageTags, SIDECAR_IMAGE } from "../session-image.ts";
import { sessionNames } from "../session-containers.ts";
import type { AreaOperations, DockerOperationDeps } from "./area.ts";
import { hostOf, PARTS, settled } from "./session-host.ts";

// セッションのコンテナ・ボリューム・イメージの今の姿を読む、Docker の決めた操作。読むだけで、何も変えない

const imageTag = async ({ sessionParts }: DockerOperationDeps, image: FoundImage): Promise<string> => {
  if (image === "sidecar") return SIDECAR_IMAGE;
  if (image === "collector") return COLLECTOR_IMAGE;
  return sessionImageTags(await sessionParts.files())[image];
};

/** 手元のイメージ。無ければ null */
const findImage = async (deps: DockerOperationDeps, image: FoundImage): Promise<ImageFound> => {
  const found = await hostOf(deps).run(["image", "inspect", "--format", "{{.Id}} {{.Created}}", await imageTag(deps, image)]);
  const [id = "", created = ""] = found.stdout.trim().split(" ");
  if (found.code !== 0 || id === "") return null;
  const at = Date.parse(created);
  return { id, created_at: Number.isNaN(at) ? null : at };
};

export const READ_OPERATIONS = {
  docker_ready: async (deps) => await settled(async () => await hostOf(deps).version()),
  session_part_find: async (deps, { session_id, part }) => await settled(async () => await hostOf(deps).inspectContainer(sessionNames(session_id, deps.machineId)[PARTS[part].name], session_id)),
  session_volume_find: async (deps, { session_id, volume }) => await settled(async () => (await hostOf(deps).inspect("volume", sessionNames(session_id, deps.machineId)[volume], session_id)) !== null),
  image_find: async (deps, { image }) => await settled(async () => await findImage(deps, image)),
} satisfies Partial<AreaOperations<"session_containers">>;
