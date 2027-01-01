import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { CHANNEL_PROTOCOL, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import { createClock } from "@nd-factory/core/clock";
import { signRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { afterEach, expect, it } from "vitest";
import { makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { containerMain } from "../src/container-main.ts";
import { RUNTIME_FILE } from "../src/install.ts";
import { takeMessage } from "../src/messages.ts";
import { UPDATE_FILE } from "../src/runtime-update.ts";
import { updateState } from "../src/state.ts";
import { sessionNames } from "../src/session-containers.ts";
import { sha256Hex } from "../src/tail.ts";
import { addContainerSession, collectExecs, fakeDocker, makeContainer } from "./fixtures/collector.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { type FakePartDocker, fakePartDocker } from "./fixtures/runtime-container.ts";
import { jsonlLine } from "./fixtures/sessions.ts";
import { FAKE_NODE_DIST, MACHINE_ID } from "./support.ts";

// 本体とコンテナの部分に分けた nd ランタイムを、`run` の全体で通す（#1765）

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const PART = "// コンテナの部分\n";
const PART_URL = `https://nd.example.com/downloads/nd-runtime-container-${sha256Hex(PART).slice(0, 12)}.mjs`;

it("Docker が止まっても、本体は PC 本体の空きを測り、Docker が止まっていることをハートビートで知らせ続ける", async () => {
  h = await createHarness();
  const volume = join(h.root, "nd-relay");
  const part = fakePartDocker(volume);
  const old = fakeDocker(volume);
  // Docker のデータの置き場は、このテストの一時のディレクトリ（本物の statfs で測る）。止まると、どの docker も応えない
  const sessionDocker = async (args: readonly string[]) => {
    if (part.down) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
    if (args[0] === "info") return { code: 0, stdout: JSON.stringify({ OperatingSystem: "Ubuntu 24.04 LTS", DockerRootDir: h!.dir }), stderr: "" };
    return await part.run(args);
  };
  h.start({ collector: createCollectorContext(old.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker, editorExec: part.exec });
  await h.runUntil(() => h!.server.heartbeats.some((beat) => beat.storage !== undefined));
  part.down = true;
  old.collector = "no-docker";
  const before = h.server.heartbeats.length;
  await h.runUntil(() => h!.server.heartbeats.length >= before + 3);
  for (const beat of h.server.heartbeats.slice(before + 1)) {
    expect(beat).toMatchObject({ collector: "docker_unavailable", storage: { kind: "docker_engine_linux" } });
    expect(beat.storage?.free_bytes).toBeGreaterThan(0);
  }
  expect(h.server.invalid).toBe(0);
});

it("本体が配っている版で動いていれば、署名したマニフェストのコンテナの部分を取って入れ、収集コンテナに代わって会話を集める", async () => {
  h = await createHarness();
  const volume = join(h.root, "nd-relay");
  const sessionsPlace = await makeContainer(volume, "c2", { dockerId: "d2" });
  await addContainerSession(sessionsPlace, "w-c2", { content: jsonlLine(1) });
  const api = await makeInstallation(createClock(() => h!.clock.now()));
  await updateState(h.dir, (state) => ({ ...state, response_trust: { key: api.key } }));
  h.server.signer = api.sign;
  await writeFile(join(h.dir, RUNTIME_FILE), "// 本体\n");
  h.io.io.scriptPath = join(h.dir, RUNTIME_FILE);
  const container = { version: "2026.1221.901", sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL };
  h.server.runtimeUpdate = {
    release: { version: "2026.1221.900", url: "https://nd.example.com/downloads/nd-runtime-0123456789ab.mjs", manifest: await signRuntimeManifest(api.distribution, { version: "2026.1221.900", sha256: "ab".repeat(32), container }) },
    wanted: null,
    auto_update: true,
  };
  const part = fakePartDocker(volume);
  const old = fakeDocker(volume);
  const fetched: string[] = [];
  await mkdir(volume, { recursive: true });
  h.start({
    version: "2026.1221.900",
    // 同梱の Node.js の入れ替えは、このテストでは行わない（対応しない CPU）
    node: { dist: FAKE_NODE_DIST, arch: "s390x", version: FAKE_NODE_DIST.version },
    collector: createCollectorContext(old.run, {}, join(h.dir, "nd-runtime.mjs")),
    sessionDocker: part.run,
    editorExec: part.exec,
    fetch: async (input, init) => {
      if (!String(input).startsWith("https://nd.example.com/")) return await fetch(input, init);
      fetched.push(String(input));
      return new Response(PART);
    },
  });
  // 開くまでは、本体の中の前の実装（収集コンテナへの docker exec）で集める
  await h.runUntil(() => h!.io.err.join("\n").includes("runtime_container_opened"));
  const before = collectExecs(old).length;
  const beats = h.server.heartbeats.length;
  await h.runUntil(() => h!.server.heartbeats.length >= beats + 1);
  expect(h.server.heartbeats.at(-1)).toMatchObject({ collector: "running", sessions: [expect.objectContaining({ session_id: "w-c2" })] });
  expect(fetched).toEqual([PART_URL]);
  expect(await readFile(join(h.dir, "nd-runtime-container.mjs"), "utf8")).toBe(PART);
  // コンテナは同じ版の公式のイメージで作る
  expect(part.containers.get("nd-runtime")?.image).toBe(FAKE_NODE_DIST.image);
  // 置き換えた後は、収集コンテナへ docker exec を打たない
  expect(collectExecs(old)).toHaveLength(before);
  expect(h.server.invalid).toBe(0);
});

it("本体より新しい版が配られていれば、コンテナの部分を入れず、本体の更新を先にする", async () => {
  h = await createHarness();
  const api = await makeInstallation(createClock(() => h!.clock.now()));
  await updateState(h.dir, (state) => ({ ...state, response_trust: { key: api.key } }));
  h.server.signer = api.sign;
  await writeFile(join(h.dir, RUNTIME_FILE), "// 本体\n");
  h.io.io.scriptPath = join(h.dir, RUNTIME_FILE);
  const container = { version: "2026.1222.901", sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL + 1 };
  h.server.runtimeUpdate = {
    release: { version: "2026.1222.900", url: "https://nd.example.com/downloads/nd-runtime-0123456789ab.mjs", manifest: await signRuntimeManifest(api.distribution, { version: "2026.1222.900", sha256: "ab".repeat(32), container }) },
    wanted: null,
    auto_update: true,
  };
  const fetched: string[] = [];
  h.start({ version: "2026.1221.900", fetch: async (input, init) => (String(input).startsWith("https://nd.example.com/") ? (fetched.push(String(input)), new Response("")) : await fetch(input, init)) });
  await h.runUntil(() => h!.server.paths.filter((path) => path.endsWith("/runtime_updates/create")).length >= 1 && h!.server.heartbeats.length >= 2);
  expect(fetched).toEqual([]);
  expect(await readFile(join(h.dir, "nd-runtime-container.mjs"), "utf8").catch(() => null)).toBeNull();
});

/** 前の版のコンテナの部分は、文の取り消し（`cancel`）を知らず、形の違う頼みとして断る。中身が `old` のときだけ前の版として動く */
const partOf =
  (volume: string, old: string): NonNullable<FakePartDocker["agent"]> =>
  async (io) => {
    if ((await readFile(io.scriptPath, "utf8")) !== old) return await containerMain(["agent"], { ...io, relayRoot: volume, stateRoot: `${volume}-state` });
    const stdin = new PassThrough();
    createInterface({ input: io.stdin })
      .on("line", (line) => {
        const { id, params } = JSON.parse(line) as { id: number; params?: { cancel?: string } };
        if (params?.cancel === undefined) stdin.write(`${line}\n`);
        else io.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: RPC_ERROR.invalidParams, message: "引数の形が違います" } })}\n`);
      })
      .on("close", () => stdin.end());
    return await containerMain(["agent"], { ...io, stdin, relayRoot: volume, stateRoot: `${volume}-state` });
  };

it("更新で起き直した直後でも、応答が前面のコマンドを実行している間に送った文を取り消すと、コマンドの終わりを待たずに外れ、応答は止めない（#2438）", async () => {
  h = await createHarness();
  const volume = join(h.root, "nd-relay");
  const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
  const place = await makeContainer(volume, id, { dockerId: "d9" });
  await addContainerSession(place, "w-org", { content: jsonlLine(1), process: { pid: 4242, started: "1000" } });
  // 応答の途中。前面のコマンドが終わらないので、切れ目の hook は動かない
  await mkdir(join(place.dir, "messages"), { recursive: true });
  await writeFile(join(place.dir, "messages", "w-org.busy"), "1");

  const [from, to] = ["2026.1221.900", "2026.1222.900"];
  const OLD_PART = "// 前の版のコンテナの部分\n";
  await writeFile(join(h.dir, "nd-runtime-container.mjs"), OLD_PART);
  await writeFile(join(h.dir, "runtime-container.json"), JSON.stringify({ current: { version: from, sha256: sha256Hex(OLD_PART), protocol: CHANNEL_PROTOCOL }, previous: null, body: from, failed: null, replaced: true }));
  await writeFile(join(h.dir, UPDATE_FILE), JSON.stringify({ state: "restarting", from, to }));
  const api = await makeInstallation(createClock(() => h!.clock.now()));
  await updateState(h.dir, (state) => ({ ...state, response_trust: { key: api.key } }));
  h.server.signer = api.sign;
  h.io.io.scriptPath = join(h.dir, RUNTIME_FILE);
  h.server.runtimeUpdate = {
    release: { version: to, url: "https://nd.example.com/downloads/nd-runtime-0123456789ab.mjs", manifest: await signRuntimeManifest(api.distribution, { version: to, sha256: "ab".repeat(32), container: { version: to, sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL } }) },
    wanted: null,
    auto_update: true,
  };

  const part = fakePartDocker(volume);
  part.agent = partOf(volume, OLD_PART);
  const stops: string[][] = [];
  const sessionDocker: CommandRunner = async (args, opts) => {
    if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
    if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
    if (args.some((arg) => arg.includes("send-keys"))) stops.push([...args]);
    return await part.run(args, opts);
  };
  const message = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: id, session_id: "w-org", question_id: null, answers: ["間違えた文"], state: "pending" as const };
  const stop = { ...message, input_id: "inp_0190a0b0-0000-7000-8000-000000000002", answers: [], interrupt: true as const, message_id: message.input_id };
  h.server.inputs = [message];
  h.start({
    version: to,
    node: { dist: FAKE_NODE_DIST, arch: "s390x", version: FAKE_NODE_DIST.version },
    collector: createCollectorContext(fakeDocker(volume, { collector: "missing", ps: ["d9 running"] }).run, {}, join(h.dir, "nd-runtime.mjs")),
    sessionDocker,
    editorExec: part.exec,
    fetch: async (input, init) => (String(input).startsWith("https://nd.example.com/") ? new Response(PART) : await fetch(input, init)),
  });
  await h.runUntil(() => existsSync(join(place.dir, "messages", "w-org.message")));
  h.server.inputResults = [];
  h.server.inputs = [...h.server.inputs, stop];
  // 前面のコマンドが動いている 90 秒のうちに外れる
  await h.runFor(90_000, 5_000);
  expect(h.server.inputResults).toEqual([{ input_id: stop.input_id, state: "delivered" }, { input_id: message.input_id, state: "withdrawn" }]);
  expect(await takeMessage(place.dir, "w-org")).toBeNull();
  expect(stops).toEqual([]);
  expect(h.server.invalid).toBe(0);
});

it("置き換えた後の起動の直後は、通り道が開くまで、集められないとハートビートで知らせない（#3172）", async () => {
  h = await createHarness();
  const volume = join(h.root, "nd-relay");
  await mkdir(volume, { recursive: true });
  const version = "2026.1228.900";
  await writeFile(join(h.dir, "nd-runtime-container.mjs"), PART);
  await writeFile(join(h.dir, "runtime-container.json"), JSON.stringify({ current: { version, sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL }, previous: null, body: version, failed: null, replaced: true }));
  const part = fakePartDocker(volume);
  h.start({
    version,
    node: { dist: FAKE_NODE_DIST, arch: "s390x", version: FAKE_NODE_DIST.version },
    collector: createCollectorContext(fakeDocker(volume, { collector: "missing" }).run, {}, join(h.dir, "nd-runtime.mjs")),
    sessionDocker: async (args, opts) => (args[0] === "version" ? { code: 0, stdout: "29.0.0", stderr: "" } : await part.run(args, opts)),
    editorExec: part.exec,
  });
  await h.runUntil(() => h!.io.err.join("\n").includes("runtime_container_opened"));
  const beats = h.server.heartbeats.length;
  await h.runUntil(() => h!.server.heartbeats.length >= beats + 2);
  // 1 回目は、まだ一度も集めていない
  expect(h.server.heartbeats.slice(1).map((beat) => beat.collector)).toEqual(h.server.heartbeats.slice(1).map(() => "running"));
  expect(h.server.heartbeats.map((beat) => beat.collector)).not.toContain("not_running");
  expect(h.io.err.join("\n")).not.toContain("collector_unavailable");
  expect(h.server.invalid).toBe(0);
});

it("承認の読み取りと端末の見分けを、更新で開いた通り道のコンテナの部分へ移し、切れている間は本体で読む。動いているセッションは止めない（#1766）", async () => {
  h = await createHarness();
  const volume = join(h.root, "nd-relay");
  await mkdir(volume, { recursive: true });
  const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
  const name = sessionNames(id, MACHINE_ID).container;
  const version = "2026.1227.900";
  await writeFile(join(h.dir, "nd-runtime-container.mjs"), PART);
  await writeFile(join(h.dir, "runtime-container.json"), JSON.stringify({ current: { version, sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL }, previous: null, body: version, failed: null, replaced: true }));
  const part = fakePartDocker(volume);
  part.containers.set(name, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  let what = "本番へのマージ";
  /** `ndf run --status` を打った所。コンテナの部分は確かめた ID で、本体は名前で打つ */
  const statuses: string[] = [];
  const touched: string[] = [];
  const sessionDocker: CommandRunner = async (args, opts) => {
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(`${id} running`);
    if (["stop", "kill", "rm", "restart"].includes(args[0]!) && args.some((arg) => arg.includes(name))) touched.push(args.join(" "));
    if (args[0] !== "exec" || !args.some((arg) => arg === name || arg === `id-${name}`)) return await part.run(args, opts);
    if (args.includes("git")) return ok("https://github.com/acme/web.git\n");
    if (args.includes("--status")) {
      if (!args.includes("supervisor")) statuses.push(args.includes(name) ? "body" : "part");
      return ok(JSON.stringify({ items: args.includes("supervisor") ? [] : [{ name: "#12", result: "waiting", step: "approve_merge", reason: null, pr: 80, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", approval: { what } }], metrics: { status_version: 1 } }));
    }
    if (args.includes("ask")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
    return ok("web");
  };
  h.start({
    version,
    node: { dist: FAKE_NODE_DIST, arch: "s390x", version: FAKE_NODE_DIST.version },
    collector: createCollectorContext(fakeDocker(volume, { collector: "missing" }).run, {}, join(h.dir, "nd-runtime.mjs")),
    sessionDocker,
    editorExec: part.exec,
  });
  const digests = () => h!.server.heartbeats.at(-1)?.approvals_waiting?.[0]?.digests ?? [];
  await h.runUntil(() => statuses.includes("part") && digests().length === 1);
  const [before] = digests();

  // 通り道が開けない間も、変わった承認を本体が読んで知らせる
  part.agent = async () => undefined;
  part.cut();
  statuses.length = 0;
  what = "書き直した承認";
  await h.runUntil(() => digests().length === 1 && digests()[0] !== before);
  expect(new Set(statuses)).toEqual(new Set(["body"]));
  expect(touched).toEqual([]);
  expect(h.server.invalid).toBe(0);
}, 60_000);
