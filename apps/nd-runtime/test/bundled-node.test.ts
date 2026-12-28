import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundledNodePath, hasBundledNode, installBundledNode, type NodeDist, nodePlatformOf, switchBundledNode } from "../src/bundled-node.ts";
import type { ExecResult } from "../src/io.ts";
import { setupScript } from "../scripts/bundle.ts";

// 同梱の Node.js（#1718）。PC の Node.js を使わずに、決まった版を状態ディレクトリへ置き、版を替え、登録のコマンドが PC の Node.js なしで進むこと

const VERSION = "24.0.0";
const TEMPLATE = fileURLToPath(new URL("../setup/nd-setup.sh", import.meta.url));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-bundled-node-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const exec = (command: string, args: readonly string[]): Promise<ExecResult> =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error === null) return resolve({ code: 0, output: `${stdout}${stderr}` });
      if (typeof error.code === "number") return resolve({ code: error.code, output: `${stdout}${stderr}` });
      reject(error);
    });
  });

/**
 * 公式の配布物と同じ形（`node-v<版>-<名前>/bin/node`）の作り物。中の `node` は、`--version` に `v<版>` を返し、
 * ほかの引数では、受けた引数と環境変数 ND_RUNTIME_NODE_ARCHIVE を `$ND_TEST_OUT` に書き、`$ND_TEST_EXIT`（無ければ 0）で終わるシェルのスクリプト
 */
