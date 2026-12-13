import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCommandRunner, type CommandResult, type CommandRunner } from "../src/command.ts";
import { githubRepoOf, laneRunsOf, readNdfRuns, RUNS_TIMEOUT_MS } from "../src/ndf-runs.ts";
import { pauseCommand } from "../src/status.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine, writeSessionFile } from "./fixtures/sessions.ts";

const NOW = Date.parse("2026-12-13T15:00:00Z");
const DAY = 86_400_000;

let root: string;
let repo: string;
let h: Harness | undefined;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-runs-")));
  repo = join(root, "acme-app");
  await mkdir(repo);
});
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await rm(root, { recursive: true, force: true });
});

// NDF 12.2.2 の `ndf run --status` の実物の出力から、Issue を 3 つ抜いたもの
const SAMPLE =
  '{"tool": "run", "status": "ok", "summary": "3 件の Issue の進み具合を出した", "items": [' +
  '{"kind": "issue", "name": "#76", "result": "done", "mode": "prototype", "step": "close", "reason": null, "pr": 552, "usd": 0.4677, "started_at": "2026-12-13T11:23:58+00:00", "updated_at": "2026-12-13T11:32:15+00:00"}, ' +
  '{"kind": "issue", "name": "#439", "result": "stopped", "mode": null, "step": "build", "reason": "AI が進められないと返した: 実装する変更がありません。", "pr": null, "usd": 0.0, "started_at": "2026-12-13T09:26:05+00:00", "updated_at": "2026-12-13T09:28:34+00:00"}, ' +
  '{"kind": "issue", "name": "#572", "result": "running", "mode": "prototype", "step": "build", "reason": null, "pr": null, "usd": 0.0, "started_at": "2026-12-13T14:49:15+00:00", "updated_at": "2026-12-13T14:49:26+00:00"}], ' +
  '"metrics": {"status_version": 1, "issues": 3}}\n';
// NDF 12.2.1（`--status` を知らない版）の実物の出力
const TOO_OLD =
  '{"tool": "run", "status": "stopped", "summary": "run の引数の誤り（使い方は標準エラーに出した）", "items": [], "metrics": {}, "cause": {"kind": "invalid", "detail": "run の引数の誤り（使い方は標準エラーに出した）"}}\n';

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const item = (issue: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "issue",
  name: `#${issue}`,
  result: "running",
  mode: null,
  step: "build",
  reason: null,
  pr: null,
  usd: 0,
  started_at: "2026-12-13T14:49:15+00:00",
  updated_at: "2026-12-13T14:49:26+00:00",
  ...over,
});
const output = (items: unknown[], version: unknown = 1): CommandResult => ok(JSON.stringify({ tool: "run", status: "ok", items, metrics: { status_version: version, issues: items.length } }));
const returns = (result: CommandResult): CommandRunner => async () => result;
const fails = (code: string): CommandRunner => async () => {
  throw Object.assign(new Error(code), { code });
};

const FAILURES: [string, CommandRunner][] = [
  ["version", returns(output([item(1)], 2))],
  ["not_found", fails("ENOENT")],
  ["too_old", returns({ code: 2, stdout: TOO_OLD, stderr: "" })],
  ["timeout", fails("ETIMEDOUT")],
];

