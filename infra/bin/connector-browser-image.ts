import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// 準備の段が合成した結果にあるブラウザーの関数のイメージを組み立て、アプリ専用の bootstrap の置き場へ置く（docs/nd-factory/detail/pipeline.md の
// 「ブラウザーの関数のイメージ」）。反映の段の CDK は、同じタグのイメージが置き場にあれば組み立てない。
// 使い方: node infra/bin/connector-browser-image.ts <合成の結果のディレクトリ> <置き場の名前>。npm ci をせずに打つので、node: の組み込みだけを使う

type Run = (command: string, args: readonly string[], input?: string) => string;

const run: Run = (command, args, input) =>
  // 証明の付いたイメージの一覧（attestation）を、Lambda は受けない
  execFileSync(command, args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, BUILDX_NO_DEFAULT_ATTESTATIONS: "1" }, maxBuffer: 64 * 1024 * 1024, ...(input === undefined ? {} : { input }) });

type DockerImage = { source: { directory: string; platform: string }; destinations: Record<string, { repositoryName: string; imageTag: string }> };

function soleImage(assembly: string): DockerImage {
  const images = readdirSync(assembly)
    .filter((file) => file.endsWith(".assets.json"))
    .flatMap((file) => Object.values((JSON.parse(readFileSync(join(assembly, file), "utf8")) as { dockerImages?: Record<string, DockerImage> }).dockerImages ?? {}));
  if (images.length !== 1) throw new Error(`合成の結果のイメージが 1 つでない（${images.length} 個）`);
  return images[0]!;
}

export function publishImage(assembly: string, repository: string, exec: Run = run): "published" | "exists" {
  const { source, destinations } = soleImage(assembly);
  const tags = Object.values(destinations).filter(({ repositoryName }) => repositoryName === repository).map(({ imageTag }) => imageTag);
  const [tag] = tags;
  if (tag === undefined || tags.length !== 1) throw new Error("合成の結果のイメージの置き先が、アプリ専用の置き場でない");

  const found = exec("aws", ["ecr", "list-images", "--repository-name", repository, "--query", `imageIds[?imageTag=='${tag}'].imageTag`, "--output", "text"]);
  if (found.trim() !== "") return "exists";
  const uri = exec("aws", ["ecr", "describe-repositories", "--repository-names", repository, "--query", "repositories[0].repositoryUri", "--output", "text"]).trim();
  exec("docker", ["login", "--username", "AWS", "--password-stdin", uri.split("/")[0]!], exec("aws", ["ecr", "get-login-password"]));
  exec("docker", ["build", "--platform", source.platform, "--tag", `${uri}:${tag}`, join(assembly, source.directory)]);
  exec("docker", ["push", `${uri}:${tag}`]);
  return "published";
}

if (import.meta.main) {
  const [assembly, repository] = process.argv.slice(2);
  if (!assembly || !repository) throw new Error("使い方: connector-browser-image.ts <合成の結果のディレクトリ> <置き場の名前>");
  console.log(publishImage(assembly, repository) === "exists" ? "同じイメージが置いてあるので、組み立てない" : "イメージを組み立てて置いた");
}
