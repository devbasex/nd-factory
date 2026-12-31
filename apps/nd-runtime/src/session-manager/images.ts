import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { buildCacheDropped, sessionImagePulled } from "@nd-factory/contracts/runtime-channel/session-containers";
import { IMAGE_MAX_AGE_MS, readSessionFiles, sessionImageTags } from "../session-image.ts";
import { buildStepIn, buildSteps, BuildTimedOut, exitCodeOf, type ImageProgress, LONG_MS, SessionFailure, Stalled, textOf } from "../session-containers.ts";
import type { InstructionDeps, SessionOperations } from "./host.ts";

// セッションのイメージの用意（docs/nd-factory/detail/session-images.md の「イメージ」）。置き場から取るか、この PC で組み立てる

/** イメージの組み立ての出力がこの長さ進まなければ、止まったとみて打ち切る */
export const BUILD_STALL_MS = 120_000;
/** 止まった組み立てを始め直す回数 */
const BUILD_RETRIES = 1;

/** イメージを組み立てる決めた操作 */
type BuildOperation = Extract<DockerOperation, { name: "session_image_build" | "project_image_build" | "project_image_finish" }>;

/** 組み立てる Dockerfile の前にある段の数と、全体の段の数 */
type BuildSteps = { readonly offset: number; readonly total: number };

/** 組み立ての出力から段の番号を拾い、前に組み立てた Dockerfile の段の数を足して知らせる */
export function buildStepWatch({ offset, total }: BuildSteps, onStep: (progress: ImageProgress) => void): (text: string) => void {
  let tail = "";
  return (text) => {
    tail = `${tail}${text}`.slice(-4_000);
    const step = buildStepIn(tail);
    if (step !== null) onStep({ step: Math.min(total, offset + Math.max(0, step - 1)), total });
  };
}

/** イメージの組み立てと、その進み具合 */
export function createImageBuilder(deps: InstructionDeps, host: SessionOperations) {
  const { signal } = deps;
  const { ask, operate } = host;
  /** 組み立てを待っている人と、最後の進み具合（後から待ち始めた人にもすぐ渡す） */
  const imageWatchers = new Set<(progress: ImageProgress) => void>();
  let imageProgress: ImageProgress | null = null;

  const progress = (next: ImageProgress): void => {
    imageProgress = next;
    for (const watcher of imageWatchers) watcher(next);
  };
  /** 前に進んだときだけ知らせる。段の数の分からない前（取り始めたとき）からは、0 段目も進んだと数える */
  const advance = (next: ImageProgress): void => {
    if (next.step === null || next.step > (imageProgress?.step ?? -1)) progress(next);
  };

  /**
   * 1 つの Dockerfile を組み立てる。出力が止まれば、子のプロセスまで止めて 1 回だけ始め直し、それでも止まるか操作の `timeout_ms` を過ぎれば理由を添えて失敗にする。
   * `steps` があれば、進み具合を知らせる
   */
  const build = async (operation: BuildOperation, steps?: BuildSteps): Promise<void> => {
    const onOutput = steps === undefined ? () => undefined : buildStepWatch(steps, advance);
    for (let tries = 0; ; tries += 1) {
      try {
        const result = await operate(operation, { onOutput });
        // 124 は、決めた操作の `docker` が時間切れに付ける終了コード
        if (result.code === 124) throw new BuildTimedOut("image_failed", `イメージの組み立てが ${Math.ceil(operation.timeout_ms / 60_000)} 分で終わらなかったので止めました`, result.code);
        if (result.code !== 0) throw new SessionFailure("image_failed", textOf(result), result.code);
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
    const failed = await ask(buildCacheDropped, { name: "build_cache_drop" }).catch(exitCodeOf);
    if (failed !== null && signal?.aborted !== true) deps.onProblem("build_cache_not_dropped", failed);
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
    advance,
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

/** セッションの共通のイメージ */
export function createSessionImages(deps: InstructionDeps, host: SessionOperations, builder: ImageBuilder) {
  const { now } = deps;
  const { ask, findImage } = host;
  const { build, dropBuildCache, progress } = builder;
  /** 置いてあるイメージを取れたか。取れなければ理由を記録に残し、呼ぶ側が組み立てに戻る */
  const pullPublished = async (): Promise<boolean> => {
    const { problem, ...failed } = await ask(sessionImagePulled, { name: "session_image_pull" }, { onPull: () => progress({ step: null, total: null }) });
    if (problem !== null && problem !== "none") deps.onProblem(problem, failed);
    return problem === null;
  };
  let image: Promise<string> | null = null;

  const present = async (tag: "base" | "session"): Promise<boolean> => (await findImage(tag)) !== null;
  const buildImage = async (): Promise<string> => {
    const files = deps.files ?? (await readSessionFiles());
    const tags = sessionImageTags(files);
    if (await present("session")) return tags.session;
    if (await pullPublished()) return tags.session;
    try {
      const base = !(await present("base"));
      const offset = base ? buildSteps(files["base.Dockerfile"]) : 0;
      const total = offset + buildSteps(files.Dockerfile);
      progress({ step: 0, total });
      if (base) await build({ name: "session_image_build", layer: "base", timeout_ms: LONG_MS }, { offset: 0, total });
      await build({ name: "session_image_build", layer: "session", timeout_ms: LONG_MS }, { offset, total });
    } finally {
      await dropBuildCache();
    }
    return tags.session;
  };
  /**
   * 組み立ててから IMAGE_MAX_AGE_MS が過ぎたセッションのイメージを、土台から最新で組み立て直し、同じタグに付け替える（session-images.md の「古くならないようにする」）。
   * 組み立てる間も、始めるセッションは今のイメージを使う。前のイメージは、使うコンテナが無くなってから片付ける
   */
  const refreshImage = async (): Promise<void> => {
    const made = (await findImage("session"))?.created_at ?? null;
    if (made === null || now() - made < IMAGE_MAX_AGE_MS) return;
    try {
      await build({ name: "session_image_build", layer: "base", timeout_ms: LONG_MS });
      await build({ name: "session_image_build", layer: "session", timeout_ms: LONG_MS });
    } finally {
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
    return (await present("session")) ? session : null;
  };

  return { refreshImage, ensureImage, presentImage };
}
export type SessionImages = ReturnType<typeof createSessionImages>;
