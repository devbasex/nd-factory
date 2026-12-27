import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { CHANNEL_PROTOCOL, SESSION_JOBS, type SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../src/runtime-container.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createSessionJobs, delegateJobs } from "../src/session-jobs.ts";
import { sha256Hex } from "../src/tail.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets, speaking } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// セッションの仕事をコンテナの部分へ任せ、動かなければ本体で行う（#1766）。偽の Docker の中で本物のコンテナの部分を動かす

const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const CONTAINER = sessionNames(SESSION, MACHINE_ID).container;
const PART = "// コンテナの部分\n";
const NOW = Date.parse("2026-12-27T00:00:00Z");
const WAITING = { name: "#12", result: "waiting", step: "approve_merge", reason: null, pr: 80, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", approval: { what: "本番へのマージ", token: "x" } };
const CHOICE = "❯ 1. Yes, I trust this folder\n  2. No, exit\n";
const CONVERSATION = { session_id: SESSION, conversation_id: "w-org", process: { pid: 42, started: "1000" } };
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

/** セッションのコンテナの中のコマンド */
const inside = (args: readonly string[]) => {
  if (args.includes("git")) return ok("https://github.com/acme/web.git\n");
  if (args.includes("--version")) return ok("ndf 12.2.10\n");
  if (args.includes("--status")) return ok(JSON.stringify({ items: args.includes("supervisor") ? [] : [WAITING], metrics: { status_version: 1 } }));
  if (args.includes("ask")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
  if (args.includes("capture-pane")) return ok(CHOICE);
  if (args.at(-1) === `/nd-relay/${SESSION}`) return ok('triages/01890a5d-ac96-774b-bcce-0000000000b1.request\t{"a":1}\nmark\t1 1\n');
  return ok("web");
};

let root: string;
let part: FakePartDocker;
let container: RuntimeContainer;
let logs: string[];
/** 本体が直に打ったコマンド（前の実装） */
let direct: string[][];
/** セッションのコンテナの中で、決めた操作から打ったコマンド */
let operated: string[][];
/** 決めた操作から打つコマンドの前に行うこと */
let beforeExec: () => void;
let jobs: SessionJobs;
let local: SessionJobs;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-jobs-"));
  await mkdir(join(root, "nd-relay"));
  part = fakePartDocker(join(root, "nd-relay"));
  part.containers.set(CONTAINER, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
  [logs, direct, operated, beforeExec] = [[], [], [], () => undefined];
  const docker: CommandRunner = async (args) => {
    if (args[0] !== "exec" || !args.includes(`id-${CONTAINER}`)) return await part.run(args);
    operated.push([...args]);
    beforeExec();
    return inside(args);
  };
  container = await createRuntimeContainer({
    dir: root,
    machineId: MACHINE_ID,
    version: "2026.1227.900",
    image: "node:24.0.0-alpine",
    docker,
    exec: part.exec,
    maskOf: async () => null,
    ...noOperationTargets,
    startable: async () => true,
    removeCollector: async () => undefined,
    restoreCollector: async () => void logs.push("collector_restored"),
    now: () => NOW,
    log: (kind) => void logs.push(kind),
  });
  local = createSessionJobs({
    runnerOf: (_id, command) => async (args) => {
      direct.push([command, ...args]);
      return inside([command, ...args]);
    },
    operate: async (operation) => await container.operate(operation),
  });
  jobs = delegateJobs(container, local);
});
afterEach(async () => {
  container.close();
  await rm(root, { recursive: true, force: true });
});

const open = async (): Promise<void> => {
  await container.update({ version: "2026.1227.901", sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL }, true, async () => Buffer.from(PART));
  await container.keep();
  expect(container.open()).toBe(true);
};
const readAll = async (from: SessionJobs) => ({
  approvals: await from.read_approvals({ session_ids: [SESSION], now: NOW }),
  relay: await from.read_relay({ session_id: SESSION }),
  choice: await from.settle_terminal({ session_id: SESSION, role: "organizer" }),
  waits: await from.terminal_awaits_choice({ session_id: SESSION, role: "butler" }),
  command: await from.command_terminal({ session_id: SESSION }),
  browser: await from.browser_approval({ session_id: SESSION, now: NOW }),
});

describe("コンテナの部分へ任せる", () => {
  it("承認・依頼・端末の表示を、本体の中の実装と同じに読む。セッションの利用者で打ち、動いているセッションを止めない", async () => {
    const expected = await readAll(local);
    expect(expected).toMatchObject({ approvals: [{ container_id: SESSION, repository: "acme/web", approvals: [{ issue: 12, pr: 80, source: "run" }] }], relay: { mark: "1 1" }, choice: "trust", waits: true, command: "wait", browser: null });
    direct.length = 0;
    await open();
    expect(await readAll(jobs)).toEqual(expected);
    expect(direct).toEqual([]);
    for (const args of operated) expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 3)).toEqual(["--user", "node", `id-${CONTAINER}`]);
    for (const args of part.calls.filter(([command]) => ["stop", "kill", "rm", "restart"].includes(command!))) expect(args).not.toContain(CONTAINER);
  });

  it("答えを、待っている承認と照らしてから、コンテナの中の NDF へ 1 回だけ渡す", async () => {
    await open();
    const [place] = await jobs.read_approvals({ session_ids: [SESSION], now: NOW });
    const answer = { kind: "approval", container_id: SESSION, repository: "acme/web", issue: 12, answer_id: "01890a5d-ac96-774b-bcce-0000000000c1", digest: place!.approvals[0]!.digest, word: "approved", reason: null } as const;
    const found = await jobs.find_answer({ answer, check: true });
    expect(found).toMatchObject({ state: "found", path: "/work/web", held: { issue: 12 } });
    expect(await jobs.find_answer({ answer: { ...answer, digest: "0".repeat(64) }, check: true })).toEqual({ state: "gone" });
    if (found.state !== "found") throw new Error("待っていない");
    operated.length = 0;
    expect(await jobs.give_answer({ answer, path: found.path, held: found.held })).toEqual({ state: "ok", text: null });
    expect(operated.map((args) => args.slice(-5))).toEqual([["--output-format=json", "run", "12", "--approve", "--detach"]]);
    expect(direct).toEqual([]);
  });
});

