import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectImageFound, SessionImagePulled, SessionOutcome } from "@nd-factory/contracts/runtime-channel/session-containers";
import { sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { projectBuildArgs, projectDockerfileDigest, projectImageTag } from "../project-image.ts";
import { IMAGE_DIR, LONG_MS } from "../session-containers.ts";
import { contentTag, sessionBuildArgs, sessionImageTags, SIDECAR_IMAGE, writeImageContext } from "../session-image.ts";
import { BUILD_STALL_MS, pullPublishedImage } from "../session-manager/images.ts";
import { type AreaOperations, type DockerOperationDeps, refuse } from "./area.ts";
import { commonImage, hostOf, projectImage, settled } from "./session-host.ts";

// セッションのイメージの組み立てと取得の、Docker の決めた操作。付ける名前は nd-factory のものだけで、BuildKit の追加の権限（`--allow`）は渡さない

const stageOf = (tag: string): string => `${tag}-project`;

/** 組み立てる。出力が止まれば `stalled` で返し、始め直すかは頼む側が決める */
const build = async (deps: DockerOperationDeps, args: readonly string[], timeoutMs: number, input?: string): Promise<SessionOutcome> =>
  await settled(async () => await hostOf(deps).run(["build", ...args], timeoutMs, BUILD_STALL_MS, deps.onOutput, input));

/** 組み立ての文脈を状態ディレクトリに作り、済んだら消す。並べて組み立てても、文脈は分かれる */
async function withContext<T>({ sessionParts }: DockerOperationDeps, work: (context: string) => Promise<T>): Promise<T> {
  const context = await mkdtemp(join(sessionParts.dir, `${IMAGE_DIR}-`));
  try {
    await writeImageContext(context, await sessionParts.files());
    return await work(context);
  } finally {
    await rm(context, { recursive: true, force: true });
  }
}

export const IMAGE_OPERATIONS = {
  session_image_pull: async (deps) => await settled(async (): Promise<SessionImagePulled> => ({ problem: await pullPublishedImage(hostOf(deps).run, deps.sessionParts.published, await commonImage(deps)) })),
  sidecar_image_pull: async (deps) => await settled(async () => await hostOf(deps).run(["pull", SIDECAR_IMAGE], LONG_MS)),
  session_image_build: async (deps, { layer, timeout_ms }) =>
    await withContext(deps, async (context) => await build(deps, sessionBuildArgs(context, sessionImageTags(await deps.sessionParts.files()))[layer], timeout_ms)),
  project_image_find: async (deps, { dockerfile }) =>
    await settled(async (): Promise<ProjectImageFound> => {
      const { must, run } = hostOf(deps);
      const id = (await must("image_failed", ["image", "inspect", "--format", "{{.Id}}", await commonImage(deps)])).stdout.trim();
      const tag = projectImageTag(id, dockerfile, await deps.sessionParts.files());
      return { image: contentTag(tag), dockerfile: projectDockerfileDigest(dockerfile), present: (await run(["image", "inspect", tag])).code === 0 };
    }),
  project_image_build: async (deps, { image, dockerfile, timeout_ms }) => {
    if (sessionDockerfileViolations(dockerfile).length > 0) refuse("プロジェクトの Dockerfile の決まりに合いません");
    const tag = projectImage(image);
    // 文脈は渡さず、Dockerfile だけを標準入力で渡す
    return await build(deps, projectBuildArgs("", await commonImage(deps), stageOf(tag), tag).project, timeout_ms, dockerfile);
  },
  project_image_finish: async (deps, { image, timeout_ms }) => {
    const tag = projectImage(image);
    return await withContext(deps, async (context) => await build(deps, projectBuildArgs(context, "", stageOf(tag), tag).finish, timeout_ms));
  },
  project_image_remove: async (deps, { image, stage }) => await settled(async () => await hostOf(deps).run(["rmi", stage ? stageOf(projectImage(image)) : projectImage(image)])),
} satisfies Partial<AreaOperations<"session_containers">>;