describe("readNdfRuns", () => {
  it("リポジトリで ndf run --status を打ち、実物の出力の進行中・止まった・終わったを画面へ送る項目にして、終わったものを後ろに置く", async () => {
    const calls: unknown[] = [];
    const ndf: CommandRunner = async (args, opts) => {
      calls.push([args, opts]);
      return ok(SAMPLE);
    };
    const { runs, repos } = await readNdfRuns(ndf, [repo], NOW);
    expect(calls).toEqual([[["run", "--status"], { cwd: repo, timeoutMs: RUNS_TIMEOUT_MS }]]);
    expect(runs).toEqual([
      { repo: "acme-app", issue: 572, step: "build", pr: null, state: "running", reason: null, usd: 0, updated_at: "2026-12-13T14:49:26.000Z" },
      { repo: "acme-app", issue: 439, step: "build", pr: null, state: "stopped", reason: "AI が進められないと返した: 実装する変更がありません。", usd: 0, updated_at: "2026-12-13T09:28:34.000Z" },
      { repo: "acme-app", issue: 76, step: "close", pr: 552, state: "done", reason: null, usd: 0.4677, updated_at: "2026-12-13T11:32:15.000Z" },
    ]);
    expect(repos).toEqual([{ path: repo, sending: 3, rejected: [] }]);
  });

  it("承認待ちと落ちたものは止まったもの、受け入れ条件の残るものは終わったものとして送る", async () => {
    const { runs } = await readNdfRuns(returns(output([item(1, { result: "waiting", reason: "承認を待つ" }), item(2, { result: "lost" }), item(3, { result: "partial" })])), [repo], NOW);
    expect(runs.map(({ issue, state, reason }) => [issue, state, reason])).toEqual([
      [1, "stopped", "承認を待つ"],
      [2, "stopped", "ndf run のプロセスが途中で終わった"],
      [3, "done", null],
    ]);
  });

  it.each([
    ...FAILURES,
    ["failed", returns({ code: 3, stdout: "", stderr: "導入済みの NDF のプラグインが見つからない" })],
    ["shape", returns(ok("{壊れた"))],
    ["shape", returns(ok('{"items": []}'))],
  ] as [string, CommandRunner][])("読めないリポジトリは送らず、理由（%s）を返す。ほかのリポジトリは送る", async (reason, broken) => {
    const other = join(root, "other");
    await mkdir(other);
    const { runs, repos } = await readNdfRuns(async (args, opts) => (opts?.cwd === repo ? await broken(args, opts) : ok(SAMPLE)), [repo, other], NOW);
    expect(runs.map((run) => run.repo)).toEqual(["other", "other", "other"]);
    expect(repos[0]).toEqual({ path: repo, sending: 0, rejected: [{ item: "ndf run --status", reason }] });
  });

  it("無くなったリポジトリでは打たず、形の違う Issue だけを外す", async () => {
    const none = join(root, "none");
    const { runs, repos } = await readNdfRuns(returns(output([item(1), item(2, { result: "paused" }), item(3, { usd: "1" }), "x"])), [repo, none], NOW);
    expect(runs.map((run) => run.issue)).toEqual([1]);
    expect(repos).toEqual([
      { path: repo, sending: 1, rejected: [{ item: "#2", reason: "shape" }, { item: "#3", reason: "shape" }, { item: "4 件目", reason: "shape" }] },
      { path: none, sending: 0, rejected: [{ item: "ndf run --status", reason: "repo_missing" }] },
    ]);
  });

  it("終わってから 7 日を過ぎたものは出さず、止まったものは残す。30 件で切り、長い理由は 2,000 字で切る", async () => {
    const old = new Date(NOW - 7 * DAY - 1).toISOString();
    const { runs } = await readNdfRuns(
      returns(output([item(1, { result: "done", updated_at: old }), item(2, { result: "stopped", reason: `${"a".repeat(1999)}😀`, updated_at: old })])),
      [repo],
      NOW,
    );
    expect(runs.map((run) => run.issue)).toEqual([2]);
    expect(runs[0]?.reason).toBe("a".repeat(1999));
    expect((await readNdfRuns(returns(output(Array.from({ length: 31 }, (_, i) => item(i + 1)))), [repo], NOW)).runs).toHaveLength(30);
  });
});

describe("レーンの課題の進み", () => {
  const LANE = { lane_id: "lane_01890a5d-ac96-774b-bcce-000000000001" as const, generation: 2, repository: "acme/App", issues: [1, 2] };

  it("result と unmet を訳さずに、レーンの番号の分だけを選ぶ。知らない版は版だけを載せる", async () => {
    const read = await readNdfRuns(returns(output([item(1, { result: "paused" }), item(2, { result: "partial", unmet: ["実機で確かめる"] }), item(3)])), [repo], NOW);
    const named = (repository: string | null) => read.statuses.map((s) => ({ ...s, repository }));
    const items = [
      { issue: 1, result: "paused", step: "build", pr: null, reason: null, unmet: [], usd: 0, updated_at: "2026-12-13T14:49:26.000Z" },
      { issue: 2, result: "partial", step: "build", pr: null, reason: null, unmet: ["実機で確かめる"], usd: 0, updated_at: "2026-12-13T14:49:26.000Z" },
    ];
    expect(laneRunsOf([LANE], named("acme/app"))).toEqual([{ lane_id: LANE.lane_id, generation: 2, status_version: "1", items }]);
    expect(laneRunsOf([LANE], named("acme/other"))).toEqual([]);
    const unknown = await readNdfRuns(returns(output([item(1)], "2.0")), [repo], NOW);
    expect(laneRunsOf([LANE], unknown.statuses.map((s) => ({ ...s, repository: "acme/App" })))).toEqual([{ lane_id: LANE.lane_id, generation: 2, status_version: '"2.0"', items: [] }]);
  });

  it.each([
    ["https://github.com/acme/app.git", "acme/app"],
    ["git@github.com:acme/app.git", "acme/app"],
    ["ssh://git@github.com/acme/app", "acme/app"],
    ["https://example.com/acme/app", null],
    ["", null],
  ])("origin の %s を %s と読む", async (url, expected) => {
    expect(await githubRepoOf(returns(ok(`${url}\n`)), repo)).toBe(expected);
  });

  it("応答がレーンを指したら、毎回のハートビートに進みを載せる。消えたら載せない", async () => {
    h = await createHarness({ state: { run_repos: [repo] } });
    h.server.lanes = [LANE];
    h.start({ ndf: returns(output([item(1), item(9)])), git: returns(ok("git@github.com:acme/app.git\n")) });
    const beats = () => h!.server.heartbeats.filter((beat) => beat.lane_runs !== undefined);
    await h.runUntil(() => beats().length >= 2);
    expect(beats()[0]?.lane_runs).toMatchObject([{ lane_id: LANE.lane_id, generation: 2, status_version: "1", items: [{ issue: 1, result: "running" }] }]);
    expect(h.server.invalid).toBe(0);
    h.server.lanes = [];
    await h.runFor(130_000);
    expect(h.server.heartbeats.at(-1)?.lane_runs).toBeUndefined();
  });
});

