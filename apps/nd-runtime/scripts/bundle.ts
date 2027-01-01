import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import { commitVersions, RELEASE_NUMBER_ENV } from "@nd-factory/contracts/git-version";
import { build } from "esbuild";
import pRetry from "p-retry";
import { NODE_DIST_ORIGIN, NODE_PLATFORMS, type NodeDist, nodeArchiveName } from "../src/bundled-node.ts";
import { readAreaNames } from "../src/run/area-files.ts";
import { contentTag, parsePublishedImage, readSessionFiles, type SessionFiles, sessionImageTags } from "../src/session-image.ts";

// `src/main.ts` を Node.js 24 の ESM の 1 ファイル（`dist/nd-runtime.mjs`）に束ねる。
// バージョンは、反映の準備の段が取った dev の番号（環境変数 ND_RELEASE_NUMBER）にし、無ければ、束ねた中身が最後に変わったコミットの時刻から決める。
// 定数と、ファイルの 1 行目のコメントに入れる
// （ヘッダ `ND-Runtime-Version` と `--version` の値。1 行目は、合成（infra/lib/app-stack.ts）が署名する値として読む）

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGE = "apps/nd-runtime";
/** 束ねた中身を変えうる置き場。この外の変更では、バージョンは変わらない。`.node-version` は同梱する Node.js の版（#1718） */
const SOURCES = [PACKAGE, "packages/contracts", "packages/core", "package-lock.json", "tsconfig.base.json", ".node-version"];
/** 登録のコマンドが取るスクリプトのひな形。束ねた nd-runtime.mjs の隣に、値を入れて `nd-setup.sh` として書く */
const SETUP_TEMPLATE = join("setup", "nd-setup.sh");

/** 同梱する Node.js の版（このリポジトリの `.node-version`。CI と開発と同じ版で、Renovate が上げる） */
const nodeVersionAt = async (repo: string): Promise<string> => (await readFile(join(repo, ".node-version"), "utf8")).trim();

/**
 * 同梱する Node.js の版と、OS と CPU ごとの配布物の SHA-256 を、公式の SHASUMS256.txt から読む。
 * 足りない組があれば、配れない配布物を作らないよう止める
 */
export async function nodeDistOf(version: string, doFetch: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env): Promise<NodeDist> {
  const url = `${NODE_DIST_ORIGIN}/v${version}/SHASUMS256.txt`;
  const response = await doFetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Node.js の SHASUMS256.txt を読めない（${response.status}）: ${url}`);
  const sums = new Map((await response.text()).split("\n").flatMap((line) => {
    const [sum, name] = line.trim().split(/\s+/);
    return sum !== undefined && name !== undefined && /^[0-9a-f]{64}$/.test(sum) ? [[name, sum] as const] : [];
  }));
  const sha256 = Object.fromEntries(NODE_PLATFORMS.map((platform) => {
    const sum = sums.get(nodeArchiveName(version, platform));
    if (sum === undefined) throw new Error(`Node.js ${version} の ${platform} の SHA-256 が SHASUMS256.txt に無い`);
    return [platform, sum];
  })) as NodeDist["sha256"];
  return { version, sha256, image: await nodeImageOf(version, doFetch, env) };
}

/** Docker Hub が読み取りを断った。`status` は応答の HTTP の状態 */
class DockerHubError extends Error {
  readonly status: number;
  constructor(what: string, status: number, signedIn: boolean) {
    super(`${what}（${status}）${signedIn && status === 401 ? "。秘密 DOCKERHUB_USERNAME と DOCKERHUB_TOKEN の値と期限を確かめる" : ""}`);
    this.status = status;
  }
}

/** 名前と token が両方あるときだけ、Docker Hub の読み取りの token を受ける要求に付ける認証。無ければ認証なしで読む */
function dockerHubLogin(env: NodeJS.ProcessEnv): { authorization?: string } {
  const { DOCKERHUB_USERNAME: username, DOCKERHUB_TOKEN: token } = env;
  return username && token ? { authorization: `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}` } : {};
}

/**
 * 同じ版の公式のイメージ（nd ランタイムのコンテナ）を、Docker Hub が返す要約値で固定した名前。読めなければ、配れない配布物を作らないよう止める。
 * 回数制限（429）と相手の障害（5xx）だけは、2・4・8 秒を空けて読み直す
 */
async function nodeImageOf(version: string, doFetch: typeof fetch, env: NodeJS.ProcessEnv): Promise<string> {
  const tag = `${version}-alpine`;
  const login = dockerHubLogin(env);
  const signedIn = login.authorization !== undefined;
  const read = async (): Promise<string> => {
    const signal = AbortSignal.timeout(60_000);
    const granted = await doFetch("https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull", { headers: { ...login }, signal });
    if (!granted.ok) throw new DockerHubError("Docker Hub の読み取りの token を受けられない", granted.status, signedIn);
    const { token } = (await granted.json()) as { token: string };
    // OS と CPU ごとのイメージをまとめた一覧の要約値を読む
    const accept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
    const found = await doFetch(`https://registry-1.docker.io/v2/library/node/manifests/${tag}`, { method: "HEAD", headers: { authorization: `Bearer ${token}`, accept }, signal });
    const digest = found.headers.get("docker-content-digest") ?? "";
    if (!found.ok || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new DockerHubError(`node:${tag} の要約値を読めない`, found.status, signedIn);
    return `node:${tag}@${digest}`;
  };
  return pRetry(read, { retries: 3, minTimeout: 2_000, factor: 2, shouldRetry: ({ error }) => error instanceof DockerHubError && (error.status === 429 || error.status >= 500) });
}

