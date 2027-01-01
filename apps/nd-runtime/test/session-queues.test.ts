import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { queueFailures } from "@nd-factory/contracts/queue-failures";
import { QUEUE_RUNS_MAX } from "@nd-factory/contracts/rows/local";
import { githubOfOrigin, newIssueFacts, savedTitlesFile, talkPathOf, titlesToSave, trackerOfProject } from "../src/session-queues.ts";
import { maskOf } from "../src/session-secrets.ts";
import { readQueueIn } from "./fixtures/session-jobs.ts";

// セッションのコンテナの中のキューと実行の読み方（session-queues.md の「セッションのキュー」）

const NOW = Date.parse("2026-12-14T10:00:00Z");
const SECRET = `ghp_${"A1b2".repeat(9)}`;
const ok = (body: unknown): CommandResult => ({ code: 0, stdout: `${JSON.stringify(body)}\n`, stderr: "" });

// NDF 12.2.7 の `ndf supervisor --status` の形（題・並び順・待つ理由・上限・実行中の数を持たない）。値は作り物
const OLD_QUEUE = {
  tool: "queue",
  status: "ok",
  items: [
    { kind: "issue", name: "#11", repo: "/work/acme-app", result: "running", reason: null },
    { kind: "issue", name: "#12", repo: "/work/acme-app", result: "queued", reason: null },
    { kind: "release", name: "minor", repo: "/work/acme-app", result: "asking", reason: "minor で出すか", since: "v1.0.0", lines: 10, pulls: [] },
  ],
  metrics: { status_version: 1, state: "running", cycle: 3, repos: [{ repo: "/work/acme-app", priority: 1 }], runner: { pid: 1, host: "nd-host", attach: "tmux attach" }, usd: 1.5, judgments: [{ evidence: "記録" }], usage: { state: "near", account: "work1" } },
};
// 今の NDF の形（#5998 が足した項目を持つ）
const NEW_QUEUE = {
  ...OLD_QUEUE,
  items: [
    { kind: "issue", name: "#11", repo: "/work/acme-app", result: "running", reason: null, title: "ログインを直す", position: null },
    { kind: "issue", name: "#12", repo: "/work/acme-app", result: "queued", reason: null, title: `題に ${SECRET}`, position: 1, waits: [{ kind: "slot" }] },
    { kind: "issue", name: "#13", repo: "/work/acme-app", result: "blocked", reason: null, title: "手順を足す", position: null, waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 12 }] }] },
  ],
  metrics: { ...OLD_QUEUE.metrics, concurrency: 2, running: 1 },
};
const RUNS = {
  tool: "run",
  items: [
    { kind: "issue", name: "#11", result: "running", step: "build", reason: null, pr: null, usd: 0.5, started_at: "2026-12-14T09:00:00+00:00", updated_at: "2026-12-14T09:30:00+00:00" },
    { kind: "issue", name: "#9", result: "stopped", step: "check", reason: `検査が落ちた ${SECRET}`, pr: null, usd: 1, started_at: "2026-12-14T08:00:00+00:00", updated_at: "2026-12-14T08:30:00+00:00" },
    { kind: "issue", name: "#5", result: "done", step: "close", reason: null, pr: 20, usd: 2, started_at: "2026-12-14T07:00:00+00:00", updated_at: "2026-12-14T07:30:00+00:00" },
    { kind: "issue", name: "#1", result: "done", step: "close", reason: null, pr: 2, usd: 2, started_at: "2026-11-01T07:00:00+00:00", updated_at: "2026-11-01T07:30:00+00:00" },
  ],
  metrics: { status_version: 1, issues: 4 },
};
const progressOf = (issue: number) => ({
  tool: "run",
  items: [
    {
      ...RUNS.items.find((i) => i.name === `#${issue}`),
      step_progress: [
        { id: "build", label: "コードを書く", state: "done", started_at: null, seconds: 600, retries: 0 },
        { id: "check", label: "検査する", state: "failed", started_at: null, seconds: 412, retries: 3, output: { text: `1 failed\ntoken ${SECRET}\n210 passed`, truncated: true } },
      ],
    },
  ],
  metrics: { status_version: 1, issues: 1 },
});

type Calls = string[][];
/** GitHub の Issue 1 件。state は Issue の状態で、省けば OPEN。pull は、その番号が PR のときの状態 */
type GithubIssue = { title: string; state?: string; labels?: string[]; pull?: string };
/** place は `gh` を打ったサブリポジトリの作業場所で、主リポジトリなら null。無い Issue は null */
type Github = { issue?: (issue: number, place: string | null) => GithubIssue | null; pull?: (pr: number) => string };
/** Issue をまとめて読む問い合わせが指した番号。ほかのコマンドなら null */
const askedIn = (command: readonly string[]): number[] | null => (command.some((part) => part.includes("gh api graphql")) ? [...(command.at(-1) ?? "").matchAll(/ ?i(\d+):issueOrPullRequest\(number:\1\)/g)].map((m) => Number(m[1])) : null);
/** 問い合わせに、GitHub の GraphQL の形で答える。無い番号があれば、`gh` と同じく本文を出して 1 で終わる */
function githubReply(command: readonly string[], { issue = (n) => ({ title: `題 ${n}` }), pull = () => "OPEN" }: Github): CommandResult {
  const asked = askedIn(command) ?? [];
  const place = command[2]?.startsWith('cd "$1"') === true ? (command[4] ?? null) : null;
  const found = asked.map((n) => [n, issue(n, place)] as const);
  const nodeOf = (one: GithubIssue) => ({ title: one.title, ...(one.pull === undefined ? { issueState: one.state ?? "OPEN" } : { pullState: one.pull }), labels: { nodes: (one.labels ?? []).map((name) => ({ name })) } });
  const pulls = [...(command.at(-1) ?? "").matchAll(/p(\d+):pullRequest/g)].map((m) => [`p${m[1]}`, { state: pull(Number(m[1])) }] as const);
  const errors = found.flatMap(([n, one]) => (one === null ? [{ type: "NOT_FOUND", path: ["repository", `i${n}`], message: `no ${n}` }] : []));
  const repository = Object.fromEntries([...found.map(([n, one]) => [`i${n}`, one === null ? null : nodeOf(one)] as const), ...pulls]);
  return { ...ok({ data: { repository }, ...(errors.length === 0 ? {} : { errors }) }), code: errors.length === 0 ? 0 : 1 };
}
/** 打った引数を残し、コンテナとコマンドで答えを返す docker。GitHub への問い合わせには github が答える（関数なら、その値をそのまま返す） */
function fakeDocker(answer: (container: string, command: readonly string[]) => CommandResult, github: Github | (() => CommandResult) = {}): { docker: CommandRunner; calls: Calls } {
  const calls: Calls = [];
  const docker: CommandRunner = async (args) => {
    calls.push([...args]);
    const [, container = "", ...command] = args;
    if (askedIn(command) !== null) return typeof github === "function" ? github() : githubReply(command, github);
    return answer(container, command);
  };
  return { docker, calls };
}
/** GitHub へ問い合わせた番号。1 回の問い合わせごとに 1 つの並び */
const askedBy = (calls: Calls): number[][] => calls.flatMap((call) => { const asked = askedIn(call); return asked === null ? [] : [asked]; });
const isQueue = (command: readonly string[]): boolean => command.includes("supervisor");
const detailOf = (command: readonly string[]): number | null => {
  const last = command.at(-1) ?? "";
  return /^\d+$/.test(last) ? Number(last) : null;
};

// 渡したシークレットの無いセッション
const AS_IS = (text: string): string => text;
const ignore = (): void => {};