describe("createCommandRunner", () => {
  it("指定した作業ディレクトリで打つ。時間切れ・止める合図・コマンドが無いときは、種類の分かる失敗を投げる", async () => {
    const script = join(root, "cmd");
    await writeFile(script, '#!/bin/sh\n[ "$1" = wait ] && sleep 30\npwd\n');
    await chmod(script, 0o755);
    const run = createCommandRunner(script, "SIGTERM");
    expect(await run([], { cwd: repo })).toEqual({ code: 0, stdout: `${repo}\n`, stderr: "" });
    await expect(run(["wait"], { timeoutMs: 50 })).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await expect(run(["wait"], { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ code: "ABORT_ERR" });
    await expect(createCommandRunner(join(root, "none"))([])).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("runCommand: ndf run の進み具合", () => {
  const sent = () => h!.server.heartbeats.flatMap((beat) => (beat.runs === undefined ? [] : [beat.runs]));

  it("起動の後に送り、変わったときも送る。変わらなければ載せない。打つのは 60 秒に 1 回。一時停止の間は載せない", async () => {
    let now = output([item(1)]);
    let calls = 0;
    h = await createHarness({ server: { interval: 60 }, state: { run_repos: [repo] } });
    h.start({
      ndf: async () => {
        calls += 1;
        return now;
      },
    });
    await h.runUntil(() => sent().length === 1);
    expect(sent()[0]).toMatchObject([{ repo: "acme-app", issue: 1, state: "running", step: "build" }]);
    await h.runFor(130_000);
    expect(sent()).toHaveLength(1);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(4);

    now = output([item(1, { result: "stopped", reason: "検査が落ちた" })]);
    const changedAt = h.clock.now();
    await h.runUntil(() => sent().length === 2);
    expect(h.clock.now() - changedAt).toBeLessThanOrEqual(65_000);
    expect(sent()[1]).toMatchObject([{ issue: 1, state: "stopped", step: "build", reason: "検査が落ちた" }]);

    await pauseCommand(h.dir, h.io.io, { nowMs: h.clock.now });
    now = output([item(1, { result: "done", pr: 11 })]);
    await h.runFor(130_000);
    expect(h.server.heartbeats.at(-1)?.paused).toBe(true);
    expect(sent()).toHaveLength(2);
  });

  it.each([...FAILURES, ["返らない", () => new Promise<never>(() => undefined)] as [string, CommandRunner]])("ndf を読めない間（%s）も、会話の送信は止まらない", async (reason, ndf) => {
    h = await createHarness({ state: { run_repos: [repo] } });
    const transcriptPath = join(h.fake.projects, "-work-app", "w-a.jsonl");
    await writeFile(transcriptPath, jsonlLine(1));
    await writeSessionFile(h.fake.relay, { id: "w-a", transcriptPath });
    h.start({ ndf });
    await h.runUntil(() => h!.server.chunkRequests.length > 0);
    await h.runFor(1_000);
    if (reason !== "返らない") expect(h.io.err.join("\n")).toContain(`"reason":"${reason}"`);
  });
});
