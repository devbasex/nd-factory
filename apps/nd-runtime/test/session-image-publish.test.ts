import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publishedImage } from "../scripts/bundle.ts";
import { buildPublished, type DockerCli, type FetchText, publishedTag, publishManifest } from "../scripts/session-image.ts";
import { parsePublishedImage, readSessionFiles, type SessionFiles, sessionImageTags } from "../src/session-image.ts";

// 反映のパイプラインが版ごとのセッションのイメージを置き、束ねる nd ランタイムに名前を書く（#1263。session-images.md の「置き場から取る」）

const REPOSITORY = "public.ecr.aws/example/nd-session";
const DIGEST = `sha256:${"c".repeat(64)}`;

let files: SessionFiles;
let dir: string;
beforeEach(async () => {
  files = await readSessionFiles();
  dir = await mkdtemp(join(tmpdir(), "nd-session-image-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const CLAUDE_SUM = "a".repeat(64);
/** Claude Code の配布元。版 2.1.400 の manifest に、どちらの CPU も CLAUDE_SUM を書く */
const claudeSite: FetchText = async (url) => {
  if (url !== "https://downloads.claude.ai/claude-code-releases/2.1.400/manifest.json") throw new Error(`${url} を取れない（404）`);
  return JSON.stringify({ platforms: { "linux-arm64": { checksum: CLAUDE_SUM }, "linux-x64": { checksum: CLAUDE_SUM } } });
};
/** 置く前の検査がイメージの中で読む値。既定は、検査を通る中身 */
const probe = (more: { claude?: string; entry?: string; kiro?: string[] } = {}): string =>
  [`claude_version 2.1.400`, `claude_sum ${more.claude ?? CLAUDE_SUM}`, `kiro_entry_sum ${more.entry ?? createHash("sha256").update(files["kiro.sh"]).digest("hex")}`, ...(more.kiro ?? []).map((path) => `kiro_file ${path}`), ""].join("\n");

/** 置き場を持つ偽の docker。置き場にある名前は `stored` に持つ。`docker run` は、ネットワークを外した検査なら `contents` を返し、使う検査なら `use` で終わる */
function fakeDocker(stored: Set<string> = new Set(), contents?: string, use = 0) {
  const calls: string[][] = [];
  const docker: DockerCli = (args) => {
    calls.push([...args]);
    const [first, second] = args;
    if (first === "run") return args.includes("none") ? { code: 0, stdout: contents ?? probe() } : { code: use, stdout: "" };
    if (first === "manifest" && second === "inspect") return { code: stored.has(String(args[2])) ? 0 : 1, stdout: "" };
    if (first === "push") stored.add(String(args[1]));
    if (first === "manifest" && second === "push") return { code: 0, stdout: `${DIGEST}\n` };
    return { code: 0, stdout: "" };
  };
  return { docker, calls, stored };
}

describe("置き場の名前の形", () => {
  it("置き場・中身の要約値のタグ・ダイジェストに分ける。ダイジェストで固定していない名前は読まない", () => {
    expect(parsePublishedImage(`${REPOSITORY}:0123456789ab@${DIGEST}`)).toEqual({ repository: REPOSITORY, tag: "0123456789ab", digest: DIGEST });
    expect(parsePublishedImage(`${REPOSITORY}:0123456789ab`)).toBeNull();
    expect(parsePublishedImage(`${REPOSITORY}:latest@${DIGEST}`)).toBeNull();
    expect(parsePublishedImage(`${REPOSITORY}@${DIGEST}`)).toBeNull();
  });

  it("層のタグは nd ランタイムの配布物と道具の版によらず、組み立てに使うファイルだけで決まる", () => {
    const { session } = sessionImageTags(files);
    expect(publishedTag(files)).toBe(session.slice(session.indexOf(":") + 1));
    expect(publishedTag({ ...files, "session.sh": `${files["session.sh"]}\n# 次の版` })).not.toBe(publishedTag(files));
  });
});

describe("CPU ごとのイメージを置く", () => {
  it.each(["arm64", "amd64"] as const)("%s: 土台と層を組み立て、層を PC と同じ要約値のタグに CPU を添えて置く", async (arch) => {
    const { docker, calls, stored } = fakeDocker();
    const ref = await buildPublished(files, REPOSITORY, arch, docker, dir, claudeSite);
    expect(ref).toBe(`${REPOSITORY}:${publishedTag(files)}-${arch}`);
    const built = calls.filter((c) => c[0] === "build");
    expect(built.map((c) => c[c.indexOf("--tag") + 1])).toEqual([sessionImageTags(files).base, ref]);
    expect(built[1]).toEqual(expect.arrayContaining([`BASE=${sessionImageTags(files).base}`]));
    expect([...stored]).toEqual([ref]);
    // 組み立ての文脈に、nd ランタイムの配布物を入れない
    expect((await readdir(dir)).sort()).toEqual(Object.keys(files).sort());
  });

  it("同じ中身のイメージが置き場にあっても、土台から最新を取り直し、前の層を使い回さずに組み立てて置き直す（#1363）", async () => {
    const ref = `${REPOSITORY}:${publishedTag(files)}-arm64`;
    const { docker, calls } = fakeDocker(new Set([ref]));
    await buildPublished(files, REPOSITORY, "arm64", docker, dir, claudeSite);
    const [base, session] = calls.filter((c) => c[0] === "build");
    expect(base).toEqual(expect.arrayContaining(["--pull", "--no-cache"]));
    expect(session).toEqual(expect.arrayContaining(["--no-cache"]));
    expect(calls).toContainEqual(["push", ref]);
  });

  it("組み立てに失敗したら、置かずに止める", async () => {
    const { calls } = fakeDocker();
    const failing: DockerCli = (args) => {
      calls.push([...args]);
      return { code: args[0] === "build" ? 1 : args[0] === "manifest" ? 1 : 0, stdout: "" };
    };
    await expect(buildPublished(files, REPOSITORY, "amd64", failing, dir, claudeSite)).rejects.toThrow("docker build");
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });
});

describe("置く前の検査（#1442）", () => {
  it.each(["arm64", "amd64"] as const)("%s: 組み立てた層を、ネットワークを外して中身を調べ、利用者として使えることを確かめてから置く", async (arch) => {
    const { docker, calls } = fakeDocker();
    const ref = await buildPublished(files, REPOSITORY, arch, docker, dir, claudeSite);
    const runs = calls.filter((c) => c[0] === "run");
    expect(runs[0]).toEqual(expect.arrayContaining(["--network", "none", "--user", "0", ref]));
    // Claude Code・Codex・NDF・code-server がすぐ起動し、Kiro は初めて使うときに配布元から入る
    expect(runs[1]?.at(-1)).toMatch(/claude --version.*codex --version.*ndf --version.*code-server --version.*kiro-cli --version/);
    expect(runs[1]).not.toContain("none");
    expect(calls.findIndex((c) => c[0] === "push")).toBeGreaterThan(calls.lastIndexOf(runs[1]!));
  });

  it.each([
    ["Kiro の本体が入っている", { kiro: ["/usr/local/bin/kiro-cli-chat"] }, "Kiro の本体が入っている"],
    ["kiro-cli が入口でない", { entry: "b".repeat(64) }, "Kiro の入口"],
    ["Claude Code の本体が配布元の SHA-256 と違う", { claude: "b".repeat(64) }, "配布元の SHA-256 と一致しない"],
  ])("%sなら、置かずに止める", async (_name, contents, message) => {
    const { docker, calls } = fakeDocker(new Set(), probe(contents));
    await expect(buildPublished(files, REPOSITORY, "arm64", docker, dir, claudeSite)).rejects.toThrow(message);
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });

  it("配布元の manifest を読めなければ、置かずに止める", async () => {
    const { docker, calls } = fakeDocker(new Set(), probe().replace("2.1.400", "2.1.401"));
    await expect(buildPublished(files, REPOSITORY, "amd64", docker, dir, claudeSite)).rejects.toThrow("404");
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });

  it("利用者として使えなければ（Kiro を入れられないときも）、置かずに止める", async () => {
    const { docker, calls } = fakeDocker(new Set(), undefined, 1);
    await expect(buildPublished(files, REPOSITORY, "arm64", docker, dir, claudeSite)).rejects.toThrow("docker run");
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });
});

describe("2 つの CPU のイメージをまとめる", () => {
  it("arm64 と amd64 を 1 つのタグにまとめて置き、ダイジェストで固定した名前を返す", () => {
    const { docker, calls } = fakeDocker();
    const tag = `${REPOSITORY}:${publishedTag(files)}`;
    expect(publishManifest(files, REPOSITORY, docker)).toBe(`${tag}@${DIGEST}`);
    expect(calls[0]).toEqual(["manifest", "create", "--amend", tag, `${tag}-arm64`, `${tag}-amd64`]);
  });

  it("ダイジェストを読めなければ止める", () => {
    const docker: DockerCli = () => ({ code: 0, stdout: "" });
    expect(() => publishManifest(files, REPOSITORY, docker)).toThrow("ダイジェスト");
  });
});

describe("束ねる nd ランタイムに書く名前", () => {
  it("置いたイメージの名前をそのまま書く。無ければ空（PC が組み立てる）", () => {
    const published = `${REPOSITORY}:${publishedTag(files)}@${DIGEST}`;
    expect(publishedImage(published, files)).toBe(published);
    expect(publishedImage(undefined, files)).toBe("");
    expect(publishedImage("", files)).toBe("");
  });

  it.each([
    ["形が違う", `${REPOSITORY}:latest`],
    ["タグが束ねるファイルの要約値と違う", `${REPOSITORY}:0123456789ab@${DIGEST}`],
  ])("%sなら束ねずに止める", (_name, value) => {
    expect(() => publishedImage(value, files)).toThrow("ND_SESSION_IMAGE");
  });
});
