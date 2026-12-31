import { heartbeatRequest, type WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_JOBS } from "@nd-factory/contracts/runtime-channel";
import { describe, expect, it } from "vitest";
import { ndApprovalsCommand } from "../src/approvals-preview.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { readSessionApprovals, type SessionPlace, waitingPlaces } from "../src/session-approvals.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// 待ちの一覧の、全部を読めたか（complete）と、載せられなかった理由と件数（unread）。#3609

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const MAIN = "/work/web";
const SUB = "/work/api";
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const FAILED: CommandResult = { code: 1, stdout: "", stderr: "作り物の失敗" };
const BROKEN = '{"items": [';

// 中身は作り物。`ndf run --status`・`ndf supervisor --status` の行と、`ndf ask list` の質問
const RUN = { name: "#7", result: "waiting", step: "approve_merge", reason: null, pr: 31, usd: 0, updated_at: "2026-12-19T00:00:00+00:00", approval: { what: "本番へマージするか" } };
const PLAN = { kind: "issue", name: "#8", repo: MAIN, result: "asking", reason: "閉じてよいか" };
/** `ndf run --release` が承認を待つ間の、`ndf run --status` の行と、計画が問う行。Issue を持たず、名前は上げ幅 */
const RELEASE_HELD = { version: "0.4.1", what: "本番へのリリース", pr: "https://github.com/acme/web/pull/40" };
const RELEASE_RUN = { kind: "release", name: "patch", result: "waiting", step: "wait_approval", reason: "承認を待っている", pr: 40, usd: 0, version: "0.4.1", updated_at: "2026-12-19T00:00:00+00:00", approval: RELEASE_HELD };
const RELEASE_PLAN = { kind: "release", name: "patch", repo: MAIN, result: "asking", reason: "承認を待っている", approval: RELEASE_HELD };
/** 計画が動いていて、主リポジトリを流しているときの `metrics` */
const RUNNING_PLAN = { state: "running", runner: { pid: 1 }, repos: [{ repo: MAIN }] };
const ASK = {
  version: 1,
  id: "0123456789abcdef0123456789abcdef",
  source: "ndf-ask:environment",
  question: "検証環境を足すか",
  blocked: "場所が決まらない",
  findings: ["環境は 1 つ"],
  evidence: [{ kind: "file", ref: "src/env.ts:10", excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }],
  options: [
    { label: "足す", changes: "環境が増える" },
    { label: "足さない", changes: "変わらない" },
  ],
  recommendation: { option: "足さない", reason: "足りている" },
  asked_at: "2026-12-19T00:00:00+00:00",
  state: "waiting",
};

type Outputs = { run?: unknown[] | string; plan?: unknown[] | string; ask?: unknown[] | string; planMetrics?: object; origin?: CommandResult; tracker?: CommandResult };

/** 主リポジトリが web、サブリポジトリが api のコンテナ。文字列を渡した出力は、そのまま返す */
function placeOf({ run = [], plan = [], ask = [], planMetrics = {}, origin = ok("git@github.com:acme/api.git\n"), tracker = ok("") }: Outputs): SessionPlace {
  const output = (items: unknown[] | string, metrics: object = {}) => ok(typeof items === "string" ? items : JSON.stringify({ status: "ok", items, metrics: { status_version: 1, ask_version: 1, ...metrics } }));
  const ndf: CommandRunner = async (args) => output(args.includes("ask") ? ask : args.includes("supervisor") ? plan : run, args.includes("supervisor") ? planMetrics : {});
  const git: CommandRunner = async (_args, opts) => (opts?.cwd === SUB ? origin : ok("git@github.com:acme/web.git\n"));
  const sh: CommandRunner = async (args) => (args[1]?.includes("ND_RELAY_CONTAINER_NAME") === true ? ok("web") : args.at(-1) === SUB ? tracker : ok(""));
  return { container_id: SESSION, run: (command) => (command === "git" ? git : command === "sh" ? sh : ndf) };
}

