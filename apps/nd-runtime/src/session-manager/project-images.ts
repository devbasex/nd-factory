import { type ProjectImageProblem, SESSION_PROBLEM_TEXT_MAX } from "@nd-factory/contracts/rows/local";
import { type ProjectImageFound, projectImageFound, type ProjectImageRef } from "@nd-factory/contracts/runtime-channel/session-containers";
import { sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { commitSha } from "@nd-factory/contracts/values";
import { z } from "zod";
import { projectDockerfileDigest, projectImage } from "../project-image.ts";
import { BuildTimedOut, LABEL, LONG_MS, maskLines, PREPARE_RETRY_MS, REPOSITORY_LABEL, SessionFailure, sessionNames, Superseded, textOf } from "../session-containers.ts";
import type { InstructionDeps, ManagerDeps, SessionHost, SessionOperations } from "./host.ts";
import type { ImageBuilder, SessionImages } from "./images.ts";

// プロジェクトのイメージ（docs/nd-factory/detail/project-images.md の「プロジェクトのイメージ」）。主リポジトリの Dockerfile を読み、組み立て、使うイメージを選ぶ

/** 組み立ての失敗の理由に添える、出力の末尾の行の数 */
const PROJECT_BUILD_TAIL_LINES = 20;
/** session.sh の project-dockerfile の答え */
const projectDockerfileAnswer = z.object({ commit: commitSha, dockerfile: z.string().nullable() });

/** セッションに使うイメージ。project はプロジェクトのイメージと、コンテナのラベルに付ける Dockerfile の要約値（null なら共通のイメージ）、problem は共通のイメージに戻した理由 */
export type ProjectChoice = { readonly project: ProjectImageRef | null; readonly problem?: ProjectImageProblem };

/** プロジェクトのイメージの組み立て。同じイメージの組み立ては 1 つにまとめ、失敗したイメージは覚える */
export function createProjectBuilds(deps: InstructionDeps, { operate }: SessionOperations, { build, dropBuildCache }: ImageBuilder) {
  const { now } = deps;
  /** 組み立て中のプロジェクトのイメージ（要約値ごと） */
  const projectBuilds = new Map<string, Promise<ProjectImageProblem | null>>();
  /** 組み立てに失敗したプロジェクトのイメージの要約値と、時刻と理由 */
  const projectFailures = new Map<string, { readonly at: number; readonly problem: ProjectImageProblem }>();

  /** 組み立ての失敗の理由。出力の末尾の行を、1 行ずつ伏せ字に通してから送る（秘密の形に当たった行だけを伏せ、ほかの行は読めるようにする） */
  const buildProblem = (error: unknown): ProjectImageProblem => {
    const text = error instanceof SessionFailure ? error.text : "";
    const masked = maskLines(text.split("\n").slice(-PROJECT_BUILD_TAIL_LINES).join("\n"));
    return { code: error instanceof BuildTimedOut ? "timed_out" : "build_failed", text: masked.slice(-SESSION_PROBLEM_TEXT_MAX) };
  };
  /**
   * プロジェクトのイメージ `image` を 2 回に分けて組み立て、起動を確かめる。上限の時間は 2 回を合わせて数える。
   * 1 回目のイメージは、仕上げの段を重ねた後に名前を外す（片付けがラベルで選んで ID で消す）。できなければ理由を返す
   */
  const buildProject = async (image: string, dockerfile: string): Promise<ProjectImageProblem | null> => {
    const started = now();
    let problem: ProjectImageProblem | null = null;
    try {
      await build({ name: "project_image_build", image, dockerfile, timeout_ms: LONG_MS });
      await build({ name: "project_image_finish", image, timeout_ms: Math.max(1, LONG_MS - (now() - started)) });
      const checked = await operate({ name: "one_off_run", task: { kind: "project_image_check", image } });
      if (checked.code !== 0) {
        problem = { code: "check_failed", text: maskLines(textOf(checked)) };
        await operate({ name: "project_image_remove", image, stage: false });
      }
    } catch (error) {
      if (error instanceof Superseded) throw error;
      problem = buildProblem(error);
    } finally {
      await operate({ name: "project_image_remove", image, stage: true }).catch(() => undefined);
      await dropBuildCache();
    }
    if (problem !== null) projectFailures.set(image, { at: now(), problem });
    return problem;
  };
  /**
   * プロジェクトのイメージを用意する。あれば使い、同じイメージの組み立ては 1 つにまとめる。失敗したイメージは、PREPARE_RETRY_MS の間は組み立て直さず、同じ理由を返す
   */
  const ensureProjectImage = async ({ image, present }: ProjectImageFound, dockerfile: string): Promise<ProjectImageProblem | null> => {
    if (present) return null;
    const failed = projectFailures.get(image);
    if (failed !== undefined && now() - failed.at < PREPARE_RETRY_MS) return failed.problem;
    let building = projectBuilds.get(image);
    if (building === undefined) {
      building = buildProject(image, dockerfile).finally(() => projectBuilds.delete(image));
      projectBuilds.set(image, building);
    }
    return await building;
  };

  return { ensureProjectImage };
}
export type ProjectBuilds = ReturnType<typeof createProjectBuilds>;

/** 主リポジトリごとの、使うイメージの選び方 */
export function createProjectImages(deps: InstructionDeps, { ask, operate }: SessionOperations, { ensureProjectImage }: ProjectBuilds) {
  /** 最後に読めた、主リポジトリごとのプロジェクトの Dockerfile（無ければ null） */
  const readDockerfiles = new Map<string, string | null>();

  /**
   * 主リポジトリ `repository` の宛て先のブランチの .ndf/session.Dockerfile を、GitHub のログインだけを渡した一時のコンテナで読む。
   * 読めたら覚え、無ければ dockerfile は null。読めなければ null
   */
  const readProjectDockerfile = async (repository: string): Promise<{ readonly dockerfile: string | null } | null> => {
    const result = await operate({ name: "one_off_run", task: { kind: "project_dockerfile", repository } });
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

  /**
   * 主リポジトリ `repository` のセッションに使うイメージを選ぶ。Dockerfile が無ければ共通のイメージ。
   * 読めなければ、前に読んだ Dockerfile のイメージが PC にあればそれを使う。用意できなければ共通のイメージにし、理由を添える
   */
  const projectImageOf = async (repository: string): Promise<ProjectChoice> => {
    const unreadable: ProjectChoice = { project: null, problem: { code: "unreadable", text: "" } };
    const read = await readProjectDockerfile(repository);
    // 読めなければ、前に読んだもの。前にも読めていなければ、あるかどうかも分からない
    const dockerfile = read === null ? readDockerfiles.get(repository) : read.dockerfile;
    if (dockerfile === undefined) return unreadable;
    if (dockerfile === null) return { project: null };
    const violations = sessionDockerfileViolations(dockerfile);
    if (violations.length > 0) return { project: null, problem: { code: "invalid", text: violations.map(({ line, rule }) => `${line}: ${rule}`).join("\n") } };
    const found = await ask(projectImageFound, { name: "project_image_find", dockerfile });
    const chosen: ProjectChoice = { project: { image: found.image, dockerfile: found.dockerfile } };
    if (read === null) return found.present ? chosen : unreadable;
    const problem = await ensureProjectImage(found, dockerfile);
    return problem === null ? chosen : { project: null, problem };
  };

  return { projectImageOf };
}
export type ProjectImages = ReturnType<typeof createProjectImages>;

/** プロジェクトのイメージの、裏での用意 */
export function createProjectUpkeep({ machineId }: ManagerDeps, { must, inspect }: SessionHost, { ensureImage }: SessionImages, { projectImageOf }: ProjectImages) {
  /** 裏の見回りで用意した、プロジェクトのイメージの今のタグ。分からなければ null（片付けでプロジェクトのイメージに触れない） */
  let keptProjects: ReadonlySet<string> | null = null;

  /**
   * この PC にセッション（停止中を含む）のあるプロジェクトのイメージを、裏で先に用意する。今のタグを覚え、片付けで残す。
   * どれかの Dockerfile を読めなければ、今のタグが分からないので、片付けでプロジェクトのイメージに触れない（null）
   */
  const prepareProjects = async (): Promise<void> => {
    const listed = await must("image_failed", ["ps", "--all", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--format", `{{.Label "${REPOSITORY_LABEL}"}}`]);
    const repositories = [...new Set(listed.stdout.split("\n").map((r) => r.trim()).filter((r) => r !== ""))];
    await ensureImage();
    // 認証ボリュームは、セッションを始めるときに作る。無ければ読めないので、片付けではプロジェクトのイメージに触れない（マウントで、ラベルの無いボリュームを作らない）
    if (repositories.length > 0 && (await inspect("volume", sessionNames("", machineId).auth, "shared")) === null) {
      keptProjects = null;
      return;
    }
    const kept = new Set<string>();
    let known = true;
    for (const repository of repositories) {
      const chosen = await projectImageOf(repository);
      if (chosen.problem?.code === "unreadable") known = false;
      if (chosen.project !== null) kept.add(projectImage(chosen.project.image));
    }
    keptProjects = known ? kept : null;
  };

  return {
    prepareProjects,
    kept: (): ReadonlySet<string> | null => keptProjects,
    /** 今のタグが分からないので、片付けでプロジェクトのイメージに触れない */
    forgetKept: (): void => {
      keptProjects = null;
    },
  };
}
export type ProjectUpkeep = ReturnType<typeof createProjectUpkeep>;
