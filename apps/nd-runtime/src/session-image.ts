import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionCli } from "@nd-factory/contracts/machine-endpoint";

// セッションのコンテナのイメージの中身（docs/nd-factory/detail/session-images.md の「イメージ」）。
// 土台（版の決まった道具）と、その上に重ねる層（Claude Code・Codex・Kiro・NDF・コンテナの中の手順）の 2 段で、どちらもタグに中身の要約値を入れる。
// クラウドの CLI は、要るセッションにだけ、もう 1 段重ねる。
// 層は nd ランタイムの配布物を持たない（コンテナを起動するたびに今の版を置く）ので、同じ中身なら版をまたいで同じタグになり、
// 反映のパイプラインが前もって組み立てて置いたもの（PUBLISHED_SESSION_IMAGE）を取って使える

/** イメージの組み立てに使うファイル（`session/` と、会話ログの置き場を用意する手順）。束ねるときに文字列として埋める */
const SESSION_FILES = {
  "base.Dockerfile": "session/base.Dockerfile",
  Dockerfile: "session/Dockerfile",
  "cli.Dockerfile": "session/cli.Dockerfile",
  "session.sh": "session/session.sh",
  "tmux.conf": "session/tmux.conf",
  "nd-relay-container-setup.sh": "../../packages/contracts/data/nd-relay-container-setup.sh",
} as const;
export type SessionFiles = Readonly<Record<keyof typeof SESSION_FILES, string>>;

/**
 * セッションのエディターの code-server の版と、配布元（GitHub の coder/code-server のリリース）の CPU ごとの SHA-256。版と SHA-256 はここの 1 か所で決める。
 * 版を上げるときは、配布元の linux-arm64 と linux-amd64 の tar.gz を落として sha256sum の値と、リリースの資産の digest の両方と照らしてから書く
 */
export const CODE_SERVER_VERSIONS = {
  CODE_SERVER_VERSION: "4.150.0",
  CODE_SERVER_SHA256_AARCH64: "be3c30e6e4269081324c52347035f1cb50a9f2f7ff22ede7fe5a20a9a8894b59",
  CODE_SERVER_SHA256_X86_64: "d3f85e164e984c41c763fe15583a3c12644849fa353f10a04c48e96a5a4ff210",
} as const;

/** 重ねる CLI の版（Kiro は、配布元の CPU ごとの SHA-256 も）と、NDF のコミット（devbasex/ai-plugins の 12.4.6。`ndf ask` で検証依頼を出し、`--step`・`--later` で答えを受ける版） */
export const SESSION_VERSIONS = {
  ...CODE_SERVER_VERSIONS,
  CODEX_VERSION: "0.177.4",
  KIRO_CLI_VERSION: "3.10.2",
  KIRO_CLI_SHA256_AARCH64: "a99ef298b52e80cb8f2288577d3642f110da8e6784e8cffea361a3639567c415",
  KIRO_CLI_SHA256_X86_64: "8fb3e47487a28f3ce75dfeca3e60ecac1c877ed8cc75363b91dab6acd83bdf38",
  CLAUDE_CODE_VERSION: "2.1.346",
  NDF_COMMIT: "b1d85c764ee2d91c991cfa67698a252c5a02c490",
} as const;
/** クラウドの CLI の版と、配布元の CPU ごとの SHA-256。版を上げるときは、AWS は署名、Google Cloud は配布元の置き場の MD5 と照らしてから書く */
export const CLI_VERSIONS = {
  AWS_CLI_VERSION: "2.44.1",
  AWS_CLI_SHA256_AARCH64: "a2ab353d6ce5db0eb89d5d79f01da5858f049074d9a8a79ebf0c6e070832c20c",
  AWS_CLI_SHA256_X86_64: "d0117b7eb21882a67ff52e43dcf0a3c8f15153a1142a8b9756219501ec9be702",
  GCLOUD_CLI_VERSION: "596.0.0",
  GCLOUD_CLI_SHA256_AARCH64: "63ab26852e061b17ec864021e38ef86afc4ef0fe242fb98c786cee409851e353",
  GCLOUD_CLI_SHA256_X86_64: "766c7843bb19bbdad8699531532af6a7d30b7b39709a245529f92b3410fc4ea8",
} as const;
/** Docker のサイドカー（特権の無い Docker） */
export const SIDECAR_IMAGE = "docker:29-dind-rootless@sha256:050be9f76fef6484506bdafa3ff56fe4632d37dbc0c6ae961cf85be06a89da1a";
/** 収集コンテナ（docs/operations/nd-runtime-setup.md の 2.1 と同じもの） */
export const COLLECTOR_IMAGE = "node:24-alpine";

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

/** 土台と層のタグ。nd ランタイムの配布物は入れないので、反映のパイプラインと PC が同じファイルから同じタグを数える */
export function sessionImageTags(files: SessionFiles): { base: string; session: string } {
  const base = `${SESSION_IMAGE_NAMES.base}:${digest([files["base.Dockerfile"]])}`;
  return { base, session: `${SESSION_IMAGE_NAMES.session}:${digest([base, files.Dockerfile, files["session.sh"], files["tmux.conf"], files["nd-relay-container-setup.sh"], ...Object.values(SESSION_VERSIONS)])}` };
}

/** `docker build` に渡す `--build-arg` の並び */
export const buildArgs = (values: Readonly<Record<string, string>>): string[] => Object.entries(values).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]);

/** 組み立ての文脈の置き場 `dir` を空から作り、組み立てに使うファイルを置く */
export async function writeImageContext(dir: string, files: SessionFiles): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text, { mode: 0o644 });
}

/** 文脈の置き場 `context` で、土台と層を組み立てる `docker build` の引数。`tags.session` は層に付けるタグ */
export function sessionBuildArgs(context: string, tags: { readonly base: string; readonly session: string }): { base: string[]; session: string[] } {
  return {
    base: ["--tag", tags.base, "--file", join(context, "base.Dockerfile"), context],
    session: ["--tag", tags.session, ...buildArgs({ BASE: tags.base, ...SESSION_VERSIONS }), "--file", join(context, "Dockerfile"), context],
  };
}

/** セッションのイメージ `session` にクラウドの CLI を重ねたイメージのタグと、組み立てる段の名前（cli.Dockerfile の最後の 3 つの段） */
export function cliImage(files: SessionFiles, session: string, clis: readonly SessionCli[]): { tag: string; target: string } {
  const target = clis.join("-");
  return { tag: `${session}-${target}-${digest([files["cli.Dockerfile"], ...Object.values(CLI_VERSIONS)])}`, target };
}
