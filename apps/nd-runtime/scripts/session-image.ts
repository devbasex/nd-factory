import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentTag, readSessionFiles, sessionBuildArgs, type SessionFiles, sessionImageTags, writeImageContext } from "../src/session-image.ts";

// 反映のパイプライン（infra/lib/pipeline-stack.ts の「セッションのイメージ」の段）が、版ごとのセッションのイメージを組み立てて置き場へ置く
// （docs/nd-factory/detail/session-images.md の「置き場から取る」）。PC の nd ランタイムと同じファイルと同じ要約値でタグを付ける。
//   build <置き場> <CPU>: その CPU のイメージを、組み立てる時点の最新のツールとイメージで組み立て、置く前の検査を通してから `<置き場>:<タグ>-<CPU>` へ置く。
//     置き場に同じタグがあっても置き直す
//   publish <置き場>: 2 つの CPU のイメージを 1 つのタグ `<置き場>:<タグ>` にまとめ、`<置き場>:<タグ>@sha256:<64 桁>` を標準出力へ出す

/** 置く CPU。CodeBuild の arm64 と x86_64 の環境で、それぞれの CPU のイメージを組み立てる */
const IMAGE_ARCHES = ["arm64", "amd64"] as const;
type Arch = (typeof IMAGE_ARCHES)[number];

/** `docker` を打つ。経過は標準エラー出力へ流し、標準出力だけを返す */
export type DockerCli = (args: readonly string[]) => { code: number; stdout: string };

const must = (docker: DockerCli, args: readonly string[]): string => {
  const result = docker(args);
  if (result.code !== 0) throw new Error(`docker ${args[0]} ${args[1] ?? ""} が ${result.code} で終わった`);
  return result.stdout;
};

/** 置き場のタグ（PC の層のタグの要約値と同じ） */
export const publishedTag = (files: SessionFiles): string => contentTag(sessionImageTags(files).session);

/** URL の中身を文字列で取る。取れなければ投げる */
export type FetchText = (url: string) => Promise<string>;

