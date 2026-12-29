import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectImageFound, SessionImagePulled, SessionOutcome } from "@nd-factory/contracts/runtime-channel/session-containers";
import { sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { dropOwnBuildCache } from "../build-cache.ts";
import { projectBuildArgs, projectDockerfileDigest, projectImage, projectImageTag } from "../project-image.ts";
import { exitCodeOf, IMAGE_DIR, LONG_MS, Superseded } from "../session-containers.ts";
import { contentTag, parsePublishedImage, sessionBuildArgs, sessionImageTags, SIDECAR_IMAGE, writeImageContext } from "../session-image.ts";
import type { SessionHost } from "../session-manager/host.ts";
import { BUILD_STALL_MS, buildStepWatch } from "../session-manager/images.ts";
import { type AreaOperations, type DockerOperationDeps, refuse } from "./area.ts";
import { commonImage, hostOf, settled } from "./session-host.ts";

// セッションのイメージの組み立てと取得の、Docker の決めた操作。付ける名前は nd-factory のものだけで、BuildKit の追加の権限（`--allow`）は渡さない

/**
 * 反映のパイプラインが置いたイメージ `published` を、ダイジェストで固定して取り、層のタグ `session` を付ける（session-images.md の「置き場から取る」）。
 * 置き場が無い・中身の要約値が今の層と違う・取れない・取ったもののダイジェストが違うときは、その理由を返す。`onPull` は、取り始めるときに呼ぶ
 */
async function pullPublishedImage(run: SessionHost["run"], published: string | null, session: string, onPull?: () => void): Promise<SessionImagePulled> {
  if (published === null) return { problem: "none" };
  const found = parsePublishedImage(published);
  if (found === null || found.tag !== contentTag(session)) return { problem: "session_image_not_published" };
  const ref = `${found.repository}@${found.digest}`;
  onPull?.();
  try {
    const pulled = await run(["pull", ref], LONG_MS);
    if (pulled.code !== 0) return { problem: "session_image_pull_failed", ...exitCodeOf(pulled) };
    const digests = await run(["image", "inspect", "--format", "{{json .RepoDigests}}", ref]);
    const listed = digests.code === 0 ? (JSON.parse(digests.stdout || "[]") as unknown) : [];
    if (!Array.isArray(listed) || !listed.includes(ref)) {
      await run(["rmi", ref]);
      return { problem: "session_image_digest_mismatch", ...exitCodeOf(digests) };
    }
    const tagged = await run(["tag", ref, session]);
    if (tagged.code !== 0) return { problem: "session_image_pull_failed", ...exitCodeOf(tagged) };
    // ダイジェストの名前だけを外す。イメージは層のタグで残る
    await run(["rmi", ref]);
    return { problem: null };
  } catch (error) {
    if (error instanceof Superseded) throw error;
    return { problem: "session_image_pull_failed" };
  }
}

const stageOf = (tag: string): string => `${tag}-project`;

/** 組み立てる。出力が止まれば `stalled` で返し、始め直すかは頼む側が決める */
const build = async (deps: DockerOperationDeps, args: readonly string[], timeoutMs: number, input?: string, onOutput = deps.onOutput): Promise<SessionOutcome> =>
  await settled(async () => await hostOf(deps).run(["build", ...args], timeoutMs, BUILD_STALL_MS, onOutput, input));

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

/** 通り道から頼まれた取得と組み立ての進み具合を、本体で待っている人へ渡す */
const imageProgress = ({ sessionParts }: DockerOperationDeps) => sessionParts.instructionParts().imageProgress;

export const IMAGE_OPERATIONS = {
  build_cache_drop: async (deps) => await settled(async () => await dropOwnBuildCache(hostOf(deps).run)),
  session_image_pull: async (deps) => await settled(async () => await pullPublishedImage(hostOf(deps).run, deps.sessionParts.published, await commonImage(deps), deps.onPull ?? (() => imageProgress(deps)({ step: null, total: null })))),
  sidecar_image_pull: async (deps) => await settled(async () => await hostOf(deps).run(["pull", SIDECAR_IMAGE], LONG_MS)),
  session_image_build: async (deps, { layer, steps, timeout_ms }) =>
    await withContext(deps, async (context) => await build(deps, sessionBuildArgs(context, sessionImageTags(await deps.sessionParts.files()))[layer], timeout_ms, undefined, steps && buildStepWatch(steps, imageProgress(deps)))),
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