describe("readSessionQueue", () => {
  it("渡したシークレットの値を、理由と題と出力の末尾から伏せてから送る形にする。末尾の切り出しで先頭が欠けた値も伏せる", async () => {
    const value = "acme-secret-value-1";
    const run = { name: "#11", result: "stopped", step: "check", reason: `失敗: ${value}`, pr: null, usd: 0, updated_at: new Date(NOW).toISOString() };
    const detail = { ...run, step_progress: [{ id: "check", label: "検査する", state: "failed", seconds: 1, retries: 0, output: { text: `${value.slice(3)} の後\n${value}`, truncated: true } }] };
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ metrics: { status_version: 1, state: "running", repos: ["/work/web"] }, items: [{ kind: "issue", name: "#11", repo: "/work/web", result: "stuck", title: `${value} を直す` }] }) : ok({ items: [detailOf(command) === null ? run : detail] })));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), maskOf([value]), ignore);
    expect(JSON.stringify(queue)).not.toContain(value.slice(3));
    expect(queue).toMatchObject({ items: [{ title: "[redacted] を直す" }], runs: [{ reason: "失敗: [redacted]", steps: [{ output: { text: "[redacted] の後\n[redacted]" } }] }] });
  });

  it("決めた項目だけを送り、パス・アカウント・判断の記録を送らない", async () => {
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(NEW_QUEUE) : detailOf(command) === null ? ok(RUNS) : ok(progressOf(detailOf(command) ?? 0))));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue).toMatchObject({ status_version: "1", state: "running", concurrency: 2, running: 1 });
    expect(queue?.items.map((i) => [i.name, i.repo, i.result, i.position])).toEqual([
      ["#11", "acme-app", "running", null],
      ["#12", "acme-app", "queued", 1],
      ["#13", "acme-app", "blocked", null],
    ]);
    expect(queue?.items[2]?.waits).toEqual([{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 12 }] }]);
    const text = JSON.stringify(queue);
    for (const hidden of ["/work", "work1", "tmux attach", "記録", "judgments", "usage", "runner"]) expect(text).not.toContain(hidden);
  });

  it("出力の中の秘密らしい値を伏せる（題・理由・失敗した工程の出力の末尾）", async () => {
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(NEW_QUEUE) : detailOf(command) === null ? ok(RUNS) : ok(progressOf(detailOf(command) ?? 0))));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(JSON.stringify(queue)).not.toContain(SECRET);
    expect(queue?.items[1]?.title).toBe("[redacted]");
    const stopped = queue?.runs.find((r) => r.issue === 9);
    expect(stopped?.reason).toBe("[redacted]");
    // 出力は行ごとに伏せ、ほかの行は残す
    expect(stopped?.steps?.[1]).toMatchObject({ id: "check", state: "failed", seconds: 412, retries: 3, output: { text: "1 failed\n[redacted]\n210 passed", truncated: true } });
  });

  it("実行は、動いているものから新しい順に並べ、古い完了は外し、詳しく読むのは動いているものと止まったものだけ", async () => {
    const { docker, calls } = fakeDocker((_c, command) => (isQueue(command) ? ok(NEW_QUEUE) : detailOf(command) === null ? ok(RUNS) : ok(progressOf(detailOf(command) ?? 0))));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.runs.map((r) => [r.issue, r.result, r.repo, r.steps === null])).toEqual([
      [11, "running", "acme-app", false],
      [9, "stopped", "acme-app", false],
      [5, "done", "acme-app", true],
    ]);
    expect(calls.map((c) => detailOf(c)).filter((n) => n !== null)).toEqual([11, 9]);
    // 打つのは指したコンテナの中だけ
    expect(calls.every((c) => c[0] === "exec" && c[1] === "nd-ses_a")).toBe(true);
  });

  it("止まった後に閉じた実行（closed_after_stop）と知らない語の実行は、終わった実行と同じく 7 日を過ぎると送らず、終わっていない実行の後に並べる（#1415）", async () => {
    const run = (issue: number, result: string, updated_at: string) => ({ kind: "issue", name: `#${issue}`, result, step: "close", reason: null, pr: null, usd: 0, started_at: null, updated_at });
    const runs = [
      run(1, "closed_after_stop", "2026-12-14T09:50:00+00:00"),
      run(2, "closed_after_stop", "2026-12-06T09:00:00+00:00"),
      run(3, "finished_somehow", "2026-12-14T09:40:00+00:00"),
      run(4, "finished_somehow", "2026-12-06T09:00:00+00:00"),
      run(5, "stopped", "2026-12-01T09:00:00+00:00"),
    ];
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, items: [] }) : ok({ items: runs })));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.runs.map((r) => [r.issue, r.result])).toEqual([
      [5, "stopped"],
      [1, "closed_after_stop"],
      [3, "finished_somehow"],
    ]);
  });

  it("トークン量と、従量で払った額を送る。量の無い実行・形の違う量・0 では項目を付けない（#884）", async () => {
    // NDF 12.4.1 の `ndf run --status` の形
    const tokens = { input_tokens: 100_000, output_tokens: 700_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 42_000_000, unread: 0 };
    const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, unread: 1 };
    const runOf = (issue: number, over: object) => ({ ...RUNS.items[0], name: `#${issue}`, ...over });
    const items = [runOf(21, { tokens, usd_metered: 0 }), runOf(22, { tokens, usd_metered: 0.12 }), runOf(23, { tokens: zero, usd_metered: 0 }), runOf(24, { tokens: { ...tokens, input_tokens: "x" } }), runOf(25, {})];
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, items: [] }) : ok({ ...RUNS, items })));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    const used = { used: 1_800_000, cache_read: 42_000_000 };
    expect(queue?.runs.map((r) => [r.issue, r.tokens, r.usd_metered]).sort()).toEqual([
      [21, used, undefined],
      [22, used, 0.12],
      [23, undefined, undefined],
      [24, undefined, undefined],
      [25, undefined, undefined],
    ]);
  });

  it("項目の無い前の NDF でも、読めた範囲（状態・工程・費用）で返す", async () => {
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(OLD_QUEUE) : ok(RUNS)));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue).toMatchObject({ concurrency: null, running: null });
    expect(queue?.items[0]).toEqual({ kind: "issue", repo: "acme-app", name: "#11", result: "running", reason: null, title: "題 11", position: null, waits: null });
    expect(queue?.items[2]).toMatchObject({ kind: "release", name: "minor", result: "asking", reason: "minor で出すか" });
    expect(queue?.runs[0]).toMatchObject({ issue: 11, step: "build", usd: 0.5, steps: null });
  });

  // 現状固定（#1192 のリファクタリングの前に、キューの値の境目を readQueueIn の入口から固定する）
  it.each<[string, Record<string, unknown>, unknown[], Record<string, unknown>]>([
    ["並列の数が 0・動いている数が負なら null", { status_version: 1, state: "running", concurrency: 0, running: -1 }, OLD_QUEUE.items, { concurrency: null, running: null, state: "running" }],
    ["並列の数が 1・動いている数が 0 ならそのまま", { status_version: 1, state: "running", concurrency: 1, running: 0 }, OLD_QUEUE.items, { concurrency: 1, running: 0 }],
    ["項目も作業場所も無ければ状態は null", { status_version: 1, state: "running", repos: [] }, [], { state: null, items: [] }],
    ["作業場所だけあれば状態を返す", { status_version: 1, state: "running", repos: ["/work/acme-app"] }, [], { state: "running", items: [] }],
    ["状態が無ければ null", { status_version: 1 }, OLD_QUEUE.items, { state: null }],
    ["版が無ければ形の違いとして、計画の無いキュー", { state: "running" }, OLD_QUEUE.items, { status_version: "none", state: null, items: [] }],
    ["版は 64 文字で切る", { status_version: "v".repeat(80), state: "running" }, OLD_QUEUE.items, { status_version: `"${"v".repeat(63)}` }],
  ])("キューの値: %s", async (_name, metrics, items, expected) => {
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, items, metrics }) : ok(RUNS)));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue).toMatchObject(expected);
  });

  it.each([
    ["リポジトリの分を足す", [{ repo: "/work/a", outside_why: { no_assignee: [1, 2], other_assignee: [3], scope: [4] } }, { repo: "/work/b", outside_why: { no_assignee: [5] } }], { none: 3, others: 1 }],
    ["担当者のために外れたものが無い", [{ repo: "/work/a", outside_why: { scope: [4] } }], undefined],
    ["理由を分けて返さない前の NDF", [{ repo: "/work/a", priority: 1, outside: 3 }], undefined],
    ["作業場所を文字列で返す前の NDF", ["/work/a"], undefined],
  ])("担当者のために計画から外れた Issue の数: %s（#2235）", async (_name, repos, expected) => {
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, metrics: { status_version: 1, state: "running", repos } }) : ok(RUNS)));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.state).toBe("running");
    expect(queue?.outside_assignee).toEqual(expected);
  });

  it("サブリポジトリの次の巡回の時期を、GitHub の名前で送る。決めないリポジトリ・読めなかったもの・返さない前の NDF では載せない（#2840）", async () => {
    // NDF 12.20.2 の形
    const time = { trigger: "interval_seconds", every: 86_400, at: "2026-12-15T09:00:00+00:00", left: null, text: "1 日ごと" };
    const lines = { trigger: "changed_lines", every: 500, at: null, left: 120, text: "500 行ごと" };
    const patrols = [{ kind: "discover", label: "課題発見", triggers: [time], note: null }, { kind: "docs", label: "文書の巡回", triggers: [lines], note: "最短の間隔" }];
    const repos = [
      { repo: "/work/acme-app", sub_patrols: null },
      { repo: "/work/api", sub_patrols: { patrols, error: null } },
      { repo: "/work/docs", sub_patrols: { patrols: [], error: "読めない" } },
      { repo: "/work/old" },
    ];
    const { docker } = fakeDocker((_c, command) => {
      if (command.some((part) => part.includes("remote get-url origin"))) return { code: 0, stdout: command.slice(4).map((path) => `https://github.com/acme/${path.split("/").at(-1)}.git`).join("\n"), stderr: "" };
      return isQueue(command) ? ok({ ...OLD_QUEUE, metrics: { status_version: 1, state: "running", repos } }) : ok(RUNS);
    });
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.sub_patrols).toEqual([
      {
        repository: "acme/api",
        times: [
          { kind: "discover", triggers: [{ trigger: "interval_seconds", every: 86_400, at: "2026-12-15T09:00:00.000Z", left: null }] },
          { kind: "docs", triggers: [{ trigger: "changed_lines", every: 500, at: null, left: 120 }] },
        ],
      },
    ]);
  });

  it("始めたリリースの進み（ステップ・バージョン・PR・始めた時刻）を写す。出すかを問うだけの行と、返さない前の NDF の行には付けない（#1968）", async () => {
    const row = { kind: "release", name: "patch", repo: "/work/acme-app", reason: null };
    const items = [
      { ...row, result: "running", version: "0.4.1", step: "wait_ci", pr: 31, started_at: "2026-12-14T09:50:00+09:00" },
      { ...row, result: "running", version: null, step: null, pr: null, started_at: null },
      { ...row, result: "asking", version: "0.4.1" },
      { ...row, result: "running" },
    ];
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, items }) : ok(RUNS)));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.items.map((one) => one.release_progress)).toEqual([
      { step: "wait_ci", version: "0.4.1", pr: 31, started_at: "2026-12-14T00:50:00.000Z" },
      { step: null, version: null, pr: null, started_at: null },
      undefined,
      undefined,
    ]);
  });

  describe("手で始めたリリース（`ndf run --status` の kind=release の行。#3446）", () => {
    const row = { kind: "release", name: "patch", usd: 0, result: "running", step: "open_pr", reason: null, pr: 35, version: "0.0.2", started_at: "2026-12-14T09:50:00+00:00", updated_at: "2026-12-14T09:51:00+00:00" };
    const sent = { step: "wait_ci", version: "0.0.2", pr: 35, started_at: "2026-12-14T09:50:00.000Z" };
    const noPlan = { ...OLD_QUEUE, items: [], metrics: { status_version: 1, state: "stopped", repos: [] } };
    const read = async (plan: object, release: object) => {
      const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(plan) : ok({ ...RUNS, items: [release] })));
      return await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    };

    it.each([
      ["PR の作成", { step: "open_pr" }, "running"],
      ["CI 待ち", { step: "wait_ci" }, "running"],
      ["CI 待ちで止まった", { step: "wait_ci", result: "stopped", reason: "403" }, "stuck"],
      ["プロセスが消えた", { step: "wait_ci", result: "lost" }, "stuck"],
      ["承認待ち", { step: "wait_approval", result: "waiting" }, "approval_held"],
    ])("計画の無いセッションでは、キューの項目として進みを添えて送る: %s", async (_name, over, result) => {
      const queue = await read(noPlan, { ...row, ...over });
      expect(queue).toMatchObject({ state: null, runs: [] });
      expect(queue?.items).toHaveLength(1);
      expect(queue?.items[0]).toMatchObject({ kind: "release", name: "patch", repo: "-", result, release_progress: { ...sent, step: over.step } });
    });

    it("計画のあるセッションでは計画の項目だけを送り、同じリリースを二重に出さない", async () => {
      const queue = await read({ ...OLD_QUEUE, items: [{ ...row, repo: "/work/acme-app", step: "wait_ci" }] }, row);
      expect(queue?.items.map((item) => [item.repo, item.name, item.result, item.release_progress])).toEqual([["acme-app", "patch", "running", sent]]);
    });

    it("計画があって項目にリリースが無ければ、計画が出さないと決めたものなので足さない", async () => {
      expect((await read({ ...OLD_QUEUE, items: [] }, row))?.items).toEqual([]);
    });
  });

  it.each([
    ["リポジトリの分を足す", [{ repo: "/work/a", outside: 3 }, { repo: "/work/b", outside: 1 }], 4],
    ["外れたものが無い", [{ repo: "/work/a", outside: 0 }], undefined],
    ["数を返さない前の NDF", [{ repo: "/work/a" }, "/work/b"], undefined],
  ])("範囲の外なので計画から外れた Issue の数: %s（#1968）", async (_name, repos, expected) => {
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, metrics: { status_version: 1, state: "running", repos } }) : ok(RUNS)));
    expect((await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))?.outside).toBe(expected);
  });

  // 現状固定（#1384 のリファクタリングの前に、項目・実行・工程の数の境目を readQueueIn の入口から固定する）
  it("項目の並び順・実行の PR と費用と並び順・工程の秒と再試行の数は、下限より小さいか無ければ、決めた値にする", async () => {
    const item = (name: string, position: unknown) => ({ kind: "issue", name, repo: "/work/acme-app", result: "queued", reason: null, title: null, position });
    const run = (issue: number, over: object) => ({ kind: "issue", name: `#${issue}`, result: "running", step: "build", reason: null, pr: null, usd: 0, started_at: null, updated_at: "2026-12-14T09:00:00+00:00", ...over });
    const step = (id: string, seconds: unknown, retries: unknown) => ({ id, label: id, state: "done", started_at: null, seconds, retries });
    const runs = [run(1, { pr: 0, usd: -1, position: 0 }), run(2, { pr: 1, usd: 0, position: 1 }), run(3, { pr: null, usd: null, position: null })];
    const detail = { ...runs[0], step_progress: [step("a", -1, -1), step("b", 0, 0), step("c", null, null)] };
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...OLD_QUEUE, items: [item("#1", 0), item("#2", 1), item("#3", null)] }) : ok({ items: detailOf(command) === 1 ? [detail] : runs })));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.items.map((i) => [i.name, i.position])).toEqual([
      ["#1", null],
      ["#2", 1],
      ["#3", null],
    ]);
    expect(queue?.runs.map((r) => [r.issue, r.pr, r.usd, "position" in r ? r.position : "none"])).toEqual([
      [1, null, 0, "none"],
      [2, 1, 0, 1],
      [3, null, 0, "none"],
    ]);
    expect(queue?.runs.find((r) => r.issue === 1)?.steps?.map((s) => [s.id, s.seconds, s.retries])).toEqual([
      ["a", null, 0],
      ["b", 0, 0],
      ["c", null, 0],
    ]);
  });

  it("NDF の質問の文の「版上げ」を、フロントの語の「リリース」にそろえる（#1016）", async () => {
    const asking = { kind: "release", name: "minor", repo: "/work/acme-app", result: "asking", reason: "版上げの PR #31 を本番へマージするか" };
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...NEW_QUEUE, items: [asking] }) : ok(RUNS)));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.items[0]?.reason).toBe("リリースの PR #31 を本番へマージするか");
  });

  it("改名の前の NDF では、前の名前（ndf queue）で読み、その名前を添える。新しい版では打ち直さない（#854）", async () => {
    const refused: CommandResult = { code: 2, stdout: JSON.stringify({ tool: "cli", status: "stopped", items: [], metrics: {}, cause: { kind: "invalid" } }), stderr: "" };
    const old = fakeDocker((_c, command) => (isQueue(command) ? refused : command.includes("queue") ? ok(OLD_QUEUE) : ok(RUNS)));
    expect(await readQueueIn(old.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).toMatchObject({ command: "queue", state: "running", items: [{ name: "#11" }, {}, {}] });
    const renamed = fakeDocker((_c, command) => (isQueue(command) ? ok(NEW_QUEUE) : ok(RUNS)));
    expect(await readQueueIn(renamed.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).toMatchObject({ command: "supervisor", state: "running" });
    expect(renamed.calls.some((c) => c.includes("queue"))).toBe(false);
  });

  it("並び順を受ける版の NDF（12.4.31 から）のときだけ order を送り、確認の Issue には確かめる元の番号の一覧を、重ねず小さい順に添える（#1580）", async () => {
    // NDF は確かめの Issue を環境ごとに 1 つ起票し、複数の元の Issue をまとめる（devbasex/ai-plugins#6667）。整数でない値は落とす
    const verify = { kind: "issue", name: "#14", repo: "/work/acme-app", result: "queued", reason: null, title: "マージ後の確かめ（環境 ci）", position: 2, waits: [{ kind: "slot" }], verifies: [12, 9, 12, 0, "x"], environment: "ci" };
    const empty = { ...verify, name: "#15", verifies: [] };
    const isVersion = (command: readonly string[]): boolean => command.join(" ").endsWith("sh --version");
    const versioned = (version: string, status: unknown) => fakeDocker((_c, command) => (isVersion(command) ? ({ code: 0, stdout: `ndf ${version}\n`, stderr: "" }) : isQueue(command) ? ok(status) : ok(RUNS)));
    const takes = versioned("12.4.31", { ...NEW_QUEUE, items: [...NEW_QUEUE.items, verify, empty] });
    const queue = await readQueueIn(takes.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue).toMatchObject({ order: true });
    expect(queue?.items.find((item) => item.name === "#14")).toMatchObject({ verifies: [9, 12], position: 2 });
    expect(queue?.items.find((item) => item.name === "#15")).not.toHaveProperty("verifies");
    expect(queue?.items.find((item) => item.name === "#12")).not.toHaveProperty("verifies");
    expect((await readQueueIn(versioned("13.0.0", NEW_QUEUE).docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))?.order).toBe(true);
    // 受けない前の版・版を読めない版・順番待ちの項目が無いとき・前の名前（ndf queue）の版では送らない
    expect(await readQueueIn(versioned("12.4.30", NEW_QUEUE).docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).not.toHaveProperty("order");
    const plain = fakeDocker((_c, command) => (isQueue(command) ? ok(NEW_QUEUE) : ok(RUNS)));
    expect(await readQueueIn(plain.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).not.toHaveProperty("order");
    const idle = versioned("12.4.31", { ...NEW_QUEUE, items: NEW_QUEUE.items.filter((item) => item.result !== "queued") });
    expect(await readQueueIn(idle.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).not.toHaveProperty("order");
    expect(idle.calls.some((call) => call.includes("--version"))).toBe(false);
    const refused: CommandResult = { code: 2, stdout: JSON.stringify({ cause: { kind: "invalid" } }), stderr: "" };
    const old = fakeDocker((_c, command) => (isVersion(command) ? ({ code: 0, stdout: "ndf 12.4.31\n", stderr: "" }) : isQueue(command) ? refused : command.includes("queue") ? ok(OLD_QUEUE) : ok(RUNS)));
    expect(await readQueueIn(old.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).not.toHaveProperty("order");
  });

  it("運用の Issue（handed）には、次の手順と行う人と理由を添え、秘密の形を伏せる。返さない前の NDF と形の違うものでは、項目だけを落とす（#2513）", async () => {
    const handed = (name: string, over: object) => ({ kind: "issue", name, repo: "/work/acme-app", result: "handed", reason: "次の手順", title: "ストアへ登録する", ...over });
    const token = `ghp_${"a".repeat(36)}`;
    const items = [
      handed("#101", { operation: { step: { number: 2, who: "human", text: "ストアで送信する", why: `本人の認証が必要\n${token}` }, together: [3, 2] } }),
      handed("#102", { operation: { step: null, together: [] } }),
      handed("#103", {}),
      handed("#104", { operation: { step: "2" } }),
    ];
    const docker = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...NEW_QUEUE, items }) : ok(RUNS)));
    const queue = await readQueueIn(docker.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    const found = (name: string) => queue?.items.find((item) => item.name === name);
    expect(found("#101")?.operation).toMatchObject({ step: { number: 2, who: "human", text: "ストアで送信する" }, together: [2, 3] });
    expect(found("#101")?.operation?.step?.why).toMatch(/^本人の認証が必要\n/);
    expect(JSON.stringify(queue)).not.toContain(token);
    expect(found("#102")?.operation).toEqual({ step: null, together: [] });
    for (const name of ["#103", "#104"]) {
      expect(found(name)).toMatchObject({ result: "handed" });
      expect(found(name)).not.toHaveProperty("operation");
    }
  });

  it("ほかのマシンが流している Issue（locked）には、ロックを持つマシンの今の工程だけを添え、マシンの名前は送らない（#1658）", async () => {
    const locked = (name: string, step: string | null) => ({ kind: "issue", name, repo: "/work/acme-app", result: "locked", reason: "他のマシン pc-2 が流している", title: null, position: null, holder: { machine: "pc-2", step, progressed_at: null } });
    const docker = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...NEW_QUEUE, items: [...NEW_QUEUE.items, locked("#6674", "merge"), locked("#6675", null)] }) : ok(RUNS)));
    const queue = await readQueueIn(docker.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.items.find((item) => item.name === "#6674")?.holder).toEqual({ step: "merge" });
    expect(queue?.items.find((item) => item.name === "#6675")?.holder).toEqual({ step: null });
    expect(queue?.items.find((item) => item.name === "#12")).not.toHaveProperty("holder");
  });

  it("流している項目と実行には、NDF のスロットの状態とマージの工程の中の今を、語のまま添える。返さない前の NDF では付けない（#1734）", async () => {
    const items = NEW_QUEUE.items.map((item) => (item.name === "#11" ? { ...item, slot: "held", merge_phase: "resolving_conflict" } : item));
    const runs = { ...RUNS, items: RUNS.items.map((run) => (run.name === "#11" ? { ...run, step: "merge", slot: "held", merge_phase: "resolving_conflict" } : run)) };
    const docker = fakeDocker((_c, command) => (isQueue(command) ? ok({ ...NEW_QUEUE, items }) : ok(runs)));
    const queue = await readQueueIn(docker.docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.items.find((item) => item.name === "#11")).toMatchObject({ slot: "held", merge_phase: "resolving_conflict" });
    expect(queue?.runs.find((run) => run.issue === 11)).toMatchObject({ slot: "held", merge_phase: "resolving_conflict" });
    expect(queue?.items.find((item) => item.name === "#12")).not.toHaveProperty("slot");
    expect(queue?.runs.find((run) => run.issue === 9)).not.toHaveProperty("merge_phase");
  });

  describe("コンテナの既定の場所が git の外（#905）", () => {
    const outside: CommandResult = { code: 1, stdout: JSON.stringify({ status: "stopped", items: [], metrics: {}, cause: { kind: "unknown", detail: "PlaceError: not a git repository" } }), stderr: "" };
    const refused: CommandResult = { code: 2, stdout: JSON.stringify({ cause: { kind: "invalid" } }), stderr: "" };
    /** リポジトリへ移ってから打った `ndf` だけに `answer` が答え、既定の場所で打った `ndf` は失敗する */
    const inRepo = (answer: (command: readonly string[]) => CommandResult) =>
      fakeDocker((_c, command) => (command[0] === "ndf" || (command[2]?.includes("exec ndf") && !command[2].startsWith('cd "/work/$ND_RELAY_CONTAINER_NAME"')) ? outside : answer(command))).docker;
    const read = async (docker: CommandRunner) => {
      const reasons: string[] = [];
      return { queue: await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, (reason) => reasons.push(reason)), reasons };
    };

    it("リポジトリの中で打ち、キューの Issue・上限・名前が届く", async () => {
      const { queue, reasons } = await read(inRepo((command) => (isQueue(command) ? ok(NEW_QUEUE) : ok(RUNS))));
      expect(queue).toMatchObject({ command: "supervisor", concurrency: 2, items: [{ name: "#11" }, { name: "#12" }, { name: "#13" }] });
      expect(queue).not.toHaveProperty("unread");
      expect(reasons).toEqual([]);
    });

    it("前の名前（ndf queue）へ落ちても、リポジトリの中で打つ", async () => {
      const { queue } = await read(inRepo((command) => (isQueue(command) ? refused : command.includes("queue") ? ok(OLD_QUEUE) : ok(RUNS))));
      expect(queue).toMatchObject({ command: "queue", items: [{ name: "#11" }, {}, {}] });
      expect(queue).not.toHaveProperty("unread");
    });

    it.each([
      ["NDF が失敗した", outside, "supervisor:unknown"],
      ["JSON でない", { code: 0, stdout: "", stderr: "" }, "supervisor:not_json"],
      ["終了コードだけ", { code: 127, stdout: "", stderr: "" }, "supervisor:exit_127"],
      ["形が違う", ok({}), "supervisor:shape"],
    ])("キューだけを読めなければ（%s）、古い NDF と分けて印を付け、理由の種類を渡す", async (_name, failed, reason) => {
      const { queue, reasons } = await read(inRepo((command) => (isQueue(command) ? failed : ok(RUNS))));
      expect(queue).toMatchObject({ unread: true, items: [] });
      expect(queue?.runs.map((r) => r.issue)).toEqual([11, 9, 5]);
      expect(reasons).toEqual([reason]);
    });

    it("同じ失敗が続く間は理由を 1 回だけ渡し、一度読めた後の失敗はまた渡す", async () => {
      const facts = newIssueFacts();
      const reasons: string[] = [];
      for (const failed of [true, true, false, true]) {
        const docker = inRepo((command) => (isQueue(command) ? (failed ? outside : ok(NEW_QUEUE)) : ok(RUNS)));
        await readQueueIn(docker, "nd-ses_a", NOW, facts, AS_IS, (reason) => reasons.push(`${failed} ${reason}`));
        reasons.push("次");
      }
      expect(reasons).toEqual(["true supervisor:unknown", "次", "次", "次", "true supervisor:unknown", "次"]);
    });

    it("実行だけを読めなくても印を付ける。始めていない実行があるかが分からないため", async () => {
      const { queue, reasons } = await read(inRepo((command) => (isQueue(command) ? ok(NEW_QUEUE) : command.includes("run") ? outside : ok({}))));
      expect(queue).toMatchObject({ command: "supervisor", unread: true, runs: [] });
      expect(reasons).toEqual(["run:unknown"]);
    });

    it("リポジトリに入れないことを、名前を知らない古い NDF と取り違えない", async () => {
      // 決まった 1 行のシェルを、本物の sh で、リポジトリの無い所で打つ
      const docker: CommandRunner = async ([, , command = "", ...args]) => {
        const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8", env: { PATH: process.env["PATH"], ND_RELAY_CONTAINER_NAME: "nd-905-no-such-repository" } });
        return { code: status ?? 1, stdout, stderr };
      };
      const { queue, reasons } = await read(docker);
      expect(queue).toBeNull();
      expect(reasons).toEqual(["supervisor:exit_1", "run:exit_1"]);
    });
  });

  it("まだ始めていない実行を、並び順と題を添えて送る（#869）", async () => {
    // NDF 12.4.0 の `ndf run --status` の形。並び順は始めていない実行だけが持つ
    const waiting = (issue: number, position: number) => ({ kind: "issue", name: `#${issue}`, result: "queued", step: null, reason: `${position} 番目`, mode: null, pr: null, usd: 0, started_at: null, position, updated_at: "2026-12-14T09:00:00+00:00" });
    const { docker } = fakeDocker((_c, command) => {
      if (isQueue(command)) return ok({ ...OLD_QUEUE, items: [], metrics: { status_version: 1, state: "running", repos: [] } });
      return ok({ items: [RUNS.items[0], waiting(529, 2), waiting(539, 1)] });
    });
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue?.runs.map((r) => [r.issue, r.result, r.position, r.title])).toEqual([
      [11, "running", undefined, "題 11"],
      [529, "queued", 2, "題 529"],
      [539, "queued", 1, "題 539"],
    ]);
  });

  it("ndf supervisor を知らない版では計画の無いキューにし、実行だけを返す", async () => {
    const refused: CommandResult = { code: 2, stdout: "", stderr: "usage: ndf ..." };
    const { docker } = fakeDocker((_c, command) => (isQueue(command) || command.includes("queue") ? refused : ok(RUNS)));
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue).toMatchObject({ status_version: "none", state: null, items: [] });
    expect(queue).not.toHaveProperty("unread");
    expect(queue?.runs.map((r) => r.issue)).toEqual([11, 9, 5]);
  });

  it("計画に題の無い実行は、GitHub から読んだ題を添える。秘密らしい値は伏せ、覚えている題は次から読まない", async () => {
    const { docker, calls } = fakeDocker((_c, command) => {
      if (isQueue(command)) return ok(NEW_QUEUE);
      return detailOf(command) === null ? ok({ ...RUNS, items: [...RUNS.items, { ...RUNS.items[0], name: "#8" }] }) : ok(progressOf(11));
    }, { issue: (n) => ({ title: `題 ${n} ${SECRET}` }) });
    const facts = newIssueFacts();
    facts.titles.set(8, "一覧を直す");
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, facts, AS_IS, ignore);
    expect(Object.fromEntries((queue?.runs ?? []).map((r) => [r.issue, r.title]))).toEqual({ 11: "ログインを直す", 8: "一覧を直す", 9: "[redacted]", 5: "[redacted]" });
    // 計画に題がある #11 と、覚えている #8 は読まない
    expect(askedBy(calls.splice(0))).toEqual([[9, 5]]);
    await readQueueIn(docker, "nd-ses_a", NOW, facts, AS_IS, ignore);
    expect(askedBy(calls)).toEqual([]);
  });

  describe("計画から消えた実行の題と、まとめての読み取り（#2277）", () => {
    const run = (issue: number, result: string) => ({ kind: "issue", name: `#${issue}`, result, step: "close", reason: null, pr: null, usd: 0, started_at: null, updated_at: "2026-12-14T09:30:00+00:00" });
    const NO_ITEMS = { ...OLD_QUEUE, items: [] };
    const titles = (queue: Awaited<ReturnType<typeof readQueueIn>>) => Object.fromEntries(queue!.runs.map((r) => [r.issue, r.title]));
    const noReply = (): CommandResult => ({ code: 1, stdout: "", stderr: "gh: HTTP 502" });

    it("計画から消えた実行（完了・中断・失敗）に、計画にあったときの題を出す。GitHub を読めなくてもよく、起動し直した後の最初の値からも出る", async () => {
      const planned = { ...OLD_QUEUE, items: [1, 2, 3].map((n) => ({ kind: "issue", name: `#${n}`, repo: "/work/acme-app", result: "running", reason: null, title: `計画の題 ${n}` })) };
      const facts = newIssueFacts();
      const before = fakeDocker((_c, command) => (isQueue(command) ? ok(planned) : ok({ items: [1, 2, 3].map((n) => run(n, "running")) })), noReply);
      await readQueueIn(before.docker, "nd-ses_a", NOW, facts, AS_IS, ignore);
      // 計画に題がある Issue は GitHub に尋ねない
      expect(askedBy(before.calls)).toEqual([]);
      const after = fakeDocker((_c, command) => (isQueue(command) ? ok(NO_ITEMS) : ok({ items: [run(1, "done"), run(2, "stopped_by_user"), run(3, "stopped")] })), noReply);
      const want = { 1: "計画の題 1", 2: "計画の題 2", 3: "計画の題 3" };
      expect(titles(await readQueueIn(after.docker, "nd-ses_a", NOW, facts, AS_IS, ignore))).toEqual(want);
      const restarted = newIssueFacts(savedTitlesFile.parse(JSON.parse(JSON.stringify({ ses_a: titlesToSave(facts) })))["ses_a"]);
      expect(titles(await readQueueIn(after.docker, "nd-ses_a", NOW, restarted, AS_IS, ignore))).toEqual(want);
    });

    it("計画に 1 度も無かった実行が 30 件あっても、1 回の読み取りで全部の題と、止まった実行の片付いた印がそろう。問い合わせは 1 回", async () => {
      const items = Array.from({ length: 30 }, (_, i) => run(i + 1, i < 10 ? "stopped_by_user" : "done"));
      const { docker, calls } = fakeDocker((_c, command) => (isQueue(command) ? ok(NO_ITEMS) : ok({ items })), { issue: (n) => ({ title: `題 ${n}`, state: "CLOSED" }) });
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(titles(queue)).toEqual(Object.fromEntries(items.map((_, i) => [i + 1, `題 ${i + 1}`])));
      expect(queue!.runs.filter((r) => r.settled === true)).toHaveLength(10);
      expect(askedBy(calls)).toHaveLength(1);
    });

    it("計画の項目に題が無ければ（前の NDF・足した直後）、GitHub の題を添える", async () => {
      const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(OLD_QUEUE) : ok({ items: [] })));
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(queue!.items.map((i) => [i.name, i.title])).toEqual([["#11", "題 11"], ["#12", "題 12"], ["minor", null]]);
    });

    it("見つからない Issue が混ざっても、ほかの題は出し、見つからないものは 5 分の間は読み直さない", async () => {
      const { docker, calls } = fakeDocker((_c, command) => (isQueue(command) ? ok(NO_ITEMS) : ok({ items: [run(1, "done"), run(2, "done")] })), { issue: (n) => (n === 2 ? null : { title: "あるもの" }) });
      const facts = newIssueFacts();
      const reasons: string[] = [];
      const read = (at: number) => readQueueIn(docker, "nd-ses_a", at, facts, AS_IS, (reason) => reasons.push(reason));
      expect(titles(await read(NOW))).toEqual({ 1: "あるもの", 2: null });
      await read(NOW + 60_000);
      expect(askedBy(calls)).toEqual([[1, 2]]);
      await read(NOW + 5 * 60_000);
      expect(askedBy(calls)).toEqual([[1, 2], [2]]);
      // 続く間は 1 回だけ渡す
      expect(reasons).toEqual(["issue:not_found"]);
    });

    it.each<[string, CommandResult, string]>([
      ["HTTP の失敗", { code: 1, stdout: "", stderr: `gh: HTTP 502 ${SECRET}` }, "issue:http_502"],
      ["ログインが無い", { code: 4, stdout: "", stderr: "gh auth login を打つ" }, "issue:exit_4"],
      ["回数の上限", { code: 1, stdout: JSON.stringify({ data: null, errors: [{ type: "RATE_LIMITED", message: SECRET }] }), stderr: "" }, "issue:rate_limited"],
    ])("読めなかった理由は種類だけを渡し、次の回に読み直す（%s）", async (_name, reply, reason) => {
      const { docker, calls } = fakeDocker((_c, command) => (isQueue(command) ? ok(NO_ITEMS) : ok({ items: [run(1, "done")] })), () => reply);
      const facts = newIssueFacts();
      const reasons: string[] = [];
      for (const at of [NOW, NOW + 60_000]) await readQueueIn(docker, "nd-ses_a", at, facts, AS_IS, (one) => reasons.push(one));
      expect(reasons).toEqual([reason]);
      expect(askedBy(calls)).toHaveLength(2);
    });
  });

  it("サブリポジトリを取得か計画へ加えられない理由を、リポジトリごとに送る。記録が無くなれば載せない（#3684）", async () => {
    let marks = ['{"repository":"acme/api","code":"clone_failed","at":"2026-12-14T09:30:00Z"}', '{"repository":"acme/docs","code":"join_failed","at":"2026-12-14T09:31:00Z"}'];
    const { docker } = fakeDocker((_c, command) => {
      if (command.some((part) => part.includes("sub-problem-"))) return { code: 0, stdout: `${marks.join("\n")}\n`, stderr: "" };
      return isQueue(command) ? ok({ ...OLD_QUEUE, items: [] }) : ok({ items: [] });
    });
    const read = async () => (await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))!;
    expect((await read()).sub_problems).toEqual([
      { repository: "acme/api", code: "clone_failed", at: "2026-12-14T09:30:00.000Z" },
      { repository: "acme/docs", code: "join_failed", at: "2026-12-14T09:31:00.000Z" },
    ]);
    marks = marks.slice(1);
    expect((await read()).sub_problems).toMatchObject([{ repository: "acme/docs" }]);
    marks = [];
    expect(await read()).not.toHaveProperty("sub_problems");
  });

  it("セッションの停止で止めた実行と、Issue が閉じたか PR がマージされた実行に印を付ける。状態は 5 分の間は読み直さない（#865）", async () => {
    const at = "2026-12-14T09:30:00.123456+00:00";
    const run = (issue: number, over: object) => ({ kind: "issue", name: `#${issue}`, result: "lost", step: "merge", reason: null, pr: null, usd: 1, started_at: null, updated_at: at, ...over });
    const items = [run(1, { pr: 10 }), run(2, {}), run(3, { pr: 30 }), run(4, { result: "stopped_by_user" }), run(5, { result: "stopped_by_user" }), run(6, { result: "running" })];
    // #5 は、区切った後に人がもう一度動かしてから止めた
    const marks = [{ name: "#4", updated_at: at }, { name: "#5", updated_at: "2026-12-14T08:00:00+00:00" }].map((m) => JSON.stringify(m));
    const { docker, calls } = fakeDocker((_c, command) => {
      if (isQueue(command)) return ok({ ...OLD_QUEUE, items: [] });
      if (command.some((part) => part.includes("runs-interrupted"))) return { code: 0, stdout: `${marks.join("\n")}\n{壊れた行\n`, stderr: "" };
      return ok({ items });
    }, { issue: (n) => ({ title: `題 ${n}`, state: n === 2 ? "CLOSED" : "OPEN" }), pull: (pr) => (pr === 10 ? "MERGED" : "CLOSED") });
    const facts = newIssueFacts();
    const asked = () => askedBy(calls.splice(0)).map((one) => one.sort());
    const read = async (nowMs: number) => Object.fromEntries((await readQueueIn(docker, "nd-ses_a", nowMs, facts, AS_IS, ignore))!.runs.map((r) => [r.issue, [r.interrupted === true, r.settled]]));
    // 済んでいないと読めた実行は false、止まった実行でない #6 は状態を読まないので付けない（#1307）
    const want = { 1: [false, true], 2: [false, true], 3: [false, false], 4: [true, false], 5: [false, false], 6: [false, undefined] };
    expect(await read(NOW)).toEqual(want);
    expect(asked()).toEqual([[1, 2, 3, 4, 5, 6]]);
    expect(await read(NOW + 60_000)).toEqual(want);
    expect(asked()).toEqual([]);
    await read(NOW + 5 * 60_000);
    // 題を覚えた #6 は、止まっていないので読み直さない
    expect(asked()).toEqual([[1, 2, 3, 4, 5]]);
  });

  it("計画が待たせている Issue（ラベル ndf: waiting か ndf: watch）の止まった実行に held を付け、会話へ頼む失敗にしない（#1864）", async () => {
    const at = "2026-12-14T09:30:00+00:00";
    const items = [1, 2, 3].map((issue) => ({ kind: "issue", name: `#${issue}`, result: "stopped", step: "check", reason: "検査が落ちた", pr: null, usd: 1, started_at: null, updated_at: at }));
    const labels: Record<number, string[]> = { 1: ["bug", "ndf: waiting"], 2: ["ndf: watch"], 3: ["bug"] };
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(OLD_QUEUE) : ok({ items })), { issue: (n) => ({ title: `題 ${n}`, labels: labels[n] ?? [] }) });
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    expect(queue!.runs.map((r) => [r.issue, r.settled, r.held])).toEqual([
      [1, false, true],
      [2, false, true],
      [3, false, undefined],
    ]);
    // 期限を過ぎても、待たせていない #3 だけを会話へ頼む
    expect(queueFailures({ ...queue!, state: null }, NOW + 3_600_000).map(({ name }) => name)).toEqual(["#3"]);
  });

  it("再起動した直後は、Issue と PR の状態を読めた実行だけに settled を付け、読めていない実行は会話へ頼む失敗にしない（#1307）", async () => {
    const at = "2026-12-14T09:30:00+00:00";
    // 7 件の止まった実行。#3 は見つからず、#7 は PR を指す番号で、ほかの Issue は閉じている
    const items = [1, 2, 3, 4, 5, 6, 7].map((issue) => ({ kind: "issue", name: `#${issue}`, result: "stopped", step: "check", reason: "AI が何も変えなかった", pr: null, usd: 1, started_at: null, updated_at: at }));
    const { docker } = fakeDocker((_c, command) => (isQueue(command) ? ok(OLD_QUEUE) : ok({ items })), { issue: (n) => (n === 3 ? null : { title: `題 ${n}`, state: "CLOSED", ...(n === 7 ? { pull: "MERGED" } : {}) }) });
    // 再起動の直後なので、覚えている値は無い
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    const settled = Object.fromEntries(queue!.runs.map((r) => [r.issue, r.settled]));
    expect(Object.values(settled).filter((value) => value === true)).toHaveLength(6);
    expect(settled[3]).toBeUndefined();
    // 閉じた Issue の止まりは、読めたものも読めていないものも、会話へ頼まない
    expect(queueFailures(queue!, NOW + 3_600_000)).toEqual([]);
  });

  describe("セッションの停止の途中で読む（#886）", () => {
    const FIRST = "2026-12-14T09:30:00+00:00";
    const LAST = "2026-12-14T09:30:02+00:00";
    const stopped = (name: string, updated_at = FIRST) => ({ kind: "issue", name, result: "stopped_by_user", step: "build", reason: null, pr: null, usd: 1, started_at: null, updated_at });
    const step_progress = [{ id: "build", label: "AI がコードを書く", state: "failed", seconds: 1, retries: 0 }];
    const refused: CommandResult = { code: 2, stdout: "", stderr: "" };
    /** marks は印の記録を読んだ結果 */
    const read = (marks: CommandResult) => {
      const { docker } = fakeDocker((_c, command) => {
        if (command.some((part) => part.includes("runs-interrupted"))) return marks;
        if (isQueue(command) || command.includes("queue")) return refused;
        const issue = detailOf(command);
        return ok({ items: issue === null ? [stopped("#1"), stopped("#2")] : [{ ...stopped(`#${issue}`), step_progress }] });
      });
      return readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    };

    it.each([
      ["止めた直後で、最終更新の付いた印がまだ無い", { name: "#1" }],
      ["状態を読んだ後に最終更新が進み、その値で印が付いた", { name: "#1", updated_at: LAST }],
    ])("%s: 停止で止めた実行だけを中断とし、止まった工程の名前を添える", async (_name, mark) => {
      const queue = await read({ code: 0, stdout: `${JSON.stringify(mark)}\n`, stderr: "" });
      expect(queue?.runs.map((r) => [r.issue, r.interrupted === true, r.steps?.[0]?.label])).toEqual([
        [1, true, "AI がコードを書く"],
        [2, false, "AI がコードを書く"],
      ]);
    });

    it("再開で続きを始められなかった理由を、伏せて、まだ止まっている実行にだけ添える（#932）", async () => {
      const problem = (name: string, updated_at: string) => JSON.stringify({ name, updated_at, problem: `tmux がない\n${SECRET}` });
      const queue = await read({ code: 0, stdout: `${JSON.stringify({ name: "#1", updated_at: FIRST })}\n${problem("#1", FIRST)}\n${problem("#2", "2026-12-14T08:00:00+00:00")}\n`, stderr: "" });
      expect(queue?.runs.map((r) => [r.issue, r.interrupted === true, r.continue_problem])).toEqual([
        [1, true, "tmux がない\n[redacted]"],
        [2, false, undefined],
      ]);
    });

    it("再開で待ちに戻せなかった実行（始められずに失敗の行になった）にも、理由を添える（#946）", async () => {
      const { docker } = fakeDocker((_c, command) => {
        if (command.some((part) => part.includes("runs-interrupted"))) return { code: 0, stdout: `${JSON.stringify({ name: "#3", updated_at: LAST, problem: "tmux がない" })}\n`, stderr: "" };
        if (isQueue(command) || command.includes("queue")) return refused;
        const issue = detailOf(command);
        return ok({ items: [{ ...stopped("#3", LAST), result: "stopped", ...(issue === null ? {} : { step_progress }) }] });
      });
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(queue?.runs.map((r) => [r.issue, r.result, r.interrupted === true, r.continue_problem])).toEqual([[3, "stopped", false, "tmux がない"]]);
    });

    it("別の PC から移したときに記録を戻せず、一覧に無い実行を、始め直しが要る止まった実行として出す。始め直したら出さない（#2349）", async () => {
      const marks = ["#1", "#7"].map((name) => JSON.stringify({ name, updated_at: FIRST, problem: "始め直しが必要です", restart: true })).join("\n");
      const { docker } = fakeDocker(
        (_c, command) => {
          if (command.some((part) => part.includes("runs-interrupted"))) return { code: 0, stdout: marks, stderr: "" };
          if (isQueue(command) || command.includes("queue")) return refused;
          return ok({ items: [{ ...stopped("#1", LAST), result: "running" }] });
        },
        { issue: (n) => ({ title: `題 ${n}` }) },
      );
      const facts = newIssueFacts();
      const read = async (at: number) => (await readQueueIn(docker, "nd-ses_a", at, facts, AS_IS, ignore))?.runs.map((r) => [r.issue, r.result, r.continue_problem, r.title, r.settled]);
      expect(await read(NOW)).toEqual([[1, "running", undefined, "題 1", undefined], [7, "stopped", "始め直しが必要です", null, undefined]]);
      // 題と、Issue が片付いたかは、次に読む回で付く
      expect((await read(NOW + 60_000))?.[1]).toEqual([7, "stopped", "始め直しが必要です", "題 7", false]);
    });

    it("印を読む前にコンテナが止まれば送らず、前の値（実行中）を保つ", async () => {
      expect(await read({ code: 1, stdout: "", stderr: "container is not running" })).toBeNull();
    });
  });

  it("止めた実行が新しくて多くても、動いている実行の経過を先に読む（#886）", async () => {
    const items = [...[1, 2, 3, 4, 5].map((n) => ({ ...RUNS.items[0], name: `#${n}`, result: "stopped_by_user", updated_at: "2026-12-14T09:50:00+00:00" })), RUNS.items[0]];
    const { docker, calls } = fakeDocker((_c, command) => (isQueue(command) ? ok(OLD_QUEUE) : ok({ items })));
    await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    const read = calls.map((c) => detailOf(c)).filter((n) => n !== null);
    expect(read).toHaveLength(5);
    expect(read).toContain(11);
  });

  describe("詳細を開いた実行の工程ごとの経過（#1371）", () => {
    const runOf = (n: number, result: string) => ({ ...RUNS.items[0], name: `#${n}`, result, updated_at: "2026-12-14T09:50:00+00:00" });
    const step_progress = [{ id: "build", label: "コードを書く", state: "done", seconds: 600, retries: 1 }];
    /** 一覧は items を返し、1 件を指したら、unsupported に無い番号だけ step_progress を付けて返す */
    const dockerOf = (items: readonly object[], unsupported: readonly number[] = []) =>
      fakeDocker((_c, command) => {
        const issue = detailOf(command);
        if (isQueue(command)) return ok(OLD_QUEUE);
        if (issue === null) return ok({ items });
        const item = items.find((i) => (i as { name: string }).name === `#${issue}`);
        return ok({ items: item === undefined ? [] : [unsupported.includes(issue) ? item : { ...item, step_progress }] });
      });
    const detailed = (calls: Calls) => calls.map((c) => detailOf(c)).filter((n) => n !== null);

    it("動いている実行が 6 件以上あっても、詳細を開いた 1 件の経過を読み、打つ数は上限の 5 件を超えない", async () => {
      const items = [...[1, 2, 3, 4, 5, 6].map((n) => runOf(n, "running")), runOf(40, "done")];
      const { docker, calls } = dockerOf(items);
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore, undefined, { repo: "acme-app", issue: 40 });
      expect(detailed(calls)).toHaveLength(5);
      expect(detailed(calls)[0]).toBe(40);
      expect(queue?.runs.find((r) => r.issue === 40)).toMatchObject({ steps: [{ id: "build", retries: 1 }] });
      expect(queue?.runs.find((r) => r.issue === 40)?.steps_missing).toBeUndefined();
    });

    it("詳細を開いていなければ、周期の読み取りで打つ数は上限の 5 件のままで、読まなかった実行は not_read にする", async () => {
      const items = [...[1, 2, 3, 4, 5, 6].map((n) => runOf(n, "running")), runOf(40, "done")];
      const { docker, calls } = dockerOf(items);
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(detailed(calls)).toHaveLength(5);
      expect(detailed(calls)).not.toContain(40);
      expect(queue?.runs.filter((r) => r.steps === null).map((r) => [r.issue, r.steps_missing])).toEqual(expect.arrayContaining([[40, "not_read"]]));
    });

    it.each(["done", "partial", "verifying", "waiting_on"])("%s の実行も、詳細を開くと経過を読む", async (result) => {
      const { docker, calls } = dockerOf([runOf(11, "running"), runOf(40, result)]);
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore, undefined, { repo: "acme-app", issue: 40 });
      expect(detailed(calls)).toEqual([40, 11]);
      expect(queue?.runs.find((r) => r.issue === 40)).toMatchObject({ result, steps: [{ id: "build" }] });
    });

    it("1 件を指して読めて step_progress が無いときだけ unsupported にし、読めなかったときは not_read にする", async () => {
      const items = [runOf(11, "running"), runOf(12, "running")];
      const { docker } = fakeDocker((_c, command) => {
        const issue = detailOf(command);
        if (isQueue(command)) return ok(OLD_QUEUE);
        if (issue === null) return ok({ items });
        // #11 は項目を返さない NDF、#12 は打てなかった
        return issue === 11 ? ok({ items: [items[0]] }) : { code: 1, stdout: "", stderr: "" };
      });
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(queue?.runs.map((r) => [r.issue, r.steps, r.steps_missing]).sort()).toEqual([
        [11, null, "unsupported"],
        [12, null, "not_read"],
      ]);
    });

    it("ほかのリポジトリの同じ番号を、詳細を開いた実行と取り違えない", async () => {
      const items = [...[1, 2, 3, 4, 5].map((n) => runOf(n, "running")), runOf(40, "done")];
      const { docker, calls } = dockerOf(items);
      await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore, undefined, { repo: "other-app", issue: 40 });
      expect(detailed(calls)).not.toContain(40);
    });
  });

  describe("実行の会話の要約（#1458）", () => {
    // NDF 12.4.25 からの talks（talks.schema.json）の形。値は作り物
    const talk = (key: string, over: object = {}) => ({
      key,
      form: "secretary",
      arm: null,
      session: "0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e",
      transcript: "/work/.nd/home/.claude/projects/-work-acme-app/0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e.jsonl",
      relay: "secretary-run-acme-app-11",
      started_at: "2026-12-14T09:00:00+00:00",
      ended_at: null,
      keep_until: null,
      calls: [
        { step: "design", at: "2026-12-14T09:00:00+00:00", usd: 0.1, fallback: null, reset: null },
        { step: "build", at: "2026-12-14T09:10:00+00:00", usd: 0.2, fallback: null, reset: null },
        { step: "design", at: "2026-12-14T09:20:00+00:00", usd: 0.1, fallback: null, reset: null },
      ],
      ...over,
    });
    const run11 = { ...RUNS.items[0], name: "#11" };
    const dockerOf = (queue: object, detail: object) =>
      fakeDocker((_c, command) => (isQueue(command) ? ok(queue) : detailOf(command) === null ? ok({ items: [run11] }) : ok({ items: [detail] }))).docker;

    it("1 件を指して読んだ実行に、会話ごとの形・工程（重ねない）・時刻・記録が有るかを付け、会話ログのパスは送らない", async () => {
      const ended = talk("run:acme-app:11", { form: "resume", transcript: null, relay: null, ended_at: "2026-12-14T09:30:00+00:00", keep_until: "2026-12-28T09:30:00+00:00" });
      const queue = await readQueueIn(dockerOf(OLD_QUEUE, { ...run11, talks: [talk("run:acme-app:11"), ended] }), "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(queue?.runs[0]?.talks).toEqual([
        { form: "secretary", session: "0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e", steps: ["design", "build"], started_at: "2026-12-14T09:00:00.000Z", ended_at: null, keep_until: null, transcript: true, fallback: null },
        { form: "resume", session: "0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e", steps: ["design", "build"], started_at: "2026-12-14T09:00:00.000Z", ended_at: "2026-12-14T09:30:00.000Z", keep_until: "2026-12-28T09:30:00.000Z", transcript: false, fallback: null },
      ]);
      expect(JSON.stringify(queue)).not.toContain(".jsonl");
    });

    it("今の形へ替えた理由は、最後に替えた呼び出しのものを付ける", async () => {
      const calls = [
        { step: "build", at: "2026-12-14T09:10:00+00:00", usd: 0.2, fallback: "unavailable", reset: null },
        { step: "check", at: "2026-12-14T09:20:00+00:00", usd: 0.1, fallback: "untrusted", reset: null },
        { step: "close", at: "2026-12-14T09:30:00+00:00", usd: 0.1, fallback: null, reset: null },
      ];
      const queue = await readQueueIn(dockerOf(OLD_QUEUE, { ...run11, talks: [talk("run:acme-app:11", { calls })] }), "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(queue?.runs[0]?.talks?.[0]).toMatchObject({ steps: ["build", "check", "close"], fallback: "untrusted" });
    });

    it("talks を返さない NDF では null、1 件を指して読まなかった実行には付けない", async () => {
      const unsupported = await readQueueIn(dockerOf(OLD_QUEUE, run11), "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(unsupported?.runs[0]?.talks).toBeNull();
      const failed = fakeDocker((_c, command) => (isQueue(command) ? ok(OLD_QUEUE) : detailOf(command) === null ? ok({ items: [run11] }) : { code: 1, stdout: "", stderr: "" })).docker;
      const notRead = await readQueueIn(failed, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(notRead?.runs[0]).not.toHaveProperty("talks");
    });

    it("計画の判断の会話だけをキューに付け、形の違う会話は外し、渡したシークレットは伏せる", async () => {
      const masked = maskOf([SECRET]);
      const judge = talk("supervisor:acme-app:judge", { relay: "secretary-judge-acme-app", calls: [{ step: "judge", at: "2026-12-14T09:00:00+00:00", usd: 0.1, fallback: null, reset: null }] });
      const queue = { ...OLD_QUEUE, metrics: { ...OLD_QUEUE.metrics, talks: [judge, talk("run:acme-app:11"), { key: "supervisor:acme-app:judge", form: "resume" }, talk("supervisor:acme-app:judge", { session: SECRET })] } };
      const read = await readQueueIn(dockerOf(queue, run11), "nd-ses_a", NOW, newIssueFacts(), masked, ignore);
      expect(read?.talks?.map((t) => [t.form, t.steps])).toEqual([
        ["secretary", ["judge"]],
        ["secretary", ["design", "build"]],
      ]);
      expect(JSON.stringify(read)).not.toContain(SECRET);
    });

    it("talks を返さない NDF の計画には付けない", async () => {
      const read = await readQueueIn(dockerOf(OLD_QUEUE, run11), "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(read).not.toHaveProperty("talks");
    });

    it("会話ログのパスは送らずに、会話の ID ごとに置き場の下のパスを覚え、置き場の外のパスには outside の印を付ける", async () => {
      const facts = newIssueFacts();
      const outside = talk("run:acme-app:11", { session: "1a2b3c4d-0000-4000-8000-000000000001", transcript: "/tmp/elsewhere.jsonl" });
      const account = talk("run:acme-app:11", { session: "1a2b3c4d-0000-4000-8000-000000000002", transcript: "/work/.nd/home/.claude/ndf/accounts/g3/projects/-work-acme-app/1a2b3c4d-0000-4000-8000-000000000002.jsonl" });
      const queue = await readQueueIn(dockerOf(OLD_QUEUE, { ...run11, talks: [talk("run:acme-app:11"), outside, account] }), "nd-ses_a", NOW, facts, AS_IS, ignore);
      expect(queue?.runs[0]?.talks?.map((t) => t.outside ?? false)).toEqual([false, true, false]);
      expect([...facts.talkPaths]).toEqual([
        ["0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e", "-work-acme-app/0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e.jsonl"],
        ["1a2b3c4d-0000-4000-8000-000000000002", "-work-acme-app/1a2b3c4d-0000-4000-8000-000000000002.jsonl"],
      ]);
      expect(JSON.stringify(queue)).not.toContain(".jsonl");
    });

    it("置き場の下のパスへは、projects/ の下の 2 段で、上へたどる区切りの無いものだけを写す", () => {
      expect(talkPathOf("/home/u/.claude/projects/-work-x/abc-1.jsonl")).toBe("-work-x/abc-1.jsonl");
      expect(talkPathOf("/home/u/.claude/projects/../projects/-work-x/abc.jsonl")).toBeNull();
      expect(talkPathOf("relative/projects/-work-x/abc.jsonl")).toBeNull();
      expect(talkPathOf("/home/u/.claude/projects/abc.jsonl")).toBeNull();
      expect(talkPathOf("/home/u/.claude/projects/-work-x/abc.txt")).toBeNull();
    });
  });

  it("どちらも読めなければ null（送らず、前の値を保つ）", async () => {
    const docker: CommandRunner = async () => {
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    };
    expect(await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore)).toBeNull();
  });

  it("コンテナごとに別々に読み、ほかのコンテナの値を混ぜない", async () => {
    const { docker } = fakeDocker((container, command) => {
      if (!isQueue(command)) return ok({ items: [] });
      const name = container === "nd-ses_a" ? "#11" : "#21";
      return ok({ ...OLD_QUEUE, items: [{ kind: "issue", name, repo: "/work/acme-app", result: "running", reason: null }] });
    });
    const a = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
    const b = await readQueueIn(docker, "nd-ses_b", NOW, newIssueFacts(), AS_IS, ignore);
    expect(a?.items.map((i) => i.name)).toEqual(["#11"]);
    expect(b?.items.map((i) => i.name)).toEqual(["#21"]);
  });

  it("行と実行に、clone の origin から読んだ GitHub の owner/name を付ける。サブリポジトリは、そのリポジトリの origin を読み、1 度読めたら読み直さない（#1153）", async () => {
    const queueBody = { ...NEW_QUEUE, items: [...NEW_QUEUE.items, { kind: "issue", name: "#7", repo: "/work/acme-app/plugins", result: "queued", reason: null, title: "サブ", position: 2 }] };
    const origins: Readonly<Record<string, string>> = { "/work/acme-app": "https://github.com/acme/app.git", "/work/acme-app/plugins": "git@github.com:acme/plugins.git" };
    const isOrigins = (command: readonly string[]): boolean => command.some((part) => part.includes("remote get-url"));
    const { docker, calls } = fakeDocker((_c, command) => {
      if (isOrigins(command)) return { code: 0, stdout: command.slice(4).map((path) => origins[path] ?? "").join("\n") + "\n", stderr: "" };
      return isQueue(command) ? ok(queueBody) : detailOf(command) === null ? ok(RUNS) : ok(progressOf(detailOf(command) ?? 0));
    });
    const facts = newIssueFacts();
    const queue = await readQueueIn(docker, "nd-ses_a", NOW, facts, AS_IS, ignore);
    expect(queue?.items.map((i) => [i.name, i.repo, i.github])).toEqual([
      ["#11", "acme-app", "acme/app"],
      ["#12", "acme-app", "acme/app"],
      ["#13", "acme-app", "acme/app"],
      ["#7", "plugins", "acme/plugins"],
    ]);
    expect(queue?.runs.every((r) => r.github === "acme/app")).toBe(true);
    await readQueueIn(docker, "nd-ses_a", NOW, facts, AS_IS, ignore);
    expect(calls.filter(isOrigins)).toHaveLength(1);
  });

  it("origin の URL から owner/name だけを取り、資格情報を捨てる。GitHub でなければ null", () => {
    expect(githubOfOrigin("https://github.com/acme/app.git")).toBe("acme/app");
    expect(githubOfOrigin("https://x-access-token:secret@github.com/acme/app\n")).toBe("acme/app");
    expect(githubOfOrigin("ssh://git@github.com/acme/my.repo.git")).toBe("acme/my.repo");
    expect(githubOfOrigin("https://gitlab.com/acme/app.git")).toBeNull();
    expect(githubOfOrigin("")).toBeNull();
  });

  describe("同じセッションの supervisor が流すサブリポジトリ（#1147）", () => {
    // 主リポジトリは acme-app、サブリポジトリは acme-tools。同じ番号の Issue が両方にある
    const SUB_QUEUE = {
      metrics: { status_version: 1, state: "running", concurrency: 2, running: 2, repos: [{ repo: "/work/acme-app", priority: 1 }, { repo: "/work/acme-tools", priority: 2 }] },
      items: [
        { kind: "issue", name: "#11", repo: "/work/acme-app", result: "running", reason: null, title: "ログインを直す" },
        { kind: "issue", name: "#11", repo: "/work/acme-tools", result: "queued", reason: null, title: "ツールを足す", position: 1, waits: [{ kind: "slot" }] },
      ],
    };
    const runAt = (issue: number, result: string, minute: number) => ({ kind: "issue", name: `#${issue}`, result, step: "build", reason: null, pr: null, usd: 0, updated_at: `2026-12-14T09:${String(minute).padStart(2, "0")}:00+00:00` });
    const MAIN_RUNS = [runAt(11, "running", 50), runAt(12, "stopped", 40)];
    const SUB_RUNS = [runAt(11, "queued", 55), runAt(12, "stopped", 45), runAt(13, "stopped_by_user", 30)];
    /** サブリポジトリの作業場所で打ったときの、その場所。主リポジトリで打ったときは null */
    const placeOf = (command: readonly string[]): string | null => (command[2]?.startsWith('cd "$1"') === true ? (command[4] ?? null) : null);
    const TITLES: Record<string, string> = { "main#12": "主リポジトリの 12", "/work/acme-tools#12": "サブリポジトリの 12", "/work/acme-tools#13": "サブリポジトリの 13" };
    /** 中の sh を真似る。主リポジトリの作業場所をサブリポジトリとして指すと、主リポジトリだという印を返す */
    function subDocker(over: (place: string | null, command: readonly string[]) => CommandResult | null = () => null) {
      return fakeDocker((_c, command) => {
        const place = placeOf(command);
        const answer = over(place, command);
        if (answer !== null) return answer;
        if (isQueue(command)) return ok(SUB_QUEUE);
        if (place === "/work/acme-app") return ok({ items: [], main: true });
        // 止めた印は主リポジトリの #13 のもの。サブリポジトリの #13 には付けない
        if (command.some((part) => part.includes("runs-interrupted"))) return { code: 0, stdout: '{"name":"#13"}\n', stderr: "" };
        return ok({ items: place === null ? MAIN_RUNS : SUB_RUNS });
      }, { issue: (n, place) => ({ title: TITLES[`${place ?? "main"}#${n}`] ?? "", state: place !== null && n === 12 ? "CLOSED" : "OPEN" }) });
    }

    it("サブリポジトリの実行（実行中・順番待ち・止まったもの）を、その作業場所で読み、リポジトリの名前を付けて送る", async () => {
      const { docker } = subDocker();
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(queue?.runs.map((r) => [r.repo, r.issue, r.result])).toEqual([
        ["acme-tools", 11, "queued"],
        ["acme-app", 11, "running"],
        ["acme-tools", 12, "stopped"],
        ["acme-app", 12, "stopped"],
        ["acme-tools", 13, "stopped_by_user"],
      ]);
      // 場所の無い停止の記録は主リポジトリのものなので、サブリポジトリの同じ番号には中断の印を付けない
      expect(queue?.runs.find((r) => r.repo === "acme-tools" && r.issue === 13)?.interrupted).toBeUndefined();
    });

    describe("上限を超える計画の絞り方（#2625）", () => {
      const rows = (repo: string, from: number, count: number, result: string, over: (index: number) => object = () => ({})) =>
        Array.from({ length: count }, (_, index) => ({ kind: "issue", name: `#${from + index}`, repo: `/work/${repo}`, result, reason: null, title: "題", ...over(index) }));
      const placed = (index: number) => ({ position: index + 1, waits: [{ kind: "slot" }] });
      // 主リポジトリ 148 件・サブリポジトリ 23 件。NDF はリポジトリごとに並べて返す
      const MAIN_ITEMS = [...rows("acme-app", 1, 2, "running"), ...rows("acme-app", 100, 70, "queued", placed), ...rows("acme-app", 200, 60, "waiting_on"), ...rows("acme-app", 300, 6, "human_work"), ...rows("acme-app", 400, 10, "blocked")];
      const SUB_ITEMS = [...rows("acme-tools", 1, 4, "running"), ...rows("acme-tools", 100, 7, "queued", placed), ...rows("acme-tools", 200, 10, "waiting_on"), ...rows("acme-tools", 300, 2, "human_work")];
      const readPlanned = async (items: object[]) => {
        const { docker } = subDocker((_place, command) => (isQueue(command) ? ok({ ...SUB_QUEUE, items }) : null));
        return (await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))!;
      };
      const namesOf = (queue: Awaited<ReturnType<typeof readPlanned>>, repo: string, result: string) => queue.items.filter((i) => i.repo === repo && i.result === result).map((i) => i.name);
      const numbers = (from: number, count: number) => Array.from({ length: count }, (_, index) => `#${from + index}`);

      it("主リポジトリ 148 件・サブリポジトリ 23 件でも上限のまま、どちらの実行中・マージ後の確認待ちも残し、順番待ちを先頭から途切れずに残す", async () => {
        expect([MAIN_ITEMS.length, SUB_ITEMS.length]).toEqual([148, 23]);
        const queue = await readPlanned([...MAIN_ITEMS, ...SUB_ITEMS]);
        expect(queue.items).toHaveLength(60);
        expect(["running", "human_work", "queued"].map((result) => namesOf(queue, "acme-tools", result))).toEqual([numbers(1, 4), numbers(300, 2), numbers(100, 7)]);
        expect(["running", "human_work", "queued"].map((result) => namesOf(queue, "acme-app", result))).toEqual([numbers(1, 2), numbers(300, 6), numbers(100, 39)]);
        expect(queue.omitted).toEqual([
          { repo: "acme-app", result: "queued", count: 31 },
          { repo: "acme-app", result: "waiting_on", count: 60 },
          { repo: "acme-app", result: "blocked", count: 10 },
          { repo: "acme-tools", result: "waiting_on", count: 10 },
        ]);
      });

      it("NDF が見込みの順を返せば、その順に取る。見込みの順では先頭が入らないリポジトリも、先頭を残す", async () => {
        const queue = await readPlanned([...rows("acme-app", 100, 70, "queued", (index) => ({ ...placed(index), start_position: index + 1 })), ...rows("acme-tools", 100, 3, "queued", (index) => ({ ...placed(index), start_position: index + 71 }))]);
        expect([namesOf(queue, "acme-app", "queued"), namesOf(queue, "acme-tools", "queued")]).toEqual([numbers(100, 59), ["#100"]]);
        expect(queue.items.at(-1)).toMatchObject({ repo: "acme-tools", position: 1, start_position: 71 });
      });

      it("上限に収まる計画は、並びも中身も変えず、絞った数を付けない", async () => {
        const queue = await readPlanned(SUB_ITEMS);
        expect(queue.items.map((i) => i.name)).toEqual(SUB_ITEMS.map((i) => i.name));
        expect(queue).not.toHaveProperty("omitted");
      });

      describe("送る項目から外れた Issue の、前の止まり（#3595）", () => {
        // 順番待ちで上限を埋め、最後に並ぶ #900 を外す
        const CROWD = rows("acme-app", 100, 70, "queued", placed);
        const readStopped = async (last: object[]) => {
          const { docker } = subDocker((place, command) => {
            if (isQueue(command)) return ok({ ...SUB_QUEUE, items: [...CROWD, ...last] });
            return place === null && !command.some((part) => part.includes("runs-interrupted")) ? ok({ items: [runAt(900, "stopped", 40)] }) : null;
          });
          const queue = (await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))!;
          expect(queue.items).toHaveLength(60);
          expect(queue.items.some(({ name }) => name === "#900")).toBe(false);
          return { queue, asked: queueFailures(queue, NOW + 3_600_000).filter(({ repo }) => repo === "acme-app").map(({ name }) => name) };
        };

        it.each([
          ["待機（順番待ち）", "queued", { position: 71, waits: [{ kind: "slot" }] }],
          ["着手の条件待ち", "waiting_on", {}],
          ["先の Issue の完了待ち", "blocked", {}],
        ])("計画が%sに戻していれば held を付け、会話へ頼む失敗にしない", async (_name, result, over) => {
          const { queue, asked } = await readStopped(rows("acme-app", 900, 1, result, () => over));
          expect(queue.runs.find((run) => run.issue === 900)).toMatchObject({ result: "stopped", settled: false, held: true });
          expect(asked).toEqual([]);
        });

        it.each([
          ["計画に無い", []],
          ["同じ番号の別のリポジトリの Issue だけが計画で待っている", rows("acme-tools", 900, 1, "waiting_on")],
        ])("%s止まった実行は、held を付けず、今までどおり会話へ頼む", async (_name, last) => {
          const { queue, asked } = await readStopped(last);
          expect(queue.runs.find((run) => run.repo === "acme-app" && run.issue === 900)).not.toHaveProperty("held");
          expect(asked).toEqual(["#900"]);
        });
      });

      it("送らなかった Issue があるまま並べ替えても、ほかの Issue の順番は変わらない", async () => {
        const plan = numbers(100, 70);
        const sent = namesOf(await readPlanned(MAIN_ITEMS), "acme-app", "queued");
        const moved = [sent.at(-1)!, ...sent.slice(0, -1)];
        // NDF の `--order` の当てはめ方（ai-plugins の queue_order.py の apply_order）。渡した名前を、それらが占める位置へ渡した順で入れ直す
        const next = [...moved];
        const applied = plan.map((name) => (moved.includes(name) ? next.shift()! : name));
        expect(sent.length).toBeLessThan(plan.length);
        expect(applied).toEqual([...moved, ...plan.slice(sent.length)]);
      });
    });

    describe("停止の記録（#2450）", () => {
      const LATEST = "2026-12-14T09:59:00+00:00";
      const mark = (over: object) => JSON.stringify({ updated_at: LATEST, ...over });
      const marked = (...lines: string[]) => (_place: string | null, command: readonly string[]): CommandResult | null =>
        command.some((part) => part.includes("runs-interrupted")) ? { code: 0, stdout: [JSON.stringify({ main: "/work/acme-app" }), ...lines].join("\n"), stderr: "" } : null;
      const problems = (queue: Awaited<ReturnType<typeof readQueueIn>>) => queue?.runs.filter((r) => r.issue === 12).map((r) => [r.repo, r.continue_problem]);

      it("中断の印と、続きを始められなかった理由を、記録の clone の場所のリポジトリにだけ付ける。同じ番号を取り違えない", async () => {
        const { docker } = subDocker(marked(mark({ name: "#13", repo: "/work/acme-tools" }), mark({ name: "#12", repo: "/work/acme-tools", problem: "tmux がない" })));
        const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
        expect(queue?.runs.find((r) => r.repo === "acme-tools" && r.issue === 13)?.interrupted).toBe(true);
        expect(problems(queue)).toEqual([["acme-tools", "tmux がない"], ["acme-app", undefined]]);
      });

      it.each([
        ["場所の無い行（前の版が残したもの）", {}],
        ["主リポジトリの場所の行", { repo: "/work/acme-app" }],
      ])("%sは、主リポジトリの実行のものとして読む", async (_name, where) => {
        const { docker } = subDocker(marked(mark({ name: "#12", problem: "tmux がない", ...where })));
        expect(problems(await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))).toEqual([["acme-tools", undefined], ["acme-app", "tmux がない"]]);
      });

      it("計画に無いサブリポジトリも、停止で止めた実行があれば読んで中断を出す。計画に入った印は置かない", async () => {
        const answer = marked(mark({ name: "#13", repo: "/work/acme-tools" }));
        const { docker, calls } = subDocker((place, command) => (isQueue(command) ? ok({ metrics: { ...SUB_QUEUE.metrics, repos: [{ repo: "/work/acme-app", priority: 1 }] }, items: [SUB_QUEUE.items[0]] }) : answer(place, command)));
        const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
        expect(queue?.runs.filter((r) => r.interrupted === true).map((r) => [r.repo, r.issue])).toEqual([["acme-tools", 13]]);
        expect(queue?.runs.find((r) => r.issue === 11 && r.result === "running")?.repo).toBe("acme-app");
        expect(calls.some((command) => command.some((part) => part.includes("/.nd/planned-")))).toBe(false);
      });

      it("移したときに記録を戻せなかったサブリポジトリの実行も、そのリポジトリの止まった実行として出す", async () => {
        const { docker } = subDocker(marked(mark({ name: "#99", repo: "/work/acme-tools", problem: "始め直しが必要です", restart: true })));
        const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
        expect(queue?.runs.filter((r) => r.issue === 99).map((r) => [r.repo, r.result, r.continue_problem])).toEqual([["acme-tools", "stopped", "始め直しが必要です"]]);
      });

      describe("順番待ちだった実行を再開で始められず、NDF の一覧に無い（#2471）", () => {
        const [MAIN_AT, SUB_AT] = ["/work/acme-app", "/work/acme-tools"];
        const refused = (repo: string, number = 99) => mark({ name: `#${number}`, repo, problem: `${repo} の tmux がない\n${SECRET}` });
        const shown = (queue: Awaited<ReturnType<typeof readQueueIn>>) => queue?.runs.filter((r) => r.issue === 99).map((r) => [r.repo, r.result, r.interrupted === true, r.continue_problem]);
        const row = (repo: string) => [repo.slice("/work/".length), "stopped_by_user", true, `${repo} の tmux がない\n[redacted]`];
        /** 一覧に #99 が、そのリポジトリでだけ出ている */
        const listedAt = (listed: string | null, over: object, ...lines: string[]) => (place: string | null, command: readonly string[]): CommandResult | null => {
          const answer = marked(...lines)(place, command);
          if (answer !== null || isQueue(command) || !command.includes("--status") || place === MAIN_AT || (place ?? MAIN_AT) !== listed) return answer;
          return ok({ items: [...(place === null ? MAIN_RUNS : SUB_RUNS), { kind: "issue", name: "#99", step: null, reason: null, pr: null, usd: 0, updated_at: LATEST, ...over }] });
        };

        it.each([
          ["主リポジトリ", [MAIN_AT]],
          ["サブリポジトリ", [SUB_AT]],
          ["同じ番号の両方", [MAIN_AT, SUB_AT]],
        ])("%sの中断の行を、番号と伏せた理由を添えて作る", async (_name, repos) => {
          const { docker } = subDocker(marked(...repos.map((repo) => refused(repo))));
          expect(shown(await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))).toEqual(repos.map(row));
        });

        it.each([
          ["順番を待っている", { result: "queued" }],
          ["終わって 7 日を過ぎ、送らなくなった", { result: "done", updated_at: "2026-12-01T00:00:00+00:00" }],
        ])("後で始まり、%s実行には作らず、ほかのリポジトリの同じ番号の行は残す", async (_name, over) => {
          const { docker } = subDocker(listedAt(SUB_AT, over, refused(MAIN_AT), refused(SUB_AT)));
          const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
          expect(shown(queue)?.filter(([, , interrupted]) => interrupted)).toEqual([row(MAIN_AT)]);
        });

        it("送る実行が上限まであっても、作った行を落とさない", async () => {
          const many = Array.from({ length: QUEUE_RUNS_MAX + 5 }, (_, n) => ({ kind: "issue", name: `#${200 + n}`, result: "done", step: "close", reason: null, pr: null, usd: 0, updated_at: LATEST }));
          const answer = marked(refused(MAIN_AT));
          const { docker } = subDocker((place, command) => answer(place, command) ?? (!isQueue(command) && place === null && command.includes("--status") ? ok({ items: many }) : null));
          const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
          expect(queue?.runs).toHaveLength(QUEUE_RUNS_MAX);
          expect(shown(queue)).toEqual([row(MAIN_AT)]);
        });
      });
    });

    it("サブリポジトリの Issue の題と状態は、そのリポジトリの中の gh で読み、主リポジトリの同じ番号と取り違えない", async () => {
      const { docker, calls } = subDocker();
      const facts = newIssueFacts();
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, facts, AS_IS, ignore);
      const byKey = new Map(queue?.runs.map((r) => [`${r.repo}#${r.issue}`, r]));
      expect(["acme-app#12", "acme-tools#12", "acme-tools#13"].map((key) => [byKey.get(key)?.title, byKey.get(key)?.settled])).toEqual([
        ["主リポジトリの 12", false],
        ["サブリポジトリの 12", true],
        ["サブリポジトリの 13", false],
      ]);
      // 計画に題がある Issue は読まない。問い合わせはリポジトリごとに 1 回
      const askedAt = (all: Calls) => all.flatMap((c) => { const asked = askedIn(c); return asked === null ? [] : [`${placeOf(c.slice(2)) ?? "main"}#${asked.join(",")}`]; }).sort();
      expect(askedAt(calls)).toEqual(["/work/acme-tools#12,13", "main#12"]);
      // 読めた題は、リポジトリごとに覚え、起動し直しても取り違えない
      const again = subDocker();
      const restarted = await readQueueIn(again.docker, "nd-ses_a", NOW, newIssueFacts(titlesToSave(facts)), AS_IS, ignore);
      expect(restarted?.runs.filter((r) => r.issue === 12).map((r) => [r.repo, r.title]).sort()).toEqual([["acme-app", "主リポジトリの 12"], ["acme-tools", "サブリポジトリの 12"]]);
    });

    it("サブリポジトリを読めなくても、主リポジトリの分は印を付けずに送り、読めなかったことをログに残す", async () => {
      const { docker } = subDocker((place) => (place === "/work/acme-tools" ? { code: 1, stdout: "", stderr: "" } : null));
      const reasons: string[] = [];
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, (reason) => reasons.push(reason));
      expect(queue?.unread).toBeUndefined();
      expect(queue?.runs.map((r) => [r.repo, r.issue])).toEqual([
        ["acme-app", 11],
        ["acme-app", 12],
      ]);
      expect(reasons).toEqual(["run:acme-tools:exit_1"]);
    });

    it("1 つのリポジトリだけを流すセッションでは、サブリポジトリとして打たない", async () => {
      const { docker, calls } = subDocker((_place, command) => (isQueue(command) ? ok({ ...SUB_QUEUE, metrics: { ...SUB_QUEUE.metrics, repos: [{ repo: "/work/acme-app", priority: 1 }] }, items: SUB_QUEUE.items.slice(0, 1) }) : null));
      const queue = await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore);
      expect(calls.some((c) => placeOf(c.slice(2)) !== null)).toBe(false);
      expect(new Set(queue?.runs.map((r) => r.repo))).toEqual(new Set(["acme-app"]));
    });
  });

  describe("チケットの管理先が Redmine のリポジトリ（#2357）", () => {
    const URL_OF = "https://redmine.example.com/r";
    const project = (issues: object): string => JSON.stringify({ version: 1, issues });
    const REDMINE = project({ primary: "redmine", redmine: { url: `${URL_OF}/`, project: "acme" } });
    const runAt = (issue: number, result: string, pr: number | null = null) => ({ kind: "issue", name: `#${issue}`, result, step: "build", reason: null, pr, usd: 0, updated_at: "2026-12-14T09:30:00+00:00" });
    const ticket = (subject: string, over: object = {}): CommandResult => ok({ tool: "tickets", status: "ok", items: [], metrics: { number: 1, subject, is_closed: false, sections: "", ...over } });
    const stop = (error: string): CommandResult => ({ ...ok({ tool: "tickets", status: "stopped", cause: { kind: "invalid" }, metrics: { error, errors: [] } }), code: 2 });
    /** `ndf tickets show` が指した番号。ほかのコマンドなら null */
    const shownIn = (command: readonly string[]): number | null => (command.includes("tickets") ? Number(command.at(-1)) : null);
    const shownBy = (calls: Calls): number[] => calls.flatMap((call) => shownIn(call) ?? []);
    const placeOf = (command: readonly string[]): string => (command[2]?.startsWith('cd "$1"') === true ? (command[4] ?? ".") : ".");
    type World = { runs: object[]; queue?: object; projects?: Readonly<Record<string, string>>; show?: (issue: number, place: string) => CommandResult; github?: Github };
    /** 管理先の設定（作業場所ごと。省けば主リポジトリが Redmine）と、チケットの答えを持つコンテナ */
    const world = ({ runs, queue = { ...OLD_QUEUE, items: [] }, projects = { ".": REDMINE }, show = (n) => ticket(`チケット ${n}`), github = { issue: (n) => ({ title: `無関係な GitHub の題 ${n}` }) } }: World) =>
      fakeDocker((_c, command) => {
        if (command.some((part) => part.includes("project.json"))) return { code: 0, stdout: command.slice(4).map((path) => `${projects[path] ?? ""}\n`).join(""), stderr: "" };
        if (isQueue(command)) return ok(queue);
        const shown = shownIn(command);
        if (shown !== null) return show(shown, placeOf(command));
        return placeOf(command) === "/work/acme-app" ? ok({ items: [], main: true }) : ok({ items: runs });
      }, github);
    const read = (docker: CommandRunner, facts = newIssueFacts(), at = NOW, reasons: string[] = []) => readQueueIn(docker, "nd-ses_a", at, facts, AS_IS, (reason) => reasons.push(reason));
    const titles = (queue: Awaited<ReturnType<typeof read>>) => queue?.runs.map((r) => [r.issue, r.title]);

    it("題と状態をチケットから読み、管理先と URL を行と実行に付ける。同じ番号の GitHub の Issue は読まない", async () => {
      const items = [{ kind: "issue", name: "#1", repo: "/work/acme-app", result: "running", reason: null }];
      const { docker, calls } = world({ runs: [runAt(1, "running"), runAt(2, "stopped"), runAt(3, "stopped")], queue: { ...OLD_QUEUE, items }, projects: { ".": REDMINE, "/work/acme-app": REDMINE }, show: (n) => ticket(`チケット ${n} ${n === 3 ? SECRET : ""}`.trim(), { is_closed: n === 2, sections: n === 3 ? "## 進行\n\n- 記録\n\n## ndf のマーカー\n\n- ndf: waiting\n" : "" }) });
      const queue = await read(docker);
      const tracker = { kind: "redmine", url: URL_OF };
      expect(queue?.items[0]).toMatchObject({ title: "チケット 1", tracker });
      expect(queue?.runs.map((r) => [r.issue, r.title, r.settled, r.held, r.tracker])).toEqual([
        [1, "チケット 1", undefined, undefined, tracker],
        [2, "チケット 2", true, undefined, tracker],
        [3, "[redacted]", false, true, tracker],
      ]);
      expect(askedBy(calls)).toEqual([]);
    });

    it("止まった実行の PR の状態だけは GitHub から読み、マージされていれば片付いたとする", async () => {
      const { docker, calls } = world({ runs: [runAt(1, "stopped", 10), runAt(2, "stopped", 20)], github: { pull: (pr) => (pr === 10 ? "MERGED" : "OPEN") } });
      expect((await read(docker))?.runs.map((r) => [r.issue, r.title, r.settled])).toEqual([[1, "チケット 1", true], [2, "チケット 2", false]]);
      // 問い合わせは 1 回で、Issue の番号は 1 つも指さない
      expect(askedBy(calls)).toEqual([[]]);
    });

    it("前に GitHub から読んで残した題（前の版の issue-titles.json の形）を使わず、チケットの題は起動し直しても使う", async () => {
      const saved = savedTitlesFile.parse({ ses_a: [{ path: null, titles: [[1, "無関係な GitHub の題 1"]] }] })["ses_a"];
      const unread = world({ runs: [runAt(1, "done")], show: () => stop("connect") });
      expect(titles(await read(unread.docker, newIssueFacts(saved)))).toEqual([[1, null]]);
      const facts = newIssueFacts(saved);
      expect(titles(await read(world({ runs: [runAt(1, "done")] }).docker, facts))).toEqual([[1, "チケット 1"]]);
      const restarted = newIssueFacts(savedTitlesFile.parse(JSON.parse(JSON.stringify({ ses_a: titlesToSave(facts) })))["ses_a"]);
      expect(titles(await read(unread.docker, restarted))).toEqual([[1, "チケット 1"]]);
      // 管理先を GitHub に替えたら、チケットの題を残さない
      expect(titles(await read(world({ runs: [runAt(1, "done")], projects: {}, github: {} }).docker, restarted))).toEqual([[1, "題 1"]]);
    });

    it.each<[string, CommandResult, string]>([
      ["redmine-cli が無い", stop("no_cli"), "issue:no_cli"],
      ["見つからない", stop("not_found"), "issue:not_found"],
      ["tickets を知らない前の NDF", { code: 2, stdout: "", stderr: "usage: ndf" }, "issue:exit_2"],
      ["形が違う", ok({ metrics: {} }), "issue:shape"],
    ])("読めなければ題を空にして理由の種類を渡し、GitHub の題で埋めない。5 分の間は読み直さない（%s）", async (_name, reply, reason) => {
      const { docker, calls } = world({ runs: [runAt(1, "done")], show: () => reply });
      const [facts, reasons] = [newIssueFacts(), [] as string[]];
      for (const minutes of [0, 1, 5]) expect(titles(await read(docker, facts, NOW + minutes * 60_000, reasons))).toEqual([[1, null]]);
      expect(reasons).toEqual([reason]);
      expect(shownBy(calls)).toEqual([1, 1]);
      expect(askedBy(calls)).toEqual([]);
    });

    it.each([
      ["no_cli", "no_cli"],
      ["no_copy", "no_cli"],
      ["auth", "auth"],
      ["forbidden", "forbidden"],
      ["connect", "connect"],
      ["timeout", "connect"],
      ["server", "connect"],
      ["not_found", "not_found"],
      ["config", "other"],
    ])("題を読めない理由を、途中でやめて尋ねなかったチケットの行と実行にも付ける。読めれば付けない（%s。#2440）", async (error, expected) => {
      const items = [{ kind: "issue", name: "#1", repo: "/work/acme-app", result: "running", reason: null }];
      const given = { runs: [runAt(1, "running"), runAt(2, "done")], queue: { ...OLD_QUEUE, items } };
      const facts = newIssueFacts();
      const failed = await read(world({ ...given, show: () => stop(error) }).docker, facts);
      expect([...failed!.items, ...failed!.runs].map((r) => [r.title, r.title_missing])).toEqual(Array.from({ length: 3 }, () => [null, expected]));
      const later = await read(world(given).docker, facts, NOW + 5 * 60_000);
      expect([...later!.items, ...later!.runs].map((r) => [r.title, r.title_missing])).toEqual([["チケット 1", undefined], ["チケット 1", undefined], ["チケット 2", undefined]]);
    });

    it("シークレットを渡し直すと、その前に読めなかったチケットだけを、間を空けずに読み直す（#2440）", async () => {
      const { docker, calls } = world({ runs: [runAt(1, "done")], show: () => stop("auth") });
      const facts = newIssueFacts();
      await read(docker, facts);
      facts.secretsAt = NOW + 1_000;
      await read(docker, facts, NOW + 2_000);
      await read(docker, facts, NOW + 60_000);
      expect(shownBy(calls)).toEqual([1, 1]);
    });

    it("1 回に読むのは 10 件までで、残りは次の回に読む。つながらなければ 1 件でやめ、見つからないだけなら次のチケットへ進む", async () => {
      const runs = Array.from({ length: 12 }, (_, i) => runAt(i + 1, "done"));
      const many = world({ runs });
      const facts = newIssueFacts();
      await read(many.docker, facts);
      expect(shownBy(many.calls)).toHaveLength(10);
      expect(titles(await read(many.docker, facts))?.every(([n, title]) => title === `チケット ${n}`)).toBe(true);
      const down = world({ runs, show: () => stop("connect") });
      await read(down.docker);
      expect(shownBy(down.calls)).toHaveLength(1);
      const gone = world({ runs: runs.slice(0, 3), show: (n) => (n === 1 ? stop("not_found") : ticket(`チケット ${n}`)) });
      expect(titles(await read(gone.docker))).toEqual([[1, null], [2, "チケット 2"], [3, "チケット 3"]]);
    });

    it("主リポジトリとサブリポジトリで管理先が違えば、同じ番号でも、それぞれの管理先の題と値になる", async () => {
      const queue = { metrics: { status_version: 1, state: "running", repos: ["/work/acme-app", "/work/acme-tools"] }, items: [] };
      const { docker, calls } = world({ runs: [runAt(7, "stopped")], queue, projects: { "/work/acme-tools": REDMINE }, github: {} });
      const found = (await read(docker))?.runs.map((r) => [r.repo, r.title, r.tracker?.kind]);
      expect(found).toEqual(expect.arrayContaining([["acme-app", "題 7", undefined], ["acme-tools", "チケット 7", "redmine"]]));
      expect([askedBy(calls), shownBy(calls)]).toEqual([[[7]], [7]]);
    });

    it("設定をコンテナの中で読めなければ、GitHub と取り違えて送らず、前の値を保つ", async () => {
      const base = world({ runs: [runAt(1, "done")] });
      const docker: CommandRunner = async (args, opts) => (args.some((part) => part.includes("project.json")) ? { code: 1, stdout: "", stderr: "" } : base.docker(args, opts));
      const reasons: string[] = [];
      expect(await read(docker, newIssueFacts(), NOW, reasons)).toBeNull();
      expect(reasons).toEqual(["tracker:exit_1"]);
      expect(askedBy(base.calls)).toEqual([]);
    });

    it("管理先は primary が redmine のときだけ返す。URL が無いか形が外れていれば url を null にする", () => {
      const urlOf = (url?: unknown) => trackerOfProject(project({ primary: "redmine", redmine: { url } }));
      expect(trackerOfProject(REDMINE)).toEqual({ kind: "redmine", url: URL_OF });
      expect(urlOf("http://redmine.example.com")).toEqual({ kind: "redmine", url: "http://redmine.example.com" });
      for (const url of [undefined, 1, "", "redmine.example.com", "javascript:alert(1)", "ftp://redmine.example.com", "https://user:pass@redmine.example.com", "https://redmine.example.com/?key=1"]) expect(urlOf(url)).toEqual({ kind: "redmine", url: null });
      expect(trackerOfProject(project({ primary: "redmine" }))).toEqual({ kind: "redmine", url: null });
      for (const text of ["", "{", "[]", "{}", project({ primary: "github" }), project({ primary: "markdown" }), project({ unknown: "未定" })]) expect(trackerOfProject(text)).toBeNull();
    });

    it("設定を読む sh は、clone ごとに 1 行を出し、無ければ空の行にする", async () => {
      const root = mkdtempSync(join(tmpdir(), "nd-tracker-"));
      try {
        mkdirSync(join(root, "a", ".ndf"), { recursive: true });
        writeFileSync(join(root, "a", ".ndf", "project.json"), JSON.stringify({ issues: { primary: "redmine", redmine: { url: URL_OF } } }, null, 2));
        const { docker, calls } = world({ runs: [] });
        await read(docker);
        const script = calls.flat().find((part) => part.includes("project.json"))!.replace(/^cd "[^"]*"/, `cd "${root}"`);
        const result = spawnSync("sh", ["-c", script, "sh", join(root, "none"), join(root, "a"), "."], { encoding: "utf8" });
        expect(result.status).toBe(0);
        expect(result.stdout.split("\n").map(trackerOfProject)).toEqual([null, { kind: "redmine", url: URL_OF }, null, null]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("上限で切った一覧の、残りの数（#3687）", () => {
  const range = (count: number, from = 1) => Array.from({ length: count }, (_, i) => from + i);
  const readWith = async (items: readonly object[], metrics: object = {}, runs: readonly object[] = [], detail: object | null = null) => {
    const { docker } = fakeDocker((_c, command) => {
      if (command.some((part) => part.includes("remote get-url origin"))) return { code: 0, stdout: command.slice(4).map((path) => `https://github.com/acme/${path.split("/").at(-1)}.git`).join("\n"), stderr: "" };
      if (isQueue(command)) return ok({ ...OLD_QUEUE, items, metrics: { ...OLD_QUEUE.metrics, ...metrics } });
      return detail !== null && detailOf(command) !== null ? ok({ items: [detail] }) : ok({ items: runs });
    });
    return (await readQueueIn(docker, "nd-ses_a", NOW, newIssueFacts(), AS_IS, ignore))!;
  };
  const issueRow = (over: object = {}) => ({ kind: "issue", name: "#1", repo: "/work/acme-app", result: "queued", reason: null, ...over });
  const runRow = (issue: number, over: object = {}) => ({ ...RUNS.items[0], name: `#${issue}`, ...over });
  const talk = (over: object = {}) => ({ key: "supervisor:acme-app:judge", form: "resume", started_at: "2026-12-14T09:00:00+00:00", calls: [], ...over });

  it("項目 1 件の、確かめる元の Issue・待つ理由と相手・続けて行う手順の残りを数える", async () => {
    const waits = [{ kind: "blocked_by", issues: range(13).map((number) => ({ repo: "acme/app", number })) }, ...range(9).map(() => ({ kind: "slot" }))];
    const operation = { step: null, together: range(53) };
    const { items } = await readWith([issueRow({ verifies: range(54), waits, operation })]);
    expect(items[0]?.rest).toEqual({ verifies: 4, waits: 2, together: 3 });
    expect(items[0]?.waits?.[0]).toMatchObject({ issues: { length: 10 }, issues_rest: 3 });
  });

  it("実行と計画の判断の会話と、会話の工程の残りを数える", async () => {
    const talks = [talk({ calls: range(32).map((n) => ({ step: `s${n}` })) }), ...range(17).map(() => talk())];
    const queue = await readWith([issueRow()], { talks }, range(QUEUE_RUNS_MAX + 5).map((n) => runRow(n)));
    expect(queue.runs).toHaveLength(QUEUE_RUNS_MAX);
    expect(queue.rest).toEqual({ runs: 5, talks: 2 });
    expect(queue.talks?.[0]?.steps_rest).toBe(2);
  });

  it("実行 1 件の、工程と会話の残りを数える", async () => {
    const step_progress = range(33).map((n) => ({ id: `s${n}`, state: "done" }));
    const detail = runRow(11, { step_progress, talks: range(18).map(() => talk({ key: "run:acme-app:11" })) });
    const { runs } = await readWith([issueRow()], {}, [runRow(11)], detail);
    expect(runs[0]).toMatchObject({ steps: { length: 30 }, steps_rest: 3, talks: { length: 16 }, talks_rest: 2 });
  });

  it("実行を読まないリポジトリと、サブリポジトリの次の巡回の時期の残りを数える", async () => {
    const time = { trigger: "days", every: 1, at: null, left: null };
    const patrols = [{ kind: "docs", triggers: range(34).map(() => time) }, ...range(16).map((n) => ({ kind: `k${n}`, triggers: [time] }))];
    const repos = [{ repo: "/work/acme-app" }, ...range(33).map((n) => ({ repo: `/work/sub-${n}`, sub_patrols: { error: null, patrols: n === 1 ? patrols : [{ kind: "docs", triggers: [time, time] }] } }))];
    const queue = await readWith([issueRow()], { repos });
    expect(queue.sub_patrols).toHaveLength(32);
    // 34 リポジトリのうち 4 つを読む。時期は、1 つめの契機 2 件と種類 1 つ、送らない 33 番目の 2 件
    expect(queue.rest).toEqual({ repositories: 30, sub_patrols: 5 });
  });

  it("絞った項目の内訳も上限を超えれば、内訳に入らない項目を数える", async () => {
    const queue = await readWith(range(125).map((n) => issueRow({ name: `#${n}`, repo: `/work/r${n}`, result: "blocked" })));
    expect([queue.items.length, queue.omitted?.length, queue.rest?.items]).toEqual([60, 60, 5]);
  });

  it("どれも切っていなければ、残りの数の項目を付けない", async () => {
    const queue = await readWith([issueRow({ verifies: [2], waits: [{ kind: "slot" }] })], { talks: [talk()] }, [runRow(11)]);
    expect(JSON.stringify(queue)).not.toMatch(/rest"/);
  });
});
