import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { SessionImagePulled } from "@nd-factory/contracts/runtime-channel/session-containers";
import { dropOwnBuildCache } from "../build-cache.ts";
import { contentTag, IMAGE_MAX_AGE_MS, parsePublishedImage, PUBLISHED_SESSION_IMAGE, readSessionFiles, sessionBuildArgs, sessionImageTags, writeImageContext } from "../session-image.ts";
import { buildStepIn, buildSteps, BuildTimedOut, IMAGE_DIR, type ImageProgress, LONG_MS, SessionFailure, Stalled, Superseded, textOf } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";

// セッションのイメージの用意（docs/nd-factory/detail/session-images.md の「イメージ」）。置き場から取るか、この PC で組み立てる

/** イメージの組み立ての出力がこの長さ進まなければ、止まったとみて打ち切る */
export const BUILD_STALL_MS = 120_000;
/** 止まった組み立てを始め直す回数 */
const BUILD_RETRIES = 1;

/** イメージの組み立てと、その進み具合 */
export function createImageBuilder(deps: ManagerDeps, host: SessionHost) {
  const { signal } = deps;
  const { run } = host;
  /** 組み立てを待っている人と、最後の進み具合（後から待ち始めた人にもすぐ渡す） */
  const imageWatchers = new Set<(progress: ImageProgress) => void>();
  let imageProgress: ImageProgress | null = null;

  const progress = (next: ImageProgress): void => {
    imageProgress = next;
    for (const watcher of imageWatchers) watcher(next);
  };

  /**
   * 1 つの Dockerfile を組み立てる。出力が止まれば、子のプロセスまで止めて 1 回だけ始め直し、それでも止まるか `timeoutMs` を過ぎれば理由を添えて失敗にする。
   * `steps` があれば、出力の段の番号に `offset`（前に組み立てた Dockerfile の段の数）を足して、進み具合を知らせる。戻る向きには知らせない。`input` は標準入力で渡す Dockerfile
   */
  const build = async (args: readonly string[], steps?: { readonly offset: number; readonly total: number }, input?: string, timeoutMs = LONG_MS): Promise<void> => {
    let tail = "";
    const onOutput = (text: string): void => {
      tail = `${tail}${text}`.slice(-4_000);
      const step = buildStepIn(tail);
      if (step === null || steps === undefined) return;
      const { offset, total } = steps;
      const at = Math.min(total, offset + Math.max(0, step - 1));
      if (at > (imageProgress?.step ?? 0)) progress({ step: at, total });
    };
    for (let tries = 0; ; tries += 1) {
      try {
        const result = await run(["build", ...args], timeoutMs, BUILD_STALL_MS, onOutput, input);
        // 124 は、run が時間切れに付ける終了コード
        if (result.code === 124) throw new BuildTimedOut("image_failed", `イメージの組み立てが ${Math.ceil(timeoutMs / 60_000)} 分で終わらなかったので止めました`);
        if (result.code !== 0) throw new SessionFailure("image_failed", textOf(result));
        return;
      } catch (error) {
        if (!(error instanceof Stalled)) throw error;
        if (tries >= BUILD_RETRIES) throw new BuildTimedOut("image_failed", `イメージの組み立てが ${BUILD_STALL_MS / 1000} 秒進まなかったので、${BUILD_RETRIES + 1} 回止めました`);
        deps.onProblem("image_build_stalled");
      }
    }
  };
  /** 組み立てが PC の Docker に残したビルドキャッシュを消す。消せなくても、組み立てたイメージは使えるので、理由だけを残して進める */
  const dropBuildCache = async (): Promise<void> => {
    const dropped = await dropOwnBuildCache(run).catch(() => false);
    if (!dropped && signal?.aborted !== true) deps.onProblem("build_cache_not_dropped");
  };

  /** `work` が済むまで、組み立ての進み具合を `onImage` へ渡す */
  const watched = async <T>(onImage: (progress: ImageProgress) => void, work: Promise<T>): Promise<T> => {
    // 組み立ての途中から待ち始めたら、今の進み具合をすぐ渡す
    if (imageProgress !== null) onImage(imageProgress);
    imageWatchers.add(onImage);
    try {
      return await work;
    } finally {
      imageWatchers.delete(onImage);
    }
  };

  return {
    progress,
    build,
    dropBuildCache,
    watched,
    /** 組み立てが終わったので、進み具合を忘れる */
    settle: (): void => {
      imageProgress = null;
    },
  };
}
export type ImageBuilder = ReturnType<typeof createImageBuilder>;

/**
 * 反映のパイプラインが置いたイメージ `published` を、ダイジェストで固定して取り、層のタグ `session` を付ける（session-images.md の「置き場から取る」）。
 * 置き場が無い・中身の要約値が今の層と違う・取れない・取ったもののダイジェストが違うときは、その理由を返す。`onPull` は、取り始めるときに呼ぶ
 */