/** 登録のコマンドが取るスクリプト。ひな形に、同梱の Node.js の版と SHA-256 と、nd-runtime.mjs の SHA-256 を入れる */
export function setupScript(template: string, dist: NodeDist, runtimeSha256: string): string {
  let text = template.replaceAll("__NODE_VERSION__", dist.version).replaceAll("__RUNTIME_SHA256__", runtimeSha256);
  for (const platform of NODE_PLATFORMS) text = text.replaceAll(`__NODE_SHA256_${platform}__`, dist.sha256[platform]);
  const left = /__[A-Z0-9_-]+__/.exec(text);
  if (left !== null) throw new Error(`nd-setup.sh に入れていない値がある: ${left[0]}`);
  return text;
}

/**
 * 反映のパイプラインが置いたセッションのイメージ（環境変数 ND_SESSION_IMAGE。`<置き場>:<タグ>@sha256:<64 桁>`）。無ければ空の文字列。
 * 形が違うか、タグが束ねるファイルの層の要約値と違えば、PC が取らないイメージを入れないよう止める
 */
export function publishedImage(value: string | undefined, files: SessionFiles): string {
  if (value === undefined || value === "") return "";
  const found = parsePublishedImage(value);
  if (found === null) throw new Error(`ND_SESSION_IMAGE の形が違う: ${value}`);
  const expected = contentTag(sessionImageTags(files).session);
  if (found.tag !== expected) throw new Error(`ND_SESSION_IMAGE のタグ ${found.tag} が、束ねるファイルの層の要約値 ${expected} と違う`);
  return value;
}

/** 束ねる 2 つの部分（runtime-split.md の「片方だけが古いとき」）。host は本体（nd-runtime.mjs）、container は nd ランタイムのコンテナの部分 */
type Part = "host" | "container";
const ENTRIES: Record<Part, string> = {
  host: 'import { main } from "./src/main.ts";\nprocess.exitCode = await main(process.argv.slice(2), process.env);\n',
  container: 'import { containerMain } from "./src/container-main.ts";\nprocess.exitCode = await containerMain(process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, scriptPath: process.argv[1] ?? "" });\n',
};
/** 1 行目のコメント。合成（infra/lib/app-stack.ts）が、署名する値として読む */
const firstLine = (part: Part, version: string): string => (part === "host" ? `// nd-runtime ${version}` : `// nd-runtime-container ${version} protocol ${CHANNEL_PROTOCOL}`);

