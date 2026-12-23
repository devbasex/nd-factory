import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bundle, nodeDistOf } from "../scripts/bundle.ts";
import { NODE_PLATFORMS } from "../src/bundled-node.ts";
import { readAreaNames } from "../src/run/area-files.ts";
import { FAKE_NODE_DIST } from "./support.ts";

// 束ねるときは、本体とコンテナの部分のそれぞれで、束ねた中身が最後に変わったコミットを探すので時間がかかる
let out: string;
let version: string;
let text: string;
// 本物の esbuild で束ねる。1 回の中でもコミットの木を取り出して何度か束ねるので、混んだ CI では既定の上限を超える。
// 2 回だけ束ね、どのテストも同じ結果を読む（#1888）
beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-runtime-bundle-"));
  version = await bundle({ outfile: join(out, "nd-runtime.mjs"), nodeDist: FAKE_NODE_DIST });
  await bundle({ outfile: join(out, "again", "nd-runtime.mjs"), nodeDist: FAKE_NODE_DIST });
  text = await readFile(join(out, "nd-runtime.mjs"), "utf8");
}, 60_000);
afterAll(async () => {
  await rm(out, { recursive: true, force: true });
});

it("bundle は main.ts を ESM の 1 ファイルに束ね、日付と時刻のバージョンを定数と 1 行目に入れる。2 回束ねても同じ中身になる", async () => {
  expect(version).toMatch(/^\d{4}\.\d{3,4}\.\d{1,4}$/);
  expect(text).toContain(`"${version}"`);
  expect(text.startsWith(`// nd-runtime ${version}\n`)).toBe(true);
  expect(await readFile(join(out, "again", "nd-runtime.mjs"), "utf8")).toBe(text);
  expect(text).not.toContain("__ND_RUNTIME_VERSION__");
  // Swift のヘルパーのソースが文字列として入っている（束ねた後はファイルを読まない）
  expect(text).not.toContain("__ND_SE_HELPER_SOURCE__");
  expect(text).toContain("SecureEnclave.P256.Signing.PrivateKey");
  // 束ねた後は相対の import を持たない（1 ファイルで動く）
  expect(text).not.toMatch(/from\s+["']\.\.?\//);
});

it("bundle は、run/areas/ に置いた領域のファイルを、一覧に書かなくてもすべて入れる（#1915）", async () => {
  const names = await readAreaNames(join(import.meta.dirname, "..", "src"));
  expect(names).toContain("secret-scans");
  for (const name of names) expect(text).toContain(`"src/run/areas/${name}.ts"`);
  expect(text).not.toContain("typeof __ND_RUN_AREAS__");
});

it("bundle は、同梱の Node.js の版と SHA-256 を nd-runtime.mjs に入れ、その隣に、値を埋めた nd-setup.sh を書く（#1718）", async () => {
  expect(text).toContain(FAKE_NODE_DIST.sha256["darwin-arm64"]);
  const script = await readFile(join(out, "nd-setup.sh"), "utf8");
  expect(script).toContain(`NODE_VERSION='${FAKE_NODE_DIST.version}'`);
  expect(script).toContain(`RUNTIME_SHA256='${createHash("sha256").update(text).digest("hex")}'`);
  for (const sum of Object.values(FAKE_NODE_DIST.sha256)) expect(script).toContain(`echo '${sum}'`);
  expect(script).not.toMatch(/__[A-Z0-9_-]+__/);
});

it("bundle は、nd ランタイムのコンテナの部分を別のファイルに束ね、1 行目に版と取り決めの版を入れる。動かすと、自分の SHA-256 を名乗る（#1765）", async () => {
  const part = join(out, "nd-runtime-container.mjs");
  const partText = await readFile(part, "utf8");
  expect(partText).toMatch(/^\/\/ nd-runtime-container \d{4}\.\d{3,4}\.\d{1,4} protocol 1\n/);
  // 本体の部品（端末キー・登録・常駐）を持たない
  expect(partText).not.toContain("SecureEnclave");
  expect(text).toContain(FAKE_NODE_DIST.image);
  const child = spawn(process.execPath, [part, "agent"], { stdio: ["pipe", "pipe", "inherit"] });
  const [line] = await once(createInterface({ input: child.stdout }), "line");
  expect(JSON.parse(String(line))).toEqual({ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256: createHash("sha256").update(partText).digest("hex"), protocol: 1 } });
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
