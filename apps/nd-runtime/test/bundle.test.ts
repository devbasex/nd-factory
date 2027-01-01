import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CHANNEL_PROTOCOL, SESSION_JOBS } from "@nd-factory/contracts/runtime-channel";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { bundle, nodeDistOf } from "../scripts/bundle.ts";
import { NODE_PLATFORMS } from "../src/bundled-node.ts";
import { readAreaNames } from "../src/run/area-files.ts";
import { FAKE_NODE_DIST } from "./support.ts";

// 版を決めるために履歴の木を何度も取り出して束ねるのは、bundle-version.test.ts だけで確かめる。ここでは今のソースだけを束ねる
vi.mock("@nd-factory/contracts/git-version", () => ({ RELEASE_NUMBER_ENV: "ND_RELEASE_NUMBER", commitVersions: () => [{ commit: "none", version: "2026.1216.900" }] }));

/** Docker Hub の作り物の認証情報。`HUB_BASIC` は要求に付く形 */
const HUB = { DOCKERHUB_USERNAME: "example-hub-user", DOCKERHUB_TOKEN: "example-hub-token" };
const HUB_BASIC = Buffer.from(`${HUB.DOCKERHUB_USERNAME}:${HUB.DOCKERHUB_TOKEN}`).toString("base64");
const HUB_SECRETS = [...Object.values(HUB), HUB_BASIC];

/** 配布元の作り物。Docker Hub の token の要求には `tokenStatuses`、要約値の要求には `digestStatuses` を順に返し、尽きたら 200 を返す */
function fakeOrigin({ tokenStatuses = [], digestStatuses = [] }: { tokenStatuses?: number[]; digestStatuses?: number[] } = {}) {
  const logins: (string | null)[] = [];
  const left = { token: [...tokenStatuses], digest: [...digestStatuses] };
  const doFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("SHASUMS256.txt")) return new Response(NODE_PLATFORMS.map((platform) => `${FAKE_NODE_DIST.sha256[platform]}  node-v${FAKE_NODE_DIST.version}-${platform}.tar.gz`).join("\n"));
    if (url.startsWith("https://auth.docker.io/")) {
      logins.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ token: "example-token" }, { status: left.token.shift() ?? 200 });
    }
    return new Response(null, { status: left.digest.shift() ?? 200, headers: { "docker-content-digest": FAKE_NODE_DIST.image.split("@")[1]! } });
  };
  return { doFetch, logins };
}

afterEach(() => {
  vi.useRealTimers();
});

let out: string;
let version: string;
let text: string;
// 本物の esbuild で束ねるので、混んだ CI では既定の上限を超えることがある。
// 2 回だけ束ね、どのテストも同じ結果を読む（#1888）
beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-runtime-bundle-"));
  version = await bundle({ outfile: join(out, "nd-runtime.mjs"), nodeDist: FAKE_NODE_DIST });
  // 2 回目は、Docker Hub の認証情報が環境変数にある CI の形で束ねる
  const { doFetch, logins } = fakeOrigin();
  vi.stubGlobal("fetch", doFetch);
  for (const [name, value] of Object.entries(HUB)) vi.stubEnv(name, value);
  try {
    await bundle({ outfile: join(out, "again", "nd-runtime.mjs"), nodeDist: await nodeDistOf(FAKE_NODE_DIST.version) });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  expect(logins).toEqual([`Basic ${HUB_BASIC}`]);
  text = await readFile(join(out, "nd-runtime.mjs"), "utf8");
}, 60_000);
afterAll(async () => {
  await rm(out, { recursive: true, force: true });
});

