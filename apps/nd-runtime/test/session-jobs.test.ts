import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_PROTOCOL, RPC_ERROR, SESSION_JOBS, type SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { queueFacts } from "@nd-factory/contracts/runtime-channel/queues";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { createRelayedSessions, SWITCH_WAIT_MS } from "../src/relay-switch.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../src/runtime-container.ts";
import { sessionNames } from "../src/session-containers.ts";
import { delegateJobs } from "../src/session-jobs.ts";
import { newIssueFacts } from "../src/session-queues.ts";
import { sessionRunner } from "../src/session-shell.ts";
import type { SessionNotice } from "../src/sessions.ts";
import { sha256Hex } from "../src/tail.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets, replying, speaking } from "./fixtures/runtime-container.ts";
import { localJobs } from "./fixtures/session-jobs.ts";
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
let written: Record<string, unknown>[];
/** 本体が直に打ったコマンド（前の実装） */
let direct: string[][];
/** セッションのコンテナの中で、決めた操作から打ったコマンド */
let operated: string[][];
/** 決めた操作から打つコマンドの前に行うこと */
let beforeExec: () => void;
/** セッションのコンテナの中で、コマンドが行うこと */
let execInside: CommandRunner;
let jobs: SessionJobs;
let local: SessionJobs;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-jobs-"));
  await mkdir(join(root, "nd-relay"));
  part = fakePartDocker(join(root, "nd-relay"));
  part.containers.set(CONTAINER, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
  [logs, written, direct, operated, beforeExec] = [[], [], [], [], () => undefined];
  execInside = async (args) => inside(args);
  const docker: CommandRunner = async (args, opts) => {
    if (args[0] !== "exec" || !args.includes(`id-${CONTAINER}`)) return await part.run(args);
    operated.push([...args]);
    beforeExec();
    return await execInside(args, opts);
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
    inUse: () => false,
    removeCollector: async () => undefined,
    restoreCollector: async () => void logs.push("collector_restored"),
    now: () => NOW,
    log: (kind, fields) => {
      logs.push(kind);
      written.push({ kind, ...fields });
    },
  });
  local = localJobs((_id, command) => async (args) => {
    direct.push([command, ...args]);
    return inside([command, ...args]);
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

describe("返しでない依頼の結果を書き戻す", () => {
  const DIRS = SESSION_JOBS.write_relay_result.params.shape.dir.options;
  const REQUEST_ID = "01890a5d-ac96-474b-8cce-0000000000b1";
  // 引数 1 つの上限（65,536 文字）に収まらない結果
  const outcome = { result: "read", text: "改行\n'%s'$HOME".repeat(8_000) };
  const place = (dir: string): string => join(root, "nd-relay", SESSION, dir);
  const writeAll = async (to: SessionJobs): Promise<boolean[]> => await Promise.all(DIRS.map(async (dir) => await to.write_relay_result({ session_id: SESSION, dir, request_id: REQUEST_ID, outcome })));
  const placed = async () => await Promise.all(DIRS.map(async (dir) => [await readdir(place(dir)), JSON.parse(await readFile(join(place(dir), `${REQUEST_ID}.result`), "utf8"))]));

  beforeEach(async () => {
    for (const dir of DIRS) await mkdir(place(dir), { recursive: true });
    // セッションのコンテナの中の本物の sh。共有の場所を一時のディレクトリに読み替え、`docker exec` と同じく `--interactive` が無ければ標準入力を渡さない
    const sh = createCommandRunner("sh");
    execInside = async (args, opts) => await sh(args.slice(args.indexOf("sh") + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, join(root, "nd-relay"))), args.includes("--interactive") ? opts : { ...opts, input: "" });
    jobs = delegateJobs(
      container,
      localJobs((_id, command) =>
        sessionRunner(
          async (args, opts) => {
            direct.push([...args]);
            return await execInside(args, opts);
          },
          [CONTAINER],
          command,
          async () => null,
        ),
      ),
    );
  });

  it("コンテナの部分が、どの置き場へも、長い結果を欠かさずにセッションの利用者で書く", async () => {
    await open();
    expect(await writeAll(jobs)).toEqual(DIRS.map(() => true));
    expect(await placed()).toEqual(DIRS.map(() => [[`${REQUEST_ID}.result`], outcome]));
    expect(direct).toEqual([]);
    expect(operated).toHaveLength(DIRS.length);
    for (const args of operated) expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 3)).toEqual(["--user", "node", `id-${CONTAINER}`]);
  });

  it("コンテナの部分が動かないか、この仕事を名乗らなければ、本体が同じ中身を書く", async () => {
    expect(await writeAll(jobs)).toEqual(DIRS.map(() => true));
    expect(await placed()).toEqual(DIRS.map(() => [[`${REQUEST_ID}.result`], outcome]));

    for (const dir of DIRS) await rm(join(place(dir), `${REQUEST_ID}.result`));
    part.agent = replying(["write_triage_outcome"], (method) => (method === "collect" ? undefined : { result: false }));
    await open();
    expect(await writeAll(jobs)).toEqual(DIRS.map(() => true));
    expect(await placed()).toEqual(DIRS.map(() => [[`${REQUEST_ID}.result`], outcome]));
    expect(direct).toHaveLength(DIRS.length * 2);
    expect(operated).toEqual([]);
  });

  it("動いているセッションを止めずに、本体からコンテナの部分へ移り、切れたら本体へ戻る", async () => {
    await writeAll(jobs);
    await open();
    await writeAll(jobs);
    expect([direct.length, operated.length]).toEqual([DIRS.length, DIRS.length]);
    beforeExec = () => part.cut();
    expect(await jobs.write_relay_result({ session_id: SESSION, dir: "storage", request_id: REQUEST_ID, outcome: { result: "accepted" } })).toBe(true);
    expect(JSON.parse(await readFile(join(place("storage"), `${REQUEST_ID}.result`), "utf8"))).toEqual({ result: "accepted" });
    expect(direct).toHaveLength(DIRS.length + 1);
    for (const args of part.calls.filter(([command]) => ["stop", "kill", "rm", "restart"].includes(command!))) expect(args).not.toContain(CONTAINER);
  });

  it("承認の受付の結果は、どちらの側からも、共有の場所の 1 つのファイルを置き換える（#3614）", async () => {
    const intake = (status: "pending" | "accepted") => [{ digest: "a".repeat(64), status, reason: null, next: null }];
    const file = async (): Promise<unknown> => JSON.parse(await readFile(join(root, "nd-relay", SESSION, "approvals-status.json"), "utf8"));
    expect(await jobs.write_approvals_status({ session_id: SESSION, approvals: intake("pending") })).toBe(true);
    expect(await file()).toEqual(intake("pending"));
    await open();
    expect(await jobs.write_approvals_status({ session_id: SESSION, approvals: intake("accepted") })).toBe(true);
    expect(await file()).toEqual(intake("accepted"));
    expect([direct.length, operated.length]).toEqual([1, 1]);
  });

  it("決まった置き場のほかへの頼みは、形で断る", () => {
    for (const dir of ["triages", "../other"]) expect(SESSION_JOBS.write_relay_result.params.safeParse({ session_id: SESSION, dir, request_id: REQUEST_ID, outcome }).success).toBe(false);
  });
});

