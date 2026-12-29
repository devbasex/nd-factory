import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueAddWanted } from "@nd-factory/contracts/machine-endpoint";
import { CHANNEL_PROTOCOL, SESSION_JOBS, type SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createOwnIssuesReader } from "../src/own-issues.ts";
import { createQueueAdder } from "../src/queue-adds.ts";
import { createQueueOrderRunner } from "../src/queue-orders.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../src/runtime-container.ts";
import { sessionNames } from "../src/session-containers.ts";
import { delegateJobs } from "../src/session-jobs.ts";
import { newIssueFacts } from "../src/session-queues.ts";
import { maskOf } from "../src/session-secrets.ts";
import { sha256Hex } from "../src/tail.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets, speaking } from "./fixtures/runtime-container.ts";
import { localJobs } from "./fixtures/session-jobs.ts";
import { MACHINE_ID } from "./support.ts";

// キューの読み取り・並び順・計画への追加・同時実行の割り振りをコンテナの部分へ任せ、動かなければ本体で行う（#2917）。偽の Docker の中で本物のコンテナの部分を動かす

const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const CONTAINER = sessionNames(SESSION, MACHINE_ID).container;
const PART = "// コンテナの部分\n";
const NOW = Date.parse("2026-12-27T00:00:00Z");
/** セッションに渡したシークレットの値。引用符があるので、JSON の中では形が変わる */
const SECRET = 'hunter2-"quoted"-value';
const WEB = "/work/web";
const ID = "01890a5d-ac96-774b-bcce-0000000000d1";
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const json = (value: unknown) => ok(`${JSON.stringify(value)}\n`);

/** 計画の順番待ちの番号 */
let queued: number[];
/** 自分が担当の Issue の、GitHub が返す 1 ページ目の数。100 なら続きがある */
let mine: number;

/** セッションのコンテナの中のコマンド。答えだけを決め、打たれたことは呼ぶ側が残す */
function inside(args: readonly string[]) {
  const text = args.join(" ");
  if (args.includes("--version")) return ok("ndf 12.20.0\n");
  if (args.includes("supervisor") && args.includes("--status")) {
    const items = queued.map((number, index) => ({ kind: "issue", name: `#${number}`, repo: WEB, result: "queued", reason: `鍵は ${SECRET}`, title: `作業 ${number}`, position: index + 1 }));
    return json({ status: "ok", items, metrics: { status_version: 1, state: "running", concurrency: 2, running: 0, repos: queued.length === 0 ? [] : [{ repo: WEB, queue: queued }], acceptance_tests: [] } });
  }
  if (text.includes("run --status")) return json({ items: [{ name: "#7", result: "stopped", reason: `止まった ${SECRET}`, updated_at: "2026-12-26T10:00:00+00:00", pr: null, usd: 0 }], metrics: { status_version: 1 } });
  if (args.includes("ask")) return json({ items: [], metrics: { ask_version: 1 } });
  if (text.includes("runs-interrupted")) return ok(`${JSON.stringify({ main: WEB })}\n${JSON.stringify({ name: "#9", updated_at: "2026-12-26T09:00:00+00:00", problem: `戻せない ${SECRET}` })}\n`);
  if (text.includes('printf \'%s\\t%s\\t\'')) return ok(`${WEB}\thttps://github.com/acme/web.git\tjoined\t\n`);
  if (text.includes("remote get-url")) return ok("https://github.com/acme/web.git\n");
  if (text.includes("project.json")) return ok("\n\n");
  if (text.includes("config get user")) return ok("mika\n");
  if (text.includes("viewer{")) {
    const next = text.includes('after:"next"');
    const nodes = Array.from({ length: next ? 1 : mine }, (_, i) => ({ number: next ? 900 : 100 + i, title: `自分の作業 ${SECRET}`, updatedAt: "2026-12-26T00:00:00Z" }));
    return json({ data: { viewer: { databaseId: 1001, login: "mika" }, r0: { issues: { totalCount: mine === 100 ? 101 : mine, pageInfo: { hasNextPage: mine === 100 && !next, endCursor: "next" }, nodes } } } });
  }
  if (text.includes("issueOrPullRequest")) return json({ data: { repository: { i7: { title: `見出し ${SECRET}`, issueState: "OPEN" } } } });
  if (text.includes("printf %s")) return ok("web");
  return json({ status: "ok", items: [], metrics: {} });
}

