import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentTag, IMAGE_MAX_AGE_MS, readSessionFiles, sessionBuildArgs, type SessionFiles, sessionImageTags, writeImageContext } from "../src/session-image.ts";

// 反映のパイプライン（infra/lib/pipeline-stack.ts の「セッションのイメージ」の段）が、版ごとのセッションのイメージを組み立てて置き場へ置く
// （docs/nd-factory/detail/session-images.md の「置き場から取る」）。PC の nd ランタイムと同じファイルと同じ要約値でタグを付ける。
//   check <置き場>: 組み立てが要れば `true`、要らなければ `false` を標準出力へ出す。要らなければ、パイプラインは build・publish・prune を飛ばす
//   resolve <置き場>: 置き場にある今のイメージの名前（publish が出すものと同じ形）を標準出力へ出す。無ければ失敗する
//   build <置き場> <CPU>: その CPU のイメージを、組み立てる時点の最新のツールとイメージで組み立て、置く前の検査を通してから `<置き場>:<タグ>-<CPU>` へ置く。
//     置いてから 1 日以内の同じタグが置き場にあれば、組み立てない
//   publish <置き場>: 2 つの CPU のイメージを 1 つのタグ `<置き場>:<タグ>` にまとめ、`<置き場>:<タグ>@sha256:<64 桁>` を標準出力へ出す。
//     まとめた後に CPU ごとのイメージが替わっていなければ、今ある名前を出す
//   prune <置き場> <名前>: 反映が済んだ後に、置き場の古いイメージを消す。<名前> は、反映した nd ランタイムが指すイメージ
// npm ci をせずに打つので、Node の組み込みと src/session-image.ts のほかを import しない

/** 置く CPU。CodeBuild の arm64 と x86_64 の環境で、それぞれの CPU のイメージを組み立てる */
const IMAGE_ARCHES = ["arm64", "amd64"] as const;
type Arch = (typeof IMAGE_ARCHES)[number];

/** コマンド（`docker` か `aws`）を打つ。経過は標準エラー出力へ流し、標準出力だけを返す */
export type Cli = (args: readonly string[]) => { code: number; stdout: string };

const must = (cli: Cli, args: readonly string[], name = "docker"): string => {
  const result = cli(args);
  if (result.code !== 0) throw new Error(`${name} ${args[0]} ${args[1] ?? ""} が ${result.code} で終わった`);
  return result.stdout;
};

/** 置き場にあるイメージ。`index` は、CPU ごとのイメージをまとめたもの */
type StoredImage = { readonly digest: string; readonly tags: readonly string[]; readonly pushedAt: number; readonly index: boolean };

/** `aws ecr-public` の、この置き場への操作の引数。ECR Public は us-east-1 にだけあり、名前は `public.ecr.aws/<登録の別名>/` の後 */
const ecrArgs = (operation: string, repository: string): string[] => ["ecr-public", operation, "--region", "us-east-1", "--output", "json", "--repository-name", repository.split("/").slice(2).join("/")];

/** 置き場のイメージを読む。置いた時刻を読めなければ投げる（古さを誤って、組み立てを省いたり消したりしない） */
function storedImages(repository: string, aws: Cli): StoredImage[] {
  const { imageDetails } = JSON.parse(must(aws, ecrArgs("describe-images", repository), "aws")) as {
    imageDetails: { imageDigest: string; imageTags?: string[]; imagePushedAt: string; imageManifestMediaType?: string }[];
  };
  return imageDetails.map((image) => {
    const pushedAt = typeof image.imagePushedAt === "string" ? Date.parse(image.imagePushedAt) : Number.NaN;
    if (Number.isNaN(pushedAt)) throw new Error(`${image.imageDigest} を置いた時刻を読めない`);
    return { digest: image.imageDigest, tags: image.imageTags ?? [], pushedAt, index: /manifest\.list|image\.index/.test(image.imageManifestMediaType ?? "") };
  });
}

const tagged = (images: readonly StoredImage[], tag: string): StoredImage | undefined => images.find((image) => image.tags.includes(tag));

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
// セッションの利用者として、すぐ使えるはずの道具が起動することと、Kiro と gwscli の本体が初めて使うときに配布元から入って起動することを確かめる（gwscli に --version は無い）
const USE_PROBE = "set -euo pipefail; claude --version; codex --version; ndf --version; kiro-cli --version; gwscli version";

