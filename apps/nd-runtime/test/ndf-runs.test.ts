import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRunner, type CommandResult, type CommandRunner } from "../src/command.ts";
import { githubRepoOf, laneRunsOf, ndfLaneProblem, readNdfRuns, readReleases, RUNS_TIMEOUT_MS } from "../src/ndf-runs.ts";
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

  it("始める前に止まった理由を、種類の値のまま読む。知らない種類も通し、添える値の形が違えばそれだけを落とす。無い NDF では載せない（#605）", async () => {
    // NDF 12.2.7 の、Issue の記録が無く止まりの記録だけがある行の形
    const row = (n: number, stop: object) => item(n, { result: "stopped", mode: null, step: null, reason: "理由の文", usd: 0, started_at: null, updated_at: "2026-12-13T14:50:00+00:00", stop: { issue: n, detail: "理由の文", at: "2026-12-13T14:50:00+00:00", ...stop } });
    const { statuses } = await readNdfRuns(
      returns(
        output([
          row(1, { kind: "login_missing", config_dir: "/home/acme/.claude" }),
          row(2, { kind: "usage_limit", resets_at: "2026-12-14T05:00+09:00" }),
          row(3, { kind: "usage_limit", resets_at: null }),
          row(4, { kind: "input_wait", attach: "tmux -L acme attach" }),
          row(5, { kind: "relaunch_limit", limit: 3, exit_code: 1 }),
          row(6, { kind: "stopped_by_moon", config_dir: 1 }),
          item(7, { result: "stopped", stop: "x" }),
          item(8),
        ]),
      ),
      [repo],
      NOW,
    );
    const base = { detail: "理由の文", at: "2026-12-13T14:50:00.000Z" };
    expect(statuses[0]?.items.map((i) => i.stop)).toEqual([
      { ...base, kind: "login_missing", config_dir: "/home/acme/.claude" },
      { ...base, kind: "usage_limit", resets_at: "2026-12-13T20:00:00.000Z" },
      { ...base, kind: "usage_limit" },
      { ...base, kind: "input_wait", attach: "tmux -L acme attach" },
      { ...base, kind: "relaunch_limit" },
      { ...base, kind: "stopped_by_moon" },
      undefined,
      undefined,
    ]);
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

// NDF 12.2.2 の、設計の承認の材料と、本番へのマージの承認の材料の形（中身は作り物）
const DESIGN = {
  what: "設計の方針",
  pr: "https://github.com/acme/app/pull/5",
  summary: "## 決めたこと",
  diff: "@@ -1 +1 @@\n-a\n+b",
  design_review: { rounds: 1, findings: [{ severity: "minor", aspect: "existing_code", path: "docs/a.md", line: 3, body: "節が古い" }], done: true },
};
const MERGE = { what: "本番へのマージ", pulls: ["https://github.com/acme/app/pull/5"], head: "0123456789abcdef0123456789abcdef01234567", into: "承認すると main へマージし、本番へ反映され得る", deploys_checked: ["無い"], risks: ["差分のレビュー: していない"] };

describe("承認資料", () => {
  const approvalsOf = async (over: Record<string, unknown>) => {
    const { statuses } = await readNdfRuns(returns(output([item(1, { result: "waiting", step: "approve_design", approval: DESIGN, ...over })])), [repo], NOW);
    return { digest: statuses[0]?.items[0]?.approval_digest, approval: statuses[0]?.approvals[0] };
  };

  it("設計の承認と本番へのマージの承認を、承認資料の項目にする", async () => {
    const design = await approvalsOf({});
    expect(design.approval).toEqual({
      issue: 1,
      step: "approve_design",
      what: "設計の方針",
      digest: design.digest,
      material: { summary: DESIGN.summary, diff: DESIGN.diff, design_review: { skipped: null, rounds: 1, findings: DESIGN.design_review.findings }, merge: null, unknown_fields: [], truncated: [] },
    });
    const { what: _what, ...merge } = MERGE;
    expect((await approvalsOf({ step: "approve_merge", approval: MERGE })).approval?.material).toEqual({ summary: null, diff: null, design_review: null, merge: { ...merge, reask: null }, unknown_fields: [], truncated: [] });
    expect((await approvalsOf({ approval: { ...DESIGN, design_review: { skipped: "モードを選んだ理由" } } })).approval?.material.design_review).toEqual({ skipped: "モードを選んだ理由", rounds: null, findings: [] });
  });

  it("要約値に費用と CI の結果を入れない。承認の中身・工程・課題が変われば変わる（I5）", async () => {
    const { digest } = await approvalsOf({});
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await approvalsOf({ usd: 9.5, ci: "failure", pr: 5, updated_at: "2026-12-13T15:49:26+00:00" })).digest).toBe(digest);
    // 鍵の順だけの違いでは変わらない
    expect((await approvalsOf({ approval: Object.fromEntries(Object.entries(DESIGN).reverse()) })).digest).toBe(digest);
    for (const over of [{ approval: { ...DESIGN, diff: "x" } }, { approval: { ...DESIGN, rollback: "新しい項目" } }, { step: "approve_merge" }, { name: "#2" }]) expect((await approvalsOf(over)).digest).not.toBe(digest);
  });

  it("差分は 1 MB で切り、切ったことと、知らない項目と形の違う項目の名前を添える。要約値は切る前の値から作る", async () => {
    const long = "あ".repeat(400_000);
    const a = await approvalsOf({ approval: { ...DESIGN, diff: `${long}a`, rollback: "新しい項目", summary: 1 } });
    const b = await approvalsOf({ approval: { ...DESIGN, diff: `${long}b`, rollback: "新しい項目", summary: 1 } });
    expect(a.digest).not.toBe(b.digest);
    expect(a.approval?.material).toMatchObject({ summary: null, unknown_fields: ["summary", "rollback"], truncated: ["diff"] });
    const diff = a.approval?.material.diff ?? "";
    expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(1_048_576);
    expect(diff).toMatch(/^あ+$/);
  });

  it("秘密の形の値を伏せてから送る。要約値は伏せる前の値から作る", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const read = await approvalsOf({ approval: { ...DESIGN, summary: secret } });
    expect(read.approval?.material.summary).toBe("[redacted]");
    expect(read.digest).not.toBe((await approvalsOf({ approval: { ...DESIGN, summary: "[redacted]" } })).digest);
  });

  // devbasex/ai-plugins#5996 の項目の形（中身は作り物）
  const TOLD = {
    behavior_change: { state: "known", before: "選べない", after: "月で絞れる" },
    impact: { state: "known", changed: ["一覧"], api: { result: "changed", detail: "条件が増える" }, data: { result: "unchanged", detail: "" }, config: { result: "unchecked", detail: "見ていない" } },
    verification: {
      criteria: { state: "known", items: [{ criterion: "絞れる", met: true, test: "a.test.ts" }] },
      ci: { state: "known", result: "passed", head: "0123456", passed: 3, failed: [], running: [] },
      review: { state: "none", detail: "差分のレビューをしない設定" },
    },
    unverified: { state: "unavailable", reason: "回答を読めない", items: [{ what: "本番の量", impact: "遅くなる" }] },
    rollback: { state: "known", steps: "PR を取り消す", minutes: 5, data_change: false },
    change_size: { state: "known", files: 2, additions: 30, deletions: 4 },
  };

  it("値がある・無し・取れなかったを、そのまま見分けて送る。項目の無い古い NDF では、項目ごと無いまま送る", async () => {
    const { material } = (await approvalsOf({ approval: { ...DESIGN, ...TOLD } })).approval!;
    const { verification, ...rest } = TOLD;
    expect(material).toMatchObject({ ...rest, ...verification, unknown_fields: [], truncated: [] });
    const old = (await approvalsOf({})).approval!.material;
    for (const name of [...Object.keys(rest), ...Object.keys(verification)]) expect(old).not.toHaveProperty(name);
  });

  it("形の違う項目は名前だけを送り、長い並びは切ったことを残す。確認結果の CI が変わっても要約値は変わらない", async () => {
    const changed = Array.from({ length: 101 }, () => "x");
    const read = await approvalsOf({ approval: { ...DESIGN, ...TOLD, rollback: { state: "known" }, impact: { ...TOLD.impact, changed }, verification: { ...TOLD.verification, cost: 1 } } });
    expect(read.approval?.material).toMatchObject({ unknown_fields: ["rollback", "verification.cost"], truncated: ["impact"] });
    expect(read.approval?.material).not.toHaveProperty("rollback");
    const digestWith = async (verification: object) => (await approvalsOf({ approval: { ...DESIGN, ...TOLD, verification } })).digest;
    const digest = await digestWith(TOLD.verification);
    expect(await digestWith({ ...TOLD.verification, ci: { state: "known", result: "failed", head: "0123456", passed: 2, failed: ["lint"], running: [] } })).toBe(digest);
    expect(await digestWith({ ...TOLD.verification, review: { state: "none", detail: "別の理由" } })).not.toBe(digest);
  });

  it("リリースの確認は、このリポジトリの項目だけを読む。材料の無い前の版でも、含む PR を出す", async () => {
    const asking = { kind: "release", name: "minor", repo, result: "asking", reason: "2.4.0 を出しますか", since: "v2.3.0", lines: 10, pulls: [{ number: 7, title: "直した" }] };
    const level_reason = { state: "known", text: "機能の追加" };
    const read = async (...items: unknown[]) => await readReleases(returns(output(items)), repo);
    const [release, ...others] = (await read({ kind: "issue" }, { ...asking, repo: "/work/other" }, { ...asking, level_reason })) ?? [];
    expect(others).toEqual([]);
    expect(release).toMatchObject({ issue: null, step: "release", what: "2.4.0 を出しますか", level: "minor", material: { level_reason, included_pulls: { state: "known", items: asking.pulls } } });
    expect(release?.material).not.toHaveProperty("rollback");
    // 測った行の数だけが変わっても、同じ確認のまま。含む PR が増えたら別の確認になる
    expect((await read({ ...asking, level_reason, lines: 99 }))?.[0]?.digest).toBe(release?.digest);
    expect((await read({ ...asking, level_reason, pulls: [] }))?.[0]?.digest).not.toBe(release?.digest);
    // 引数を知らない版は「無い」、時間切れは「読めない」
    expect(await readReleases(returns({ code: 2, stdout: TOO_OLD, stderr: "" }), repo)).toEqual([]);
    expect(await readReleases(fails("ETIMEDOUT"), repo)).toBeNull();
  });

  it("承認を待っていない課題と、読めない形の承認には付けない", async () => {
    expect(await approvalsOf({ result: "running" })).toEqual({ digest: undefined, approval: undefined });
    expect(await approvalsOf({ approval: "x" })).toEqual({ digest: undefined, approval: undefined });
  });

  it("サーバーが求めた承認資料を 1 回送り、求められていなければ送らない", async () => {
    const LANE = { lane_id: "lane_01890a5d-ac96-774b-bcce-000000000001" as const, generation: 2, repository: "acme/App", issues: [1] };
    h = await createHarness({ state: { run_repos: [repo] } });
    h.server.lanes = [LANE];
    h.start({ ndf: returns(output([item(1, { result: "waiting", step: "approve_design", approval: DESIGN })])), git: returns(ok("git@github.com:acme/app.git\n")) });
    const digest = () => h!.server.heartbeats.at(-1)?.lane_runs?.[0]?.items[0]?.approval_digest;
    await h.runUntil(() => digest() !== undefined);
    expect(h.server.approvals).toEqual([]);
    h.server.lanes = [{ ...LANE, approvals_wanted: [1] }];
    await h.runUntil(() => h!.server.approvals.length > 0);
    await h.runFor(130_000);
    expect(h.server.approvals).toEqual([expect.objectContaining({ lane_id: LANE.lane_id, generation: 2, issue: 1, step: "approve_design", digest: digest() })]);
    expect(h.server.invalid).toBe(0);
  });
});

