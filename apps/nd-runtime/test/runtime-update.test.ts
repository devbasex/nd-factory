import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { createClock } from "@nd-factory/core/clock";
import { signRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { type Installation, makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import { OUTDATED_FILE, SEND_AT_FILE } from "../src/client.ts";
import { RUNTIME_FILE } from "../src/install.ts";
import type { ExecResult } from "../src/io.ts";
import { loadSigner } from "../src/keystore.ts";
import type { RunDeps } from "../src/run.ts";
import { createRuntimeUpdater, endForRestart, EXIT_RESTART, UPDATE_FILE, watchUpdate } from "../src/runtime-update.ts";
import { updateState } from "../src/state.ts";
import type { MachineServerOptions } from "./fixtures/machine-server.ts";
import { connectionId, SESSION, TICKET } from "./fixtures/browser-peer.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { fakeIo, MACHINE_ID } from "./support.ts";

// nd ランタイムの更新（#700）。偽の API・配布物・見張りで、run が新しい版へ入れ替えて終わるまでと、前の版へ戻すまでを確かめる

const URL_OF_RELEASE = "https://nd.example.com/downloads/nd-runtime-0123456789ab.mjs";
const OLD = "// 前の版\n";
const NEW = "// 新しい版\n";
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

let h: Harness;
let api: Installation;
let watched: [string, string][];
let executed: [string, readonly string[]][];
let startResult: () => Promise<ExecResult>;
let served: string;

async function setup(server: MachineServerOptions = {}): Promise<void> {
  h = await createHarness({ server });
  api = await makeInstallation(createClock(() => h.clock.now()));
  await updateState(h.dir, (state) => ({ ...state, response_trust: { key: api.key } }));
  h.server.signer = api.sign;
  await writeFile(join(h.dir, RUNTIME_FILE), OLD);
  h.io.io.scriptPath = join(h.dir, RUNTIME_FILE);
  h.io.io.nodePath = "/opt/homebrew/bin/node";
  h.io.io.exec = async (command, args) => {
    executed.push([command, args]);
    return await startResult();
  };
}

beforeEach(async () => {
  watched = [];
  executed = [];
  served = NEW;
  startResult = async () => ({ code: 0, output: "0.5.0\n" });
});
afterEach(async () => {
  await h.cleanup();
});

const release = async (over: { version?: string; signedVersion?: string; sha?: string; by?: Installation } = {}) => ({
  version: over.version ?? "0.5.0",
  url: URL_OF_RELEASE,
  manifest: await signRuntimeManifest((over.by ?? api).distribution, { version: over.signedVersion ?? over.version ?? "0.5.0", sha256: over.sha ?? sha256(NEW) }),
});
const start = (over: Partial<RunDeps> = {}): void =>
  h.start({
    version: "0.4.0",
    fetch: async (input, init) => (String(input) === URL_OF_RELEASE ? new Response(served) : await fetch(input, init)),
    updateWatch: (nodePath, script) => watched.push([nodePath, script]),
    ...over,
  });
/** 時計を進めながら、`run` が自分で終わるのを待つ */
async function finish(): Promise<number> {
  const ended: { code?: number } = {};
  const done = h.finished().then((code) => void (ended.code = code));
  while (ended.code === undefined) {
    await Promise.race([h.settle(), done]);
    const next = h.clock.nextAt();
    if (ended.code === undefined && next !== null) h.clock.advanceTo(Math.max(next, h.clock.now() + 1));
  }
  return ended.code;
}
/** 今動いているバージョン */
let from = "0.4.0";
const phases = (): string[] => h.server.updateReports.map((r) => r.phase);
const current = (): Promise<string> => readFile(join(h.dir, RUNTIME_FILE), "utf8");
const marker = async (): Promise<unknown> => JSON.parse(await readFile(join(h.dir, UPDATE_FILE), "utf8").catch(() => "null"));

describe("新しい版への入れ替え", () => {
  it.each([
    ["0.13.3", "2026.1216.2230"],
    ["2026.1231.2359", "2027.105.903"],
  ])("%s から、日付のバージョン %s へ上がる", async (version, next) => {
    await setup();
    startResult = async () => ({ code: 0, output: `${next}\n` });
    h.server.runtimeUpdate = { release: await release({ version: next }), wanted: "auto" };
    start({ version });
    expect(await finish()).toBe(EXIT_RESTART);
    expect(await current()).toBe(NEW);
    expect(await marker()).toEqual({ state: "restarting", from: version, to: next, pid: process.pid });
  });

  it("段階を知らせながら取得・確認・入れ替えをし、見張りを起こして終了コード 5 で終わる。新しい版は、最初の応答を受けたら入れ替えの印を消す", async () => {
    await setup();
    h.server.runtimeUpdate = { release: await release(), wanted: "requested" };
    start();
    expect(await finish()).toBe(EXIT_RESTART);
    expect(phases()).toEqual(["fetching", "verifying", "replacing", "restarting"]);
    expect(h.server.updateReports.every((r) => r.version === "0.5.0" && r.from === "0.4.0")).toBe(true);
    expect(await current()).toBe(NEW);
    const previous = join(h.dir, "nd-runtime.previous.mjs");
    expect(await readFile(previous, "utf8")).toBe(OLD);
    // サービスと同じ node で、入れ替える前に動くかを確かめる
    // 起動した設定を見分けるために読む cgroup（own-service.ts）を除く
    expect(executed.filter(([command]) => command !== "cat")).toEqual([["/opt/homebrew/bin/node", [join(h.dir, "nd-runtime.next.mjs"), "--version"]]]);
    expect(watched).toEqual([["/opt/homebrew/bin/node", previous]]);
    expect(await marker()).toEqual({ state: "restarting", from: "0.4.0", to: "0.5.0", pid: process.pid });
    expect((await stat(join(h.dir, RUNTIME_FILE))).mode & 0o777).toBe(0o600);
    expect(await readdir(h.dir)).not.toContain("nd-runtime.next.mjs");

    h.server.runtimeUpdate = { release: null, wanted: null };
    const before = h.server.heartbeats.length;
    start({ version: "0.5.0" });
    await h.runUntil(() => h.server.heartbeats.length > before);
    await h.settle();
    expect(await marker()).toBeNull();
  });

  it.each<[string, () => Promise<void>, string]>([
    ["別のキーが署名した", async () => void (h.server.runtimeUpdate = { release: await release({ by: await makeInstallation(createClock(() => h.clock.now())) }), wanted: "requested" }), "signature_invalid"],
    ["署名した版と応答の版が違う", async () => void (h.server.runtimeUpdate = { release: await release({ signedVersion: "0.2.2" }), wanted: "requested" }), "signature_invalid"],
    ["今の版より新しくない", async () => void (h.server.runtimeUpdate = { release: await release({ version: "0.4.0" }), wanted: "requested" }), "signature_invalid"],
    ["日付のバージョンの PC に、正しく署名した 0.x", async () => void ((h.server.runtimeUpdate = { release: await release({ version: "0.13.3" }), wanted: "requested" }), (from = "2026.1216.2230")), "signature_invalid"],
    ["要約値が合わない", async () => void (served = "// すり替えた中身\n"), "digest_mismatch"],
    ["新しい版が違う版を名乗る", async () => void (startResult = async () => ({ code: 0, output: "0.4.0\n" })), "start_failed"],
    ["新しい版が動かない", async () => void (startResult = async () => ({ code: 1, output: "SyntaxError\n" })), "start_failed"],
    ["サービスの node が無い", async () => void (startResult = () => Promise.reject(Object.assign(new Error("spawn"), { code: "ENOENT" }))), "node_missing"],
    ["置いた場所で動いていない", async () => void (h.io.io.scriptPath = "/tmp/nd-runtime.mjs"), "not_installed"],
  ])("%s配布物は入れず、理由を知らせて今の版のまま動き続ける", async (_, arrange, problem) => {
    await setup();
    h.server.runtimeUpdate = { release: await release(), wanted: "requested" };
    from = "0.4.0";
    await arrange();
    start({ version: from });
    await h.runUntil(() => phases().includes("failed"));
    expect(h.server.updateReports.at(-1)).toMatchObject({ phase: "failed", problem });
    const beats = h.server.heartbeats.length;
    await h.runUntil(() => h.server.heartbeats.length > beats);
    expect(await current()).toBe(OLD);
    expect(await marker()).toBeNull();
    expect(watched).toEqual([]);
  });

  it("入れ替えて終わるときは、ファイルを開く所で止まった作業スレッドを待たないよう、自分に SIGKILL を送る（#1902）", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      endForRestart();
      expect(kill.mock.calls).toEqual([[process.pid, "SIGKILL"]]);
    } finally {
      kill.mockRestore();
    }
  });

  it("取得できなければ、取得の失敗を知らせる", async () => {
    await setup();
    h.server.runtimeUpdate = { release: await release(), wanted: "auto" };
    start({ fetch: async (input, init) => (String(input) === URL_OF_RELEASE ? new Response("", { status: 503 }) : await fetch(input, init)) });
    await h.runUntil(() => phases().includes("failed"));
    expect(h.server.updateReports.at(-1)).toMatchObject({ problem: "fetch_failed" });
    expect(await current()).toBe(OLD);
  });

  it("配布物が上限の 32 MiB を超えたら、取得の失敗を知らせる。転送（リダイレクト）は断る", async () => {
    await setup();
    h.server.runtimeUpdate = { release: await release(), wanted: "auto" };
    const chunk = new Uint8Array(1024 * 1024);
    const redirects: unknown[] = [];
    const large = () => new Response(new ReadableStream({ start: (c) => (Array.from({ length: 33 }, () => c.enqueue(chunk)), c.close()) }));
    start({
      fetch: async (input, init) => {
        if (String(input) !== URL_OF_RELEASE) return await fetch(input, init);
        redirects.push(init?.redirect);
        return large();
      },
    });
    await h.runUntil(() => phases().includes("failed"));
    expect(h.server.updateReports.at(-1)).toMatchObject({ problem: "fetch_failed" });
    expect(redirects[0]).toBe("error");
    expect(await current()).toBe(OLD);
  });

  it("自動の更新は、作業の途中なら 30 分まで待つ。フロントで求めた更新は待たない", async () => {
    await setup();
    const updater = createRuntimeUpdater({
      dir: h.dir,
      io: h.io.io,
      ctx: { dir: h.dir, version: "0.4.0", signer: async () => new Uint8Array(64), nowMs: h.clock.now, fetch: async (input, init) => (String(input) === URL_OF_RELEASE ? new Response(served) : await fetch(input, init)) },
      busy: () => true,
      now: h.clock.now,
      sleep: async () => {},
      watch: () => {},
      log: () => {},
    });
    h.server.runtimeUpdate = { release: await release(), wanted: "auto" };
    expect(await updater.step()).toEqual({ kind: "idle", released: true });
    h.clock.advanceTo(h.clock.now() + 29 * 60_000);
    expect(await updater.step()).toEqual({ kind: "idle", released: true });
    expect(phases()).toEqual([]);
    h.clock.advanceTo(h.clock.now() + 60_000);
    expect(await updater.step()).toEqual({ kind: "restart" });
    h.server.runtimeUpdate = { release: await release({ version: "0.5.0" }), wanted: "requested" };
    expect(await updater.step()).toEqual({ kind: "restart" });
  });
});