it("bundle は main.ts を ESM の 1 ファイルに束ね、日付と時刻のバージョンを定数と 1 行目に入れる。2 回束ねても同じ中身になる", async () => {
  expect(version).toBe("2026.1216.900");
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

it("反映の準備が dev の番号を取れば、本体とコンテナの部分の両方をその番号で束ねる（#3497）", async () => {
  vi.stubEnv("ND_RELEASE_NUMBER", "13.0.1-dev.4");
  onTestFinished(() => void vi.unstubAllEnvs());
  const outfile = join(out, "numbered", "nd-runtime.mjs");
  expect(await bundle({ outfile, nodeDist: FAKE_NODE_DIST })).toBe("13.0.1-dev.4");
  // 版の文字列のほかは同じ中身なので、前の版を引き継げる
  expect((await readFile(outfile, "utf8")).replaceAll("13.0.1-dev.4", version)).toBe(text);
  expect(await readFile(join(out, "numbered", "nd-runtime-container.mjs"), "utf8")).toMatch(/^\/\/ nd-runtime-container 13\.0\.1-dev\.4 protocol \d+\n/);
}, 60_000);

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
  expect(partText.split("\n")[0]).toMatch(new RegExp(`^// nd-runtime-container \\d{4}\\.\\d{3,4}\\.\\d{1,4} protocol ${CHANNEL_PROTOCOL}$`));
  // 本体の部品（端末キー・登録・常駐）を持たない
  expect(partText).not.toContain("SecureEnclave");
  expect(text).toContain(FAKE_NODE_DIST.image);
  const child = spawn(process.execPath, [part, "agent"], { stdio: ["pipe", "pipe", "inherit"] });
  const [line] = await once(createInterface({ input: child.stdout }), "line");
  expect(JSON.parse(String(line))).toEqual({ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256: createHash("sha256").update(partText).digest("hex"), protocol: CHANNEL_PROTOCOL, jobs: expect.arrayContaining(Object.keys(SESSION_JOBS)) as string[] } });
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

it("Docker Hub の名前と token が環境変数にあっても、束ねたどのファイルにも入らない（#2216）", async () => {
  for (const name of ["nd-runtime.mjs", "nd-runtime-container.mjs", "nd-setup.sh"]) {
    const written = await readFile(join(out, "again", name), "utf8");
    for (const secret of HUB_SECRETS) expect(written).not.toContain(secret);
  }
});

it.each<[string, NodeJS.ProcessEnv, string | null]>([
  ["両方あれば認証を付ける", HUB, `Basic ${HUB_BASIC}`],
  ["無ければ付けない", {}, null],
  ["名前だけなら付けない", { DOCKERHUB_USERNAME: HUB.DOCKERHUB_USERNAME }, null],
  ["token だけなら付けない", { DOCKERHUB_TOKEN: HUB.DOCKERHUB_TOKEN }, null],
  ["空の文字列（秘密の渡らない実行）なら付けない", { DOCKERHUB_USERNAME: "", DOCKERHUB_TOKEN: "" }, null],
])("Docker Hub の token を受ける要求に、名前と token が%s。どれでも要約値を読める（#2216）", async (_label, env, expected) => {
  const { doFetch, logins } = fakeOrigin();
  expect((await nodeDistOf(FAKE_NODE_DIST.version, doFetch, env)).image).toBe(FAKE_NODE_DIST.image);
  expect(logins).toEqual([expected]);
});

it.each([
  ["token の 429", { tokenStatuses: [429] }],
  ["要約値の 429", { digestStatuses: [429] }],
  ["要約値の 503 の続き", { digestStatuses: [503, 503] }],
])("Docker Hub の %s は、間を空けて読み直して通る（#2216）", async (_label, statuses) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const reading = nodeDistOf(FAKE_NODE_DIST.version, fakeOrigin(statuses).doFetch, HUB);
  await vi.runAllTimersAsync();
  expect((await reading).image).toBe(FAKE_NODE_DIST.image);
});

/** 読めずに止まったときのエラーの文と、token を受ける要求の回数 */
async function failureOf(statuses: Parameters<typeof fakeOrigin>[0], env: NodeJS.ProcessEnv): Promise<{ message: string; asked: number }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { doFetch, logins } = fakeOrigin(statuses);
  const failing = nodeDistOf(FAKE_NODE_DIST.version, doFetch, env).then(() => "読めた", String);
  await vi.runAllTimersAsync();
  return { message: await failing, asked: logins.length };
}

it("Docker Hub の 429 が続けば、数回で諦めて止まる。エラーの文に名前と token を出さない（#2216）", async () => {
  const { message, asked } = await failureOf({ digestStatuses: Array<number>(20).fill(429) }, HUB);
  expect(message).toContain("429");
  expect(asked).toBe(4);
  for (const secret of HUB_SECRETS) expect(message).not.toContain(secret);
});

it("Docker Hub の認証が通らない（401）ときは読み直さず、秘密の名前を挙げて止まる。値は出さない（#2216）", async () => {
  const { message, asked } = await failureOf({ tokenStatuses: [401] }, HUB);
  expect(asked).toBe(1);
  for (const name of Object.keys(HUB)) expect(message).toContain(name);
  for (const secret of HUB_SECRETS) expect(message).not.toContain(secret);
});
