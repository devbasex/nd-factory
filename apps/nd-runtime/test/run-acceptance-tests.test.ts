import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import type { SessionPlace } from "../src/session-approvals.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// 受け入れテストの行を読み、要約値を知らせ、求められた一覧を送るまで（#2521）。一覧の作り方は acceptance-tests.test.ts が確かめる

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as SessionPlace["container_id"];
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const rowOf = (n: number, repo = "web") => ({ id: n.toString(16).padStart(16, "0"), repo: `/work/${repo}`, repo_name: `acme/${repo}`, issue: n, url: `https://github.com/acme/${repo}/issues/${n}`, title: `作業 ${n}`, text: "確認する", place: null, detail: null, steps: null, wait: null });
const rowsOf = (count: number) => Array.from({ length: count }, (_, i) => rowOf(i + 1));
const ask = (n: number) => ({
  version: 1,
  id: "f".repeat(32),
  kind: "verification",
  request: { title: "確かめる", target: { ref: `#${n}`, title: "作業", version: "v1" }, purpose: "p", why_you: "w", cost: "c", preparation: "p", steps: [{ open: "o", do: "d", expect: "e" }], rollback: "不要", acceptance_test_id: rowOf(n).id },
  repo: "/work/web",
  asked_at: "2026-12-10T00:00:00+00:00",
  state: "waiting",
});

/** セッションのコンテナの中の NDF。rows が undefined なら、行を持たない前の NDF */
type Ndf = { rows: unknown[] | undefined; asks: unknown[]; paused?: boolean };
const dockerOf = (ndf: Ndf): CommandRunner => async (args) => {
  const all = args.join(" ");
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "ps") return ok(`${SES} ${ndf.paused === true ? "paused" : "running"}`);
  if (args[0] !== "exec") return { code: 1, stdout: "", stderr: "No such volume" };
  if (all.includes("ask list")) return ok(JSON.stringify({ items: ndf.asks }));
  if (all.includes("remote get-url")) return ok("https://github.com/acme/web.git\n");
  if (all.includes("run --status")) return ok(JSON.stringify({ items: [], metrics: { status_version: 1 } }));
  if (all.includes("--status")) return ok(JSON.stringify({ items: [{ kind: "issue", name: "#1", repo: "/work/web", result: "queued", reason: null }], metrics: { status_version: 1, repos: [{ repo: "/work/web" }], ...(ndf.rows === undefined ? {} : { acceptance_tests: ndf.rows }) } }));
  if (all.includes("test ! -e")) return ok("");
  return ok("web");
};
const launch = (ndf: Ndf): void => {
  const docker = dockerOf(ndf);
  h?.start({ collector: createCollectorContext(docker, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker: docker });
};
const start = async (ndf: Ndf): Promise<Harness> => {
  h = await createHarness({ server: { interval: 60 } });
  launch(ndf);
  return h;
};

describe("runCommand: 受け入れテストの一覧", () => {
  it("要約値と数だけをハートビートに載せ、求められた一覧をリポジトリごとに分けて送り、変わらなければ送り直さない", async () => {
    const { server, clock, runUntil } = await start({ rows: [...rowsOf(60), rowOf(1, "api")], asks: [] });
    await runUntil(() => server.acceptanceRequests.filter(({ heading }) => heading !== undefined).length === 2);
    const summary = server.heartbeats.find(({ acceptance_tests }) => acceptance_tests !== undefined)?.acceptance_tests;
    expect(summary).toEqual([{ session_id: SES, lists: [{ github: "acme/web", total: 60, digest: expect.any(String) }, { github: "acme/api", total: 1, digest: expect.any(String) }] }]);
    expect(server.acceptanceRequests.map(({ github, tests, heading }) => [github, tests.length, heading?.test_ids.length])).toEqual([["acme/web", 50, undefined], ["acme/web", 10, 60], ["acme/api", 1, 1]]);
    const [sent, until] = [server.acceptanceRequests.length, clock.now() + 180_000];
    await runUntil(() => clock.now() > until);
    expect(server.acceptanceRequests).toHaveLength(sent);
  }, 60_000);

  it("検証依頼の行の ID が届き、回答を待つ間は、起動し直しても行を一覧に残し、回答の後は外す", async () => {
    const ndf: Ndf = { rows: rowsOf(2), asks: [] };
    const { server, runUntil, stop } = await start(ndf);
    const totals = () => server.heartbeats.flatMap(({ acceptance_tests }) => acceptance_tests?.flatMap(({ lists }) => lists.map(({ total }) => total)) ?? []);
    const digests = () => server.heartbeats.flatMap(({ approvals_waiting }) => approvals_waiting?.flatMap((place) => place.digests) ?? []);
    await runUntil(() => server.acceptanceRequests.length === 1);
    ndf.rows = [rowOf(2)];
    ndf.asks = [ask(1)];
    await runUntil(() => digests().length > 0);
    server.wantedApprovals = [{ container_id: SES, digest: digests()[0]! }];
    await runUntil(() => server.approvals.length > 0);
    expect(server.approvals[0]?.material.verify).toMatchObject({ acceptance_test_id: rowOf(1).id, has_condition: false });
    await stop();
    server.heartbeats.length = 0;
    launch(ndf);
    await runUntil(() => totals().length >= 3);
    expect(new Set(totals())).toEqual(new Set([2]));
    ndf.asks = [];
    await runUntil(() => totals().at(-1) === 1);
  }, 60_000);

  it("一時停止の間は、最後に読めた要約値を知らせ続ける（#3006）", async () => {
    const ndf: Ndf = { rows: rowsOf(2), asks: [] };
    const { server, runUntil, clock } = await start(ndf);
    await runUntil(() => server.acceptanceRequests.length === 1);
    const known = server.heartbeats.findLast(({ acceptance_tests }) => acceptance_tests !== undefined)?.acceptance_tests;
    Object.assign(ndf, { paused: true, rows: rowsOf(1) });
    const until = clock.now() + 180_000;
    await runUntil(() => clock.now() > until && server.heartbeats.at(-1)?.containers?.sessions?.[0]?.state === "paused");
    expect(server.heartbeats.at(-1)?.acceptance_tests).toEqual(known);
  }, 60_000);

  it("行を持たない前の NDF では何も送らず、キューは今までどおり送る", async () => {
    const { server, runUntil } = await start({ rows: undefined, asks: [] });
    await runUntil(() => server.heartbeats.some(({ queues }) => queues !== undefined));
    const seen = server.heartbeats.length;
    await runUntil(() => server.heartbeats.length >= seen + 2);
    expect(server.heartbeats.every(({ acceptance_tests }) => acceptance_tests === undefined)).toBe(true);
    expect(server.acceptanceRequests).toEqual([]);
  }, 60_000);
});