/** 常駐の全体を長い区間動かすので、混んだマシンでは既定の 5 秒を超えることがある */
const LONG_TIMEOUT_MS = 60_000;

describe("Chrome の操作の途中の、自動の更新", () => {
  const MINUTE = 60_000;
  /** 途中の 1 回ごとは見ないので、歩数を減らす */
  const STRIDE_MS = 20_000;
  let relay: WebSocketServer;
  let port: PassThrough | null;
  beforeEach(async () => {
    relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    port = null;
    await setup();
    h.server.sessionInstructions = [{ session_id: SESSION, generation: 4, kind: "stop", repository: "acme/web", branch: null, confirmed: null } as never];
    const browser = { session_id: SESSION, connection_id: connectionId(1), relay_url: "wss://relay.example.com/acme-test-ws", ticket: TICKET };
    h.server.fixed.set("session_instructions/list", { status: 200, body: { instructions: [], browsers: [browser], request_interval_seconds: 2 } });
    start({
      editorConnect: () => new WebSocket(`ws://127.0.0.1:${(relay.address() as { port: number }).port}`),
      sessionDocker: async (args, opts) => (args[0] === "container" ? { code: 0, stdout: `id-session ${MACHINE_ID} session`, stderr: "" } : await h.docker.run(args, opts)),
      editorExec: async (args) => {
        const stream = new PassThrough();
        if (args.includes("browser-port")) port = stream;
        return { stream, kill: () => undefined };
      },
    });
    await h.runUntil(() => port !== null);
    h.server.sessionInstructions = [];
    h.server.fixed.set("session_instructions/list", { status: 200, body: { instructions: [], request_interval_seconds: 2 } });
    // 口は、つながったかを確かめるために、タブの一覧を 1 回頼む
    await ask({ op: "tabs" });
  });
  afterEach(() => {
    for (const client of relay.clients) client.terminate();
    relay.close();
  });
  /** コンテナの中の口が 1 つ頼む */
  const ask = async (request: BrowserRequest): Promise<void> => {
    port!.write(`${JSON.stringify({ id: 1, request })}\n`);
    await vi.waitFor(() => expect(port!.readableLength).toBe(0));
  };
  const operate = (): Promise<void> => ask({ op: "command", tab: 1, session: null, method: "Page.reload", params: {} });
  /** 更新を配る。返すのは、配ってからの長さ */
  const deploy = async (): Promise<() => number> => {
    h.server.runtimeUpdate = { release: await release(), wanted: "auto" };
    const deployedAt = h.clock.now();
    return () => h.clock.now() - deployedAt;
  };

  it("操作が続いている間は始まらず、操作が 2 分止まると始まる", async () => {
    await operate();
    const passed = await deploy();
    for (let i = 0; i < 10; i += 1) {
      await h.runFor(MINUTE, STRIDE_MS);
      await operate();
    }
    await h.runFor(MINUTE, STRIDE_MS);
    expect(phases()).toEqual([]);
    expect(await finish()).toBe(EXIT_RESTART);
    expect(passed()).toBeGreaterThanOrEqual(12 * MINUTE);
    expect(passed()).toBeLessThan(15 * MINUTE);
  }, LONG_TIMEOUT_MS);

  it("操作が続いていても、30 分で始まる", async () => {
    await operate();
    const passed = await deploy();
    while (phases().length === 0 && passed() < 40 * MINUTE) {
      await h.runFor(MINUTE, STRIDE_MS);
      if (phases().length === 0) await operate();
    }
    expect(passed()).toBeGreaterThanOrEqual(30 * MINUTE);
    expect(passed()).toBeLessThan(33 * MINUTE);
    expect(await finish()).toBe(EXIT_RESTART);
  }, LONG_TIMEOUT_MS);

  it("つないだだけで操作の無い接続は、待たせない", async () => {
    const passed = await deploy();
    expect(await finish()).toBe(EXIT_RESTART);
    expect(passed()).toBeLessThan(2 * MINUTE);
  }, LONG_TIMEOUT_MS);

  it("フロントで求めた更新は、操作の途中でも待たない", async () => {
    await operate();
    const passed = await deploy();
    h.server.runtimeUpdate = { release: await release(), wanted: "requested" };
    expect(await finish()).toBe(EXIT_RESTART);
    expect(passed()).toBeLessThan(2 * MINUTE);
  }, LONG_TIMEOUT_MS);
});