let root: string;
let part: FakePartDocker;
let container: RuntimeContainer;
/** 本体が直に打ったコマンドと、決めた操作から打ったコマンド */
let direct: string[][];
let operated: string[][];
/** 決めた操作から打つコマンドの前に行うこと */
let beforeExec: (args: readonly string[]) => void;
/** 本体がコンテナの部分へ送った行 */
let sentToPart: string;
let jobs: SessionJobs;
let local: SessionJobs;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-queue-jobs-"));
  await mkdir(join(root, "nd-relay"));
  part = fakePartDocker(join(root, "nd-relay"));
  part.containers.set(CONTAINER, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
  [direct, operated, beforeExec, sentToPart, queued, mine] = [[], [], () => undefined, "", [11, 12], 3];
  const docker: CommandRunner = async (args) => {
    if (args[0] !== "exec" || !args.includes(`id-${CONTAINER}`)) return await part.run(args);
    operated.push([...args]);
    beforeExec(args);
    return inside(args);
  };
  container = await createRuntimeContainer({
    dir: root,
    machineId: MACHINE_ID,
    version: "2026.1227.900",
    image: "node:24.0.0-alpine",
    docker,
    exec: async (args) => {
      const opened = await part.exec(args);
      const write = opened.stream.write.bind(opened.stream) as (...given: unknown[]) => boolean;
      opened.stream.write = ((...given: unknown[]) => {
        sentToPart += String(given[0]);
        return write(...given);
      }) as typeof opened.stream.write;
      return opened;
    },
    maskOf: async () => maskOf([SECRET]),
    ...noOperationTargets,
    startable: async () => true,
    inUse: () => false,
    removeCollector: async () => undefined,
    restoreCollector: async () => undefined,
    now: () => NOW,
    log: () => undefined,
  });
  local = localJobs(
    (_id, command) => async (args) => {
      direct.push([command, ...args]);
      return inside([command, ...args]);
    },
    maskOf([SECRET]),
  );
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
const wantedOwn = { session_id: SESSION, read_id: ID, github_user_ids: ["1001"], repositories: ["acme/web"] };
const readQueue = async (from: SessionJobs) => await from.read_queue({ session_id: SESSION, now: NOW, facts: newIssueFacts(), viewed: null });
const allot = async (from: SessionJobs) =>
  await from.allot_slots({ settings: { container: 3, machine: 4 }, memory_bytes: null, storage_stage: "normal", loads: [{ id: SESSION, running: 1, waiting: 2, limit: 1, planned: true }], previous: new Map(), last: null });
const readAll = async (from: SessionJobs) => ({
  queue: await readQueue(from),
  slots: await allot(from),
  limit: await from.limit_queue({ session_id: SESSION, limit: 3, command: "supervisor" }),
  own: await from.read_own_issues({ wanted: wantedOwn, now: NOW, plan: null }),
  lists: await from.build_acceptance_lists({ session_id: SESSION, rows: [], read_at: "2026-12-27T00:00:00.000Z", previous: [], origins: new Map([[WEB, "acme/web"]]) }),
});

describe("コンテナの部分へ任せる", () => {
  it("キュー・割り振り・自分の Issue・受け入れテストを、本体の中の実装と同じに読む", async () => {
    const expected = await readAll(local);
    expect(expected).toMatchObject({
      queue: { queue: { items: [{ name: "#11" }, { name: "#12" }], runs: [{ issue: 7 }, { issue: 9 }], order: true } },
      slots: { limits: new Map([[SESSION, 3]]), last: SESSION },
      limit: "applied",
      own: { more: false },
      lists: { lists: [], dropped: 0 },
    });
    direct.length = 0;
    await open();
    expect(await readAll(jobs)).toEqual(expected);
    expect(direct).toEqual([]);
    expect(operated.length).toBeGreaterThan(0);
  });

  it("キューの文は本体が伏せてから渡し、伏せる値も、値の入った出力もコンテナの部分へ送らない", async () => {
    await open();
    const { queue } = await readQueue(jobs);
    expect(queue?.items[0]?.reason).toBe("鍵は [redacted]");
    expect(queue?.runs.map(({ reason, title, continue_problem }) => [reason, title, continue_problem])).toEqual([
      ["止まった [redacted]", "見出し [redacted]", undefined],
      [null, null, "戻せない [redacted]"],
    ]);
    expect(sentToPart).toContain("[redacted]");
    expect(sentToPart).not.toContain("hunter2");
  });

  it("承認とキューの読み取りが同じきっかけなら、主リポジトリの `--status` を 1 回ずつだけ打つ（#1925）", async () => {
    await open();
    const [places, { queue }] = await Promise.all([jobs.read_approvals({ session_ids: [SESSION], now: NOW }), readQueue(jobs)]);
    expect(queue?.items.length).toBeGreaterThan(0);
    expect(places).toMatchObject([{ container_id: SESSION, repository: "acme/web" }]);
    const asked = operated.map((args) => args.slice(-2).join(" ")).filter((text) => text.endsWith(" --status"));
    expect(asked.toSorted()).toEqual(["run --status", "supervisor --status"]);
  });

  it("コンテナに、Docker のソケット・端末キー・ホストのパスを渡さない", async () => {
    await open();
    await readAll(jobs);
    const created = part.calls.filter(([command]) => command === "run").flat();
    expect(created.filter((arg) => arg.startsWith("type="))).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    for (const given of ["docker.sock", "DOCKER_HOST", root, "--privileged"]) expect(created.join(" ")).not.toContain(given);
    expect(part.calls.filter(([command]) => command === "cp").every((args) => args[1]?.endsWith("nd-runtime-container.mjs") === true)).toBe(true);
  });

  it("自分の Issue は、読めた分を先に渡してから続きを読み、題は本体が伏せる", async () => {
    mine = 100;
    await open();
    const shown: { more: boolean; count: number }[] = [];
    const reader = createOwnIssuesReader({
      jobs,
      isRunning: async () => true,
      maskOf: async () => maskOf([SECRET]),
      planOf: () => null,
      nowMs: () => NOW,
      onDone: () => shown.push(...reader.results().map(({ more, found }) => ({ more: more === true, count: found.issues.length }))),
    });
    // 1 ページ目の全部が計画にあり、続きを読まないと上限まで届かない
    queued = Array.from({ length: 90 }, (_, i) => 100 + i);
    reader.accept([wantedOwn]);
    await reader.idle();
    expect(shown).toEqual([
      { more: true, count: 10 },
      { more: false, count: 11 },
    ]);
    expect(reader.results()[0]?.found.issues[0]?.title).toBe("自分の作業 [redacted]");
    expect(direct).toEqual([]);
  });
});

describe("前の実装へ戻る", () => {
  it("通り道が開いていないときと、名乗りにキューの仕事が無いコンテナの部分では、本体が同じ結果を返す", async () => {
    const expected = await readAll(local);
    expect(await readAll(jobs)).toEqual(expected);
    const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    const others = Object.keys(SESSION_JOBS).filter((name) => ["read_approvals", "find_answer"].includes(name));
    part.agent = speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL - 1, jobs: others } }], sha256Hex, empty);
    await open();
    expect(await readAll(jobs)).toEqual(expected);
    expect(operated).toEqual([]);
    expect(container.open()).toBe(true);
  });

  it("キューを読む途中で切れたら、本体で読み直す", async () => {
    const expected = await readQueue(local);
    await open();
    beforeExec = () => part.cut();
    expect(await readQueue(jobs)).toEqual(expected);
  });

  it("並び順を打つ途中で切れたら、二重に打たず、受けたか分からないと返す", async () => {
    await open();
    beforeExec = (args) => {
      if (args.some((arg) => arg.startsWith("--order="))) part.cut();
    };
    const runner = createQueueOrderRunner({ jobs, isRunning: async () => true, onDone: () => undefined });
    const order = { session_id: SESSION, order_id: ID, repo: "web", github: "acme/web", names: ["#12", "#11"] };
    runner.accept([order]);
    await runner.idle();
    expect(runner.results()).toEqual([{ session_id: SESSION, order_id: ID, state: "failed", text: "並び順を ndf が受けたか分からない" }]);
    runner.accept([order]);
    await runner.idle();
    expect([...operated, ...direct].filter((args) => args.some((arg) => arg.startsWith("--order=")))).toHaveLength(1);
  });

  it.each([
    ["計画に入れる頼み", { kind: "plan", before: null }, (args: readonly string[]) => args.some((arg) => arg.startsWith("--ask"))],
    ["1 件だけを流す頼み", { kind: "run_once" }, (args: readonly string[]) => args.includes("run") && args.includes("30")],
  ] as const)("%sを打つ途中で切れたら、二重に打たず、後から見直して決める", async (_name, how, isGiven) => {
    await open();
    if (how.kind === "run_once") queued = [];
    const given = (): number => [...operated, ...direct].filter((args) => isGiven(args)).length;
    beforeExec = (args) => {
      if (isGiven(args)) part.cut();
    };
    const readPlan = async () => (await readQueue(local)).facts.plan;
    let plan: Awaited<ReturnType<typeof readPlan>> = null;
    let now = NOW;
    const adder = createQueueAdder({ dir: root, jobs, isRunning: async () => true, maskOf: async () => null, planOf: () => plan, nowMs: () => now, onAsked: () => undefined, onDone: () => undefined });
    const add: QueueAddWanted = { session_id: SESSION, add_id: ID, github: "acme/web", tracker: "github", number: 30, how, github_user_ids: ["1001"] };
    const deliver = async () => {
      adder.accept([add]);
      await adder.idle();
      return adder.results().map(({ state }) => state);
    };
    expect(await deliver()).toEqual([]);
    expect(given()).toBe(1);
    await vi.waitFor(() => expect(container.open()).toBe(false));
    [queued, now] = [[11, 12, 30], NOW + 60_000];
    plan = { ...(await readPlan())!, at: now };
    expect(await deliver()).toHaveLength(1);
    expect(given()).toBe(1);
  });
});