/** 束ねる木のセッションのファイル。ファイルの一覧は版で変わるので、今の一覧でなく、その木の session-image.ts に読ませる */
async function sessionFilesAt(root: string): Promise<SessionFiles> {
  const tree = (await import(/* @vite-ignore */ pathToFileURL(join(root, "src", "session-image.ts")).href)) as { readSessionFiles: typeof readSessionFiles };
  return tree.readSessionFiles(root);
}

/** `image` は、反映のパイプラインが置いたセッションのイメージ（空なら PC で組み立てる）。`node` は同梱の Node.js の版と SHA-256 */
async function render(repo: string, part: Part, version: string, node: NodeDist, image = ""): Promise<{ text: string; inputs: string[] }> {
  const root = join(repo, PACKAGE);
  const result = await build({
    // 入口は main を呼ぶだけの短い文にする（main.ts を読み込むだけでは何も動かさず、テストで安全に読める）
    stdin: {
      contents: ENTRIES[part],
      resolveDir: root,
      sourcefile: "entry.ts",
      loader: "ts",
    },
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node24",
    // Swift のヘルパーのソースは文字列の定数として入れる（利用者の手元で `swiftc` がビルドする）
    define: {
      __ND_RUNTIME_VERSION__: JSON.stringify(version),
      __ND_SE_HELPER_SOURCE__: JSON.stringify(await readFile(join(root, "helpers", "se-helper.swift"), "utf8")),
      // セッションのコンテナのイメージを、利用者の Docker が組み立てるためのファイル
      __ND_SESSION_FILES__: JSON.stringify(await sessionFilesAt(root)),
      // `run` の領域のファイル。置き場にあるものをすべて束ねる（src/run/area-files.ts）
      __ND_RUN_AREAS__: JSON.stringify(await readAreaNames(join(root, "src"))),
      // 反映のパイプラインが置いたセッションのイメージ。PC はこれを取り、組み立てない
      __ND_SESSION_IMAGE__: JSON.stringify(image),
      // 同梱の Node.js。常駐は、この SHA-256 で取った Node.js だけを置く
      __ND_NODE_DIST__: JSON.stringify(node),
    },
    // CommonJS の部品（`ws`）が Node.js の組み込みを `require` で読むため、ESM の出力に `require` を用意する
    banner: { js: `${firstLine(part, version)}\nimport { createRequire as __ndCreateRequire } from "node:module";\nconst require = __ndCreateRequire(import.meta.url);` },
    legalComments: "none",
    logLevel: "silent",
  });
  return { text: result.outputFiles[0]!.text, inputs: Object.keys(result.metafile.inputs) };
}

/** lock のキー（`node_modules/zod` など）。リポジトリの中のファイルなら null */
const packageOf = (input: string): string | null => /(?:(?:apps|packages)\/[^/]+\/)?node_modules\/(?:.*node_modules\/)?(?:@[^/]+\/)?[^/]+(?=\/)/.exec(input)?.[0] ?? null;