/** ハートビートに載せる一覧。API の契約の形に合うことも見る */
async function sent(outputs: Outputs): Promise<WaitingPlace> {
  const places = waitingPlaces(await readSessionApprovals([placeOf(outputs)]));
  expect(heartbeatRequest.shape.approvals_waiting.safeParse(places).error).toBeUndefined();
  expect(places).toHaveLength(1);
  return places[0]!;
}

describe("待ちの一覧に、全部を読めたかと、読めなかった理由と件数を載せる（#3609）", () => {
  it("全部を読めて切ってもいない一覧は complete が真で、unread を持たない", async () => {
    const place = await sent({ run: [RUN], plan: [PLAN, { ...PLAN, name: "#9", repo: SUB }], ask: [ASK] });
    expect(place).toMatchObject({ complete: true, digests: { length: 4 } });
    expect(place).not.toHaveProperty("unread");
    expect(await sent({})).toMatchObject({ complete: true, digests: [] });
  });

  it("直した質問は、直した経緯を前置きに添えて載せる（#3485）", async () => {
    const place = placeOf({ ask: [{ ...ASK, short_id: "01234567", revision: 1 }] });
    const shown = ok(JSON.stringify({ summary: "# 質問\n\n## 直した経緯\n\n- 1 回目（2026-12-19T01:00:00+00:00）: 数え直した\n\n## 状態\n\n- 回答を待っている" }));
    const run: SessionPlace["run"] = (command) => async (args, opts) => (args.includes("show") ? shown : await place.run(command)(args, opts));
    const [read] = await readSessionApprovals([{ ...place, run }]);
    expect(read?.approvals[0]?.material.brief).toEqual({ short_id: "01234567", revisions: [{ at: "2026-12-19T01:00:00.000Z", reason: "数え直した", fields: [] }] });
  });

  it.each([
    ["ndf run", { run: [RUN, { ...RUN, name: "7" }] }],
    ["ndf run（承認の材料が無い）", { run: [RUN, { ...RUN, name: "#9", approval: null }] }],
    ["ndf supervisor", { plan: [PLAN, { ...PLAN, name: 9 }] }],
    ["ndf supervisor（承認の材料が違う）", { plan: [PLAN, { ...PLAN, approval: { what: 1 } }] }],
    ["ndf ask", { ask: [ASK, { ...ASK, id: "短い" }] }],
    ["ndf ask（object でない）", { ask: [ASK, "壊れた値"] }],
  ] satisfies [string, Outputs][])("形に合わない 1 件は読めない 1 件と数え、読めた分は載せる: %s", async (_name, outputs) => {
    expect(await sent(outputs)).toMatchObject({ complete: false, unread: [{ reason: "item_unknown", count: 1 }], digests: { length: 1 } });
  });

  it("3 つの読み取りの、形に合わない件数を足し合わせる", async () => {
    expect(await sent({ run: [{}], plan: [{}], ask: [{}, {}] })).toMatchObject({ complete: false, unread: [{ reason: "item_unknown", count: 4 }] });
  });

  it("待っていないと分かる項目と、計画の行では問わない項目は、形が違っても読めない件数に数えない", async () => {
    const run = [{ name: "#1", result: "stopped" }];
    const plan = [
      { kind: "issue", name: "#1", result: "queued" },
      { kind: "verification", name: ASK.id, result: "asking" },
      { ...PLAN, approval: { what: "GitHub で承認する", on_github: "review" } },
    ];
    expect(await sent({ run, plan, ask: [{ id: ASK.id, state: "retracted" }] })).toMatchObject({ complete: true, digests: [] });
  });

  describe("リリースの承認を待つ間（#3645）", () => {
    it("リリースは計画の行として 1 行だけ載り、`ndf run` の行は読めない件数に数えない", async () => {
      const outputs = { run: [RELEASE_RUN], plan: [RELEASE_PLAN], planMetrics: RUNNING_PLAN };
      const place = await sent(outputs);
      expect(place).toMatchObject({ complete: true, digests: { length: 1 } });
      expect(place).not.toHaveProperty("unread");
      const [read] = await readSessionApprovals([placeOf(outputs)]);
      expect(read?.approvals).toEqual([expect.objectContaining({ issue: null, step: "release_pull", pr: 40, source: "plan" })]);
    });

    it("済んだ Issue の依頼は、全部を読めた一覧から外れる", async () => {
      const release = { plan: [RELEASE_PLAN], planMetrics: RUNNING_PLAN };
      const before = await sent({ run: [RUN, RELEASE_RUN], ...release });
      const after = await sent({ run: [{ ...RUN, result: "done" }, RELEASE_RUN], ...release });
      expect(before).toMatchObject({ complete: true, digests: { length: 2 } });
      expect(after).toMatchObject({ complete: true, digests: [before.digests[1]] });
    });

    it.each([
      ["計画が動いていて、まだ問わない", { plan: [{ ...RELEASE_PLAN, result: "approval_held" }], planMetrics: RUNNING_PLAN }],
      ["計画が動いていて、人が「まだ出さない」と答えた後で行が無い", { planMetrics: RUNNING_PLAN }],
    ] satisfies [string, Outputs][])("計画が受け持つ承認は、行が無くても数えない: %s", async (_name, outputs) => {
      expect(await sent({ run: [RELEASE_RUN], ...outputs })).toMatchObject({ complete: true, digests: [] });
    });

    it("計画のプロセスが止まっていても、計画の行が出ていれば数えない", async () => {
      expect(await sent({ run: [RELEASE_RUN], plan: [RELEASE_PLAN], planMetrics: { ...RUNNING_PLAN, runner: null } })).toMatchObject({ complete: true, digests: { length: 1 } });
    });

    it.each([
      ["計画が無い", {}, 0],
      ["計画のプロセスが止まっている", { plan: [{ ...RELEASE_PLAN, result: "approval_held" }], planMetrics: { ...RUNNING_PLAN, runner: null } }, 0],
      ["計画が一時停止している", { planMetrics: { ...RUNNING_PLAN, state: "paused" } }, 0],
      ["計画がほかのリポジトリだけを流し、そのリリースを問うている", { plan: [{ ...RELEASE_PLAN, repo: SUB }], planMetrics: { ...RUNNING_PLAN, repos: [SUB] } }, 1],
      ["止まった計画の行が、出すかどうかの確認だけ", { plan: [{ ...RELEASE_PLAN, approval: undefined }] }, 1],
    ] satisfies [string, Outputs, number][])("計画が受け持たないリリースの承認は、黙って消さずに読めない 1 件と数える: %s", async (_name, outputs, length) => {
      expect(await sent({ run: [RELEASE_RUN], ...outputs })).toMatchObject({ complete: false, unread: [{ reason: "item_unknown", count: 1 }], digests: { length } });
    });

    it("リリースを待つ間も、形に合わない Issue の項目は数え、待っていないリリースは数えない", async () => {
      expect(await sent({ run: [RELEASE_RUN, { ...RUN, name: "7" }], plan: [RELEASE_PLAN], planMetrics: RUNNING_PLAN })).toMatchObject({ complete: false, unread: [{ reason: "item_unknown", count: 1 }] });
      expect(await sent({ run: [{ ...RELEASE_RUN, result: "running" }] })).toMatchObject({ complete: true, digests: [] });
    });

    it("計画の出力が壊れていれば、壊れたことだけを数える", async () => {
      expect(await sent({ run: [RELEASE_RUN], plan: BROKEN })).toMatchObject({ complete: false, unread: [{ reason: "output_broken", count: 1 }] });
    });
  });

  it.each([
    ["ndf run", { run: BROKEN, ask: [ASK] }],
    ["ndf supervisor", { plan: BROKEN, ask: [ASK] }],
    ["ndf ask", { ask: BROKEN, run: [RUN] }],
    ["ndf supervisor（外側の形が違う）", { plan: "[]", ask: [ASK] }],
  ] satisfies [string, Outputs][])("出力の JSON が壊れていれば待ちは無いと読まず、壊れたことを載せる: %s", async (_name, outputs) => {
    expect(await sent(outputs)).toMatchObject({ complete: false, unread: [{ reason: "output_broken", count: 1 }], digests: { length: 1 } });
  });

  it("`ndf run` か質問の出力が壊れている間は、同じものを問うか分からない計画の行を、二重に問わない", async () => {
    expect(await sent({ run: BROKEN, plan: [{ ...PLAN, name: "#7" }] })).toMatchObject({ complete: false, digests: [] });
    expect(await sent({ ask: BROKEN, plan: [{ ...PLAN, reason: `回答は \`ndf ask show ${ASK.id}\` を見る` }] })).toMatchObject({ complete: false, digests: [] });
  });

  it.each([
    ["origin", "origin_unreadable", { origin: FAILED }],
    ["課題の管理先", "tracker_unreadable", { tracker: FAILED }],
  ] as const)("サブリポジトリの %s を読めなければ、載せられなかった項目の数を %s に数え、ほかの項目は載せる", async (_name, reason, trouble) => {
    const plan = [PLAN, { ...PLAN, name: "#9", repo: SUB }, { ...PLAN, name: "#10", repo: SUB }];
    expect(await sent({ plan, ask: [{ ...ASK, repo: SUB }], ...trouble })).toMatchObject({ complete: false, unread: [{ reason, count: 3 }], digests: { length: 1 } });
  });

  it("待ちが 50 件ちょうどなら全部、51 件なら切った 1 件を数える", async () => {
    const plan = (count: number) => Array.from({ length: count }, (_, n) => ({ ...PLAN, name: `#${n + 1}` }));
    expect(await sent({ plan: plan(50) })).toMatchObject({ complete: true, digests: { length: 50 } });
    expect(await sent({ plan: plan(51) })).toMatchObject({ complete: false, unread: [{ reason: "limit_exceeded", count: 1 }], digests: { length: 50 } });
  });

  it("理由が重なれば、理由ごとに載せる", async () => {
    const { unread } = await sent({ run: BROKEN, plan: [{ ...PLAN, repo: SUB }, {}], ask: [{ ...ASK, repo: SUB }], origin: FAILED });
    expect(unread).toEqual([
      { reason: "origin_unreadable", count: 2 },
      { reason: "output_broken", count: 1 },
      { reason: "item_unknown", count: 1 },
    ]);
  });

  it("unread を返さない 1 つ前の版のコンテナの答えも読む", () => {
    const before = { container_id: SESSION, repository: "acme/web", approvals: [] };
    expect(SESSION_JOBS.read_approvals.result.parse([before])).toEqual([{ ...before, unread: [] }]);
  });

  it("計画の出力が壊れている間は、答えの承認をもう待っていないとは読まない", async () => {
    const { run } = placeOf({ plan: BROKEN });
    const jobs = localJobs((_id, command) => run(command));
    const answer = { kind: "approval", container_id: SESSION, repository: "acme/web", issue: 8, answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", digest: "d".repeat(64), word: "approved", reason: null } as const;
    expect(await jobs.find_answer({ answer, check: true })).toEqual({ state: "unread" });
  });

  it("nd-approvals は、読めた行を出したうえで、全部は読めなかったことと理由を出して 1 で終わる", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { home: "/nonexistent", out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
    expect(await ndApprovalsCommand([], io, placeOf({ plan: BROKEN, ask: [ASK] }).run)).toBe(1);
    expect(out).toHaveLength(2);
    expect(err.join("\n")).toContain("ndf の出力が壊れている: 1 件");
  });
});
