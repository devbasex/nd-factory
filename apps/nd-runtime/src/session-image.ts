import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_IMAGE_ARG } from "@nd-factory/core/session-dockerfile";

// セッションのコンテナのイメージの中身（docs/nd-factory/detail/session-images.md の「イメージ」）。
// 土台（OS と道具）と、その上に重ねる層（Claude Code・Codex・NDF・Kiro の入口・コンテナの中の手順）の 2 段で、どちらもタグに組み立てのファイルの要約値を入れる。
// クラウドの CLI はイメージに入れず、要るセッションのコンテナへ clis.sh で入れる。道具とイメージの版は固定せず、組み立てた時点の最新を使う。
// タグは版を含まないので、反映のパイプラインと PC が同じファイルから同じタグを数え、パイプラインが前もって組み立てて置いたもの（PUBLISHED_SESSION_IMAGE）を取って使える。
// 古くならないよう、nd ランタイムが古くなったイメージを裏で組み立て直す（session-containers.ts）

/** イメージの組み立てに使うファイル（`session/` と、会話ログの置き場を用意する手順）。束ねるときに文字列として埋める */
const SESSION_FILES = {
  "base.Dockerfile": "session/base.Dockerfile",
  Dockerfile: "session/Dockerfile",
  "project.Dockerfile": "session/project.Dockerfile",
  "clis.sh": "session/clis.sh",
  "kiro.sh": "session/kiro.sh",
  "session.sh": "session/session.sh",
  "tmux.conf": "session/tmux.conf",
  "nd-relay-container-setup.sh": "../../packages/contracts/data/nd-relay-container-setup.sh",
} as const;
export type SessionFiles = Readonly<Record<keyof typeof SESSION_FILES, string>>;

/** Docker のサイドカー（特権の無い Docker）。版を固定せず、始めるときに最新を取る */
export const SIDECAR_IMAGE = "docker:dind-rootless";
/** サイドカーのビルドキャッシュの上限（docs/nd-factory/disk-space.md の「溜まる元を絞る」） */
export const BUILD_CACHE_MAX = "10GB";
/** サイドカーの Docker の設定（`daemon.json`）。BuildKit のガベージコレクションで、ビルドキャッシュを上限の内に保つ */
export const SIDECAR_DOCKER_CONFIG = `${JSON.stringify({ builder: { gc: { enabled: true, defaultMaxUsedSpace: BUILD_CACHE_MAX } } })}\n`;
/** 設定を置く場所（作業場所の中。サイドカーにもセッションのコンテナにも同じ場所に見える） */
export const SIDECAR_DOCKER_CONFIG_PATH = "/work/.nd/run/docker-daemon.json";
/** 設定を入れたサイドカーに付けるラベルと値。設定を変えたら値を上げ、止まっている前のサイドカーを作り直させる */
export const SIDECAR_DOCKER_CONFIG_LABEL = "dev.nd-factory.docker-config";
export const SIDECAR_DOCKER_CONFIG_VERSION = "1";
/** 収集コンテナ（docs/operations/nd-runtime-setup.md の 1.7 と同じもの）。版を固定せず、セッションを始めるときに最新を取る */
export const COLLECTOR_IMAGE = "node:alpine";
/** nd ランタイムが組み立てたセッションのイメージに付けるラベル。組み立て直して名前の外れた前のイメージを、このラベルで選んで片付ける */
export const SESSION_IMAGE_LABEL = "dev.nd-factory.session-image";

declare const __ND_SESSION_FILES__: SessionFiles | undefined;
declare const __ND_SESSION_IMAGE__: string | undefined;

/** 反映のパイプラインが置いたセッションのイメージ。束ねるときに入れる（`<置き場>:<タグ>@sha256:<64 桁>`）。置き場を持たない設置と、束ねる前は null */
export const PUBLISHED_SESSION_IMAGE: string | null = typeof __ND_SESSION_IMAGE__ === "string" && __ND_SESSION_IMAGE__ !== "" ? __ND_SESSION_IMAGE__ : null;

/** 置いたイメージの置き場・タグ（層のタグの `:` の後と同じ中身の要約値）・ダイジェスト */
export type PublishedImage = { readonly repository: string; readonly tag: string; readonly digest: string };

const PUBLISHED_SHAPE = /^([a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)+):([0-9a-f]{12})@(sha256:[0-9a-f]{64})$/;

/** `<置き場>:<タグ>@sha256:<64 桁>` を読む。形が違えば null */
export function parsePublishedImage(ref: string): PublishedImage | null {
  const m = PUBLISHED_SHAPE.exec(ref);
  return m === null ? null : { repository: m[1]!, tag: m[2]!, digest: m[3]! };
}