/** コミットの木を取り出して使い、終わったら消す。依存は今の node_modules を指す */
async function withTreeAt<T>(repo: string, commit: string, use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "nd-runtime-source-"));
  try {
    const tar = execFileSync("git", ["archive", commit, "--", ...SOURCES], { cwd: repo, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    execFileSync("tar", ["-x", "-C", dir], { input: tar });
    // 依存は今あるものを指し、このリポジトリの部品だけを、取り出した木に向ける
    const modules = join(dir, "node_modules");
    await mkdir(join(modules, "@nd-factory"), { recursive: true });
    for (const name of ["contracts", "core"]) await symlink(join(dir, "packages", name), join(modules, "@nd-factory", name));
    for (const name of await readdir(join(repo, "node_modules"))) if (name !== "@nd-factory") await symlink(join(repo, "node_modules", name), join(modules, name));
    for (const place of [PACKAGE, "packages/contracts", "packages/core"]) {
      const own = join(repo, place, "node_modules");
      if (existsSync(own)) await symlink(own, join(dir, place, "node_modules"));
    }
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** コミットの木から束ねた本体。踏み台の版の通しのテストが使う */
export const hostAt = (commit: string, version: string, node: NodeDist): Promise<string> => withTreeAt(REPO, commit, async (dir) => (await render(dir, "host", version, node)).text);

/**
 * コミットの木から束ねた中身。バージョンの値を除いて比べられる形にし、依存のバージョンと束ね方（この scripts）を添える。
 * 依存の中身は今の node_modules から読むので、変わったかは lock で見分ける
 */
function contentAt(repo: string, part: Part, commit: string): Promise<string> {
  return withTreeAt(repo, commit, async (dir) => {
    // SHA-256 は版から決まるので、比べるときは版だけを入れ、取得の元を読まない
    const { text, inputs } = await render(dir, part, "", { image: "", version: await nodeVersionAt(dir).catch(() => ""), sha256: Object.fromEntries(NODE_PLATFORMS.map((p) => [p, ""])) as NodeDist["sha256"] });
    const { packages } = JSON.parse(await readFile(join(dir, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string }> };
    const used = [...new Set(["node_modules/esbuild", ...inputs.map(packageOf).filter((name) => name !== null)])].sort();
    return JSON.stringify([text, used.map((name) => [name, packages[name]?.version]), await readFile(join(dir, PACKAGE, "scripts", "bundle.ts"), "utf8")]);
  });
}

/** 束ねた中身が最後に変わったコミットのバージョン。前のコミットを束ねられなければ、そこで変わったとみなす */
export async function runtimeVersion(repo: string, part: Part = "host"): Promise<string> {
  const commits = commitVersions(repo, SOURCES);
  const [newest] = commits;
  if (newest === undefined) throw new Error("nd ランタイムのコミットが無いので、バージョンを決められない");
  // 最新のコミットで束ねられない（まだ無い部分を足しているところ）なら、そこで変わったとみなす
  const now = await contentAt(repo, part, newest.commit).catch(() => null);
  if (now === null) return newest.version;
  for (const { commit, version } of commits) {
    if ((await contentAt(repo, part, `${commit}^`).catch(() => null)) !== now) return version;
  }
  throw new Error("nd ランタイムの最初のコミットに届かない");
}

/**
 * `nd-runtime.mjs` と、その隣に nd ランタイムのコンテナの部分 `nd-runtime-container.mjs` と、登録のコマンドが取る `nd-setup.sh` を書く。
 * `nodeDist` は同梱の Node.js の版と SHA-256 で、省くと `.node-version` の版を公式の SHASUMS256.txt から読む（テストは作り物を渡す）。
 * `number` は取った dev の番号。中身が変わらなくてもこの番号で束ね、前の版を引き継ぐかは反映のステージが決める（infra/lib/release-manifest.ts）
 */
export async function bundle(opts: { outfile?: string; nodeDist?: NodeDist; number?: string | undefined } = {}): Promise<string> {
  const outfile = opts.outfile ?? join(REPO, PACKAGE, "dist", "nd-runtime.mjs");
  const number = opts.number ?? process.env[RELEASE_NUMBER_ENV];
  const [version, containerVersion] = number ? [number, number] : await Promise.all([runtimeVersion(REPO), runtimeVersion(REPO, "container")]);
  const image = publishedImage(process.env["ND_SESSION_IMAGE"], await readSessionFiles(join(REPO, PACKAGE)));
  const node = opts.nodeDist ?? (await nodeDistOf(await nodeVersionAt(REPO)));
  const { text } = await render(REPO, "host", version, node, image);
  await mkdir(dirname(outfile), { recursive: true });
  await writeFile(outfile, text);
  const containerPart = await render(REPO, "container", containerVersion, node);
  await writeFile(join(dirname(outfile), "nd-runtime-container.mjs"), containerPart.text);
  const template = await readFile(join(REPO, PACKAGE, SETUP_TEMPLATE), "utf8");
  await writeFile(join(dirname(outfile), "nd-setup.sh"), setupScript(template, node, createHash("sha256").update(text).digest("hex")));
  return version;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) console.log(`nd ランタイム ${await bundle()}`);