/**
 * 置く前の検査（session-images.md の「置く前の検査」）。公開の置き場には再配布を許すものだけを置くので、Kiro の本体が入っておらず（入口だけ）、
 * Claude Code の本体が配布元の manifest の SHA-256 と一致し、Claude Code・Codex・NDF がすぐ使え、Kiro と gwscli の本体が初めて使うときに入ることを確かめる。外れれば投げる
 */
async function verifyPublished(files: SessionFiles, ref: string, arch: Arch, docker: Cli, fetch: FetchText = fetchText): Promise<void> {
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

/** 置いてから 1 日以内なら、同じタグのイメージをそのまま使う。タグは版を含まないので、過ぎたら最新のツールとイメージで組み立て直す（session-images.md の「古くならないようにする」） */
const isFresh = (image: StoredImage | undefined, now: number): boolean => image !== undefined && now - image.pushedAt <= IMAGE_MAX_AGE_MS;

/** 置き場の `tag` のまとめ。CPU ごとのイメージが、まとめた後に置き直されていれば undefined */
function currentManifest(images: readonly StoredImage[], tag: string): StoredImage | undefined {
  const current = tagged(images, tag);
  return current !== undefined && IMAGE_ARCHES.every((arch) => (tagged(images, `${tag}-${arch}`)?.pushedAt ?? Infinity) <= current.pushedAt) ? current : undefined;
}

/** 組み立てが要るか。どの CPU のイメージも置いてから 1 日以内で、まとめ直しも要らなければ、要らない */
export function buildNeeded(files: SessionFiles, repository: string, aws: Cli, now = Date.now()): boolean {
  const tag = publishedTag(files);
  const images = storedImages(repository, aws);
  return currentManifest(images, tag) === undefined || !IMAGE_ARCHES.every((arch) => isFresh(tagged(images, `${tag}-${arch}`), now));
}

/** 置き場にある今のイメージの名前（ダイジェストつき）。このリポジトリのファイルで組み立てたものが無ければ投げる */
export function resolvePublished(files: SessionFiles, repository: string, aws: Cli): string {
  const tag = publishedTag(files);
  const current = currentManifest(storedImages(repository, aws), tag);
  if (current === undefined) throw new Error(`置き場に ${tag} のイメージが無い`);
  return `${repository}:${tag}@${current.digest}`;
}

/** その CPU のイメージを組み立て、置く前の検査を通してから置く。置いてから 1 日以内の同じタグがあれば何もしない。置き場の名前を返す */
export async function buildPublished(files: SessionFiles, repository: string, arch: Arch, docker: Cli, aws: Cli, dir: string, fetch: FetchText = fetchText, now = Date.now()): Promise<string> {
  const tag = `${publishedTag(files)}-${arch}`;
  const ref = `${repository}:${tag}`;
  if (isFresh(tagged(storedImages(repository, aws), tag), now)) return ref;
  await writeImageContext(dir, files);
  const args = sessionBuildArgs(dir, { ...sessionImageTags(files), session: ref });
  must(docker, ["build", ...args.base]);
  must(docker, ["build", ...args.session]);
  await verifyPublished(files, ref, arch, docker, fetch);
  must(docker, ["push", ref]);
  return ref;
}

/** CPU ごとのイメージを 1 つのタグにまとめて置き、ダイジェストで固定した名前を返す。まとめた後に CPU ごとのイメージが替わっていなければ、今ある名前を返す */
export function publishManifest(files: SessionFiles, repository: string, docker: Cli, aws: Cli): string {
  const tag = publishedTag(files);
  const ref = `${repository}:${tag}`;
  const current = currentManifest(storedImages(repository, aws), tag);
  if (current !== undefined) return `${ref}@${current.digest}`;
  must(docker, ["manifest", "create", "--amend", ref, ...IMAGE_ARCHES.map((arch) => `${ref}-${arch}`)]);
  const digest = /sha256:[0-9a-f]{64}/.exec(must(docker, ["manifest", "push", "--purge", ref]))?.[0];
  if (digest === undefined) throw new Error(`${ref} のダイジェストを読めない`);
  return `${ref}@${digest}`;
}

/** 前のイメージを、次のイメージに替わってから残しておく長さ。前の nd ランタイムの PC が、更新するまでの間に取れるようにする */
const KEEP_REPLACED_MS = 14 * 24 * 60 * 60_000;
/** `batch-delete-image` が 1 回に受ける数の上限 */
const DELETE_BATCH = 100;

/** イメージを DELETE_BATCH 件ずつの要求で消す。消せないものがあれば、続きを消さずに投げる */
function deleteImages(repository: string, digests: readonly string[], aws: Cli): void {
  for (let at = 0; at < digests.length; at += DELETE_BATCH) {
    const ids = digests.slice(at, at + DELETE_BATCH).map((digest) => `imageDigest=${digest}`);
    const { failures = [] } = JSON.parse(must(aws, [...ecrArgs("batch-delete-image", repository), "--image-ids", ...ids], "aws")) as { failures?: { failureCode?: string }[] };
    if (failures.length > 0) throw new Error(`置き場のイメージを ${failures.length} 件消せない: ${[...new Set(failures.map((failure) => failure.failureCode))].join(", ")}`);
  }
}

/**
 * 置き場の古いイメージを消し、消したダイジェストを返す（session-images.md の「置き場の古いイメージを消す」）。
 * `distributed`（反映した nd ランタイムが指すイメージ）と、それより新しい最新のまとめと、次に替わってから KEEP_REPLACED_MS を過ぎていないまとめと、
 * それらが指す CPU ごとのイメージは消さない
 */
export function pruneImages(repository: string, distributed: string, docker: Cli, aws: Cli, now = Date.now()): string[] {
  const images = storedImages(repository, aws).sort((a, b) => b.pushedAt - a.pushedAt);
  const live = distributed.slice(distributed.lastIndexOf("@") + 1);
  if (!images.some((image) => image.digest === live)) throw new Error(`反映した nd ランタイムが指すイメージが置き場に無いので、何も消さない: ${distributed}`);
  const indexes = images.filter((image) => image.index);
  const singles = images.filter((image) => !image.index);
  const recent = (at: number): boolean => now - at <= KEEP_REPLACED_MS;
  const keep = new Set([
    live,
    ...indexes.filter((_, i) => i === 0 || recent(indexes[i - 1]!.pushedAt)).map((image) => image.digest),
    ...singles.filter((image) => recent(image.pushedAt)).map((image) => image.digest),
  ]);
  // まとめが指すイメージも残す。回している間に足したものも、続けて見る
  for (const digest of keep) {
    if (!indexes.some((image) => image.digest === digest)) continue;
    const { manifests } = JSON.parse(must(docker, ["manifest", "inspect", `${repository}@${digest}`])) as { manifests: { digest: string }[] };
    for (const child of manifests) keep.add(child.digest);
  }
  // まとめの削除の要求がすべて済んでから、CPU ごとのイメージを別の要求で消す。ECR は、まとめが指しているイメージを消すことを断る
  const old = (group: readonly StoredImage[]): string[] => group.map((image) => image.digest).filter((digest) => !keep.has(digest));
  const [oldIndexes, oldSingles] = [old(indexes), old(singles)];
  deleteImages(repository, oldIndexes, aws);
  deleteImages(repository, oldSingles, aws);
  return [...oldIndexes, ...oldSingles];
}

const cli = (name: string): Cli => (args) => {
  // 置き場の一覧は既定の上限（1 MiB）を超え得る
  const result = spawnSync(name, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: result.status ?? 1, stdout: result.stdout ?? "" };
};
const awsCli = cli("aws");
const dockerCli: Cli = (args) => {
  const result = cli("docker")(args);
  process.stderr.write(result.stdout);
  return result;
};

async function main([command, repository, target]: readonly string[]): Promise<void> {
  if (repository === undefined || repository === "") throw new Error("置き場の指定が無い");
  if (command === "prune") {
    console.error(`消した古いイメージ: ${pruneImages(repository, target ?? "", dockerCli, awsCli).length} 件`);
    return;
  }
  const files = await readSessionFiles();
  if (command === "check" || command === "resolve") {
    process.stdout.write(command === "check" ? String(buildNeeded(files, repository, awsCli)) : resolvePublished(files, repository, awsCli));
    return;
  }
  if (command === "publish") {
    process.stdout.write(publishManifest(files, repository, dockerCli, awsCli));
    return;
  }
  if (command !== "build" || !IMAGE_ARCHES.includes(target as Arch)) throw new Error(`使い方: session-image.ts check <置き場> か resolve <置き場> か build <置き場> <${IMAGE_ARCHES.join("|")}> か publish <置き場> か prune <置き場> <名前>`);
  const dir = await mkdtemp(join(tmpdir(), "nd-session-image-"));
  try {
    console.error(`置き場のイメージ: ${await buildPublished(files, repository, target as Arch, dockerCli, awsCli, dir)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`セッションのイメージの手順（${process.argv[2] ?? ""}）に失敗した: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
