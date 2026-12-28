import { spawn } from "node:child_process";
import { createHash, type KeyObject, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseDraft } from "@nd-factory/contracts/release-manifest";
import { createClock } from "@nd-factory/core/clock";
import type { KeySigner } from "@nd-factory/core/response-signature";
import { signRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { bundle } from "../scripts/bundle.ts";
import { SEND_AT_FILE } from "../src/client.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { createRuntimeUpdater, UPDATE_FILE } from "../src/runtime-update.ts";
import { stateDir, writeState } from "../src/state.ts";
import { type MachineServer, startMachineServer } from "./fixtures/machine-server.ts";
import { FAKE_NODE_DIST, fakeIo, MACHINE_ID, TOKEN } from "./support.ts";
import { makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";

// 踏み台の版（年月日の番号のまま Release Manifest を読む nd ランタイム）の通し（docs/nd-factory/release-channels.md の
// 「登録済みの PC を切り替える手順」。#3069）。束ねた配布物を本物のプロセスで起こし、反映の処理が作った今の Release Manifest を渡す。
// 番号を SemVer に替える前は、今のソースを年月日の番号で束ねたものが踏み台である。替えるときに、最後の年月日の版のコミットから束ねる形に替える

type Deployment = { deploy: () => Promise<number>; objects: Map<string, string>; state: { signing: { publicKey: KeyObject; privateKey: KeyObject } } };
type Infra = {
  loadCore: () => Promise<unknown>;
  synth: (settings: unknown, bundle: string) => { Metadata: { ReleaseDraft: ReleaseDraft } };
  world: (core: unknown, draft: ReleaseDraft) => Deployment;
  PIPELINE_SETTINGS: unknown;
};
// apps は infra を import しない決まりなので、反映の処理をパスで読む
const infraTest = async (file: string) => (await import(new URL(`../../../infra/test/${file}`, import.meta.url).href)) as Partial<Infra>;

const STONE = "2026.1228.524";
const NEXT = "12.21.0";
const versions = vi.hoisted(() => ({ now: "" }));
// 版は履歴でなくテストが決める（履歴の木を何度も束ねるのは bundle-version.test.ts だけ）
vi.mock("@nd-factory/contracts/git-version", async (original) => ({ ...(await original<object>()), commitVersions: () => [{ commit: "none", version: versions.now }] }));

let root: string;
let stone: string;
let next: string;
let web: Server;
let origin: string;
let api: MachineServer;
/** フロントの置き場 */
const placed = new Map<string, string>();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-stepping-stone-"));
  const built = async (version: string): Promise<string> => {
    versions.now = version;
    const outfile = join(root, version, "nd-runtime.mjs");
    await bundle({ outfile, nodeDist: FAKE_NODE_DIST });
    return await readFile(outfile, "utf8");
  };
  stone = await built(STONE);
  next = await built(NEXT);
  web = createServer((req, res) => {
    const body = placed.get(req.url ?? "");
    res.writeHead(body === undefined ? 404 : 200).end(body);
  }).listen(0, "127.0.0.1");
  await once(web, "listening");
  origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  api = await startMachineServer();
}, 120_000);
afterAll(async () => {
  web.close();
  await api.close();
  await rm(root, { recursive: true, force: true });
});