describe("会話の切り替えの続きを見分ける", () => {
  const notice = (sessionId: string, continues: string[]): SessionNotice => ({ containerId: "c1", sessionId, name: "app", role: "organizer", startedAt: "2026-12-27T00:00:00Z", transcriptPath: `/nd-relay/c1/projects/${sessionId}.jsonl`, continues });
  const idle = (session_id: string) => ({ container_id: "c1", session_id, phase: "idle" as const, message: null, handed: null });
  const at = (session_id: string) => ({ container_id: "c1", session_id });
  /** 本体が見分けた回数 */
  let own: number;
  let clock: number;
  let relayed: ReturnType<typeof createRelayedSessions>;

  beforeEach(() => {
    [own, clock] = [0, NOW];
    const counted: SessionJobs = {
      ...local,
      follow_switches: async (params) => {
        own += 1;
        return await local.follow_switches(params);
      },
    };
    relayed = createRelayedSessions(delegateJobs(container, counted), () => clock);
  });
  const cut = async (): Promise<void> => {
    part.cut();
    await vi.waitFor(() => expect(container.open()).toBe(false));
  };

  it("コンテナの部分が見分け、続きの会話を返す", async () => {
    await open();
    await relayed.update([notice("a", [])], [idle("a")]);
    await relayed.update([notice("b", ["a"])], [idle("b")]);
    expect(relayed.view().currentOf(at("a"))).toBe("b");
    expect(own).toBe(0);
  });

  it("コンテナの部分が動かないか、この仕事を名乗らなければ、本体が同じに見分ける", async () => {
    await relayed.update([notice("a", [])], [idle("a")]);
    part.agent = replying(["read_approvals"], () => undefined);
    await open();
    await relayed.update([notice("b", ["a"])], [idle("b")]);
    expect(relayed.view().currentOf(at("a"))).toBe("b");
    expect(own).toBe(2);
  });

  it.each([
    ["本体からコンテナの部分へ", async () => undefined, open, 1],
    ["コンテナの部分から本体へ", open, cut, 2],
  ])("切り替えの途中で、行う側が%s替わっても、続きを待ち、始まった会話へ渡す", async (_, before, change, ownCount) => {
    await before();
    await relayed.update([notice("b", ["a"])], [idle("b")]);
    await change();
    await relayed.update([], []);
    clock += SWITCH_WAIT_MS - 1;
    expect(relayed.view().awaited(at("b"))).toBe(true);
    // 起動し直した会話は、前の会話とのつながりを名乗らない。つながりは、替わる前の側が見分けた並びにだけある
    await relayed.update([notice("b", [])], [idle("b")]);
    expect(relayed.view().currentOf(at("a"))).toBe("b");
    expect(own).toBe(ownCount);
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
    part.agent = replying(["terminal_awaits_choice", "a_job_of_later"], (method) => (method === "collect" ? undefined : { result: false }));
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

});

describe("仕事が失敗しても、通り道を閉じない", () => {
  const ALL = Object.keys(SESSION_JOBS);
  /** 頼まれた仕事の名前 */
  let asked: string[];
  /** 仕事には `answer` を返し、生きているかの確かめには `alive` のときだけ断って答える */
  const agentOf = (answer: Parameters<typeof replying>[1], alive = true) => {
    asked = [];
    return replying(ALL, (method) => {
      asked.push(method);
      if (method === "collect") return undefined;
      return method === "ping" ? (alive ? { error: { code: RPC_ERROR.methodNotFound, message: "知らない頼みです" } } : undefined) : answer(method);
    });
  };
  const failed = () => written.filter(({ kind }) => kind === "runtime_container_job_failed").map(({ kind: _, ...fields }) => fields);
  afterEach(() => void vi.useRealTimers());

  it.each([
    ["断られ", { error: { code: RPC_ERROR.internal, message: "行えませんでした" } }, { reason: "refused" }],
    ["違う形で答えられ", { result: "秘密の値" }, { reason: "wrong_shape", fields: ["(root)"] }],
  ])("何度%sても、その回だけ本体で行い、収集とほかの仕事を続ける", async (_, answer, logged) => {
    part.agent = agentOf((method) => (method === "terminal_awaits_choice" ? answer : { result: "trust" }));
    await open();
    for (let i = 0; i < 5; i += 1) {
      expect(await jobs.terminal_awaits_choice({ session_id: SESSION, role: "organizer" })).toBe(true);
      await container.keep();
    }
    expect(direct).toHaveLength(5);
    expect(asked.filter((method) => method === "terminal_awaits_choice")).toHaveLength(5);
    expect(failed()).toEqual(Array.from({ length: 5 }, () => ({ job: "terminal_awaits_choice", ...logged })));
    expect(container.open()).toBe(true);
    expect(await container.collect({ op: "collect", cursors: [], max_bytes: 1 })).toMatchObject({ op: "collect" });
    // ほかの仕事は、コンテナの部分が答える
    expect(await jobs.settle_terminal({ session_id: SESSION, role: "organizer" })).toBe("trust");
    expect(direct).toHaveLength(5);
    expect(logs).not.toContain("runtime_container_failed");
  });

  it("くり返すと二重に効く仕事は、断られても本体でやり直さず、分からないと返す", async () => {
    part.agent = agentOf(() => ({ error: { code: RPC_ERROR.internal, message: "行えませんでした" } }));
    await open();
    expect(await jobs.type_command({ ...CONVERSATION, line: "/compact" })).toBe("half");
    expect(direct).toEqual([]);
    expect(container.open()).toBe(true);
  });

  it("形が違うときは、合わなかった項目の名前だけを残し、Map のキーと値を残さない", async () => {
    part.agent = agentOf(() => ({ result: { queue: null, facts: { ...z.encode(queueFacts, newIssueFacts()), origins: [["/work/himitsu", 5]], later: "himitsu" }, problems: [] } }));
    await open();
    await container.work("read_queue", { session_id: SESSION, now: NOW, facts: newIssueFacts(), viewed: null }).catch(() => undefined);
    const [line] = failed();
    expect(line).toMatchObject({ job: "read_queue", reason: "wrong_shape" });
    expect(line!["fields"]).toEqual(expect.arrayContaining(["facts.origins.*", "facts.later"]));
    expect(JSON.stringify(line)).not.toContain("himitsu");
  });

  it("会話の収集の答えの形が違うときも、合わなかった項目の名前を残し、通り道を閉じない", async () => {
    await open();
    let collects = 0;
    part.agent = replying(ALL, (method) => {
      if (method !== "collect") return { result: null };
      collects += 1;
      // 1 回目は、通り道を開くときの最初の仕事
      return collects === 1 ? undefined : { result: { op: "collect", containers: "himitsu" } };
    });
    part.cut();
    await vi.waitFor(() => expect(container.open()).toBe(false));
    await container.keep();
    await expect(container.collect({ op: "collect", cursors: [], max_bytes: 1 })).rejects.toThrow();
    const [line] = failed();
    expect(line).toMatchObject({ job: "collect", reason: "wrong_shape" });
    expect(line!["fields"]).toEqual(expect.arrayContaining(["containers"]));
    expect(JSON.stringify(line)).not.toContain("himitsu");
    expect(container.open()).toBe(true);
  });

  it.each([
    ["生きていれば、通り道を閉じない", true],
    ["応えなければ、通り道を閉じて開き直す", false],
  ])("時間切れのときは本体で行う。相手が%s", async (_, alive) => {
    part.agent = agentOf(() => undefined, alive);
    await open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const choice = jobs.settle_terminal({ session_id: SESSION, role: "organizer" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await choice).toBe("trust");
    expect(direct).toHaveLength(1);
    expect(failed()).toEqual([{ job: "settle_terminal", reason: "timed_out" }]);
    // 後から頼んだ収集が返れば、確かめの頼みは相手に届き、答えがあれば返っている
    await container.collect({ op: "collect", cursors: [], max_bytes: 1 });
    expect(asked).toContain("ping");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(container.open()).toBe(alive);
    vi.useRealTimers();
    await container.keep();
    expect(container.open()).toBe(true);
    expect(logs.filter((kind) => kind === "runtime_container_opened")).toHaveLength(alive ? 1 : 2);
  });

  it("途中で切れた仕事は、切れたと記録する", async () => {
    await open();
    beforeExec = () => part.cut();
    await jobs.settle_terminal({ session_id: SESSION, role: "organizer" });
    expect(failed()).toEqual([{ job: "settle_terminal", reason: "closed" }]);
  });
});