describe("ndfLaneProblem", () => {
  it.each([
    [null, returns(ok("usage: ndf run [--detach] [--status] [--stop]\n"))],
    ["ndf_too_old", returns(ok("usage: ndf run [--status]\n"))],
    ["ndf_too_old", returns(ok("usage: ndf run [--status] [--detach]\n"))],
    ["ndf_failed", returns({ code: 2, stdout: TOO_OLD, stderr: "" })],
    ["ndf_failed", fails("ETIMEDOUT")],
    ["ndf_missing", fails("ENOENT")],
  ] as [string | null, CommandRunner][])("ndf run --help の出力から、画面から流せない理由（%s）を出す", async (problem, ndf) => {
    const calls: unknown[] = [];
    expect(await ndfLaneProblem(async (args, opts) => (calls.push(args), await ndf(args, opts)))).toBe(problem);
    expect(calls).toEqual([["run", "--help"]]);
  });
});

/** 番号のプロセスが無いか、終わって回収を待つだけ（ゾンビ）か。シグナルの届く間を見込んで、少しだけ見直す */
async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 20; tries += 1) {
    const state = await promisify(execFile)("ps", ["-o", "stat=", "-p", String(pid)]).then(
      (r) => r.stdout.trim(),
      () => "",
    );
    if (state === "" || state.startsWith("Z")) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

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

  it("出力が見張る長さ進まなければ、子の起こしたプロセスまで止めて EIDLE を投げる。出力が続く間は打ち切らない", async () => {
    const script = join(root, "cmd");
    const pidFile = join(root, "grandchild.pid");
    // idle は、孫の sleep の番号をファイルに書いてから黙る。busy は、見張る長さより短い間隔で出し続ける
    await writeFile(script, '#!/bin/sh\nif [ "$1" = idle ]; then sleep 30 & echo $! > "$2"; wait; fi\nif [ "$1" = busy ]; then for i in 1 2 3 4 5 6; do echo tick; sleep 0.05; done; fi\n');
    await chmod(script, 0o755);
    const run = createCommandRunner(script);
    expect((await run(["busy"], { idleMs: 200 })).stdout).toBe("tick\n".repeat(6));
    await expect(run(["idle", pidFile], { idleMs: 200 })).rejects.toMatchObject({ code: "EIDLE" });
    const grandchild = Number((await readFile(pidFile, "utf8")).trim());
    expect(grandchild).toBeGreaterThan(0);
    expect(await gone(grandchild)).toBe(true);
  });
});

