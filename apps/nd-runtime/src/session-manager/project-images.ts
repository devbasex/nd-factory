import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type ProjectImageProblem, SESSION_PROBLEM_TEXT_MAX } from "@nd-factory/contracts/rows/local";
import { redact } from "@nd-factory/core/redact";
import { sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { commitSha } from "@nd-factory/contracts/values";
import { z } from "zod";
import { PROJECT_DOCKERFILE_NONE, projectBuildArgs, projectDockerfileDigest, projectImageTag } from "../project-image.ts";
import { contentTag, readSessionFiles, writeImageContext } from "../session-image.ts";
import { authMounts, BuildTimedOut, IMAGE_DIR, LABEL, LONG_MS, PREPARE_RETRY_MS, REPOSITORY_LABEL, SessionFailure, sessionNames, START_MS, Superseded, textOf } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { ImageBuilder, SessionImages } from "./images.ts";

// プロジェクトのイメージ（docs/nd-factory/detail/project-images.md の「プロジェクトのイメージ」）。主リポジトリの Dockerfile を読み、組み立て、使うイメージを選ぶ

/** プロジェクトのイメージの起動の確かめ（project-images.md の「プロジェクトのイメージ」）。セッションの利用者で、会話の道具が起動する */
const PROJECT_IMAGE_CHECK = 'test "$(id -un)" = node && claude --version && ndf --version && tmux -V';
/** 起動の確かめを、一時のコンテナで打つ `docker` の引数 */
export const projectImageCheckArgs = (tag: string): string[] => ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", tag, "sh", "-c", PROJECT_IMAGE_CHECK];
/** 組み立ての失敗の理由に添える、出力の末尾の行の数 */
const PROJECT_BUILD_TAIL_LINES = 20;
/** session.sh の project-dockerfile の答え */
const projectDockerfileAnswer = z.object({ commit: commitSha, dockerfile: z.string().nullable() });
/** 出力を 1 行ずつ伏せ字に通す */
const maskLines = (text: string): string =>
  text
    .split("\n")
    .map((line) => String(redact(line)))
    .join("\n");

/** セッションに使うイメージ。dockerfile はコンテナのラベルに付けるプロジェクトの Dockerfile の要約値、problem は共通のイメージに戻した理由 */
export type ProjectChoice = { readonly image: string; readonly dockerfile: string; readonly problem?: ProjectImageProblem };

/** プロジェクトのイメージの組み立て。同じタグの組み立ては 1 つにまとめ、失敗したタグは覚える */
export function createProjectBuilds(deps: ManagerDeps, host: SessionHost, { build, dropBuildCache }: ImageBuilder, { present }: SessionImages) {
  const { now } = deps;
  const { run, launch } = host;
  /** 組み立て中のプロジェクトのイメージ（タグごと） */
  const projectBuilds = new Map<string, Promise<ProjectImageProblem | null>>();
  /** 組み立てに失敗したプロジェクトのイメージのタグと、時刻と理由 */
  const projectFailures = new Map<string, { readonly at: number; readonly problem: ProjectImageProblem }>();

  /** 組み立ての失敗の理由。出力の末尾の行を、1 行ずつ伏せ字に通してから送る（秘密の形に当たった行だけを伏せ、ほかの行は読めるようにする） */
  const buildProblem = (error: unknown): ProjectImageProblem => {
    const text = error instanceof SessionFailure ? error.text : "";
    const masked = maskLines(text.split("\n").slice(-PROJECT_BUILD_TAIL_LINES).join("\n"));
    return { code: error instanceof BuildTimedOut ? "timed_out" : "build_failed", text: masked.slice(-SESSION_PROBLEM_TEXT_MAX) };
  };
  /**
   * プロジェクトのイメージ `tag` を 2 回に分けて組み立て、起動を確かめる。上限の時間は 2 回を合わせて数える。
   * 1 回目のイメージは、仕上げの段を重ねた後に名前を外す（片付けがラベルで選んで ID で消す）。できなければ理由を返す
   */
  const buildProject = async (tag: string, common: string, dockerfile: string): Promise<ProjectImageProblem | null> => {
    const files = deps.files ?? (await readSessionFiles());
    const stage = `${tag}-project`;
    const context = join(deps.dir, `${IMAGE_DIR}-${contentTag(tag)}`);
    const args = projectBuildArgs(context, common, stage, tag);
    const started = now();
    let problem: ProjectImageProblem | null = null;
    try {
      await build(args.project, undefined, dockerfile);
      await writeImageContext(context, files);
      await build(args.finish, undefined, undefined, Math.max(1, LONG_MS - (now() - started)));
      const checked = await launch(projectImageCheckArgs(tag), START_MS);
      if (checked.code !== 0) {
        problem = { code: "check_failed", text: maskLines(textOf(checked)) };
        await run(["rmi", tag]);
      }
    } catch (error) {
      if (error instanceof Superseded) throw error;
      problem = buildProblem(error);
    } finally {
      await rm(context, { recursive: true, force: true });
      await run(["rmi", stage]).catch(() => undefined);
      await dropBuildCache();
    }
    if (problem !== null) projectFailures.set(tag, { at: now(), problem });
    return problem;
  };
  /**
   * プロジェクトのイメージ `tag` を用意する。あれば使い、同じタグの組み立ては 1 つにまとめる。失敗したタグは、PREPARE_RETRY_MS の間は組み立て直さず、同じ理由を返す
   */
  const ensureProjectImage = async (tag: string, common: string, dockerfile: string): Promise<ProjectImageProblem | null> => {
    if (await present(tag)) return null;
    const failed = projectFailures.get(tag);
    if (failed !== undefined && now() - failed.at < PREPARE_RETRY_MS) return failed.problem;
    let building = projectBuilds.get(tag);
    if (building === undefined) {
      building = buildProject(tag, common, dockerfile).finally(() => projectBuilds.delete(tag));
      projectBuilds.set(tag, building);
    }
    return await building;
  };

  return { ensureProjectImage };
}
export type ProjectBuilds = ReturnType<typeof createProjectBuilds>;

/** 主リポジトリごとの、使うイメージの選び方 */
export function createProjectImages(deps: ManagerDeps, host: SessionHost, { ensureImage, present }: SessionImages, { ensureProjectImage }: ProjectBuilds) {
  const { machineId } = deps;
  const { must, launch, inspect, oneOff } = host;
  /** 最後に読めた、主リポジトリごとのプロジェクトの Dockerfile（無ければ null） */
  const readDockerfiles = new Map<string, string | null>();
  /** 裏の見回りで用意した、プロジェクトのイメージの今のタグ。分からなければ null（片付けでプロジェクトのイメージに触れない） */
  let keptProjects: ReadonlySet<string> | null = null;

  /**
   * 主リポジトリ `repository` の宛て先のブランチの .ndf/session.Dockerfile を、GitHub のログインだけを渡した一時のコンテナで読む。
   * 読めたら覚え、無ければ dockerfile は null。読めなければ null
   */
  const readProjectDockerfile = async (repository: string, auth: string, common: string): Promise<{ readonly dockerfile: string | null } | null> => {
    const result = await launch(oneOff(common, ["--cap-drop", "ALL", ...authMounts(auth, ["gh"])], ["project-dockerfile", repository]), START_MS);
    let answer: unknown = null;
    try {
      answer = result.code === 0 ? JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") : null;
    } catch {
      // 形の違う答えは、読めなかったものとする
    }
    const parsed = projectDockerfileAnswer.safeParse(answer);
    if (!parsed.success) return null;
    const { commit, dockerfile } = parsed.data;
    readDockerfiles.set(repository, dockerfile);
    if (dockerfile !== null) deps.onProjectDockerfile?.({ repository, commit, digest: projectDockerfileDigest(dockerfile) });
    return { dockerfile };
  };
  const projectTagOf = async (common: string, dockerfile: string): Promise<string> => {
    const id = (await must("image_failed", ["image", "inspect", "--format", "{{.Id}}", common])).stdout.trim();
    return projectImageTag(id, dockerfile, deps.files ?? (await readSessionFiles()));
  };

  /**
   * 主リポジトリ `repository` のセッションに使うイメージを選ぶ。Dockerfile が無ければ共通のイメージ `common`。
   * 読めなければ、前に読んだ Dockerfile のイメージが PC にあればそれを使う。用意できなければ共通のイメージにし、理由を添える
   */
  const projectImageOf = async (repository: string, auth: string, common: string): Promise<ProjectChoice> => {
    const fallback: ProjectChoice = { image: common, dockerfile: PROJECT_DOCKERFILE_NONE };
    const unreadable: ProjectChoice = { ...fallback, problem: { code: "unreadable", text: "" } };
    const read = await readProjectDockerfile(repository, auth, common);
    // 読めなければ、前に読んだもの。前にも読めていなければ、あるかどうかも分からない
    const dockerfile = read === null ? readDockerfiles.get(repository) : read.dockerfile;
    if (dockerfile === undefined) return unreadable;
    if (dockerfile === null) return fallback;
    const violations = sessionDockerfileViolations(dockerfile);
    if (violations.length > 0) return { ...fallback, problem: { code: "invalid", text: violations.map(({ line, rule }) => `${line}: ${rule}`).join("\n") } };
    const tag = await projectTagOf(common, dockerfile);
    const chosen: ProjectChoice = { image: tag, dockerfile: projectDockerfileDigest(dockerfile) };
    if (read === null) return (await present(tag)) ? chosen : unreadable;
    const problem = await ensureProjectImage(tag, common, dockerfile);
    return problem === null ? chosen : { ...fallback, problem };
  };
  /**
   * この PC にセッション（停止中を含む）のあるプロジェクトのイメージを、裏で先に用意する。今のタグを覚え、片付けで残す。
   * どれかの Dockerfile を読めなければ、今のタグが分からないので、片付けでプロジェクトのイメージに触れない（null）
   */
  const prepareProjects = async (): Promise<void> => {
    const listed = await must("image_failed", ["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--format", `{{.Label "${REPOSITORY_LABEL}"}}`]);
    const repositories = [...new Set(listed.stdout.split("\n").map((r) => r.trim()).filter((r) => r !== ""))];
    const common = await ensureImage();
    const auth = sessionNames("", machineId).auth;
    // 認証ボリュームは、セッションを始めるときに作る。無ければ読めないので、片付けではプロジェクトのイメージに触れない（マウントで、ラベルの無いボリュームを作らない）
    if (repositories.length > 0 && (await inspect("volume", auth, "shared")) === null) {
      keptProjects = null;
      return;
    }
    const kept = new Set<string>();
    let known = true;
    for (const repository of repositories) {
      const chosen = await projectImageOf(repository, auth, common);
      if (chosen.problem?.code === "unreadable") known = false;
      if (chosen.image !== common) kept.add(chosen.image);
    }
    keptProjects = known ? kept : null;
  };

  return {
    projectImageOf,
    prepareProjects,
    kept: (): ReadonlySet<string> | null => keptProjects,
    /** 今のタグが分からないので、片付けでプロジェクトのイメージに触れない */
    forgetKept: (): void => {
      keptProjects = null;
    },
  };
}
export type ProjectImages = ReturnType<typeof createProjectImages>;
