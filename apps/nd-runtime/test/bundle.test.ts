import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bundle, nodeDistOf } from "../scripts/bundle.ts";
import { NODE_PLATFORMS } from "../src/bundled-node.ts";
import { FAKE_NODE_DIST } from "./support.ts";

// 束ねるときは、本体とコンテナの部分のそれぞれで、束ねた中身が最後に変わったコミットを探すので時間がかかる
let out: string;
beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-runtime-bundle-"));
});
afterEach(async () => {
  await rm(out, { recursive: true, force: true });
});

it("bundle は main.ts を ESM の 1 ファイルに束ね、日付と時刻のバージョンを定数と 1 行目に入れる。2 回束ねても同じ中身になる", { timeout: 60_000 }, async () => {
  const outfile = join(out, "nd-runtime.mjs");
  const version = await bundle({ outfile, nodeDist: FAKE_NODE_DIST });
  expect(version).toMatch(/^\d{4}\.\d{3,4}\.\d{1,4}$/);
  const text = await readFile(outfile, "utf8");
  expect(text).toContain(`"${version}"`);
  expect(text.startsWith(`// nd-runtime ${version}\n`)).toBe(true);
  await bundle({ outfile: join(out, "again.mjs"), nodeDist: FAKE_NODE_DIST });
  expect(await readFile(join(out, "again.mjs"), "utf8")).toBe(text);
  expect(text).not.toContain("__ND_RUNTIME_VERSION__");
  // Swift のヘルパーのソースが文字列として入っている（束ねた後はファイルを読まない）
  expect(text).not.toContain("__ND_SE_HELPER_SOURCE__");
  expect(text).toContain("SecureEnclave.P256.Signing.PrivateKey");
  // 束ねた後は相対の import を持たない（1 ファイルで動く）
  expect(text).not.toMatch(/from\s+["']\.\.?\//);
});

it("bundle は、同梱の Node.js の版と SHA-256 を nd-runtime.mjs に入れ、その隣に、値を埋めた nd-setup.sh を書く（#1718）", { timeout: 60_000 }, async () => {
  const outfile = join(out, "nd-runtime.mjs");
  await bundle({ outfile, nodeDist: FAKE_NODE_DIST });
  const text = await readFile(outfile, "utf8");
  expect(text).toContain(FAKE_NODE_DIST.sha256["darwin-arm64"]);
  const script = await readFile(join(out, "nd-setup.sh"), "utf8");
  expect(script).toContain(`NODE_VERSION='${FAKE_NODE_DIST.version}'`);
  expect(script).toContain(`RUNTIME_SHA256='${createHash("sha256").update(text).digest("hex")}'`);
  for (const sum of Object.values(FAKE_NODE_DIST.sha256)) expect(script).toContain(`echo '${sum}'`);
  expect(script).not.toMatch(/__[A-Z0-9_-]+__/);
});

it("bundle は、nd ランタイムのコンテナの部分を別のファイルに束ね、1 行目に版と取り決めの版を入れる。動かすと、自分の SHA-256 を名乗る（#1765）", { timeout: 60_000 }, async () => {
  const outfile = join(out, "nd-runtime.mjs");
  await bundle({ outfile, nodeDist: FAKE_NODE_DIST });
  const part = join(out, "nd-runtime-container.mjs");
  const text = await readFile(part, "utf8");
  expect(text).toMatch(/^\/\/ nd-runtime-container \d{4}\.\d{3,4}\.\d{1,4} protocol 1\n/);
  // 本体の部品（端末キー・登録・常駐）を持たない
  expect(text).not.toContain("SecureEnclave");
  expect(await readFile(outfile, "utf8")).toContain(FAKE_NODE_DIST.image);
  const child = spawn(process.execPath, [part, "agent"], { stdio: ["pipe", "pipe", "inherit"] });
  const [line] = await once(createInterface({ input: child.stdout }), "line");
  expect(JSON.parse(String(line))).toEqual({ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256: createHash("sha256").update(text).digest("hex"), protocol: 1 } });
  child.stdin.end();
  expect((await once(child, "exit"))[0]).toBe(1);
});

it("同梱の版の Node.js の SHA-256 と、同じ版の公式のイメージの要約値を読む", async () => {
  const sums = NODE_PLATFORMS.map((platform, i) => `${String(i + 1).repeat(64)}  node-v24.0.0-${platform}.tar.gz`).join("\n");
  const digest = `sha256:${"9".repeat(64)}`;
  const asked: string[] = [];
  const dist = await nodeDistOf("24.0.0", async (input, init) => {
    asked.push(`${init?.method ?? "GET"} ${String(input)}`);
    if (String(input).endsWith("SHASUMS256.txt")) return new Response(sums);
    if (String(input).startsWith("https://auth.docker.io/")) return Response.json({ token: "example-token" });
    return new Response(null, { headers: { "docker-content-digest": digest } });
  });
  expect(dist).toEqual({ version: "24.0.0", sha256: { "darwin-arm64": "1".repeat(64), "darwin-x64": "2".repeat(64), "linux-x64": "3".repeat(64), "linux-arm64": "4".repeat(64) }, image: `node:24.0.0-alpine@${digest}` });
  expect(asked.at(-1)).toBe("HEAD https://registry-1.docker.io/v2/library/node/manifests/24.0.0-alpine");
  await expect(nodeDistOf("24.0.0", async (input) => (String(input).endsWith("SHASUMS256.txt") ? new Response(sums) : new Response(null, { status: 404 })))).rejects.toThrow();
});