describe("前の版へ戻す", () => {
  it.each([
    ["linux", "systemctl", ["--user", "restart", "nd-runtime.service"]],
    ["darwin", "launchctl", ["kickstart", "-k", "gui/1000/nd-factory.nd-runtime"]],
  ] as const)("%s: 5 分たっても印が消えなければ、見張りが前の版を置いて起こし直し、前の版がフロントへ知らせる", async (platform, command, args) => {
    await setup();
    await writeFile(join(h.dir, RUNTIME_FILE), NEW);
    await writeFile(join(h.dir, "nd-runtime.previous.mjs"), OLD);
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from: "0.4.0", to: "0.5.0" }));
    const { io } = fakeIo({ home: h.root, platform });
    io.exec = async (...given) => {
      executed.push(given);
      return { code: 0, output: "" };
    };
    let waited = 0;
    await watchUpdate(h.dir, io, async (ms) => void (waited += ms));
    expect(waited).toBe(300_000);
    expect(executed).toEqual([[command, args]]);
    expect(await current()).toBe(OLD);

    start();
    await h.runUntil(() => phases().length > 0);
    expect(h.server.updateReports).toEqual([{ phase: "failed", version: "0.5.0", problem: "rolled_back", from: "0.4.0" }]);
    await h.settle();
    expect(await marker()).toBeNull();
  });

  it.each<[string, () => number | undefined, string]>([
    ["新しい版が起きなかった", () => spawnSync(process.execPath, ["-e", ""]).pid, "new_not_started"],
    ["古い版が終わらなかった", () => process.pid, "old_not_exited"],
    ["前の版が書いた印で、古い版のプロセスが分からない", () => undefined, "unknown"],
  ])("戻したことと理由をログに残す: %s（#1902）", async (_, pid, reason) => {
    await setup();
    await writeFile(join(h.dir, "nd-runtime.previous.mjs"), OLD);
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from: "0.4.0", to: "0.5.0", pid: pid() }));
    expect(await watchUpdate(h.dir, h.io.io, async () => undefined)).toBe(0);
    const names = await readdir(join(h.dir, "logs"));
    const lines = (await Promise.all(names.map((name) => readFile(join(h.dir, "logs", name), "utf8")))).join("").split("\n").filter(Boolean);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([expect.objectContaining({ level: "warn", msg: "runtime_rolled_back", from: "0.4.0", to: "0.5.0", reason })]);
  });

  /** 起動を失敗させて、`run_start_failed` の行を読む */
  const failedStarts = async (version: string): Promise<Record<string, unknown>[]> => {
    start({ version });
    await h.finished().catch(() => undefined);
    return h.io.err.filter((line) => line.includes('"run_start_failed"')).map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  const updating = async (): Promise<void> => await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from: "0.4.0", to: "0.5.0", pid: process.pid }));

  it.each<[string, () => Promise<unknown>, { step: string; error: string }]>([
    // 誤りの文には、ファイルのパスが入る
    ["状態のファイルを読めない", async () => { await rm(join(h.dir, "state.json")); await mkdir(join(h.dir, "state.json")); }, { step: "state", error: "EISDIR" }],
    ["状態のファイルが壊れている", () => writeFile(join(h.dir, "state.json"), "token-abc123 壊れた"), { step: "state", error: "not_registered" }],
    ["ロックを取れない", () => mkdir(join(h.dir, "lock")), { step: "lock", error: "EISDIR" }],
    ["送った時刻の記録を読めない", async () => { await rm(join(h.dir, SEND_AT_FILE)); await mkdir(join(h.dir, SEND_AT_FILE)); }, { step: "areas", error: "EISDIR" }],
  ])("新しい版が起動の途中で落ちたら、版・段階・誤りの名前だけをログに残す: %s（#2894）", async (_, arrange, expected) => {
    await setup();
    await updating();
    await arrange();
    const [line, ...others] = await failedStarts("0.5.0");
    expect(others).toEqual([]);
    const { time: _time, request_id: _id, fn: _fn, endpoint: _endpoint, ...fields } = line ?? {};
    expect(fields).toEqual({ level: "error", msg: "run_start_failed", version: "0.5.0", ...expected });
  });

  it("更新の途中でない起動の失敗と、印と違う版の失敗は、更新の失敗として残さない（#2894）", async () => {
    await setup();
    await writeFile(join(h.dir, "state.json"), "壊れた");
    expect(await failedStarts("0.5.0")).toEqual([]);
    await updating();
    expect(await failedStarts("0.4.0")).toEqual([]);
  });

  it("新しい版が応答を受けて印を消したら、見張りは何もせずに終わる", async () => {
    await setup();
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from: "0.4.0", to: "0.5.0" }));
    let waits = 0;
    expect(
      await watchUpdate(h.dir, h.io.io, async () => {
        waits += 1;
        if (waits === 2) await writeFile(join(h.dir, UPDATE_FILE), "");
      }),
    ).toBe(0);
    expect(waits).toBe(2);
    expect(executed).toEqual([]);
  });

  it("API に要求の形を断られる新しい版は、起きたとみなさない", async () => {
    await setup({ respondWith: () => ({ status: 400, body: { reason: "body_invalid" } }) });
    const restarting = { state: "restarting", from: "0.4.0", to: "0.5.0" };
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify(restarting));
    start({ version: "0.5.0" });
    await h.runUntil(() => h.server.paths.length >= 2);
    expect(await marker()).toEqual(restarting);
  });
});

