import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Kiro の CLI の入口（session/kiro.sh。#1442）。Kiro は再配布を許さないのでイメージに入れず、初めて使うときに配布元から入れる。
// 配布元の代わりに手元のファイルを返す curl（取った URL を記録する）を置き、本体の置き場を一時のディレクトリへ替えて打つ

const ENTRY = fileURLToPath(new URL("../session/kiro.sh", import.meta.url));
const MANIFEST = "prod.download.cli.kiro.dev_stable_latest_manifest.json";

let root: string;
let site: string;
let fake: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-kiro-entry-"));
  site = join(root, "site");
  fake = join(root, "fake");
  dir = join(root, "home", ".local", "share", "kiro-cli", "nd-cli");
  await mkdir(site, { recursive: true });
  await mkdir(fake, { recursive: true });
  // 配布物を取るときは少し待ち、同時に呼ばれたときに重なるようにする
  await writeFile(
    join(fake, "curl"),
    `#!/bin/sh\nprev=; out=; for a; do [ "$prev" = -o ] && out=$a; prev=$a; done\necho "$prev" >> "${join(root, "fetched")}"\nfile="${site}/$(printf %s "$prev" | sed 's|^https://||; s|[/?&=]|_|g')"\n[ -f "$file" ] || exit 22\ncase "$prev" in *.tar.gz) sleep 0.5 ;; esac\nif [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi\n`,
    { mode: 0o755 },
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 版 `version` を出し、ほかの引数はそのまま出す本体 */
const body = (version: string): string => `#!/bin/sh\nif [ "$1" = --version ]; then echo 'kiro-cli ${version}'; else echo "ran $*"; fi\n`;

/** 配布元に、版 `version` の配布物と、SHA-256 が `sum`（省くと本物の値）の manifest を置く */
async function release(version: string, sum?: string): Promise<void> {
  const tree = join(root, `release-${version}`);
  await mkdir(join(tree, "kirocli", "bin"), { recursive: true });
  await writeFile(join(tree, "kirocli", "bin", "kiro-cli"), body(version), { mode: 0o755 });
  const tarball = join(site, `prod.download.cli.kiro.dev_stable_${version}_kirocli.tar.gz`);
  spawnSync("tar", ["-czf", tarball, "-C", tree, "kirocli"]);
  const arch = spawnSync("uname", ["-m"], { encoding: "utf8" }).stdout.trim();
  const actual = createHash("sha256").update(await readFile(tarball)).digest("hex");
  await writeFile(join(site, MANIFEST), JSON.stringify({ version, packages: [{ targetTriple: `${arch}-unknown-linux-musl`, fileType: "tarGz", download: `${version}/kirocli.tar.gz`, sha256: sum ?? actual }] }));
}

/** 前に入れた本体を置く */
async function installed(version: string): Promise<void> {
  await mkdir(join(dir, "bin"), { recursive: true });
  await writeFile(join(dir, "bin", "kiro-cli"), body(version), { mode: 0o755 });
}

const kiro = async (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
  await new Promise((resolve) =>
    execFile("bash", [ENTRY, ...args], { env: { PATH: `${fake}:${env["PATH"] ?? ""}`, HOME: join(root, "home") } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr })),
  );
const fetched = async (): Promise<string[]> => (await readFile(join(root, "fetched"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");

describe("Kiro の入口", () => {
  it("初めて使うときに、配布元の manifest の SHA-256 と照合してから入れ、そのまま本体を打つ", async () => {
    await release("9.9.9");
    const result = await kiro("chat", "--no-interactive", "質問");
    expect(result).toMatchObject({ code: 0, stdout: "ran chat --no-interactive 質問\n" });
    expect(spawnSync(join(dir, "bin", "kiro-cli"), ["--version"], { encoding: "utf8" }).stdout).toBe("kiro-cli 9.9.9\n");
    expect((await readdir(dirname(dir))).filter((name) => name.includes(".new."))).toEqual([]);
  });

  it.each(["whoami", "logout"])("%s: 入っていなければ取りに行かず、69 で終わる", async (command) => {
    await release("9.9.9");
    const result = await kiro(command);
    expect(result.code).toBe(69);
    expect(result.stderr).toContain("まだ入っていません");
    expect(await fetched()).toEqual([]);
  });

  it("whoami: 入っていれば、取りに行かずに本体へ渡す", async () => {
    await installed("1.0.0");
    expect(await kiro("whoami")).toMatchObject({ code: 0, stdout: "ran whoami\n" });
    expect(await fetched()).toEqual([]);
  });

  it("同時に 2 つ呼ばれても、配布物を取るのは 1 回で、どちらも本体を打つ", async () => {
    await release("9.9.9");
    const results = await Promise.all([kiro("chat", "a"), kiro("chat", "b")]);
    expect(results.map((r) => [r.code, r.stdout])).toEqual([
      [0, "ran chat a\n"],
      [0, "ran chat b\n"],
    ]);
    expect((await fetched()).filter((url) => url.endsWith(".tar.gz"))).toHaveLength(1);
  });

  it("SHA-256 が合わなければ入れず、理由を出して 1 で終わる", async () => {
    await release("9.9.9", "0".repeat(64));
    const result = await kiro("chat");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("SHA-256 が配布元の manifest と合いません");
    expect(result.stderr).toContain("Kiro を使えません");
    expect(spawnSync("test", ["-e", join(dir, "bin", "kiro-cli")]).status).toBe(1);
  });

  it("配布元に届かなければ、理由を出して 1 で終わる", async () => {
    const result = await kiro("--version");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("配布元から最新の版を読めません");
    // 取る途中のファイルを残さない
    expect((await readdir(dirname(dir))).filter((name) => name.includes(".new."))).toEqual([]);
  });

  it("入っている版が古ければ、使うときに最新にする。もう最新なら配布物を取らない", async () => {
    await installed("1.0.0");
    await release("9.9.9");
    expect((await kiro("--version")).stdout).toBe("kiro-cli 9.9.9\n");
    await kiro("chat");
    expect((await fetched()).filter((url) => url.endsWith(".tar.gz"))).toHaveLength(1);
  });

  it("入っている版があれば、最新にできなくても、その版で続ける", async () => {
    await installed("1.0.0");
    const result = await kiro("chat");
    expect(result).toMatchObject({ code: 0, stdout: "ran chat\n" });
    expect(result.stderr).toContain("入っている版で続けます");
  });

  it("版と要約値を書かない", async () => {
    expect(await readFile(ENTRY, "utf8")).not.toMatch(/[0-9a-f]{64}|\d+\.\d+\.\d+/);
  });
});