/** 反映の処理と同じ KMS のキーの代わりを、テストの設置の配布キーにする */
const signerOf = ({ publicKey, privateKey }: { publicKey: KeyObject; privateKey: KeyObject }): KeySigner => ({
  jwk: publicKey.export({ format: "jwk" }) as KeySigner["jwk"],
  sign: async (data) => new Uint8Array(sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" })),
});

/** 登録を終えた PC。常駐サービスと同じく、状態ディレクトリに置いた配布物を起こす */
async function machine(name: string, runtime: string, distributionKey: string) {
  const home = join(root, name);
  const dir = stateDir(process.platform, {}, home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const jwk = await createDeviceKey("file", dir);
  await writeState(dir, { api: api.origin, token: TOKEN, machine_id: MACHINE_ID, machine_state: "online", key_storage: "file", key_jwk: jwk as Record<string, unknown>, response_trust: { key: distributionKey } });
  // 登録の直後と同じく、すぐに最初のハートビートを送らせる
  await writeFile(join(dir, SEND_AT_FILE), "", { mode: 0o600 });
  const script = join(dir, "nd-runtime.mjs");
  await writeFile(script, runtime);
  // docker の無い PATH で起こす。ここで見るのは更新だけで、コンテナは要らない
  const start = () => {
    const child = spawn(process.execPath, [script, "run"], { env: { HOME: home, PATH: join(root, "no-commands") }, stdio: "ignore" });
    onTestFinished(() => void child.kill("SIGKILL"));
    return child;
  };
  return { dir, script, start };
}

it("踏み台の配布物を起動して今の Release Manifest を渡すと、SemVer の版へ入れ替わり、入れ替わった版が動く", async () => {
  const { loadCore, synth, world, PIPELINE_SETTINGS } = { ...(await infraTest("release-support.ts")), ...(await infraTest("support.ts")) } as Infra;
  const draft = synth(PIPELINE_SETTINGS, next).Metadata.ReleaseDraft;
  const w = world(await loadCore(), draft);
  const sequence = await w.deploy();
  const { version, sha256 } = draft.components.runtime;
  expect(version).toBe(NEXT);
  placed.set(`/releases/${sequence}.jws`, w.objects.get(`releases/${sequence}.jws`)!);
  placed.set(`/downloads/nd-runtime-${sha256.slice(0, 12)}.mjs`, next);
  const installation = await makeInstallation(createClock(Date.now), { distribution: signerOf(w.state.signing) });
  api.signer = installation.sign;
  api.runtimeUpdate = { release: null, wanted: "auto", release_manifest: { version, url: `${origin}/releases/${sequence}.jws`, switched: false } };

  const pc = await machine("pc", stone, installation.key);
  const before = pc.start();
  await once(before, "exit");
  expect(api.updateReports.map((r) => [r.phase, r.version, r.from])).toEqual(["fetching", "verifying", "replacing", "restarting"].map((phase) => [phase, NEXT, STONE]));
  expect(createHash("sha256").update(await readFile(pc.script)).digest("hex")).toBe(sha256);

  api.runtimeUpdate = { release: null, wanted: null };
  pc.start();
  // 新しい版が応答を受けると、入れ替えの印を消す。見張りはこれで終わり、前の版へ戻さない
  await vi.waitFor(async () => await expect(readFile(join(pc.dir, UPDATE_FILE))).rejects.toThrow("ENOENT"), { timeout: 60_000, interval: 100 });
}, 120_000);

it("前の年月日の版は、今の更新の仕組み（年月日の番号の配布のマニフェスト）で、踏み台の配布物を入れられる", async () => {
  const installation = await makeInstallation(createClock(Date.now));
  api.signer = installation.sign;
  const pc = await machine("older-pc", "// 前の年月日の版\n", installation.key);
  const url = `${origin}/downloads/stone.mjs`;
  placed.set("/downloads/stone.mjs", stone);
  // Release Manifest を知らない版が読める形（strictObject）のまま渡す
  api.runtimeUpdate = { release: { version: STONE, url, manifest: await signRuntimeManifest(installation.distribution, { version: STONE, sha256: createHash("sha256").update(stone).digest("hex") }) }, wanted: "auto" };
  const { io } = fakeIo({ home: root });
  io.scriptPath = pc.script;
  // 入れ替える前の試しの起動は、本物の Node.js で行う
  io.exec = async (_command, args) => {
    const child = spawn(process.execPath, [...args], { stdio: ["ignore", "pipe", "ignore"] });
    const [chunks, [code]] = await Promise.all([child.stdout.toArray() as Promise<Buffer[]>, once(child, "exit") as Promise<[number]>]);
    return { code, output: Buffer.concat(chunks).toString("utf8") };
  };
  const updater = createRuntimeUpdater({
    dir: pc.dir,
    io,
    ctx: { dir: pc.dir, version: "2026.1227.1000", signer: loadSigner("file", pc.dir, {}) },
    busy: () => false,
    now: Date.now,
    sleep: async () => {},
    watch: () => {},
    log: () => {},
  });
  expect(await updater.step()).toEqual({ kind: "restart" });
  expect(await readFile(pc.script, "utf8")).toBe(stone);
});
