import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudTokens } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it } from "vitest";
import { createClock } from "@nd-factory/core/clock";
import { makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import { writeRunning } from "../src/pc-stops.ts";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { sessionNames } from "../src/session-containers.ts";
import { readState } from "../src/state.ts";
import { createReserveKeeper } from "../src/storage-recovery.ts";
import { type Harness, readRunState, START_MS } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";
import { bad, fakeDocker, type Made, NAMES, ok, seedSessions, SES } from "./fixtures/fake-docker.ts";
import { GIB, insideOf, instruction, manager, process, TEAM, UNSAVED } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

describe("runCommand: セッションのコンテナの指示", () => {
  it("シークレットのあるセッションは、1 回だけ受け取って標準入力で渡し、ログに値を残さない", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    server.sessionSecrets = [{ name: "ACME_TOKEN", kind: "env", value: "acme-secret-value-1" }];
    server.sessionInstructions = [instruction({ secrets: true })];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    expect(server.secretRequests).toBe(1);
    expect(docker.inputs.filter((c) => c.args.at(-1) === "secrets").map((c) => JSON.parse(c.input) as unknown)).toEqual([server.sessionSecrets]);
    for (const name of await readdir(h.dir, { recursive: true })) {
      const text = await readFile(join(h.dir, name), "utf8").catch(() => "");
      expect(text, name).not.toContain("acme-secret-value-1");
    }
    expect(server.invalid).toBe(0);
  });

  it("クラウドの証明を渡すセッションは、始めるときに受け取って置き、期限の 15 分前に入れ替える。証明を状態ディレクトリに残さない（#1020）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    // 期限を 20 分後にして、5 分後に入れ替わることを見る
    const tokens = (n: number, minutes = 20): CloudTokens => ({ expires_at: new Date(h!.clock.now() + minutes * 60_000).toISOString(), aws: { token: `acme-cloud-token-${n}`, role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } });
    server.cloudTokens = tokens(1);
    server.sessionInstructions = [instruction({ cloud_tokens: true })];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    const written = () => docker.inputs.filter((c) => c.args.at(-1) === "write").map((c) => (JSON.parse(c.input) as CloudTokens).aws?.token);
    expect([server.instructionRequests[0], server.cloudTokenRequests, written()]).toEqual([expect.objectContaining({ cloud_tokens: true }), [{ session_id: SES, generation: 1 }], ["acme-cloud-token-1"]]);

    server.cloudTokens = tokens(2, 60);
    await h.runFor(4 * 60_000, 60_000);
    expect(written()).toEqual(["acme-cloud-token-1"]);
    await h.runFor(2 * 60_000);
    expect(written()).toEqual(["acme-cloud-token-1", "acme-cloud-token-2"]);
    expect((await readRunState(h.dir)).cloud_tokens).toEqual([{ session_id: SES, generation: 1, expires_at_ms: Date.parse(server.cloudTokens.expires_at) }]);
    for (const name of await readdir(h.dir, { recursive: true })) {
      const text = await readFile(join(h.dir, name), "utf8").catch(() => "");
      expect(text, name).not.toContain("acme-cloud-token");
    }
    expect(server.invalid).toBe(0);
  });

  it("クラウドの証明は、始めた後の指示で進んだ世代で求め、渡さないと返っても、動いている間は求め直す。止まっていたらやめる（#3040）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    const tokens = (n: number): CloudTokens => ({ expires_at: new Date(h!.clock.now() + 20 * 60_000).toISOString(), aws: { token: `acme-cloud-token-${n}`, role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } });
    server.cloudTokens = tokens(1);
    server.sessionInstructions = [instruction({ cloud_tokens: true })];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    server.sessionInstructions = [instruction({ generation: 2, kind: "push" })];
    await h.runUntil(() => server.sessionReports.some((r) => r.generation === 2));

    const written = () => docker.inputs.filter((c) => c.args.at(-1) === "write").map((c) => (JSON.parse(c.input) as CloudTokens).aws?.token);
    server.cloudTokens = null;
    await h.runUntil(() => server.cloudTokenRequests.length === 2);
    expect(server.cloudTokenRequests.at(-1)).toEqual({ session_id: SES, generation: 2 });
    server.cloudTokens = tokens(2);
    await h.runUntil(() => written().length === 2);
    expect(written()).toEqual(["acme-cloud-token-1", "acme-cloud-token-2"]);

    // 指示を受けずにコンテナが止まった
    server.cloudTokens = null;
    docker.containers.get(NAMES.container)!.running = false;
    const asked = server.cloudTokenRequests.length;
    await h.runFor(30 * 60_000, 60_000);
    expect(server.cloudTokenRequests.length).toBe(asked + 1);
    expect((await readRunState(h.dir)).cloud_tokens ?? []).toEqual([]);
  });

  it("削除を保存していない作業のために断った後も、クラウドの証明を期限の前に入れ替える。削除が進んだら求め直さない（#3054）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    const tokens = (n: number): CloudTokens => ({ expires_at: new Date(h!.clock.now() + 20 * 60_000).toISOString(), aws: { token: `acme-cloud-token-${n}`, role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } });
    server.cloudTokens = tokens(1);
    server.sessionInstructions = [instruction({ cloud_tokens: true })];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    docker.scripts["unsaved"] = ok(JSON.stringify(UNSAVED));
    server.sessionInstructions = [instruction({ generation: 2, kind: "delete" })];
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "unsaved"));

    server.cloudTokens = tokens(2);
    await h.runFor(10 * 60_000, 60_000);
    const written = docker.inputs.filter((c) => c.args.at(-1) === "write").map((c) => (JSON.parse(c.input) as CloudTokens).aws?.token);
    expect(written.slice(0, 2)).toEqual(["acme-cloud-token-1", "acme-cloud-token-2"]);
    expect(server.cloudTokenRequests[1]).toEqual({ session_id: SES, generation: 2 });

    server.sessionInstructions = [instruction({ generation: 3, kind: "delete", confirmed: UNSAVED })];
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "deleted"));
    const asked = server.cloudTokenRequests.length;
    await h.runFor(30 * 60_000, 60_000);
    expect(server.cloudTokenRequests.length).toBe(asked);
    expect((await readRunState(h.dir)).cloud_tokens ?? []).toEqual([]);
  });

  it("セッションを削除すると、状態ディレクトリに置いたコンテナの中の大きさを、そのセッションの分だけ消す（#3840）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, dir } = h;
    const docker = fakeDocker();
    const OTHER = "ses_01890a5d-ac96-774b-bcce-0000000000f9";
    const held = { tried_at_ms: START_MS, has_failed: true, sizes: null };
    await writeFile(join(dir, "workspace-sizes.json"), JSON.stringify({ [SES]: held, [OTHER]: held }));
    server.sessionInstructions = [instruction({ kind: "delete" })];
    server.enabledTeams = [TEAM];
    await writeFile(join(dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "deleted"));
    expect(JSON.parse(await readFile(join(dir, "workspace-sizes.json"), "utf8"))).toEqual({ [OTHER]: held });
  });

  it("知らされた指示を受け取って動かし、知らせを送り、次のハートビートにコンテナを載せる。会話を送らない設定でも動く", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID, send_declined: true } });
    const server = h.server;
    const docker = fakeDocker();
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running") && server.heartbeats.at(-1)?.containers?.sessions?.length === 1);
    expect(server.heartbeats[0]?.containers).toMatchObject({ state: "ready", sessions: [] });
    expect(server.heartbeats.at(-1)?.containers).toMatchObject({ state: "ready", sessions: [{ session_id: SES, state: "running" }] });
    expect(server.heartbeats[0]?.containers?.free_memory_bytes).toBeGreaterThanOrEqual(0);
    expect(server.invalid).toBe(0);
  });

  it("コンテナの一覧を上限で切ったら、残りの数を containers の外に載せる（#3932）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, dir } = h;
    const docker = fakeDocker();
    seedSessions(docker, SESSION_CONTAINERS_MAX + 2);
    await writeFile(join(dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.heartbeats.some((beat) => beat.containers?.sessions?.length === SESSION_CONTAINERS_MAX));
    const beat = server.heartbeats.find(({ containers }) => containers?.sessions !== undefined);
    expect(beat?.session_containers_remaining).toBe(2);
    expect(beat?.containers).not.toHaveProperty("sessions_remaining");
    expect(server.invalid).toBe(0);
  });

  it("起こすセッションを上限で切ったら、残りの数を止めた印の写しの外に載せる（#4047）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, dir } = h;
    await writeRunning(dir, Array.from({ length: SESSION_CONTAINERS_MAX + 2 }, (_, i) => `ses_01890a5d-ac96-774b-bcce-${String(i).padStart(12, "0")}`));
    await writeFile(join(dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(fakeDocker().runner, {}, join(dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.heartbeats.some((beat) => beat.stop !== undefined));
    const beat = server.heartbeats.find(({ stop }) => stop !== undefined);
    expect(beat?.stop?.sessions).toHaveLength(SESSION_CONTAINERS_MAX);
    expect(beat?.stop_sessions_remaining).toBe(2);
    expect(JSON.stringify(beat?.stop)).not.toContain("remaining");
    expect(server.invalid).toBe(0);
  });

  it("再開したセッションのキューは、止まる前と同じ値でも送り直す（#932）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    docker.containers.set(NAMES.container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    const runner: CommandRunner = async (args, opts) => (args[0] === "exec" && args.includes("supervisor") ? ok(JSON.stringify({ items: [], metrics: { status_version: 1, state: "running", repos: ["/work/web"] } })) : docker.runner(args, opts));
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const sent = () => server.heartbeats.filter((beat) => beat.queues !== undefined).length;
    await h.runUntil(() => sent() === 1);
    await h.runFor(180_000, 60_000);
    expect(sent()).toBe(1);
    server.sessionInstructions = [instruction({ generation: 2 })];
    await h.runUntil(() => sent() === 2);
    expect(server.invalid).toBe(0);
  });

  it("nd ランタイムを起動し直した後も、計画から消えた実行の題が、最初に送る値から付く（#2277）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, clock, dir } = h;
    const docker = fakeDocker();
    docker.containers.set(NAMES.container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    let planned = true;
    const runner: CommandRunner = async (args, opts) => {
      if (args[0] !== "exec") return docker.runner(args, opts);
      // GitHub は読めない
      if (args.some((a) => a.includes("gh api graphql"))) return { code: 1, stdout: "", stderr: "" };
      const items = planned ? [{ kind: "issue", name: "#40", repo: "/work/web", result: "running", title: "計画の題" }] : [];
      if (args.includes("supervisor")) return ok(JSON.stringify({ items, metrics: { status_version: 1, state: "running", repos: ["/work/web"] } }));
      if (args.includes("run")) return ok(JSON.stringify({ items: [{ name: "#40", result: planned ? "running" : "done", updated_at: new Date(clock.now()).toISOString() }] }));
      return docker.runner(args, opts);
    };
    server.enabledTeams = [TEAM];
    await writeFile(join(dir, "nd-runtime.mjs"), "// runtime");
    const collector = () => createCollectorContext(runner, {}, join(dir, "nd-runtime.mjs"));
    const sent = () => server.heartbeats.flatMap((beat) => beat.queues ?? []);
    h.start({ collector: collector() });
    await h.runUntil(() => sent().length > 0);
    await h.stop();
    planned = false;
    const before = sent().length;
    h.start({ collector: collector() });
    await h.runUntil(() => sent().length > before);
    expect(sent()[before]?.queue).toMatchObject({ items: [], runs: [{ issue: 40, result: "done", title: "計画の題" }] });
    expect(server.invalid).toBe(0);
  });

  it("フロントが詳細を開いた実行は、周期の読み取りで読まない状態でも、その 1 件の工程ごとの経過を読んで送る（#1371）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    docker.containers.set(NAMES.container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    const done = { name: "#40", result: "done", step: "close", reason: null, pr: 41, usd: 0, updated_at: new Date(h.clock.now()).toISOString() };
    const step_progress = [{ id: "build", label: "コードを書く", state: "done", seconds: 60, retries: 0 }];
    const read: string[] = [];
    const runner: CommandRunner = async (args, opts) => {
      if (args[0] !== "exec" || !args.some((a) => a === "run" || a === "supervisor")) return docker.runner(args, opts);
      if (args.includes("supervisor")) return ok(JSON.stringify({ items: [{ kind: "issue", name: "#40", repo: "/work/web", result: "done" }], metrics: { status_version: 1, state: "running", repos: ["/work/web"] } }));
      const issue = args.at(-1) ?? "";
      if (/^\d+$/.test(issue)) read.push(issue);
      return ok(JSON.stringify({ items: [/^\d+$/.test(issue) ? { ...done, step_progress } : done] }));
    };
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const runOf = () => server.heartbeats.flatMap((beat) => beat.queues ?? []).at(-1)?.queue.runs.find((r) => r.issue === 40);
    await h.runUntil(() => runOf() !== undefined);
    // 終わった実行は、周期の読み取りでは読まない
    expect(read).toEqual([]);
    expect(runOf()).toMatchObject({ steps: null, steps_missing: "not_read" });
    server.queueRunViewed = { session_id: SES, repo: "web", issue: 40 };
    await h.runUntil(() => runOf()?.steps != null);
    expect(read).toContain("40");
    expect(runOf()).toMatchObject({ steps: [{ id: "build", state: "done" }] });
    expect(server.invalid).toBe(0);
  });

  it("nd ランタイムを起動すると、動いているサイドカーの上限を合わせ、その後に増えた強制終了をログに残す（#930）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const docker = fakeDocker();
    docker.memTotal = String(30 * GIB);
    for (const [name, role] of [[NAMES.container, "session"], [NAMES.sidecar, "docker"]] as const)
      docker.containers.set(name, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": role, "dev.nd-factory.session": SES }, args: [], memory: 4 * GIB });
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const counted = () => docker.calls.filter((c) => c.at(-1) === "/sys/fs/cgroup/memory.events").length;
    await h.runUntil(() => counted() > 0);
    expect(docker.containers.get(NAMES.sidecar)?.memory).toBe(15 * GIB);
    docker.memoryKills = 3;
    await h.runFor(200_000, 60_000);
    await h.stop();
    const lines = h.io.err.filter((line) => line.includes("session_out_of_memory"));
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([expect.objectContaining({ session_id: SES, killed: 3, total: 3 })]);
  });

  it("セッションを始められなければ、段階と理由を nd ランタイムのログに残す（#2802）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const docker = fakeDocker();
    docker.scripts["start"] = bad(14, "Claude Code の会話が始まりません");
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.server.enabledTeams = [TEAM];
    h.server.sessionInstructions = [instruction()];
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const { io } = h;
    const lines = () => io.err.filter((line) => line.includes("session_start_trouble"));
    await h.runUntil(() => lines().length > 0);
    await h.stop();
    expect(JSON.parse(lines()[0] ?? "null")).toMatchObject({ level: "warn", session_id: SES, step: "claude", problem: "claude_failed", text: "Claude Code の会話が始まりません", relaunched: false });
  });

  it("形に合わない質問を、ID と合わない項目の名前だけでハートビートに載せ、直ると載せない（#3490）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server } = h;
    const docker = fakeDocker();
    const container = sessionNames(SES, MACHINE_ID).container;
    docker.containers.set(container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    let asks: object[] = [{ version: 1, id: "0123456789abcdef0123456789abcdef", question: "本文は載せない", state: "waiting" }];
    const runner: CommandRunner = async (args, opts) => {
      const command = args[0] === "exec" ? insideOf(args.slice(args.indexOf(container) + 1)) : [];
      if (command[0] === "sh") return ok("web");
      if (command[0] === "git") return ok("https://github.com/acme/web.git\n");
      if (command[0] !== "ndf") return docker.runner(args, opts);
      if (command.includes("--status")) return ok(JSON.stringify({ items: [], metrics: { status_version: 1 } }));
      return ok(JSON.stringify({ items: command.includes("list") ? asks : [], metrics: { ask_version: 1 } }));
    };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const last = () => server.heartbeats.at(-1);
    await h.runUntil(() => last()?.malformed_asks !== undefined);
    expect(last()?.malformed_asks).toEqual([{ container_id: SES, question_id: "0123456789abcdef0123456789abcdef", kind: "ask", fields: ["source", "blocked", "findings", "evidence", "options", "recommendation", "asked_at"] }]);
    // 形に合わない分は、全部を読めていないことの理由（#3609）にも数える
    expect(last()?.approvals_waiting).toEqual([{ container_id: SES, repository: "acme/web", digests: [], complete: false, unread: [{ reason: "item_unknown", count: 1 }] }]);
    expect(JSON.stringify(server.heartbeats) + h.io.err.join()).not.toContain("本文は載せない");
    // 変わらない間は、次の間隔（60 秒）を待たずに送ることをくり返さない
    const sent = server.heartbeats.length;
    await h.runFor(130_000, 10_000);
    expect(server.heartbeats.length - sent).toBeLessThanOrEqual(3);
    asks = [];
    await h.runUntil(() => last()?.malformed_asks === undefined);
    expect(last()?.approvals_waiting).toMatchObject([{ complete: true }]);
    expect(server.invalid).toBe(0);
  });

  it("読めなかったクローンのリポジトリの名前をハートビートに載せ、変わらない間は送り直さない（#3868）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    const container = sessionNames(SES, MACHINE_ID).container;
    docker.containers.set(container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    const runner: CommandRunner = async (args, opts) => {
      const command = args[0] === "exec" ? insideOf(args.slice(args.indexOf(container) + 1)) : [];
      const isOld = args.includes("/work/old");
      if (command[0] === "sh") return ok(command.some((word) => word.includes("/work/*/.git")) ? "/work/web\n/work/old\n" : "web");
      if (command[0] === "git") return ok(`https://github.com/acme/${isOld ? "old" : "web"}.git\n`);
      if (command[0] !== "ndf") return docker.runner(args, opts);
      if (isOld) return { code: 1, stdout: "", stderr: "" };
      return ok(JSON.stringify({ items: [], metrics: { status_version: 1, ask_version: 1 } }));
    };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const last = () => server.heartbeats.at(-1);
    await h.runUntil(() => last()?.approvals_unread_repositories !== undefined);
    expect(last()?.approvals_unread_repositories).toEqual([{ container_id: SES, repositories: ["acme/old"] }]);
    expect(last()?.approvals_waiting).toEqual([{ container_id: SES, repository: "acme/web", digests: [], complete: false, unread: [{ reason: "output_broken", count: 1 }] }]);
    const sent = server.heartbeats.length;
    await h.runFor(130_000, 10_000);
    expect(server.heartbeats.length - sent).toBeLessThanOrEqual(3);
    expect(server.invalid).toBe(0);
  });

  it("コンテナの中の実行が待つ承認を、要約値で知らせ、求められた資料を 1 回送り、答えをコンテナの中で打つ", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    const container = sessionNames(SES, MACHINE_ID).container;
    docker.containers.set(container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    const waiting = { name: "#12", result: "waiting", step: "approve_merge", reason: null, pr: 80, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", approval: { what: "本番へのマージ" } };
    const ran: string[][] = [];
    const runner: CommandRunner = async (args, opts) => {
      const command = args[0] === "exec" ? insideOf(args.slice(args.indexOf(container) + 1)) : [];
      if (command[0] === "sh") return ok("web");
      if (command[0] === "git") return ok("https://github.com/acme/web.git\n");
      if (command[0] !== "ndf") return docker.runner(args, opts);
      if (command.includes("--version")) return ok("ndf 12.2.10\n");
      if (command.includes("--status")) return ok(JSON.stringify({ items: command.includes("supervisor") ? [] : [waiting], metrics: { status_version: 1 } }));
      if (command.includes("ask") && command.includes("list")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
      ran.push([args[2] ?? "", ...command]);
      return ok("{}");
    };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const place = () => server.heartbeats.at(-1)?.approvals_waiting?.[0];
    await h.runUntil(() => place() !== undefined);
    const digest = place()?.digests[0] as string;
    expect(place()).toEqual({ container_id: SES, repository: "acme/web", digests: [digest], complete: true });
    expect(server.approvals).toEqual([]);
    server.wantedApprovals = [{ container_id: SES, digest }];
    await h.runUntil(() => server.approvals.length > 0);
    await h.runFor(130_000, 60_000);
    expect(server.approvals).toEqual([expect.objectContaining({ container_id: SES, repository: "acme/web", issue: 12, pr: 80, step: "approve_merge", digest })]);
    server.answers = [{ kind: "approval", answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", container_id: SES, repository: "acme/web", issue: 12, digest, word: "approved", reason: null }];
    await h.runUntil(() => ran.length > 0);
    expect(ran[0]).toEqual(["/work/web", "ndf", "--output-format=json", "run", "12", "--approve", "--detach"]);
    // もう待っていない承認への答えは打たず、渡せなかったことを知らせる
    server.answers = [{ kind: "approval", answer_id: "01890a5d-ac96-774b-bcce-0000000000a2", container_id: SES, repository: "acme/web", issue: 12, digest: "0".repeat(64), word: "approved", reason: null }];
    await h.runUntil(() => server.answerResults.length > 0);
    expect(server.answerResults).toMatchObject([{ answer_id: "01890a5d-ac96-774b-bcce-0000000000a2", state: "failed", reason: "approval_changed" }]);
    expect(ran).toHaveLength(1);
    expect(server.invalid).toBe(0);
  });

  it("応答を検証できない間は、新しい指示を実行せず、動いているものを止めない。検証できたら、報告してから続ける", async () => {
    const time = { now: () => START_MS };
    const api = await makeInstallation(createClock(() => time.now()));
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID, response_trust: { key: api.key } } });
    const { server, clock } = h;
    time.now = () => clock.now();
    server.signer = api.sign;
    const docker = fakeDocker();
    server.sessionInstructions = [instruction()];
    server.enabledTeams = [TEAM];
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));

    // 署名できない相手が、止める指示を返す
    server.signer = null;
    server.sessionInstructions = [instruction({ generation: 2, kind: "stop" })];
    const before = server.paths.length;
    // 間隔が上限の 60 秒に達した後も、何度も送り直すだけの長さ
    await h.runFor(600_000, 60_000);
    expect(server.paths.length).toBeGreaterThan(before);
    expect(server.paths.slice(before)).not.toContain("/v1/machine/session_instructions/list");
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
    expect((await readState(h.dir))?.response_unverified).toBe(true);

    server.signer = api.sign;
    server.heartbeats.length = 0;
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "stopped") && server.heartbeats.length >= 2);
    expect(docker.containers.get(NAMES.container)?.running).toBe(false);
    expect(server.heartbeats[0]?.reports).toEqual(["response_unverified"]);
    expect(server.heartbeats.at(-1)?.reports).toBeUndefined();
  });

  it("コンテナの中の会話が ndf ask で出した質問を、依頼の資料として送り、フロントの回答をコンテナの中で ndf ask answer で渡す（#629）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    const container = sessionNames(SES, MACHINE_ID).container;
    docker.containers.set(container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    const question = {
      version: 1,
      id: "0123456789abcdef0123456789abcdef",
      source: "ndf-ask:environment",
      question: "有料の検証環境を足すか",
      blocked: "e2e の場所が決まらない",
      findings: ["環境は 1 つ"],
      evidence: [{ kind: "file", ref: "src/env.ts:10", excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }],
      options: [
        { label: "足す", changes: "費用が増える" },
        { label: "足さない", changes: "待つ" },
      ],
      recommendation: { option: "足さない", reason: "待ちは 1 日" },
      repo: "/work/web",
      session: "0c1d2e3f-0000-4000-8000-000000000001",
      asked_at: "2026-12-13T14:00:00+00:00",
      state: "waiting",
      answer: null,
      retracted: null,
      delivered_at: null,
    };
    const ran: string[][] = [];
    const runner: CommandRunner = async (args, opts) => {
      const command = args[0] === "exec" ? insideOf(args.slice(args.indexOf(container) + 1)) : [];
      if (command[0] === "sh") return ok("web");
      if (command[0] === "git") return ok("https://github.com/acme/web.git\n");
      if (command[0] !== "ndf") return docker.runner(args, opts);
      if (command.includes("--status")) return ok(JSON.stringify({ items: [], metrics: { status_version: 1 } }));
      if (command.includes("ask") && command.includes("list")) return ok(JSON.stringify({ items: [question], metrics: { ask_version: 1 } }));
      ran.push([args[2] ?? "", ...command]);
      return ok("{}");
    };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const place = () => server.heartbeats.at(-1)?.approvals_waiting?.[0];
    await h.runUntil(() => place() !== undefined);
    const digest = place()?.digests[0] as string;
    server.wantedApprovals = [{ container_id: SES, digest }];
    await h.runUntil(() => server.approvals.length > 0);
    expect(server.approvals).toEqual([expect.objectContaining({ container_id: SES, repository: "acme/web", issue: null, pr: null, step: "ask", what: question.question, digest })]);
    expect(server.approvals[0]).not.toHaveProperty("asker");
    expect(server.approvals[0]?.material.ask).toMatchObject({ question_id: question.id, options: [{ label: "足す" }, { label: "足さない" }], recommendation: question.recommendation, asked_at: "2026-12-13T14:00:00.000Z" });
    server.answers = [{ kind: "ask", answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", container_id: SES, repository: "acme/web", issue: null, digest, question_id: question.id, option: "足さない", note: null, by: "acme-dev" }];
    await h.runUntil(() => ran.length > 0);
    expect(ran[0]).toEqual(["/work/web", "ndf", "--output-format=json", "ask", "answer", question.id, "--option=足さない", "--by=acme-dev"]);
    expect(server.invalid).toBe(0);
  });

  it("読めなかったチケットの題は、シークレットを渡し直すと、5 分を待たずに 1 分以内に読み直す（#2440）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, clock } = h;
    const docker = fakeDocker();
    const container = sessionNames(SES, MACHINE_ID).container;
    docker.containers.set(container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session", "dev.nd-factory.session": SES }, args: [] });
    const item = { kind: "issue", name: "#7", result: "done", step: "close", reason: null, pr: null, usd: 0, updated_at: new Date(clock.now()).toISOString() };
    const placedAt = () => docker.inputs.some(({ args }) => args.at(-1) === "secrets");
    let givenAt = 0;
    let shownAt = 0;
    const runner: CommandRunner = async (args, opts) => {
      const text = args[0] === "exec" ? args.slice(args.indexOf(container) + 1).join(" ") : "";
      if (text.includes("project.json")) return ok(`${JSON.stringify({ issues: { primary: "redmine" } })}\n`.repeat(4));
      if (text.includes("secrets.json")) return ok("");
      if (text.includes("tickets show")) {
        if (!placedAt()) return { code: 2, stdout: JSON.stringify({ metrics: { error: "auth" } }), stderr: "" };
        shownAt ||= clock.now();
        return ok(JSON.stringify({ metrics: { subject: "見積の丸めを直す", is_closed: false } }));
      }
      if (text.includes("run --status")) return ok(JSON.stringify({ items: [item], metrics: { status_version: 1 } }));
      if (text.includes("--status")) return ok(JSON.stringify({ items: [], metrics: { status_version: 1 } }));
      const result = await docker.runner(args, opts);
      if (args.at(-1) === "secrets") givenAt = clock.now();
      return result;
    };
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
    h.start({ collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")) });
    const run = () => server.heartbeats.flatMap((beat) => beat.queues ?? []).at(-1)?.queue.runs[0];
    await h.runUntil(() => run() !== undefined);
    expect(run()).toMatchObject({ title: null, title_missing: "auth" });
    server.sessionSecrets = [{ name: "REDMINE_API_KEY", kind: "env", value: "acme-secret-value-1" }];
    server.secretsWanted = [{ session_id: SES, generation: 1, revision: 1 }];
    await h.runUntil(() => run()?.title === "見積の丸めを直す");
    expect(givenAt).toBeGreaterThan(0);
    expect(shownAt - givenAt).toBeLessThanOrEqual(60_000);
    expect(run()).not.toHaveProperty("title_missing");
    expect(server.invalid).toBe(0);
  });

  it("席を失ったか、オフにしたチームの指示は、始めずに断る", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    server.sessionInstructions = [instruction()];
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.sessionReports.length > 0);
    expect(server.sessionReports).toMatchObject([{ kind: "failed", problem: { code: "team_not_enabled" } }]);
    expect(docker.containers.has(NAMES.container)).toBe(false);
  });

  it("予備タンクを確かめる前は、ハートビートで storage_reserving を送り、フロントからの再開の指示もコンテナを起こさずに断る", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    server.enabledTeams = [TEAM];
    server.sessionInstructions = [instruction()];
    // 予備タンクを作れない間の見張り
    h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")), reserveKeeper: { tick: async () => undefined, allowed: () => false, hostState: (state) => (state === "ready" ? "storage_reserving" : state), reserveMissing: () => false, reserveUnplaceable: () => false, dockerStopped: () => false } });
    await h.runUntil(() => server.sessionReports.length > 0);
    expect(server.sessionReports).toMatchObject([{ kind: "failed", problem: { code: "storage_reserving" } }]);
    expect(server.heartbeats.at(-1)?.containers?.state).toBe("storage_reserving");
    expect(docker.calls.filter((c) => c[0] === "run" || c[0] === "start" || c[0] === "build")).toEqual([]);
  });

  it("満杯で Docker が止まったら、予備タンクを作り直してから、止まる前に動いていたセッションの再開を頼み、受けた指示でコンテナを起こす（#1762）", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const server = h.server;
    const docker = fakeDocker();
    expect(await process(manager(docker), instruction())).toMatchObject([{ kind: "running" }]);
    const session = docker.containers.get(NAMES.container) as Made;
    const pc = { free: 100e9, reserve: true, alive: true };
    const runner: CommandRunner = async (args, opts) => (pc.alive ? await docker.runner(args, opts) : bad(1, "Cannot connect to the Docker daemon"));
    const events: string[] = [];
    let seen = false;
    h.start({
      collector: createCollectorContext(runner, {}, join(h.dir, "nd-runtime.mjs")),
      reserveKeeper: (deps) =>
        createReserveKeeper({
          ...deps,
          reserve: {
            sizeBytes: 5e9,
            verified: async () => pc.reserve,
            create: async () => {
              events.push("reserve_created");
              pc.reserve = true;
              return "created";
            },
            release: async () => {
              events.push("reserve_released");
              pc.reserve = false;
            },
          },
          measure: async () => ({ target: { kind: "docker_desktop_mac", paths: ["/data"], vdisk: null, estimated: false, windowsDriveUnreadable: false }, freeBytes: pc.free, totalBytes: 460e9, atMs: 0 }),
          dockerAlive: async () => pc.alive,
          desktopRunning: async () => true,
          restartDocker: async () => {
            pc.alive = true;
            pc.free = 100e9;
            return true;
          },
          runningSessions: async () => {
            const sessions = await deps.runningSessions();
            seen ||= sessions?.includes(SES) === true;
            return sessions;
          },
          resume: async (ids) => {
            events.push("resume");
            await deps.resume(ids);
          },
        }),
    });
    // 見張りが、動いているセッションを見てから満杯になる
    await h.runUntil(() => seen);
    Object.assign(pc, { alive: false, free: 1e9 });
    session.running = false;
    const asked = () => server.heartbeats.filter((b) => b.resume_sessions !== undefined);
    // 済んだと返るまで、ハートビートのたびに頼み直す
    await h.runUntil(() => asked().length >= 2);
    expect(events).toEqual(["reserve_released", "reserve_created", "resume"]);
    for (const beat of asked()) expect(beat).toMatchObject({ resume_sessions: [SES], containers: { state: "ready", sessions: [{ session_id: SES, state: "stopped" }] } });
    expect(session.running).toBe(false);

    server.settlesResumes = true;
    server.enabledTeams = [TEAM];
    server.sessionInstructions = [instruction({ generation: 2 })];
    await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
    // 済んだと返った後のハートビートには載せない
    const beats = server.heartbeats.length;
    await h.runUntil(() => server.heartbeats.length > beats);
    expect(server.heartbeats.at(-1)).not.toHaveProperty("resume_sessions");
  });
});

describe("PC を休ませている間の常駐（#1721）", () => {
  it("起動し直しても収集コンテナを起こさず、戻したら起こす", async () => {
    h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
    const { server, dir } = h;
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: false, labels: {}, args: [] });
    const runner: CommandRunner = async (args, opts) => (args[0] === "container" && args.some((a) => a.includes("RestartPolicy")) ? ok(`${docker.containers.get("nd-relay-collector")?.running} no\n`) : await docker.runner(args, opts));
    const stopFile = join(dir, "stop.json");
    await writeFile(stopFile, JSON.stringify({ kind: "rest", generation: 2, stopped_at: "2026-12-21T03:30:00.000Z", from: "pc", sessions: [], phase: "stopped", left: [] }));
    h.start({ collector: createCollectorContext(runner, {}, join(dir, "nd-runtime.mjs")) });
    await h.runUntil(() => server.heartbeats.length >= 2);
    expect(docker.containers.get("nd-relay-collector")?.running).toBe(false);
    await rm(stopFile);
    await h.runUntil(() => docker.containers.get("nd-relay-collector")?.running === true);
  });
});
