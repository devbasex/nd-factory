import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registrationClaimRequest } from "@nd-factory/contracts/machine-endpoint";
import { verifyBoundProof } from "@nd-factory/core/dpop";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasBundledNode } from "../src/bundled-node.ts";
import type { Io } from "../src/io.ts";
import type { NodeEnv } from "../src/node-switch.ts";
import { initCommand } from "../src/keys.ts";
import { setupCommand } from "../src/setup.ts";
import { readState, writeState } from "../src/state.ts";
import { fakeIo, MACHINE_ID, reply, startServer, TOKEN, type FakeServer, type Recorded } from "./support.ts";

// `setup`（コマンド 1 つの登録）。偽のエンドポイント machine は、登録コードに結んだ proof を本物の照合（verifyBoundProof）に通して答える。
// 登録コード・確認コード・token はすべて作り物

const OWNER = "usr_0190a0b0-0000-7000-8000-00000000000a";
const CODE_SECRET = "k".repeat(43);
const CODE = `ndfr_${OWNER}.mch_0190a0b0-0000-7000-8000-00000000000c.${CODE_SECRET}`;
const CONFIRM = "123456";
const PROBE = { arch: "x64", isWsl: async () => false, tpmDeviceUsable: async () => false, tpmProviderLoads: async () => false, helperAvailable: async () => false };

let root: string;
let dir: string;
let script: string;
let server: FakeServer | undefined;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-setup-"));
  dir = join(root, "state");
  script = join(root, "nd-runtime.mjs");
  await writeFile(script, "// 作り物の配布物\n");
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

type Server = { confirmed: (string | null)[]; claims: unknown[]; proofsOk: boolean[] };

/** 確認コードが CONFIRM なら confirmResult を返す偽のサーバー */
async function registrationServer(over: { account?: string; claim?: (index: number) => { status: number; body: unknown } | undefined; confirm?: { status: number; body: unknown }; heartbeat?: { status: number; body: unknown }; update?: boolean } = {}): Promise<Server> {
  const seen: Server = { confirmed: [], claims: [], proofsOk: [] };
  let claims = 0;
  server = await startServer(async (req: Recorded, res) => {
    const body = JSON.parse(req.body.toString("utf8")) as Record<string, unknown>;
    if (req.path.startsWith("/v1/machine/registration")) {
      const verdict = await verifyBoundProof({
        bearer: String(req.headers.authorization).replace(/^Bearer /, ""),
        proof: String(req.headers.dpop),
        method: "POST",
        url: `${server!.origin}${req.path}`,
        body: req.body,
        requestNonce: String(req.headers["nd-request-nonce"]),
        nowMs: Date.now(),
      });
      seen.proofsOk.push(verdict.ok && req.headers.authorization === `Bearer ${CODE}`);
    }
    if (req.path === "/v1/machine/registrations/create") {
      seen.claims.push(registrationClaimRequest.parse(body));
      const forced = over.claim?.(claims++);
      if (forced !== undefined) return reply(res, forced.status, forced.body);
      return reply(res, 200, { account: over.account ?? "acme-owner", update: over.update === true });
    }
    if (req.path === "/v1/machine/registration_confirmations/create") {
      const code = body["confirm_code"] as string | null;
      seen.confirmed.push(code);
      if (code === null) return reply(res, 200, { result: "declined" });
      if (over.confirm !== undefined) return reply(res, over.confirm.status, over.confirm.body);
      if (code !== CONFIRM) return reply(res, 409, { type: "about:blank", status: 409, reason: "confirm_code_mismatch", attempts_left: 2 });
      return reply(res, 200, over.update === true ? { result: "updated" } : { result: "registered", token: TOKEN });
    }
    if (over.heartbeat !== undefined) return reply(res, over.heartbeat.status, over.heartbeat.body);
    return reply(res, 200, { request_interval_seconds: 60, owner_name: "acme-owner" });
  });
  return seen;
}