/** 層のタグ（`nd-session:<要約値>`）の要約値 */
export const contentTag = (session: string): string => session.slice(session.lastIndexOf(":") + 1);

/** 束ねる前だけ、`root`（apps/nd-runtime）の下のファイルを読む */
export async function readSessionFiles(root = join(dirname(fileURLToPath(import.meta.url)), "..")): Promise<SessionFiles> {
  if (typeof __ND_SESSION_FILES__ === "object") return __ND_SESSION_FILES__;
  return Object.fromEntries(await Promise.all(Object.entries(SESSION_FILES).map(async ([name, path]) => [name, await readFile(join(root, path), "utf8")]))) as SessionFiles;
}

const digest = (parts: readonly (string | Uint8Array)[]): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex").slice(0, 12);
};

/** 土台と層のイメージの名前（タグの `:` の前）。nd ランタイムだけが付け、前の版を片付けるときに、この名前のものだけを消す */
export const SESSION_IMAGE_NAMES = { base: "nd-session-base", session: "nd-session" } as const;

/** 土台と層のタグ。nd ランタイムの配布物と道具の版は入れないので、反映のパイプラインと PC が同じファイルから同じタグを数える */
export function sessionImageTags(files: SessionFiles): { base: string; session: string } {
  const base = `${SESSION_IMAGE_NAMES.base}:${digest([files["base.Dockerfile"]])}`;
  return { base, session: `${SESSION_IMAGE_NAMES.session}:${digest([base, files.Dockerfile, files["clis.sh"], files["kiro.sh"], files["session.sh"], files["tmux.conf"], files["nd-relay-container-setup.sh"]])}` };
}

/** 組み立てを、手元に残った前の版から始めない引数。`--no-cache` で前の層を使い回さず、`pull` なら FROM のイメージも最新を取り直す（置き場にある公開のイメージだけに付ける） */
const freshArgs = (pull: boolean): string[] => [...(pull ? ["--pull"] : []), "--no-cache", "--label", `${SESSION_IMAGE_LABEL}=1`];

/** `docker build` に渡す `--build-arg` の並び */
const buildArgs = (values: Readonly<Record<string, string>>): string[] => Object.entries(values).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]);

/** 組み立ての文脈の置き場 `dir` を空から作り、組み立てに使うファイルを置く */
export async function writeImageContext(dir: string, files: SessionFiles): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text, { mode: 0o644 });
}

/** 文脈の置き場 `context` で、土台と層を組み立てる `docker build` の引数。`tags.session` は層に付けるタグ */
export function sessionBuildArgs(context: string, tags: { readonly base: string; readonly session: string }): { base: string[]; session: string[] } {
  return {
    base: ["--tag", tags.base, ...freshArgs(true), "--file", join(context, "base.Dockerfile"), context],
    session: ["--tag", tags.session, ...freshArgs(false), ...buildArgs({ BASE: tags.base }), "--file", join(context, "Dockerfile"), context],
  };
}

// ---- プロジェクトのイメージ（project-images.md の「プロジェクトのイメージ」） ----

/** プロジェクトのイメージの名前。nd ランタイムだけが付け、片付けでは、この名前のタグのうち今のものでも使われているものでもないものを消す */
export const PROJECT_IMAGE_NAME = "nd-project";
/** セッションのコンテナに付ける、使ったプロジェクトの Dockerfile の要約値のラベル。共通のイメージで始めたときは PROJECT_DOCKERFILE_NONE */
export const PROJECT_DOCKERFILE_LABEL = "dev.nd-factory.project-dockerfile";
export const PROJECT_DOCKERFILE_NONE = "none";
/** 仕上げの段が文脈から写すファイル */
const FINISHING_FILES = ["project.Dockerfile", "clis.sh", "kiro.sh", "session.sh", "tmux.conf", "nd-relay-container-setup.sh"] as const;

/** プロジェクトの Dockerfile の要約値。コンテナのラベルに付け、再開のときに今の Dockerfile と照らす */
export const projectDockerfileDigest = (dockerfile: string): string => digest([dockerfile]);

/**
 * プロジェクトのイメージのタグ（`nd-project:<要約値>`）。共通のイメージの ID・プロジェクトの Dockerfile・仕上げの段のファイルから数える。
 * 共通のイメージの ID を入れるので、共通のイメージを同じタグのまま組み立て直しても、プロジェクトのイメージのタグが替わる
 */
export function projectImageTag(commonImageId: string, dockerfile: string, files: SessionFiles): string {
  return `${PROJECT_IMAGE_NAME}:${digest([commonImageId, dockerfile, ...FINISHING_FILES.map((name) => files[name])])}`;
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
