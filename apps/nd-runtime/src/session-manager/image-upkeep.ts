import { PROJECT_IMAGE_NAME } from "../project-image.ts";
import { readSessionFiles, SESSION_IMAGE_LABEL, SESSION_IMAGE_NAMES, sessionImageTags } from "../session-image.ts";
import { exitCodeOf, PREPARE_RETRY_MS, SessionFailure } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { SessionImages } from "./images.ts";
import type { ProjectImages } from "./project-images.ts";

// イメージの裏での用意と片付け（docs/nd-factory/detail/session-images.md の「イメージ」）

/** 裏での用意が済んだ後、イメージの古さを確かめ直す間隔 */
const IMAGE_CHECK_MS = 60 * 60_000;
/** 前の版を片付けるイメージの名前 */
const OWN_IMAGES: readonly string[] = Object.values(SESSION_IMAGE_NAMES);

/** イメージの裏での用意と片付け */
export function createImageUpkeep(deps: ManagerDeps, host: SessionHost, { ensureImage, refreshImage }: SessionImages, projectImages: ProjectImages) {
  const { now, signal } = deps;
  const { run, must, version } = host;
  let prepared: { at: number; ok: boolean } | "running" | null = null;

  /**
   * 前の版のイメージを片付ける（session-images.md の「イメージ」）。消すのは、nd ランタイムの付けた名前（`nd-session` と `nd-session-base`）のタグだけで、
   * 今の版のタグと、停止中を含むどれかのコンテナが使っているイメージのタグは残す。タグで消すので、ほかの名前の付いた同じイメージには触れない
   */
  const pruneImages = async (): Promise<void> => {
    const current = sessionImageTags(deps.files ?? (await readSessionFiles()));
    const projects = projectImages.kept();
    const names = projects === null ? OWN_IMAGES : [...OWN_IMAGES, PROJECT_IMAGE_NAME];
    const listed = await must("image_failed", ["image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}", ...names.flatMap((name) => ["--filter", `reference=${name}`])]);
    const ids = (await must("image_failed", ["ps", "--all", "--no-trunc", "--quiet"])).stdout.split("\n").filter((id) => id !== "");
    const used = new Set(ids.length === 0 ? [] : (await must("image_failed", ["container", "inspect", "--format", "{{.Image}}", ...ids])).stdout.split("\n"));
    const old = listed.stdout.split("\n").flatMap((line) => {
      const [tag = "", id = ""] = line.split(" ");
      const name = tag.slice(0, tag.lastIndexOf(":"));
      const mine = names.includes(name) && !tag.endsWith(":<none>");
      const kept = tag === current.base || tag === current.session || projects?.has(tag) === true || used.has(id);
      return mine && !kept ? [tag] : [];
    });
    if (old.length > 0) await must("image_failed", ["rmi", ...old]);
    // 組み立て直して名前の外れた前のイメージ。使うコンテナが残っているものは Docker が断るので、そのまま残す（ID で消すが、--force は付けない）
    const dangling = await must("image_failed", ["image", "ls", "--no-trunc", "--quiet", "--filter", "dangling=true", "--filter", `label=${SESSION_IMAGE_LABEL}`]);
    const unnamed = [...new Set(dangling.stdout.split("\n").filter((id) => id !== ""))];
    if (unnamed.length > 0) await run(["rmi", ...unnamed]);
  };

  const prepareImage = async (): Promise<void> => {
    // 済んだ後も、IMAGE_CHECK_MS ごとにイメージの古さを確かめ直す
    if (prepared === "running" || (prepared !== null && now() - prepared.at < (prepared.ok ? IMAGE_CHECK_MS : PREPARE_RETRY_MS))) return;
    prepared = "running";
    try {
      if ((await version()) !== "ready") throw new SessionFailure("docker_unavailable", "");
      await ensureImage();
    } catch (error) {
      prepared = { at: now(), ok: false };
      if (signal?.aborted !== true) deps.onProblem("image_prepare_failed", exitCodeOf(error));
      return;
    }
    try {
      await refreshImage();
    } catch (error) {
      // 組み立て直せなくても、今のイメージでセッションを始められる。次に確かめ直すときに試し直す
      if (signal?.aborted !== true) deps.onProblem("image_refresh_failed", exitCodeOf(error));
    }
    try {
      // 共通のイメージを組み立て直した後にも続けて打つので、新しい共通のイメージから作り直す
      await projectImages.prepareProjects();
    } catch (error) {
      // 用意できなくても、始めるセッションが組み立てる。次に確かめ直すときに試し直す
      projectImages.forgetKept();
      if (signal?.aborted !== true) deps.onProblem("project_image_prepare_failed", exitCodeOf(error));
    }
    try {
      await pruneImages();
    } catch (error) {
      // 消せなくても、セッションと更新は止めない。次に起き直したときに試し直す
      if (signal?.aborted !== true) deps.onProblem("image_prune_failed", exitCodeOf(error));
    } finally {
      prepared = { at: now(), ok: true };
    }
  };

  const cleanup = async (): Promise<void> => {
    try {
      await pruneImages();
    } catch (error) {
      if (signal?.aborted !== true) deps.onProblem("image_prune_failed", exitCodeOf(error));
    }
  };

  return { prepareImage, cleanup, preparing: (): boolean => prepared === "running" };
}
