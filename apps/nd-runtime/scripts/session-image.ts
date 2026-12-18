import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentTag, readSessionFiles, sessionBuildArgs, type SessionFiles, sessionImageTags, writeImageContext } from "../src/session-image.ts";

// 反映のパイプライン（infra/lib/pipeline-stack.ts の「セッションのイメージ」の段）が、版ごとのセッションのイメージを組み立てて置き場へ置く
// （docs/nd-factory/detail/session-images.md の「置き場から取る」）。PC の nd ランタイムと同じファイルと同じ要約値でタグを付ける。
//   build <置き場> <CPU>: その CPU のイメージを組み立てて `<置き場>:<タグ>-<CPU>` へ置く。置き場に既にあれば組み立てない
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

/** その CPU のイメージを組み立てて置く。置いた名前を返す */
export async function buildPublished(files: SessionFiles, repository: string, arch: Arch, docker: DockerCli, dir: string): Promise<string> {
  const ref = `${repository}:${publishedTag(files)}-${arch}`;
  // 同じ中身は版をまたいで同じタグなので、置き場にあれば組み立て直さない（ダイジェストを変えない）
  if (docker(["manifest", "inspect", ref]).code === 0) return ref;
  await writeImageContext(dir, files);
  const args = sessionBuildArgs(dir, { ...sessionImageTags(files), session: ref });
  must(docker, ["build", ...args.base]);
  must(docker, ["build", ...args.session]);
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