describe("前の実装へ戻る", () => {
  it("通り道が開く前と、仕事を知らない前の版のコンテナの部分では、本体の中の実装で行う", async () => {
    const expected = await readAll(local);
    expect(await readAll(jobs)).toEqual(expected);
    const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    part.agent = speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL - 1 } }], sha256Hex, empty);
    await open();
    expect(await readAll(jobs)).toEqual(expected);
    // 前の版の通り道は閉じず、会話の収集を続ける
    expect(container.open()).toBe(true);
    expect(operated).toEqual([]);
  });

  it("名乗った仕事だけをコンテナの部分に任せ、名乗らない仕事は本体の中の実装で行う", async () => {
    const collected = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    const answering = (jobsOf: readonly string[]) => async ({ stdin, stdout, scriptPath }: { stdin: Readable; stdout: Writable; scriptPath: string }): Promise<void> => {
      const params = { sha256: sha256Hex(await readFile(scriptPath, "utf8")), protocol: CHANNEL_PROTOCOL, jobs: jobsOf };
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params })}\n`);
      for await (const line of createInterface({ input: stdin })) {
        const { id, method } = JSON.parse(line) as { id: number; method?: string };
        if (method !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: method === "collect" ? collected : false })}\n`);
      }
    };
    part.agent = answering(["terminal_awaits_choice", "a_job_of_later"]);
    await open();
    // 本体の中の実装なら真を返す
    expect(await jobs.terminal_awaits_choice({ session_id: SESSION, role: "organizer" })).toBe(false);
    expect(direct).toEqual([]);
    expect(await jobs.settle_terminal({ session_id: SESSION, role: "organizer" })).toBe("trust");
    expect(direct).toHaveLength(1);
    expect(container.open()).toBe(true);
  });

  it("読んでいる途中で切れたら本体で読み直す。命令を打つ途中で切れたら、二重に打たず、分からないと返す", async () => {
    await open();
    beforeExec = () => part.cut();
    expect(await jobs.settle_terminal({ session_id: SESSION, role: "organizer" })).toBe("trust");
    expect(direct).toHaveLength(1);
    await vi.waitFor(() => expect(container.open()).toBe(false));

    await container.keep();
    [direct.length, operated.length] = [0, 0];
    expect(await jobs.type_command({ ...CONVERSATION, line: "/compact" })).toBe("half");
    expect(operated).toHaveLength(1);
    expect(direct).toEqual([]);
  });

  it("仕事に違う形で答え続けるコンテナの部分は、3 回で止めて収集コンテナへ戻し、仕事は本体で行う", async () => {
    // 最初の仕事（空の収集）には答え、セッションの仕事には同じ形で答える
    const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    part.agent = speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL, jobs: Object.keys(SESSION_JOBS) } }], sha256Hex, empty);
    await open();
    for (let i = 0; i < 3; i += 1) {
      await container.keep();
      expect(await jobs.terminal_awaits_choice({ session_id: SESSION, role: "organizer" })).toBe(true);
      await vi.waitFor(() => expect(container.open()).toBe(false));
    }
    await container.keep();
    expect(container.open()).toBe(false);
    expect(logs.filter((kind) => kind === "runtime_container_job_failed")).toHaveLength(3);
    expect(logs).toEqual(expect.arrayContaining(["runtime_container_stopped", "collector_restored"]));
    expect(part.containers.has(CONTAINER)).toBe(true);
    expect(await jobs.settle_terminal({ session_id: SESSION, role: "organizer" })).toBe("trust");
  });
});
