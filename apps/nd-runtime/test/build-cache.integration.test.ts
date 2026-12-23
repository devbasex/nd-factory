import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dropOwnBuildCache } from "../src/build-cache.ts";
import { createCommandRunner } from "../src/command.ts";
import { SESSION_IMAGE_LABEL } from "../src/session-image.ts";

// 組み立てが残したビルドキャッシュの片付けを、本物の Docker（buildx の出力の形と、prune の絞り込み）で確かめる（#2042）。
// 何も取らないよう、scratch の上に小さいファイルを写すだけのイメージを、nd ランタイムのものと利用者のものに見立てて組み立てる

const run = createCommandRunner("docker");
const docker = async (args: readonly string[], timeoutMs = 60_000) => await run(args, { timeoutMs });
const TAG = `nd-build-cache-it-${randomBytes(4).toString("hex")}`;

describe("本物の Docker のビルドキャッシュ（#2042）", () => {
  let dir: string;
  const must = async (args: readonly string[]): Promise<string> => {
    const result = await docker(args);
    if (result.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} が失敗した: ${result.stderr}`);
    return result.stdout;
  };
  const build = async (name: string, labels: readonly string[]): Promise<void> => {
    await writeFile(join(dir, "file"), randomBytes(16).toString("hex"));
    await must(["build", "--no-cache", "--tag", `${TAG}:${name}`, ...labels, dir]);
  };
  /** 組み立てた段の記録の ID。文脈の写し（source.local）は、組み立てどうしで使い回すので数えない */
  const layers = async (): Promise<string[]> => (await must(["buildx", "du", "--verbose"])).split(/\n\s*\n/).flatMap((block) => (/^Type:\s+regular/m.test(block) ? [/^ID:\s+(\S+)/m.exec(block)?.[1] ?? ""] : []));

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-build-cache-it-"));
    await writeFile(join(dir, "Dockerfile"), "FROM scratch\nCOPY file /file\n");
  });
  afterAll(async () => {
    await docker(["rmi", `${TAG}:user`, `${TAG}:own`]);
    await rm(dir, { recursive: true, force: true });
  });

  it("nd ランタイムのラベルの組み立てを繰り返しても記録は増えず、利用者の記録と、組み立てたイメージは残る", async () => {
    await dropOwnBuildCache(docker);
    await build("user", []);
    const users = await layers();
    expect(users.length).toBeGreaterThan(0);
    for (let round = 0; round < 3; round += 1) {
      await build("own", ["--label", `${SESSION_IMAGE_LABEL}=1`]);
      expect((await layers()).length).toBeGreaterThan(users.length);
      expect(await dropOwnBuildCache(docker)).toBe(true);
      expect((await layers()).sort()).toEqual([...users].sort());
    }
    await must(["image", "inspect", `${TAG}:own`]);
  });
});
