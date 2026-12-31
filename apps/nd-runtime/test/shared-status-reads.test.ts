import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NDF_SUPERVISOR_STATUS_VERSIONS } from "@nd-factory/contracts/ndf-run";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandResult } from "../src/command.ts";
import { type Approvals, type ApprovalsDeps, createApprovals } from "../src/run/approvals.ts";
import type { RunBase } from "../src/run/base.ts";
import { createPolls, type PollsDeps } from "../src/run/polls.ts";
import { createQueues, type Queues, type QueuesDeps } from "../src/run/queues.ts";
import { type SessionPlace, waitingPlaces } from "../src/session-approvals.ts";
import { maskOf } from "../src/session-secrets.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// 承認とキューの読み取りが、同じきっかけで打つ `--status` を 1 回にし、出力を両方で使う（session-queues.md の「セッションのキュー」、#1925）。
// 間隔と印の見張り・承認・キューは本物で、コンテナの中のコマンドだけが偽物である

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as SessionPlace["container_id"];
const START = Date.parse("2026-12-27T00:00:00Z");
const WEB = "/work/web";
const SECRET = "作り物の値-1925";
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const FAILED: CommandResult = { code: 1, stdout: "", stderr: "" };
const waitingRun = (issue: number) => ({ name: `#${issue}`, result: "waiting", step: "approve_merge", reason: `理由 ${SECRET}`, pr: 80, usd: 0, updated_at: "2026-12-26T14:00:00+00:00", approval: { what: `本番へのマージ ${SECRET}` } });

type StatusName = "run" | "supervisor";
/** 主リポジトリで打った、番号を指さない `--status` の種類。ほかのコマンドなら null */
const statusOf = (args: readonly string[]): StatusName | null => {
  const [name, last] = args.slice(-2);
  return last === "--status" && (name === "run" || name === "supervisor") ? name : null;
};

let dir: string;
let mark: string;
/** セッションの一時停止の様子。`listed` は一覧での状態、`frozen` は打つ直前の確かめで凍っているか */
let session: { listed: "running" | "paused"; frozen: boolean };
let logged: string[];
let runs: object[];
let version: number;
/** 打った主リポジトリの `--status` */
let statuses: StatusName[];
/** `--status` を読めなくする */
let broken: Set<StatusName>;
/** `--status` のほかで、キューの読み取りだけが打つコマンドを止めておく */
let holdQueue: Promise<void> | null;
/** `--status` の答えを、打った時の値のまま止めておく */
let holdStatus: Promise<void> | null;
let approvals: Approvals;
let queues: Queues;
let jobs: ReturnType<typeof localJobs>;
let paused: { paused: boolean };
let wakes: number;
let ended: { approvals: number; queues: number };
let poll: (at: number) => void;

