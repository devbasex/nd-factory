import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readNdfRuns, runsDirOf } from "../src/ndf-runs.ts";
import { pauseCommand } from "../src/status.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

const NOW = Date.parse("2026-12-10T01:00:00Z");
const DAY = 86_400_000;

let root: string;
let repo: string;
let h: Harness | undefined;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-runs-")));
  repo = join(root, "acme-app");
  await mkdir(runsDirOf(repo), { recursive: true });
});
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await rm(root, { recursive: true, force: true });
});

/** NDF 12.1 の `ndf run` が書く記録の形 */
const record = (issue: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  issue,
  usd: 0,
  times: [
    { step: "prepare", start: "2026-12-10T00:00:00+00:00", end: "2026-12-10T00:00:10+00:00", ok: true },
    { step: "build", start: "2026-12-10T00:00:10+00:00", end: null, ok: false },
  ],
  repairs: 0,
  status: "running",
  reason: null,
  step: "build",
  worktree: "/work/acme-app/.worktrees/run/1",
  ...over,
});
async function put(issue: number, value: unknown, at = NOW): Promise<void> {
  const path = join(runsDirOf(repo), `${issue}.json`);
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  await utimes(path, new Date(at), new Date(at));
}
const closed = [{ step: "merge", start: "2026-12-10T00:00:00+00:00", end: "2026-12-10T00:00:10+00:00", ok: true }];

describe("readNdfRuns", () => {
  it("進行中・止まった・終わった Issue の工程・PR・理由・費用を読み、終わったものを後ろに置く", async () => {
    await put(1, record(1, { status: "done", step: "close", pr: 11, usd: 4.96, times: closed }), NOW);
    await put(2, record(2, { status: "stopped", step: "merge", pr: 12, usd: 3.15, reason: "2 回直しても通らない", times: closed }), NOW - 1000);
    await put(3, record(3), NOW - 2000);
    const { runs, repos } = await readNdfRuns([repo], NOW);
    const at = (ms: number) => new Date(ms).toISOString();
    expect(runs).toEqual([
      { repo: "acme-app", issue: 2, step: "merge", pr: 12, state: "stopped", reason: "2 回直しても通らない", usd: 3.15, updated_at: at(NOW - 1000) },
      { repo: "acme-app", issue: 3, step: "build", pr: null, state: "running", reason: null, usd: 0, updated_at: at(NOW - 2000) },
      { repo: "acme-app", issue: 1, step: "close", pr: 11, state: "done", reason: null, usd: 4.96, updated_at: at(NOW) },
    ]);
    expect(repos).toEqual([{ path: repo, sending: 3, rejected: [] }]);
  });

  it("直す工程の間は、記録の step でなく動いている工程を出す", async () => {
    await put(1, record(1, { step: "merge", times: [...closed, { step: "resolve", start: "2026-12-10T00:01:00+00:00", end: null, ok: false }] }));
    expect((await readNdfRuns([repo], NOW)).runs[0]?.step).toBe("resolve");
  });

  it("形の違う記録・壊れた JSON・リンク・置き場の無いリポジトリは送らず、理由を返す。ほかの記録は送る", async () => {
    await put(1, record(1));
    await put(2, record(2, { status: "paused" }));
    await put(3, "{壊れた");
    await put(4, record(4, { usd: "1" }));
    await symlink(join(runsDirOf(repo), "1.json"), join(runsDirOf(repo), "5.json"));
    await writeFile(join(runsDirOf(repo), "notes.json"), "{}");
    const none = join(root, "none");
    const { runs, repos } = await readNdfRuns([repo, none], NOW);
    expect(runs.map((run) => run.issue)).toEqual([1]);
    expect(repos).toEqual([
      { path: repo, sending: 1, rejected: [{ file: "2.json", reason: "shape" }, { file: "3.json", reason: "shape" }, { file: "4.json", reason: "shape" }, { file: "5.json", reason: "read_error" }] },
      { path: none, sending: 0, rejected: [{ file: ".ndf/run", reason: "missing" }] },
    ]);
  });

  it("終わってから 7 日を過ぎたものは出さず、止まったものは残す。30 件で切り、長い理由は 2,000 字で切る", async () => {
    await put(1, record(1, { status: "done", times: closed }), NOW - 7 * DAY - 1);
    await put(2, record(2, { status: "stopped", reason: `${"a".repeat(1999)}😀`, times: closed }), NOW - 8 * DAY);
    const { runs } = await readNdfRuns([repo], NOW);
    expect(runs.map((run) => run.issue)).toEqual([2]);
    expect(runs[0]?.reason).toBe("a".repeat(1999));
    for (let issue = 10; issue < 41; issue += 1) await put(issue, record(issue));
    expect((await readNdfRuns([repo], NOW)).runs).toHaveLength(30);
  });
});

describe("runCommand: ndf run の進み具合", () => {
  const sent = () => h!.server.heartbeats.flatMap((beat) => (beat.runs === undefined ? [] : [beat.runs]));

  it("起動の後に送り、変わったときは 60 秒を待たずに送る。変わらなければ載せない。一時停止の間は載せない", async () => {
    await put(1, record(1));
    h = await createHarness({ server: { interval: 60 }, state: { run_repos: [repo] } });
    h.start();
    await h.runUntil(() => sent().length === 1);
    expect(sent()[0]).toMatchObject([{ repo: "acme-app", issue: 1, state: "running", step: "build" }]);
    await h.runFor(130_000);
    expect(sent()).toHaveLength(1);

    await put(1, record(1, { status: "stopped", reason: "検査が落ちた" }));
    const changedAt = h.clock.now();
    await h.runUntil(() => sent().length === 2);
    expect(h.clock.now() - changedAt).toBeLessThanOrEqual(62_000);
    expect(sent()[1]).toMatchObject([{ issue: 1, state: "stopped", step: "build", reason: "検査が落ちた" }]);

    await pauseCommand(h.dir, h.io.io, { nowMs: h.clock.now });
    await put(1, record(1, { status: "done", pr: 11, times: closed }));
    await h.runFor(130_000);
    expect(h.server.heartbeats.at(-1)?.paused).toBe(true);
    expect(sent()).toHaveLength(2);
  });
});