async function run(opts: {
  answers: string[];
  interactive?: boolean;
  nodeVersion?: string;
  setup?: { api?: string; code?: string; name?: string; distributionKey?: string; keyStorage?: "file" };
  probe?: typeof PROBE;
  install?: (io: Io) => Promise<number>;
  env?: NodeJS.ProcessEnv;
  node?: NodeEnv;
  exec?: Io["exec"];
}) {
  const fake = fakeIo({ home: root, answers: opts.answers, interactive: opts.interactive ?? true, ...(opts.env === undefined ? {} : { env: opts.env }) });
  fake.io.scriptPath = script;
  if (opts.exec !== undefined) fake.io.exec = opts.exec;
  const installs: number[] = [];
  const code = await setupCommand(dir, { api: server?.origin ?? "https://api.example.test", code: CODE, name: "acme-linux", ...opts.setup }, fake.io, {
    version: "0.1.0",
    sleep: async () => undefined,
    probe: opts.probe ?? PROBE,
    helperSource: "// swift",
    nodeVersion: opts.nodeVersion ?? "24.1.0",
    procVersion: join(root, "no-proc-version"),
    ...(opts.node === undefined ? {} : { node: opts.node }),
    install: async (target) => {
      installs.push(1);
      return opts.install === undefined ? 0 : await opts.install(target);
    },
  });
  const shown = [...fake.out, ...fake.err, ...fake.asked].join("\n");
  return { code, shown, installs, ...fake };
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe("setupCommand", () => {
  it("起動の設定を自分で管理している PC では、登録も同梱の Node.js も変えずに止まり、理由と次にすることを出す（#2202）", async () => {
    const seen = await registrationServer();
    await writeState(dir, {});
    await writeFile(join(dir, "lock"), String(process.pid));
    const exec = async (command: string) => ({ code: 0, output: command === "cat" ? "0::/system.slice/acme-nd.service\n" : "" });
    const result = await run({ answers: [CONFIRM], exec });
    expect(result.code).toBe(1);
    expect(result.shown).toContain("常駐が 2 つになる");
    expect(result.shown).toContain("もう一度実行してください");
    expect([seen.claims, result.installs, await readState(dir)]).toEqual([[], [], {}]);
  });

  it("新しいマシンで、端末キー・登録・最初のハートビート・常駐サービスまでを 1 回で終える", async () => {
    const seen = await registrationServer();
    const result = await run({ answers: ["999999", CONFIRM] });
    expect(result.code).toBe(0);
    expect(seen.proofsOk.every(Boolean)).toBe(true);
    expect(seen.claims[0]).toMatchObject({ name: "acme-linux", os: "linux", key_storage: "file" });
    expect(seen.confirmed).toEqual(["999999", CONFIRM]);
    const state = (await readState(dir))!;
    expect(state).toMatchObject({ token: TOKEN, machine_id: MACHINE_ID, machine_state: "online" });
    expect(state.send_declined).toBeUndefined();
    expect(result.installs).toHaveLength(1);
    expect(result.shown).toContain("acme-owner さんのアカウントに登録します");
    expect(result.shown).toContain("フロントに出ている 6 桁の確認コード");
    expect(result.shown).toContain("Claude Code の設定には何も追加しません");
    // 登録コード・確認コード・token の値は端末に出さない
    expect(result.shown).not.toContain(CODE_SECRET);
    expect(result.shown).not.toContain(CONFIRM);
    expect(result.shown).not.toContain(TOKEN.slice(TOKEN.lastIndexOf(".") + 1));
  });

  it.each([
    [false, "このPCを、表示名が未設定のアカウントに登録します。接続先"],
    [true, "このPCを、表示名が未設定のアカウントに登録し直します（更新）。接続先"],
  ])("表示名の無いアカウントでも、登録先の文が崩れない（更新: %s）", async (update, text) => {
    await registrationServer({ account: "", update });
    const result = await run({ answers: [CONFIRM] });
    expect(result.code).toBe(0);
    expect(result.shown).toContain(text);
    expect(result.shown).not.toContain("さんのアカウント");
  });

  it("端末で断ると、登録せず、作った端末キーと打った配布物を消す", async () => {
    const seen = await registrationServer();
    const result = await run({ answers: [""] });
    expect(result.code).toBe(1);
    expect(seen.confirmed).toEqual([null]);
    expect(result.installs).toHaveLength(0);
    expect(await exists(dir)).toBe(false);
    expect(await exists(script)).toBe(false);
  });

  it("期限切れ・使用済みのコードは、理由を出して止まり、作ったものを消す", async () => {
    await registrationServer({ claim: () => ({ status: 409, body: { type: "about:blank", status: 409, reason: "registration_closed" } }) });
    const result = await run({ answers: [] });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("期限切れか使用済み");
    expect(result.asked).toHaveLength(0);
    expect(await exists(dir)).toBe(false);
  });

  // 現状固定: 引数の形の違いは、何も作らず何も送らずに終了コード 2
  it.each([
    ["接続先", { api: "http://example.test" }, "接続先は https の URL で指定してください（--api）。フロントのコマンドをそのままコピーしてください"],
    ["登録コード", { code: "ndfr_x" }, "登録コードの形が違います（--code）。フロントのコマンドをそのままコピーしてください"],
    ["配布キー", { distributionKey: "short" }, "配布キーのフィンガープリントの形が違います（--distribution-key）。フロントのコマンドをそのままコピーしてください"],
  ])("%s の形が違えば、理由を出して止まる", async (_name, setup, text) => {
    const result = await run({ answers: [CONFIRM], setup });
    expect(result.code).toBe(2);
    expect(result.err).toEqual([text]);
    expect(await exists(dir)).toBe(false);
  });

  it("6 桁の数字でない確認コードは、送らずに聞き直す", async () => {
    const seen = await registrationServer();
    const result = await run({ answers: ["12ab", CONFIRM] });
    expect(result.code).toBe(0);
    expect(result.err).toEqual(["確認コードは 6 桁の数字です"]);
    expect(seen.confirmed).toEqual([CONFIRM]);
  });

  // 現状固定: 確認コードを送った後に進めなければ、理由を出し、作ったものを消す
  it.each([
    ["期限切れの登録", { status: 410, body: { type: "about:blank", status: 410, reason: "registration_closed" } }, "この登録コードは使えません（期限切れか使用済み）。フロントで「再発行」を押し、新しいコマンドを実行してください"],
    ["形の違う応答", { status: 200, body: { result: "unknown" } }, "接続先の応答の形が違います。フロントで登録をやり直してください"],
    ["PC の数の上限", { status: 409, body: { type: "about:blank", status: 409, reason: "machine_limit_reached", capacity: { now: 10, limit: 10, unit: "items", reduce: "remove" } } }, "登録できる PC の数の上限です（今 10 台、上限 10 台）。使っていない PC の登録をフロントで解除してください"],
    ["値の無い PC の数の上限", { status: 409, body: { type: "about:blank", status: 409, reason: "machine_limit_reached" } }, "登録できる PC の数の上限です。使っていない PC の登録をフロントで解除してください"],
    ["断られた応答", { status: 200, body: { result: "declined" } }, "接続先の応答の形が違います。フロントで登録をやり直してください"],
  ])("確認の後の %s で止まる", async (_name, confirm, text) => {
    await registrationServer({ confirm });
    const result = await run({ answers: [CONFIRM] });
    expect(result.code).toBe(1);
    expect(result.err).toEqual([text]);
    expect(result.installs).toHaveLength(0);
    expect(await exists(dir)).toBe(false);
    expect(await exists(script)).toBe(false);
  });

  it("標準入力が端末でなければ、何も作らず何も送らない", async () => {
    await registrationServer();
    const result = await run({ answers: [CONFIRM], interactive: false });
    expect(result.code).toBe(2);
    expect(server!.requests).toHaveLength(0);
    expect(await exists(dir)).toBe(false);
  });

  it("Node.js が古ければ、直し方を出して何も作らない", async () => {
    await registrationServer();
    const result = await run({ answers: [CONFIRM], nodeVersion: "22.0.0" });
    expect(result.code).toBe(1);
    // PC の Node.js の用意を案内せず、決まった版の Node.js を一緒に取るフロントのコマンドを案内する（#1718）
    expect(result.err.join("\n")).toContain("フロントに出たコマンド");
    expect(result.err.join("\n")).not.toContain("brew install");
    expect(result.err.at(-1)).toBe("直してから、フロントのコマンドをもう一度実行してください。何も変更していません");
    expect(server!.requests).toHaveLength(0);
    expect(await exists(dir)).toBe(false);
  });

  it("nd-setup.sh が渡した Node.js の配布物を、照合して状態ディレクトリに置いてから常駐サービスを入れる（#1718）", async () => {
    await registrationServer();
    const archive = join(root, "node.tar.gz");
    await mkdir(join(root, "src", "node-v24.0.0-linux-x64", "bin"), { recursive: true });
    await writeFile(join(root, "src", "node-v24.0.0-linux-x64", "bin", "node"), "#!/bin/sh\necho v24.0.0\n", { mode: 0o755 });
    expect(spawnSync("tar", ["-czf", archive, "-C", join(root, "src"), "node-v24.0.0-linux-x64"]).status).toBe(0);
    const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
    const dist = { version: "24.0.0", sha256: { "darwin-arm64": sha256, "darwin-x64": sha256, "linux-x64": sha256, "linux-arm64": sha256 }, image: "" };
    const placed: boolean[] = [];
    const exec = async (command: string, args: readonly string[]) => {
      const done = spawnSync(command, [...args], { encoding: "utf8" });
      return { code: done.status ?? 1, output: `${done.stdout}${done.stderr}` };
    };
    const result = await run({
      answers: [CONFIRM],
      env: { ND_RUNTIME_NODE_ARCHIVE: archive },
      node: { dist, arch: "x64", version: "24.0.0" },
      install: async () => {
        placed.push(await hasBundledNode(dir));
        return 0;
      },
      exec,
    });
    expect(result.code).toBe(0);
    expect(placed).toEqual([true]);

    // 照合が合わなければ置かず、常駐サービスを入れない
    await rm(join(dir, "node"), { recursive: true, force: true });
    const wrong = await run({ answers: [CONFIRM], env: { ND_RUNTIME_NODE_ARCHIVE: archive }, node: { dist: { ...dist, sha256: { ...dist.sha256, "linux-x64": "0".repeat(64), "linux-arm64": "0".repeat(64) } }, arch: "x64", version: "24.0.0" }, exec });
    expect(wrong.code).toBe(1);
    expect(wrong.installs).toEqual([]);
    expect(wrong.err.join("\n")).toContain("同梱の Node.js を置けませんでした（digest_mismatch）");
  });

  // 現状固定: 登録の後の段階で進めなければ、その段階の終了コードと次にすることを返し、登録は残す
  it("最初のハートビートが受け付けられなければ、その終了コードで止まり、登録したとは言わず、常駐サービスを入れない", async () => {
    await registrationServer({ heartbeat: { status: 426, body: { type: "about:blank", status: 426, reason: "runtime_outdated", min_version: "9.9.9" } } });
    const result = await run({ answers: [CONFIRM] });
    expect(result.code).toBe(4);
    expect(result.installs).toHaveLength(0);
    expect(result.out).not.toContain("登録しました");
    expect(await readState(dir)).toMatchObject({ token: TOKEN, send_declined: true });
  });

  it("同梱の Node.js を置けなければ、登録は済んだことと次にすることを出し、常駐サービスを入れない", async () => {
    await registrationServer();
    const result = await run({ answers: [CONFIRM], env: { ND_RUNTIME_NODE_ARCHIVE: join(root, "node.tar.gz") }, node: { dist: null, arch: "x64", version: "24.0.0" } });
    expect(result.code).toBe(1);
    expect(result.installs).toHaveLength(0);
    expect(result.out).toContain("登録しました");
    expect(result.err).toEqual(["同梱の Node.js を置けませんでした（unsupported）", "登録は完了しています。フロントのコマンドをもう一度実行してください"]);
  });

  it.each([
    ["空の名前", "", "machine"],
    ["64 字を超える名前", "a".repeat(65), "a".repeat(64)],
  ])("%s は、決めた形に直して登録を申し込む", async (_label, name, claimed) => {
    const seen = await registrationServer();
    expect((await run({ answers: [CONFIRM], setup: { name } })).code).toBe(0);
    expect(seen.claims[0]).toMatchObject({ name: claimed });
  });

  it.each([
    [false, "登録しました"],
    [true, "登録済みの PC です。常駐サービスをインストールし直します"],
  ])("終わりに、登録か更新か（更新: %s）と、フロントに戻ることを出す", async (update, text) => {
    await registrationServer({ update });
    expect((await run({ answers: [CONFIRM] })).out.slice(-2)).toEqual([text, "終わりました。フロントに戻ってください"]);
  });

  it("別のアカウントに登録済みのマシンでは、何も変えずに止まる", async () => {
    await registrationServer();
    const other = TOKEN.replace("0000000a", "0000000f");
    await initCommand(dir, { newKey: false, force: false }, fakeIo({ home: root }).io, { probe: PROBE, helperSource: "// swift" });
    await writeState(dir, { ...(await readState(dir))!, token: other });
    const before = await readdir(dir);
    const result = await run({ answers: [CONFIRM] });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("別のアカウント");
    expect(server!.requests).toHaveLength(0);
    expect((await readState(dir))!.token).toBe(other);
    expect(await readdir(dir)).toEqual(before);
  });

  it("同じアカウントに登録済みのマシンでは、キーを作り直さず、更新として常駐サービスを入れ直す", async () => {
    const seen = await registrationServer({ update: true });
    await initCommand(dir, { newKey: false, force: false }, fakeIo({ home: root }).io, { probe: PROBE, helperSource: "// swift" });
    const registered = { ...(await readState(dir))!, token: TOKEN, machine_id: MACHINE_ID, machine_state: "online" as const };
    await writeState(dir, registered);
    const result = await run({ answers: [CONFIRM] });
    expect(result.code).toBe(0);
    expect(seen.claims[0]).toMatchObject({ existing_machine_id: MACHINE_ID });
    expect(server!.requests.map((r) => r.path)).not.toContain("/v1/machine/heartbeats/create");
    expect((await readState(dir))!).toMatchObject({ token: TOKEN, key_jwk: registered.key_jwk });
    expect(result.installs).toHaveLength(1);
  });

  it("常駐からの要求が届かなければ、終わったと言わずに理由を出し、0 以外で終わる（#1129）", async () => {
    await registrationServer();
    const result = await run({
      answers: [CONFIRM],
      install: async (target) => {
        // 本物の install は、常駐から届かないとき、署名できないことと直し方を出して 1 を返す
        target.err("署名: 端末キー（secure_enclave）で署名できないので、要求を送れません（最後に失敗 2026-12-10T01:00:03.000Z。理由: 終了コード 1: CryptoTokenKit Code=-3）");
        return 1;
      },
    });
    expect(result.code).toBe(1);
    expect(result.shown).toContain("署名: 端末キー（secure_enclave）で署名できないので");
    expect(result.shown).toContain("上の表示に従って直し");
    expect(result.shown).not.toContain("終わりました");
  });

  it("--key-storage file では、保管庫を調べずに端末キーをファイルに置いて登録する（#1129）", async () => {
    const seen = await registrationServer();
    let probed = false;
    const tpm = { ...PROBE, tpmDeviceUsable: async () => ((probed = true), true), tpmProviderLoads: async () => true };
    const result = await run({ answers: [CONFIRM], setup: { keyStorage: "file" }, probe: tpm });
    expect(result.code).toBe(0);
    expect(probed).toBe(false);
    expect(seen.claims[0]).toMatchObject({ key_storage: "file" });
    expect((await readState(dir))!.key_storage).toBe("file");
  });

  it("--key-storage file でも、別の保管庫のキーがあれば何も変えずに止まる（#1129）", async () => {
    await registrationServer();
    await writeState(dir, { key_storage: "secure_enclave", key_jwk: { kty: "EC" } });
    const result = await run({ answers: [CONFIRM], setup: { keyStorage: "file" } });
    expect(result.code).toBe(1);
    expect(result.shown).toContain("このPCの端末キーは secure_enclave にあります");
    expect(result.shown).toContain("uninstall --purge");
    expect(server!.requests).toEqual([]);
  });
});