const fetchText: FetchText = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} を取れない（${response.status}）`);
  return await response.text();
};

/** Claude Code の配布元（session/clis.sh の CLAUDE_BASE と同じ） */
const CLAUDE_BASE = "https://downloads.claude.ai/claude-code-releases";
/** 置く CPU ごとの、Claude Code の配布元の manifest の platforms の名前 */
const CLAUDE_PLATFORMS: Readonly<Record<Arch, string>> = { arm64: "linux-arm64", amd64: "linux-x64" };

// 置く前の検査がイメージの中で打つ手順。ネットワークを外し、root で、Claude Code の本体の版と SHA-256・Kiro の入口の SHA-256・Kiro の本体らしいファイルを出す
const CONTENT_PROBE = String.raw`set -euo pipefail
echo "claude_version $(/usr/local/lib/claude/claude --version | cut -d ' ' -f 1)"
echo "claude_sum $(sha256sum /usr/local/lib/claude/claude | cut -c1-64)"
echo "kiro_entry_sum $(sha256sum /usr/local/bin/kiro-cli | cut -c1-64)"
find / -xdev \( -type l -o -type f -perm /111 \) \( -iname 'kiro-cli*' -o -iname 'kirocli*' \) ! -path /usr/local/bin/kiro-cli -printf 'kiro_file %p\n'`;
// セッションの利用者として、すぐ使えるはずの道具が起動することと、Kiro が初めて使うときに配布元から入って起動することを確かめる
const USE_PROBE = "set -euo pipefail; claude --version; codex --version; ndf --version; /opt/code-server/bin/code-server --version; kiro-cli --version";

/**
 * 置く前の検査（session-images.md の「置く前の検査」）。公開の置き場には再配布を許すものだけを置くので、Kiro の本体が入っておらず（入口だけ）、
 * Claude Code の本体が配布元の manifest の SHA-256 と一致し、Claude Code・Codex・NDF・code-server がすぐ使え、Kiro が初めて使うときに入ることを確かめる。外れれば投げる
 */
export async function verifyPublished(files: SessionFiles, ref: string, arch: Arch, docker: DockerCli, fetch: FetchText = fetchText): Promise<void> {
  const out = must(docker, ["run", "--rm", "--network", "none", "--user", "0", ref, "bash", "-c", CONTENT_PROBE]);
  const values = new Map<string, string[]>();
  for (const [key, ...rest] of out.split("\n").map((line) => line.trim().split(" "))) if (key !== undefined && key !== "") values.set(key, [...(values.get(key) ?? []), rest.join(" ")]);
  const kiro = values.get("kiro_file") ?? [];
  if (kiro.length > 0) throw new Error(`Kiro の本体が入っている（再配布を許さない）: ${kiro.join(", ")}`);
  const entry = createHash("sha256").update(files["kiro.sh"]).digest("hex");
  if (values.get("kiro_entry_sum")?.[0] !== entry) throw new Error("/usr/local/bin/kiro-cli が Kiro の入口（session/kiro.sh）でない");
  const version = values.get("claude_version")?.[0] ?? "";
  if (!/^\d+\.\d+\.\d+\S*$/.test(version)) throw new Error(`Claude Code の版を読めない: ${version}`);
  const manifest = JSON.parse(await fetch(`${CLAUDE_BASE}/${version}/manifest.json`)) as { platforms?: Record<string, { checksum?: string }> };
  const expected = manifest.platforms?.[CLAUDE_PLATFORMS[arch]]?.checksum;
  if (expected === undefined || values.get("claude_sum")?.[0] !== expected) throw new Error(`Claude Code ${version} の本体が配布元の SHA-256 と一致しない`);
  must(docker, ["run", "--rm", ref, "bash", "-c", USE_PROBE]);
}

/** その CPU のイメージを組み立て、置く前の検査を通してから置く。置いた名前を返す */
export async function buildPublished(files: SessionFiles, repository: string, arch: Arch, docker: DockerCli, dir: string, fetch: FetchText = fetchText): Promise<string> {
  const ref = `${repository}:${publishedTag(files)}-${arch}`;
  // タグは版を含まないので、置き場に同じタグがあっても、最新のツールとイメージで組み立て直して置き直す（session-images.md の「古くならないようにする」）
  await writeImageContext(dir, files);
  const args = sessionBuildArgs(dir, { ...sessionImageTags(files), session: ref });
  must(docker, ["build", ...args.base]);
  must(docker, ["build", ...args.session]);
  await verifyPublished(files, ref, arch, docker, fetch);
  must(docker, ["push", ref]);
  return ref;
}

/** CPU ごとのイメージを 1 つのタグにまとめて置き、ダイジェストで固定した名前を返す */
export function publishManifest(files: SessionFiles, repository: string, docker: DockerCli): string {
  const ref = `${repository}:${publishedTag(files)}`;
  must(docker, ["manifest", "create", "--amend", ref, ...IMAGE_ARCHES.map((arch) => `${ref}-${arch}`)]);
  const digest = /sha256:[0-9a-f]{64}/.exec(must(docker, ["manifest", "push", "--purge", ref]))?.[0];
  if (digest === undefined) throw new Error(`${ref} のダイジェストを読めない`);
  return `${ref}@${digest}`;
}

const dockerCli: DockerCli = (args) => {
  const result = spawnSync("docker", args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  process.stderr.write(result.stdout ?? "");
  return { code: result.status ?? 1, stdout: result.stdout ?? "" };
};

async function main([command, repository, arch]: readonly string[]): Promise<void> {
  if (repository === undefined || repository === "") throw new Error("置き場の指定が無い");
  const files = await readSessionFiles();
  if (command === "publish") {
    process.stdout.write(publishManifest(files, repository, dockerCli));
    return;
  }
  if (command !== "build" || !IMAGE_ARCHES.includes(arch as Arch)) throw new Error(`使い方: session-image.ts build <置き場> <${IMAGE_ARCHES.join("|")}> か publish <置き場>`);
  const dir = await mkdtemp(join(tmpdir(), "nd-session-image-"));
  try {
    console.error(`置いたイメージ: ${await buildPublished(files, repository, arch as Arch, dockerCli, dir)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`セッションのイメージを置けない: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
