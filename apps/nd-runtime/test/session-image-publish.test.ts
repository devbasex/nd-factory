import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publishedImage } from "../scripts/bundle.ts";
import { buildPublished, type DockerCli, publishedTag, publishManifest } from "../scripts/session-image.ts";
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

/** 置き場を持つ偽の docker。置き場にある名前は `stored` に持つ */
function fakeDocker(stored: Set<string> = new Set()) {
  const calls: string[][] = [];
  const docker: DockerCli = (args) => {
    calls.push([...args]);
    const [first, second] = args;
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
    const ref = await buildPublished(files, REPOSITORY, arch, docker, dir);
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
    await buildPublished(files, REPOSITORY, "arm64", docker, dir);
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
    await expect(buildPublished(files, REPOSITORY, "amd64", failing, dir)).rejects.toThrow("docker build");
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