it("API につながらない新しい版は、つながるまで起きたとみなさない", async () => {
  await setup();
  const restarting = { state: "restarting", from: "0.4.0", to: "0.5.0" };
  await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify(restarting));
  let attempts = 0;
  let connected = false;
  start({
    version: "0.5.0",
    fetch: async (input, init) => {
      attempts += 1;
      if (!connected) throw new TypeError("fetch failed");
      return await fetch(input, init);
    },
  });
  await h.runUntil(() => attempts >= 2);
  expect(await marker()).toEqual(restarting);
  connected = true;
  await h.runUntil(() => h.server.heartbeats.length > 0);
  await h.settle();
  expect(await marker()).toBeNull();
});

describe("最小の版より古いとき", () => {
  const outdated = { status: 426, body: { type: "about:blank", status: 426, reason: "runtime_outdated", min_version: "0.5.0" } };

  it("終わらずに更新を待ち、配られたら入れ替える。起こし直された後も同じ", async () => {
    await setup({ respondWith: () => outdated });
    start();
    await h.runUntil(() => h.server.paths.some((p) => p.endsWith("/runtime_updates/create")));
    await h.stop();
    expect(await readFile(join(h.dir, OUTDATED_FILE), "utf8")).toContain("0.5.0");
    const beats = h.server.paths.filter((p) => p.endsWith("/heartbeats/create")).length;
    h.server.runtimeUpdate = { release: await release(), wanted: "auto" };
    start();
    expect(await finish()).toBe(EXIT_RESTART);
    expect(h.server.paths.filter((p) => p.endsWith("/heartbeats/create"))).toHaveLength(beats);
    expect(await current()).toBe(NEW);
  });

  it.each([404, 426])("更新の経路を知らない API（%i）なら、待たずに前と同じ終了コードで終わる", async (status) => {
    await setup();
    await updateState(h.dir, ({ response_trust: _trust, ...state }) => state);
    const updater = createRuntimeUpdater({
      dir: h.dir,
      io: h.io.io,
      ctx: { dir: h.dir, version: "0.4.0", signer: async () => new Uint8Array(64), nowMs: h.clock.now, fetch: async () => new Response("{}", { status }) },
      busy: () => false,
      now: h.clock.now,
      sleep: async () => {},
      log: () => {},
    });
    expect(await updater.awaitUpdate(4)).toBe(4);
  });
});

