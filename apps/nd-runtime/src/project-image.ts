import { join } from "node:path";
import { SESSION_IMAGE_ARG } from "@nd-factory/core/session-dockerfile";
import { buildArgs, digest, SESSION_IMAGE_LABEL, type SessionFiles } from "./session-image.ts";

// プロジェクトのイメージの名前と組み立ての引数（docs/nd-factory/detail/project-images.md の「プロジェクトのイメージ」）

/** プロジェクトのイメージの名前。nd ランタイムだけが付け、片付けでは、この名前のタグのうち今のものでも使われているものでもないものを消す */
export const PROJECT_IMAGE_NAME = "nd-project";
/** プロジェクトのイメージのタグ。決めた操作を頼む側が渡すのは要約値だけで、名前は本体が付ける */
export const projectImage = (digest: string): string => `${PROJECT_IMAGE_NAME}:${digest}`;
/** セッションのコンテナに付ける、使ったプロジェクトの Dockerfile の要約値のラベル。共通のイメージで始めたときは PROJECT_DOCKERFILE_NONE */
export const PROJECT_DOCKERFILE_LABEL = "dev.nd-factory.project-dockerfile";
export const PROJECT_DOCKERFILE_NONE = "none";
/** 仕上げの段が文脈から写すファイル */
const FINISHING_FILES = ["project.Dockerfile", "clis.sh", "kiro.sh", "gwscli.sh", "nd-connect.sh", "session.sh", "tmux.conf", "nd-relay-container-setup.sh"] as const;

/** プロジェクトの Dockerfile の要約値。コンテナのラベルに付け、再開のときに今の Dockerfile と照らす */
export const projectDockerfileDigest = (dockerfile: string): string => digest([dockerfile]);

/**
 * プロジェクトのイメージのタグ（`nd-project:<要約値>`）。共通のイメージの ID・プロジェクトの Dockerfile・仕上げの段のファイルから数える。
 * 共通のイメージの ID を入れるので、共通のイメージを同じタグのまま組み立て直しても、プロジェクトのイメージのタグが替わる
 */
export function projectImageTag(commonImageId: string, dockerfile: string, files: SessionFiles): string {
  return projectImage(digest([commonImageId, dockerfile, ...FINISHING_FILES.map((name) => files[name])]));
}

/**
 * プロジェクトのイメージを 2 回に分けて組み立てる `docker build` の引数。1 回目（project）は文脈を持たず、Dockerfile を標準入力から受け、
 * 組み立ての引数は共通のイメージのタグだけにする。2 回目（finish）は、1 回目のイメージ（`stage`）の上に、文脈の置き場 `context` の仕上げの段を重ねる
 */
export function projectBuildArgs(context: string, common: string, stage: string, tag: string): { project: string[]; finish: string[] } {
  return {
    project: ["--tag", stage, "--label", `${SESSION_IMAGE_LABEL}=1`, ...buildArgs({ [SESSION_IMAGE_ARG]: common }), "-"],
    finish: ["--tag", tag, "--label", `${SESSION_IMAGE_LABEL}=1`, ...buildArgs({ PROJECT: stage }), "--file", join(context, "project.Dockerfile"), context],
  };
}