export async function pullPublishedImage(run: SessionHost["run"], published: string | null, session: string, onPull?: () => void): Promise<SessionImagePulled["problem"]> {
  if (published === null) return "none";
  const found = parsePublishedImage(published);
  if (found === null || found.tag !== contentTag(session)) return "session_image_not_published";
  const ref = `${found.repository}@${found.digest}`;
  onPull?.();
  try {
    if ((await run(["pull", ref], LONG_MS)).code !== 0) return "session_image_pull_failed";
    const digests = await run(["image", "inspect", "--format", "{{json .RepoDigests}}", ref]);
    const listed = digests.code === 0 ? (JSON.parse(digests.stdout || "[]") as unknown) : [];
    if (!Array.isArray(listed) || !listed.includes(ref)) {
      await run(["rmi", ref]);
      return "session_image_digest_mismatch";
    }
    if ((await run(["tag", ref, session])).code !== 0) return "session_image_pull_failed";
    // ダイジェストの名前だけを外す。イメージは層のタグで残る
    await run(["rmi", ref]);
    return null;
  } catch (error) {
    if (error instanceof Superseded) throw error;
    return "session_image_pull_failed";
  }
}

/** セッションの共通のイメージ */
export function createSessionImages(deps: ManagerDeps, host: SessionHost, builder: ImageBuilder) {
  const { now } = deps;
  const { run } = host;
  const { build, dropBuildCache, progress } = builder;
  /** 置いてあるイメージを取れたか。取れなければ理由を記録に残し、呼ぶ側が組み立てに戻る */
  const pullPublished = async (session: string): Promise<boolean> => {
    const published = deps.published === undefined ? PUBLISHED_SESSION_IMAGE : deps.published;
    const problem = await pullPublishedImage(run, published, session, () => progress({ step: null, total: null }));
    if (problem !== null && problem !== "none") deps.onProblem(problem);
    return problem === null;
  };
  let image: Promise<string> | null = null;

  const present = async (tag: string): Promise<boolean> => (await run(["image", "inspect", tag])).code === 0;
  /** イメージを組み立てた時刻（ミリ秒）。無いか読めなければ null */
  const created = async (tag: string): Promise<number | null> => {
    const result = await run(["image", "inspect", "--format", "{{.Created}}", tag]);
    const at = result.code === 0 ? Date.parse(result.stdout.trim()) : Number.NaN;
    return Number.isNaN(at) ? null : at;
  };

  const buildImage = async (): Promise<string> => {
    const files = deps.files ?? (await readSessionFiles());
    const tags = sessionImageTags(files);
    if (await present(tags.session)) return tags.session;
    if (await pullPublished(tags.session)) return tags.session;
    const context = join(deps.dir, IMAGE_DIR);
    await writeImageContext(context, files);
    try {
      const base = !(await present(tags.base));
      const offset = base ? buildSteps(files["base.Dockerfile"]) : 0;
      const total = offset + buildSteps(files.Dockerfile);
      progress({ step: 0, total });
      const args = sessionBuildArgs(context, tags);
      if (base) await build(args.base, { offset: 0, total });
      await build(args.session, { offset, total });
    } finally {
      await rm(context, { recursive: true, force: true });
      await dropBuildCache();
    }
    return tags.session;
  };
  /**
   * 組み立ててから IMAGE_MAX_AGE_MS が過ぎたセッションのイメージを、土台から最新で組み立て直し、同じタグに付け替える（session-images.md の「古くならないようにする」）。
   * 組み立てる間も、始めるセッションは今のイメージを使う。前のイメージは、使うコンテナが無くなってから片付ける
   */
  const refreshImage = async (): Promise<void> => {
    const files = deps.files ?? (await readSessionFiles());
    const tags = sessionImageTags(files);
    const made = await created(tags.session);
    if (made === null || now() - made < IMAGE_MAX_AGE_MS) return;
    const context = join(deps.dir, `${IMAGE_DIR}-refresh`);
    await writeImageContext(context, files);
    try {
      const args = sessionBuildArgs(context, tags);
      await build(args.base);
      await build(args.session);
    } finally {
      await rm(context, { recursive: true, force: true });
      await dropBuildCache();
    }
  };

  /** 同時に始めた 2 つのセッションが、同じイメージを 2 回組み立てない */
  const ensureImage = async (onImage?: (progress: ImageProgress) => void): Promise<string> => {
    image ??= buildImage().finally(() => {
      image = null;
      builder.settle();
    });
    return await (onImage === undefined ? image : builder.watched(onImage, image));
  };

  /** 用意のできているイメージのタグ。まだ無ければ null（組み立てない） */
  const presentImage = async (): Promise<string | null> => {
    const { session } = sessionImageTags(deps.files ?? (await readSessionFiles()));
    return (await run(["image", "inspect", session])).code === 0 ? session : null;
  };

  return { present, refreshImage, ensureImage, presentImage };
}
export type SessionImages = ReturnType<typeof createSessionImages>;