// 現状固定（#3264）: 更新の処理を分ける前の振る舞い
describe("更新の処理の待ち方と印", () => {
  /** `run` を通さずに作った更新の処理。待った長さと記録を残す */
  function alone(over: Partial<Parameters<typeof createRuntimeUpdater>[0]> = {}) {
    const waits: number[] = [];
    const logged: [string, unknown][] = [];
    const updater = createRuntimeUpdater({
      dir: h.dir,
      io: h.io.io,
      ctx: { dir: h.dir, version: "0.4.0", signer: loadSigner("file", h.dir, {}), nowMs: h.clock.now, sleep: async () => {} },
      busy: () => false,
      now: h.clock.now,
      sleep: async (ms) => void waits.push(ms),
      log: (name, fields) => void logged.push([name, fields]),
      ...over,
    });
    return { updater, waits, logged };
  }
  /** `count` 回待ったら止める合図を出す */
  const stopAfter = (count: number) => {
    const waits: number[] = [];
    const stop = new AbortController();
    const sleep = async (ms: number): Promise<void> => {
      if (waits.push(ms) >= count) stop.abort();
    };
    return { waits, over: { sleep, signal: stop.signal } };
  };
  const answering = (status: number, headers: Record<string, string> = {}, reason = "request_limit") => ({
    dir: h.dir,
    version: "0.4.0",
    signer: loadSigner("file", h.dir, {}),
    nowMs: h.clock.now,
    sleep: async () => {},
    fetch: async () => new Response(JSON.stringify({ type: "about:blank", status, reason }), { status, headers }),
  });

  it("配っている版が無ければ 10 分待って聞き直し、止める合図で 0 を返す", async () => {
    await setup();
    const { waits, over } = stopAfter(2);
    expect(await alone(over).updater.awaitUpdate(4)).toBe(0);
    expect(waits).toEqual([600_000, 600_000]);
  });

  it("配っている版があって入れる指示が無ければ、30 秒待って聞き直す", async () => {
    await setup();
    h.server.runtimeUpdate = { release: await release(), wanted: null };
    const { waits, over } = stopAfter(1);
    expect(await alone(over).updater.awaitUpdate(4)).toBe(0);
    expect(waits).toEqual([30_000]);
  });

  it.each([["120", 120_000], ["5", 30_000]])("要求の上限で断られたら、retry-after（%s 秒）と 30 秒の長い方だけ待つ", async (seconds, expected) => {
    await setup();
    await updateState(h.dir, ({ response_trust: _trust, ...state }) => state);
    const { waits, over } = stopAfter(1);
    expect(await alone({ ...over, ctx: answering(429, { "retry-after": seconds }) }).updater.awaitUpdate(4)).toBe(0);
    expect(waits).toEqual([expected]);
  });

  it("登録の無い PC では、待たずにその終了コードで終わる", async () => {
    await setup();
    await updateState(h.dir, ({ token: _token, ...state }) => state);
    const { updater, waits } = alone();
    expect(await updater.awaitUpdate(4)).toBe(1);
    expect(waits).toEqual([]);
  });

  it("手順で別の版を入れ直した後の起動は、残った印を消す", async () => {
    await setup();
    await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from: "0.3.0", to: "0.5.0" }));
    await alone().updater.begin();
    expect(await marker()).toBeNull();
  });

  it("Release Manifest を取得できなければ、取得の失敗を知らせる", async () => {
    await setup();
    h.server.runtimeUpdate = { release: null, wanted: "auto", release_manifest: { version: "0.5.0", url: "https://nd.example.com/releases/1.jws", switched: false } };
    const ctx = { ...answering(404), fetch: async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith(".jws") ? new Response(null, { status: 404 }) : await fetch(input, init)) };
    const { updater, logged } = alone({ ctx });
    expect(await updater.step()).toEqual({ kind: "idle", released: true });
    expect(logged).toEqual([
      ["runtime_update_started", { version: "0.5.0" }],
      ["runtime_update_failed", { version: "0.5.0", reason: "fetch_failed" }],
    ]);
    expect(h.server.updateReports.at(-1)).toMatchObject({ phase: "failed", problem: "fetch_failed" });
  });

  it("コンテナの部分を聞く時刻は、起動のときに古ければ最初の応答の後、それ以外は前に聞いてから 1 時間後", async () => {
    await setup();
    let now = 0;
    const container = { stale: () => true, keep: async () => undefined as never, update: async () => {} };
    const { updater } = alone({ container, now: () => now });
    expect(await updater.begin()).toBe(true);
    expect(updater.due()).toBe(false);
    await updater.responded({ kind: "ok", status: 200, body: {} } as never);
    expect(updater.due()).toBe(true);
    await updater.step();
    expect(updater.due()).toBe(false);
    now = 60 * 60_000;
    expect(updater.due()).toBe(true);
  });
});