const inside = async (args: readonly string[]): Promise<CommandResult> => {
  const text = args.join(" ");
  if (args.at(-1) === `/nd-relay/${SES}`) return ok(`mark\t${mark}\n`);
  const status = statusOf(args);
  if (status !== null) {
    statuses.push(status);
    const items = status === "run" ? runs : [{ kind: "issue", name: "#12", repo: WEB, result: "running", reason: null, title: "作業" }];
    const answer = broken.has(status) ? FAILED : ok(`${JSON.stringify({ items, metrics: status === "run" ? { status_version: 1 } : { status_version: version, state: "running", concurrency: 2, running: 1, repos: [{ repo: WEB }] } })}\n`);
    await holdStatus;
    return answer;
  }
  if (text.includes("runs-interrupted")) {
    await holdQueue;
    return ok("");
  }
  if (text.includes("remote get-url")) return ok("https://github.com/acme/web.git\n");
  if (text.includes("ask list")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
  if (text.includes("project.json")) return ok("");
  if (text.includes("/work/*/.git")) return ok(`${WEB}\n`);
  if (text.includes("printf %s")) return ok("web");
  return FAILED;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-statuses-"));
  [mark, runs, version, statuses, broken, holdQueue, holdStatus] = ["1 1", [waitingRun(12)], NDF_SUPERVISOR_STATUS_VERSIONS[0]!, [], new Set(), null, null];
  [session, logged] = [{ listed: "running", frozen: false }, []];
  [paused, wakes, ended] = [{ paused: false }, 0, { approvals: 0, queues: 0 }];
  const mask = maskOf([SECRET]);
  jobs = localJobs((_id, command) => async (args) => await inside([command, ...args]), mask);
  const base = { dir, log: (event: string) => void logged.push(event), now: () => START, signal: undefined, status: paused, waker: { wake: () => (wakes += 1) } } as unknown as RunBase;
  const sessions = {
    jobs,
    places: async () => (session.listed === "running" ? [{ container_id: SES, run: () => async () => FAILED }] : []),
    pausedIds: async () => new Set(session.listed === "paused" || session.frozen ? [SES] : []),
    isRunning: async () => true,
    manager: { state: async () => ({ sessions: [{ session_id: SES, state: session.listed }] }), isPaused: async () => session.frozen, maskOf: async () => mask, checkSidecars: async () => undefined },
  };
  approvals = createApprovals(base, { link: {}, sessions, askersOf: () => [], readSoon: () => undefined, onTouched: () => undefined } as unknown as ApprovalsDeps);
  queues = createQueues(base, { docker: async () => FAILED, sessions, notices: { reported: () => [] }, storage: { stage: () => null }, readSoon: () => undefined } as unknown as QueuesDeps);
  const counted = (name: "approvals" | "queues", read: (at: number) => Promise<boolean>) => async (at: number) => {
    try {
      return await read(at);
    } finally {
      ended[name] += 1;
    }
  };
  const polls = createPolls(base, { sessions, approvals: () => ({ read: counted("approvals", approvals.read) }), queues: () => ({ read: counted("queues", queues.read) }), areas: () => [] } as unknown as PollsDeps);
  poll = (at) => polls.area.poll?.(START + at);
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

/** 条件が成り立つまで、裏の読み取りを進める */
const until = async (met: () => boolean): Promise<void> => {
  await vi.waitFor(() => expect(met()).toBe(true), { interval: 1 });
};
/** `at` で見に行き、両方の読み取りがもう 1 回ずつ終わるまで待つ */
const round = async (at: number): Promise<void> => {
  const { approvals: a, queues: q } = ended;
  poll(at);
  await until(() => ended.approvals > a && ended.queues > q);
};
const settle = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
};
const sentQueue = () => queues.area.heartbeat?.()?.queues?.[0]?.queue;
const waitingIssues = () => approvals.waiting()?.map((place) => place.approvals.map(({ issue }) => issue));

describe("同じきっかけの `--status`", () => {
  it("60 秒ごとでも印の変化でも、1 回ずつだけ打ち、承認とキューの両方を読む", async () => {
    await round(0);
    expect(statuses.toSorted()).toEqual(["run", "supervisor"]);
    expect(waitingIssues()).toEqual([[12]]);
    expect(sentQueue()).toMatchObject({ state: "running", concurrency: 2, items: [{ name: "#12" }], runs: [{ issue: 12, result: "waiting" }] });

    statuses.length = 0;
    await round(60_000);
    expect(statuses.toSorted()).toEqual(["run", "supervisor"]);

    statuses.length = 0;
    [mark, runs] = ["2 2", [waitingRun(12), waitingRun(13)]];
    poll(65_000);
    await settle();
    await round(65_001);
    expect(statuses.toSorted()).toEqual(["run", "supervisor"]);
    expect(waitingIssues()).toEqual([[12, 13]]);
    expect(sentQueue()?.runs.map(({ issue }) => issue).toSorted()).toEqual([12, 13]);
  });

  it("キューの読み取りが長引いて遅れて始まっても、次からの 60 秒ごとの読み取りはそろう", async () => {
    let release = (): void => undefined;
    holdQueue = new Promise((resolve) => (release = resolve));
    poll(0);
    await until(() => ended.approvals === 1);
    mark = "2 2";
    poll(5_000);
    await settle();
    poll(5_001);
    await until(() => ended.approvals === 2);
    release();
    await until(() => ended.queues === 1);
    poll(20_000);
    await until(() => ended.queues === 2);
    // 遅れたキューの読み取りも、同じ印の変化で承認が読んだ出力を使う
    expect(statuses.toSorted()).toEqual(["run", "run", "supervisor", "supervisor"]);
    statuses.length = 0;
    await round(65_001);
    poll(80_000);
    await settle();
    expect(statuses.toSorted()).toEqual(["run", "supervisor"]);
  });

  it("印が変わって始まる読み取りは、変わる前に打ち始めた出力を使わない", async () => {
    let release = (): void => undefined;
    holdStatus = new Promise((resolve) => (release = resolve));
    poll(0);
    await until(() => statuses.length >= 2);
    [mark, runs, holdStatus] = ["2 2", [waitingRun(13)], null];
    poll(5_000);
    await settle();
    poll(5_001);
    release();
    await until(() => ended.approvals === 1 && ended.queues === 1);
    expect(waitingIssues()).toEqual([[12]]);
    await round(5_002);
    expect(waitingIssues()).toEqual([[13]]);
    expect(sentQueue()?.runs.map(({ issue }) => issue)).toEqual([13]);
  });

  it("フロントからの答えを渡す直前の確かめは、読み取りの直後でも打ち直す", async () => {
    await round(0);
    const { digest } = approvals.waiting()![0]!.approvals[0]!;
    const answer = { kind: "approval", container_id: SES, repository: "acme/web", issue: 12, answer_id: "01890a5d-ac96-774b-bcce-0000000000c1", digest, word: "approved", reason: null } as const;
    statuses.length = 0;
    expect(await jobs.find_answer({ answer, check: true })).toMatchObject({ state: "found", held: { issue: 12 } });
    runs = [];
    expect(await jobs.find_answer({ answer, check: true })).toEqual({ state: "gone" });
    expect(statuses).toEqual(["run", "run", "supervisor"]);
  });

  it("キューの文では渡したシークレットの値を伏せ、承認は今までどおりの文で読む", async () => {
    await round(0);
    expect(sentQueue()?.runs[0]?.reason).toContain("理由");
    expect(JSON.stringify(sentQueue())).not.toContain(SECRET);
    expect(approvals.waiting()![0]!.approvals[0]!.what).toContain(SECRET);
  });
});

describe("承認とキューのそれぞれの扱い", () => {
  it("キューの読み取りが終わらないままでも、変わった承認を読み終えて、次のハートビートに載せる", async () => {
    holdQueue = new Promise(() => undefined);
    poll(0);
    await until(() => ended.approvals === 1);
    approvals.area.reported?.({ approvals_waiting: waitingPlaces(approvals.waiting()!) } as never);
    expect(approvals.area.unreported?.()).toBe(false);
    [mark, runs] = ["2 2", [waitingRun(13)]];
    poll(5_000);
    await settle();
    const before = wakes;
    poll(5_001);
    await until(() => ended.approvals === 2);
    await settle();
    expect(ended.queues).toBe(0);
    expect(waitingIssues()).toEqual([[13]]);
    expect(approvals.area.unreported?.()).toBe(true);
    expect(wakes).toBe(before + 1);
  });

  it("形の版が知らない値なら、承認は読めなかったものとし、キューは読む", async () => {
    version = 999;
    await round(0);
    expect(approvals.waiting()).toEqual([]);
    expect(sentQueue()).toMatchObject({ status_version: "999", items: [{ name: "#12" }], runs: [{ issue: 12 }] });
    expect(sentQueue()?.unread).toBeUndefined();
  });

  it.each([["run"], ["supervisor"]] as const)("%s だけを読めなければ、承認は読めなかったものとし、キューは読めなかった印を付ける", async (name) => {
    broken.add(name);
    await round(0);
    expect(approvals.waiting()).toEqual([]);
    expect(sentQueue()?.unread).toBe(true);
  });

  it("両方を読めなければ、承認は読めなかったものとし、キューは前の値を保つ", async () => {
    await round(0);
    const before = sentQueue();
    broken = new Set(["run", "supervisor"]);
    await round(60_000);
    expect(approvals.waiting()).toEqual([]);
    expect(sentQueue()).toEqual(before);
  });

  it("一時停止の間は、承認だけを読む", async () => {
    paused.paused = true;
    poll(0);
    await until(() => ended.approvals === 1);
    await settle();
    expect(waitingIssues()).toEqual([[12]]);
    expect(statuses.toSorted()).toEqual(["run", "supervisor"]);
    expect(ended.queues).toBe(0);
  });
});

describe("セッションの一時停止（#3006）", () => {
  it("一時停止の間は打たず、承認もキューも最後に読めた値を残す。戻すと今の値を読む", async () => {
    await round(0);
    const queue = sentQueue();
    [session, runs] = [{ listed: "paused", frozen: true }, [waitingRun(13)]];
    statuses.length = 0;
    await round(60_000);
    expect(statuses).toEqual([]);
    expect(waitingIssues()).toEqual([[12]]);
    expect(sentQueue()).toEqual(queue);
    expect(queues.issueFacts.has(SES)).toBe(true);

    session = { listed: "running", frozen: false };
    await round(120_000);
    expect(waitingIssues()).toEqual([[13]]);
    expect(sentQueue()?.runs.map(({ issue }) => issue)).toEqual([13]);
  });

  it("読み取りの途中で凍っても、最後に読めた値を残し、不具合として知らせない。凍っていない失敗は知らせる", async () => {
    await round(0);
    const queue = sentQueue();
    broken = new Set(["run", "supervisor"]);
    const { read_queue } = jobs;
    Object.assign(jobs, { read_queue: async (...args: Parameters<typeof read_queue>) => ({ ...(await read_queue(...args)), problems: ["command"] }) });
    session.frozen = true;
    await round(60_000);
    expect([waitingIssues(), sentQueue(), logged]).toEqual([[[12]], queue, []]);
    session.frozen = false;
    await round(120_000);
    expect(logged).toContain("session_queue_not_read");
  });
});