async function fakeNodeArchive(version: string, platform: string): Promise<{ path: string; sha256: string }> {
  const name = `node-v${version}-${platform}`;
  const bin = join(root, "src", name, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "node"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${version}; exit 0; fi\nprintf '%s\\n' "$@" > "$ND_TEST_OUT/args"\n[ -f "$ND_RUNTIME_NODE_ARCHIVE" ] && echo present > "$ND_TEST_OUT/archive"\nexit "\${ND_TEST_EXIT:-0}"\n`,
  );
  await chmod(join(bin, "node"), 0o755);
  const path = join(root, `${name}.tar.gz`);
  expect(spawnSync("tar", ["-czf", path, "-C", join(root, "src"), name]).status).toBe(0);
  return { path, sha256: createHash("sha256").update(await readFile(path)).digest("hex") };
}

const distWith = (version: string, sha256: string): NodeDist => ({ version, sha256: { "darwin-arm64": sha256, "darwin-x64": sha256, "linux-x64": sha256, "linux-arm64": sha256 }, image: "" });

describe("同梱の Node.js を置く", () => {
  it("OS と CPU から公式の配布物の名前を選び、対応しない組は null", () => {
    expect(nodePlatformOf("darwin", "arm64")).toBe("darwin-arm64");
    expect(nodePlatformOf("linux", "x64")).toBe("linux-x64");
    expect(nodePlatformOf("win32", "x64")).toBeNull();
    expect(nodePlatformOf("linux", "ia32")).toBeNull();
  });

  it("SHA-256 の合う配布物を node/<版>/ に置き、current を替えると常駐の指す Node.js が使える", async () => {
    const archive = await fakeNodeArchive(VERSION, "linux-x64");
    const dir = join(root, "state");
    expect(await installBundledNode(dir, distWith(VERSION, archive.sha256), "linux-x64", { archive: archive.path }, { exec })).toEqual({ ok: true });
    expect(await hasBundledNode(dir)).toBe(false);
    expect(await switchBundledNode(dir, VERSION)).toBeNull();
    expect(await hasBundledNode(dir)).toBe(true);
    expect((await exec(bundledNodePath(dir), ["--version"])).output.trim()).toBe(`v${VERSION}`);
    // 作りかけのものは残さない
    expect((await readdir(join(dir, "node"))).sort()).toEqual(["24.0.0", "current"]);
  });

  it("SHA-256 が合わなければ何も置かない", async () => {
    const archive = await fakeNodeArchive(VERSION, "linux-x64");
    const dir = join(root, "state");
    expect(await installBundledNode(dir, distWith(VERSION, "0".repeat(64)), "linux-x64", { archive: archive.path }, { exec })).toEqual({ ok: false, reason: "digest_mismatch" });
    expect(await hasBundledNode(dir)).toBe(false);
    expect(await readdir(join(dir, "node")).catch(() => [])).toEqual([]);
  });

  it("取得の元から取るときも、SHA-256 で確かめる。届かなければ fetch_failed", async () => {
    const archive = await fakeNodeArchive(VERSION, "linux-x64");
    const content = await readFile(archive.path);
    const requested: string[] = [];
    const server = createServer((req, res) => {
      requested.push(req.url ?? "");
      res.end(content);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dist`;
      const dir = join(root, "state");
      expect(await installBundledNode(dir, distWith(VERSION, archive.sha256), "linux-x64", { fetch, origin }, { exec })).toEqual({ ok: true });
      expect(requested).toEqual([`/dist/v${VERSION}/node-v${VERSION}-linux-x64.tar.gz`]);
      const unreachable = await installBundledNode(join(root, "other"), distWith(VERSION, archive.sha256), "linux-x64", { fetch, origin: "http://127.0.0.1:1/dist" }, { exec });
      expect(unreachable).toEqual({ ok: false, reason: "fetch_failed" });
    } finally {
      server.close();
    }
  });

  it("取得の元が成功と答えないか、配布物が上限の 256 MiB を超えたら fetch_failed。転送（リダイレクト）は追う", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const asked: (RequestInit | undefined)[] = [];
    const installFrom = async (response: () => Response) => {
      const doFetch: typeof fetch = async (_, init) => {
        asked.push(init);
        return response();
      };
      return await installBundledNode(join(root, "state"), distWith(VERSION, "0".repeat(64)), "linux-x64", { fetch: doFetch, origin: "https://nodejs.example/dist" }, { exec });
    };
    const bodyOf = (chunks: number) => () => new Response(new ReadableStream({ start: (c) => (Array.from({ length: chunks }, () => c.enqueue(chunk)), c.close()) }));
    expect(await installFrom(() => new Response("無い", { status: 404 }))).toEqual({ ok: false, reason: "fetch_failed" });
    expect(await installFrom(bodyOf(257))).toEqual({ ok: false, reason: "fetch_failed" });
    // 上限の内なら読み切って、SHA-256 を照らす
    expect(await installFrom(bodyOf(1))).toEqual({ ok: false, reason: "digest_mismatch" });
    expect(asked.map((init) => init?.redirect)).toEqual([undefined, undefined, undefined]);
  });

  it("版を替えると current だけを替え、今の版と 1 つ前の版のほかを消す", async () => {
    const dir = join(root, "state");
    for (const version of ["21.0.0", "22.0.0", "23.0.0"]) await mkdir(join(dir, "node", version, "bin"), { recursive: true });
    await symlink("22.0.0", join(dir, "node", "current"));
    expect(await switchBundledNode(dir, "23.0.0")).toBe("22.0.0");
    expect((await readdir(join(dir, "node"))).sort()).toEqual(["22.0.0", "23.0.0", "current"]);
    await mkdir(join(dir, "node", "24.0.0", "bin"), { recursive: true });
    expect(await switchBundledNode(dir, "24.0.0")).toBe("23.0.0");
    expect(await readlink(join(dir, "node", "current"))).toBe("24.0.0");
    expect((await readdir(join(dir, "node"))).sort()).toEqual(["23.0.0", "24.0.0", "current"]);
  });
});