describe("runCommand: レーンを流すための用意", () => {
  const lanesOf = () => h!.server.heartbeats.flatMap((beat) => (beat.lanes === undefined ? [] : [beat.lanes]));

  it("許したリポジトリの名前だけを送り、パスと --run-repo だけのリポジトリは送らない。tmux・ndf が消えると、次のハートビートで理由を送る。一時停止の間は載せない", async () => {
    const tmux = join(root, "tmux");
    await writeFile(tmux, "", { mode: 0o755 });
    let ndfFound = true;
    const only = join(root, "acme-run-only");
    await mkdir(only);
    h = await createHarness({ server: { interval: 60 }, state: { run_repos: [only], lane_repos: [{ path: repo, repo: "acme/web", concurrency: 2 }] } });
    h.io.io.env.PATH = root;
    const listen = vi.spyOn(Server.prototype, "listen");
    h.start({
      ndf: async (args) => {
        if (!ndfFound) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return args.includes("--help") ? ok("usage: ndf run [--stop] [--detach]") : output([]);
      },
    });
    await h.runUntil(() => lanesOf().length > 0);
    expect(lanesOf()[0]).toEqual({ repos: [{ repo: "acme/web", concurrency: 2 }], max_lanes: 2, problems: [] });

    await rm(tmux);
    ndfFound = false;
    const goneAt = h.clock.now();
    await h.runUntil(() => lanesOf().at(-1)!.problems.length > 0);
    expect(lanesOf().at(-1)!.problems).toEqual(["tmux_missing", "ndf_missing"]);
    expect(h.clock.now() - goneAt).toBeLessThanOrEqual(65_000);

    await pauseCommand(h.dir, h.io.io, { nowMs: h.clock.now });
    await h.runUntil(() => h!.server.heartbeats.at(-1)?.paused === true);
    expect(h.server.heartbeats.at(-1)?.lanes).toBeUndefined();

    const sentBodies = h.server.http.requests.map((request) => request.body.toString("utf8")).join("\n");
    expect(sentBodies).not.toContain(root);
    expect(sentBodies).not.toContain("acme-run-only");
    // サービスへは自分からつなぐだけで、待ち受けのポートを開かない
    expect(listen).not.toHaveBeenCalled();
    listen.mockRestore();
  });

  it("許したリポジトリが無ければ ndf を打たず、空のまま知らせる", async () => {
    const ndf = vi.fn(returns(ok("")));
    h = await createHarness({ state: { run_repos: [] } });
    h.start({ ndf });
    await h.runUntil(() => h!.server.heartbeats.length > 1);
    expect(lanesOf()[0]).toEqual({ repos: [], max_lanes: 2, problems: [] });
    expect(ndf).not.toHaveBeenCalled();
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