describe.skipIf(process.platform !== "linux")("登録のコマンド nd-setup.sh", () => {
  /** PC の Node.js を置かない PATH。シェルの道具だけをリンクで置く */
  async function pathWithoutNode(): Promise<string> {
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const tool of ["sh", "curl", "tar", "gzip", "sha256sum", "cut", "uname", "mktemp", "rm", "mkdir", "cat"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found !== "") await symlink(found, join(bin, tool));
    }
    return bin;
  }

  async function serve(files: Record<string, Buffer>): Promise<{ origin: string; close: () => void }> {
    const server = createServer((req, res) => {
      const body = files[req.url ?? ""];
      res.statusCode = body === undefined ? 404 : 200;
      res.end(body ?? "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
  }

  const platform = `linux-${process.arch === "arm64" ? "arm64" : "x64"}`;

  /** 同じプロセスの作り物のサーバーが応えられるよう、待たずに起こす */
  const run = (args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn("sh", [...args], { env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("close", (status) => resolve({ status, stderr }));
    });

  async function prepare(runtimeSha256?: string) {
    const archive = await fakeNodeArchive(VERSION, platform);
    const runtime = Buffer.from("// nd-runtime 作り物\n");
    const sum = runtimeSha256 ?? createHash("sha256").update(runtime).digest("hex");
    const script = join(root, "nd-setup.sh");
    await writeFile(script, setupScript(await readFile(TEMPLATE, "utf8"), distWith(VERSION, archive.sha256), sum));
    const server = await serve({ [`/dist/v${VERSION}/node-v${VERSION}-${platform}.tar.gz`]: await readFile(archive.path), "/nd-runtime.mjs": runtime });
    const out = join(root, "out");
    await mkdir(out);
    const tmp = join(root, "tmp");
    await mkdir(tmp);
    const env = { PATH: await pathWithoutNode(), HOME: root, TMPDIR: tmp, ND_NODE_MIRROR: `${server.origin}/dist`, ND_TEST_OUT: out };
    return { script, server, out, tmp, env };
  }

  it("PATH に node が無くても、決まった版の Node.js と nd-runtime.mjs を取って照合し、その Node.js で setup を起こす。終われば一時のものを消す", async () => {
    const { script, server, out, tmp, env } = await prepare();
    try {
      expect(spawnSync("sh", ["-c", "command -v node"], { env }).status).not.toBe(0);
      const ran = await run([script, "--runtime", `${server.origin}/nd-runtime.mjs`, "--api", "https://api.example.com", "--code", "ndfr_x"], env);
      expect(ran.stderr).toBe("");
      expect(ran.status).toBe(0);
      const args = (await readFile(join(out, "args"), "utf8")).trim().split("\n");
      expect(args.slice(1)).toEqual(["setup", "--api", "https://api.example.com", "--code", "ndfr_x"]);
      expect(args[0]).toMatch(/nd-runtime\.mjs$/);
      // setup は、照合した Node.js の配布物を受けて、状態ディレクトリへ置く
      expect(await readFile(join(out, "archive"), "utf8")).toBe("present\n");
      expect(await readdir(tmp)).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("nd-runtime.mjs の SHA-256 が合わなければ、setup を起こさずに止まり、何も残さない", async () => {
    const { script, server, out, tmp, env } = await prepare("0".repeat(64));
    try {
      const ran = await run([script, "--runtime", `${server.origin}/nd-runtime.mjs`, "--api", "https://api.example.com", "--code", "ndfr_x"], env);
      expect(ran.status).toBe(1);
      expect(ran.stderr).toContain("SHA-256 が合いません");
      expect(await readdir(out)).toEqual([]);
      expect(await readdir(tmp)).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("setup が失敗したら、その終了コードで終わり、一時のものを消す", async () => {
    const { script, server, tmp, env } = await prepare();
    try {
      const ran = await run([script, "--runtime", `${server.origin}/nd-runtime.mjs`], { ...env, ND_TEST_EXIT: "7" });
      expect(ran.status).toBe(7);
      expect(await readdir(tmp)).toEqual([]);
    } finally {
      server.close();
    }
  });

  // macOS の sh は、未定義の変数で止まると、`$?` が 0 のまま EXIT の trap に入る。Linux の sh では `exit 0` で同じ状態を作る（#3120）
  it.each([
    ["未定義の変数", ': "$nd_test_undefined"'],
    ["`$?` が 0 のままの中断", "exit 0"],
  ])("途中で止まったら（%s）、0 でない終了コードで終わり、setup を起こさず、一時のものを消す（#3120）", async (_name, stop) => {
    const { script, server, out, tmp, env } = await prepare();
    try {
      const text = await readFile(script, "utf8");
      const stopped = text.replace('mkdir "$work/node"\n', (line) => `${line}${stop}\n`);
      expect(stopped).not.toBe(text);
      await writeFile(script, stopped);
      const ran = await run([script, "--runtime", `${server.origin}/nd-runtime.mjs`], env);
      expect(ran.status).toBeGreaterThan(0);
      expect(await readdir(out)).toEqual([]);
      expect(await readdir(tmp)).toEqual([]);
    } finally {
      server.close();
    }
  });
});
