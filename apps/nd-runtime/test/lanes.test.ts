import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneInstructionResult, type LaneInstruction } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClock } from "@nd-factory/core/clock";
import { makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { createLaneRunner, LANE_INSTRUCTIONS_FILE, type LaneRunnerDeps } from "../src/lanes.ts";
import { readLaneStatus, readReleases } from "../src/ndf-runs.ts";
import { readState, writeState } from "../src/state.ts";
import { createHarness, START_MS, type Harness } from "./fixtures/run-harness.ts";

const T0 = Date.parse("2026-12-13T15:00:00Z");
const LANE = "lane_01890a5d-ac96-774b-bcce-000000000001" as const;
const ANSWER = "01890a5d-ac96-774b-bcce-0000000000a1";

let root: string;
let dir: string;
let repo: string;
let h: Harness | undefined;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-lanes-")));
  dir = join(root, "state");
  repo = join(root, "acme-web");
  await mkdir(dir);
  await mkdir(repo);
});
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await rm(root, { recursive: true, force: true });
});

const git: CommandRunner = async () => ({ code: 0, stdout: "git@github.com:acme/web.git\n", stderr: "" });
const json = (code: number, value: unknown): CommandResult => ({ code, stdout: JSON.stringify(value), stderr: "" });
const item = (issue: number, result: string, over: Record<string, unknown> = {}) => ({ name: `#${issue}`, result, step: "build", reason: null, pr: null, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", ...over });
const waits = (what: string) => item(12, "waiting", { step: "approve_design", approval: { what } });

/** 偽の ndf。`--status` は今の `items` を返し、ほかは `run` が答える（既定は起動の成功）。打った引数を残す */
function fakeNdf(items: unknown[] = []) {
  const fake = {
    items,
    version: { code: 0, stdout: "ndf 12.2.4\n", stderr: "" } as CommandResult,
    calls: [] as string[][],
    run: async (_args: readonly string[]): Promise<CommandResult> => json(0, { status: "ok", items: [], metrics: {} }),
    runner: (async (args, opts): Promise<CommandResult> => {
      if (args.includes("--help")) return { code: 0, stdout: "usage: ndf run [--detach] [--stop]", stderr: "" };
      if (args[0] === "--version") return fake.version;
      if (args.includes("--status")) return json(0, { items: fake.items, metrics: { status_version: 1 } });
      expect(opts?.cwd).toBe(repo);
      fake.calls.push([...args]);
      return await fake.run(args);
    }) as CommandRunner,
  };
  return fake;
}

const start = (over: Partial<Extract<LaneInstruction, { kind: "start" | "resume" | "stop" }>> = {}): LaneInstruction => ({ lane_id: LANE, generation: 1, kind: "start", repository: "Acme/Web", issues: [12, 13], ...over });

async function setup(ndf: ReturnType<typeof fakeNdf>, over: Partial<LaneRunnerDeps> = {}) {
  await writeState(dir, { extra_config_dirs: [], lane_repos: [{ path: repo, repo: "acme/web", concurrency: 2 }] });
  const clock = { ms: T0 };
  const problems: string[] = [];
  /** 新しいプロセス（状態ディレクトリだけが残る）。指示を渡して、結果を返す */
  const process = () => {
    const runner = createLaneRunner({ dir, ndf: ndf.runner, git, nowMs: () => clock.ms, sessionPlace: async () => null, onDone: () => undefined, onProblem: (reason) => problems.push(reason), ...over });
    return async (...instructions: LaneInstruction[]) => {
      runner.accept(instructions);
      await runner.idle();
      const results = [...runner.results()];
      for (const result of results) expect(laneInstructionResult.safeParse(result).error).toBeUndefined();
      runner.sent(results);
      return results;
    };
  };
  return { clock, problems, process };
}

describe("始める・続ける", () => {
  it("始める指示を 2 回受けても、ndf run は 1 回だけ起動する。起き直した後も、前の世代の指示でも起動しない（I7）", async () => {
    const ndf = fakeNdf();
    const { process } = await setup(ndf);
    const take = process();
    const launched = { lane_id: LANE, generation: 2, state: "launched" };
    expect(await take(start({ generation: 2 }), start({ generation: 2 }))).toEqual([launched]);
    expect(ndf.calls).toEqual([["--output-format=json", "run", "12", "13", "--detach", "--concurrency", "2"]]);
    // 応答を失って同じ指示がまた来た。打たずに結果だけを送り直す
    expect(await take(start({ generation: 2 }))).toEqual([launched]);
    expect(await process()(start({ generation: 2 }))).toEqual([launched]);
    expect(await process()(start({ generation: 1 }))).toEqual([]);
    expect(ndf.calls).toHaveLength(1);
    // 続きから流す指示は、次の世代で来る
    expect(await take(start({ generation: 3, kind: "resume", issues: [13] }))).toEqual([{ ...launched, generation: 3 }]);
    expect(ndf.calls).toHaveLength(2);
  });

  it.each([
    ["進んでいれば打ち直さない", [item(12, "running")], 1],
    ["打った後に記録が変わっていれば打ち直さない", [item(12, "stopped", { updated_at: "2026-12-13T15:00:01+00:00" })], 1],
    ["何も変わっていなければ打ち直す", [item(12, "stopped")], 2],
  ])("打った直後に落ちたら、起きた後に進みを読んで決める: %s", async (_name, items, calls) => {
    const ndf = fakeNdf();
    const abort = new AbortController();
    const { process, clock } = await setup(ndf, { signal: abort.signal });
    ndf.run = async () => {
      abort.abort();
      throw new Error("落ちた");
    };
    expect(await process()(start())).toEqual([]);
    const after = await setup(ndf);
    after.clock.ms = clock.ms + 60_000;
    ndf.run = async () => json(0, {});
    ndf.items = items;
    expect(await after.process()(start())).toEqual([{ lane_id: LANE, generation: 1, state: "launched" }]);
    expect(ndf.calls).toHaveLength(calls);
  });

  it.each([
    ["引数の誤りは、知らない版", json(2, { cause: { kind: "invalid", detail: "引数の誤り" } }), { reason: "ndf_unusable", text: "引数の誤り" }],
    ["tmux が無い", json(69, { cause: { kind: "deps", detail: "tmux が無い" } }), { reason: "launch_failed", text: "tmux が無い" }],
    ["出力を読めない", { code: 1, stdout: "", stderr: "x" }, { reason: "launch_failed", text: "ndf が終了コード 1 で終わった" }],
    ["ndf が無い", "ENOENT", { reason: "launch_failed", text: "ndf が見つからない" }],
    ["60 秒で戻らない", "ETIMEDOUT", { reason: "launch_failed", text: "ndf が時間内に戻らなかった" }],
  ] as const)("起動できなければ、NDF の理由をそのまま添える: %s", async (_name, outcome, failure) => {
    const ndf = fakeNdf();
    ndf.run = async () => {
      if (typeof outcome === "string") throw Object.assign(new Error(outcome), { code: outcome });
      return outcome;
    };
    const { process } = await setup(ndf);
    expect(await process()(start())).toEqual([{ lane_id: LANE, generation: 1, state: "failed", ...failure }]);
  });

  it("戻らなくても、動いていれば起動したとする", async () => {
    const ndf = fakeNdf([item(13, "running")]);
    ndf.run = async () => {
      throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
    };
    const { process } = await setup(ndf);
    expect(await process()(start())).toEqual([{ lane_id: LANE, generation: 1, state: "launched" }]);
  });

  it("許していないリポジトリと、origin の違うクローンでは、何も打たない", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const answer: LaneInstruction = { lane_id: LANE, generation: 1, kind: "answer", repository: "acme/web", issue: 12, answer_id: ANSWER, digest: "a".repeat(64), word: "approved", reason: null };
    const other = await setup(ndf);
    const refused = await other.process()(start({ repository: "acme/other" }), { ...answer, repository: "acme/other" }, start({ kind: "stop", repository: "acme/other", generation: 4 }));
    expect(refused).toEqual([
      { lane_id: LANE, generation: 1, state: "failed", reason: "launch_failed", text: "このマシンで流すことを許していないリポジトリ: acme/other" },
      expect.objectContaining({ state: "answer_failed", reason: "launch_failed" }),
    ]);
    const moved = await setup(ndf, { git: async () => ({ code: 0, stdout: "https://github.com/acme/fork.git\n", stderr: "" }) });
    expect(await moved.process()(start(), answer, start({ kind: "stop" }))).toEqual([expect.objectContaining({ state: "failed", text: expect.stringContaining("origin") as string }), expect.objectContaining({ state: "answer_failed" })]);
    expect(ndf.calls).toEqual([]);
  });
});

describe("止める", () => {
  it("ndf run --stop を打ち、動いている課題が無くなってから、読み直した進みを添えて知らせる", async () => {
    const ndf = fakeNdf([item(12, "running"), item(13, "running"), item(99, "running")]);
    const { process, problems } = await setup(ndf);
    const take = process();
    expect(await take(start({ kind: "stop" }))).toEqual([]);
    expect(problems).toEqual(["stop_not_finished"]);
    // まだ動いていたので、次に受け取ったときにまた打つ
    ndf.items = [item(12, "done", { pr: 80 }), item(13, "stopped_by_user"), item(99, "running")];
    expect(await take(start({ kind: "stop" }))).toEqual([
      expect.objectContaining({ lane_id: LANE, generation: 1, state: "stopped", status_version: "1", items: [expect.objectContaining({ issue: 12, result: "done", pr: 80 }), expect.objectContaining({ issue: 13, result: "stopped_by_user" })] }),
    ]);
    expect(ndf.calls).toEqual(Array.from({ length: 2 }, () => ["--output-format=json", "run", "--stop", "12", "13"]));
  });
});

describe("答えを渡す", () => {
  const answerTo = async (ndf: ReturnType<typeof fakeNdf>, over: { word?: "approved" | "request_changes"; reason?: string | null } = {}): Promise<LaneInstruction> => {
    const digest = (await readLaneStatus(ndf.runner, repo))?.approvals[0]?.digest as string;
    return { lane_id: LANE, generation: 1, kind: "answer", repository: "acme/web", issue: 12, answer_id: ANSWER, digest, word: "approved", reason: null, ...over };
  };
  const failure = { lane_id: LANE, generation: 1, answer_id: ANSWER, issue: 12, state: "answer_failed" };

  const APPROVE = ["--output-format=json", "run", "12", "--approve", "--detach"];
  const REJECT = ["--output-format=json", "run", "12", "--reject=危険が足りない", "--detach"];

  it.each(["12.2.4", "12.2.10", "12.3.0", "13.0.0"])("答えを付け直さない版（%s）では、承認も差し戻しも打つ", async (version) => {
    for (const [over, args] of [[{}, APPROVE], [{ word: "request_changes", reason: "危険が足りない" }, REJECT]] as const) {
      const ndf = fakeNdf([waits("設計の方針")]);
      ndf.version = { code: 0, stdout: `ndf ${version}\n`, stderr: "" };
      const { process } = await setup(ndf);
      expect(await process()(await answerTo(ndf, over))).toEqual([]);
      expect(ndf.calls).toEqual([args]);
      await rm(join(dir, LANE_INSTRUCTIONS_FILE));
    }
  });

  it.each([
    ["古い版", { code: 0, stdout: "ndf 12.2.3\n", stderr: "" }],
    ["前の番号が古い版", { code: 0, stdout: "ndf 11.4.7\n", stderr: "" }],
    ["版を出せない版", { code: 2, stdout: "", stderr: "知らないサブコマンド: --version" }],
    ["読めない版", { code: 0, stdout: "ndf dev\n", stderr: "" }],
  ])("答えを付け直す版か、版が分からなければ、承認も差し戻しも打たず、渡せない理由を返す: %s", async (_name, version) => {
    const ndf = fakeNdf([waits("設計の方針")]);
    ndf.version = version;
    const { process } = await setup(ndf);
    for (const over of [{}, { word: "request_changes", reason: "危険が足りない" }] as const) {
      expect(await process()(await answerTo(ndf, over))).toEqual([{ ...failure, reason: "answer_unavailable", text: null }]);
    }
    expect(ndf.calls).toEqual([]);
  });

  it("--approve を打った直後に落ちても、起きた後に次の承認を通さない（I5）", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const { process, clock } = await setup(ndf);
    const instruction = await answerTo(ndf);
    ndf.run = async () => {
      // 打った後、NDF は次の承認で待つところまで進んだ。結果を記す前に落ちる
      ndf.items = [waits("本番へのマージ")];
      throw new Error("落ちた");
    };
    expect(await process()(instruction)).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "run", "12", "--approve", "--detach"]]);
    clock.ms += 600_000;
    expect(await process()(instruction)).toEqual([]);
    expect(ndf.calls).toHaveLength(1);
  });

  it("読んだ後に承認の中身が変わったか、もう待っていなければ渡さない（I5）", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const { process } = await setup(ndf);
    const instruction = await answerTo(ndf);
    for (const items of [[waits("書き直した方針")], [item(12, "running")]]) {
      ndf.items = items;
      expect(await process()(instruction)).toEqual([{ ...failure, reason: "approval_changed", text: null }]);
    }
    expect(ndf.calls).toEqual([]);
  });

  it("同じ承認で待ったままなら 60 秒ごとに 3 回まで打ち、NDF の理由を添えて失敗にする", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    ndf.run = async () => json(3, { cause: { kind: "precondition", detail: "別のセッションがある" } });
    const { process, clock } = await setup(ndf);
    const instruction = await answerTo(ndf, { word: "request_changes", reason: "--approve" });
    const take = process();
    for (let i = 0; i < 3; i += 1) {
      expect(await take(instruction)).toEqual([]);
      expect(await take(instruction)).toEqual([]);
      clock.ms += 60_000;
    }
    expect(ndf.calls).toEqual(Array.from({ length: 3 }, () => ["--output-format=json", "run", "12", "--reject=--approve", "--detach"]));
    expect(await take(instruction)).toEqual([{ ...failure, reason: "launch_failed", text: "別のセッションがある" }]);
  });
});

describe("セッションの承認へ答えを渡す", () => {
  const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
  type SessionAnswer = Extract<LaneInstruction, { kind: "session_answer" }>;
  const to = (digest: string, over: Partial<SessionAnswer> = {}): SessionAnswer => ({ kind: "session_answer", container_id: SESSION, repository: "acme/web", issue: 12, answer_id: ANSWER, digest, word: "approved", reason: null, ...over });
  /** コンテナの中の偽の ndf と git。打った作業ディレクトリを残す */
  const inside = (ndf: ReturnType<typeof fakeNdf>) => {
    const paths: string[] = [];
    const run = (command: string): CommandRunner =>
      command === "git" ? git : command === "sh" ? async () => ({ code: 0, stdout: "web", stderr: "" }) : async (args, opts) => (paths.push(opts?.cwd ?? ""), ndf.runner(args, { ...opts, cwd: repo }));
    const sessionPlace: LaneRunnerDeps["sessionPlace"] = async (id) => (id === SESSION ? { container_id: id, run } : null);
    return { paths, sessionPlace };
  };

  it("セッションのコンテナでは、その中のクローンで打つ。動いていなければ打たずに理由を返す", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const digest = (await readLaneStatus(ndf.runner, repo))?.approvals[0]?.digest as string;
    const { paths, sessionPlace } = inside(ndf);
    const { process } = await setup(ndf, { sessionPlace });
    expect(await process()(to(digest))).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "run", "12", "--approve", "--detach"]]);
    expect(new Set(paths.filter((path) => path !== ""))).toEqual(new Set(["/work/web"]));
    const stopped = to(digest, { container_id: "ses_01890a5d-ac96-774b-bcce-000000000002", answer_id: "01890a5d-ac96-774b-bcce-0000000000a2" });
    expect(await process()(stopped)).toEqual([expect.objectContaining({ state: "session_answer_failed", answer_id: stopped.answer_id, digest, reason: "launch_failed" })]);
    expect(ndf.calls).toHaveLength(1);
  });

  it.each([
    ["approved", null, "MINOR で出す"],
    ["request_changes", "来週にする", "まだ出さない。理由: 来週にする"],
  ] as const)("リリースの確認の答えは、要望として 1 回だけ渡す（%s）。確認が残ったままなら、待った後に失敗にする", async (word, reason, text) => {
    const ndf = fakeNdf([{ kind: "release", name: "minor", repo: "/work/web", result: "asking", reason: "2.4.0 を出しますか", pulls: [] }]);
    const digest = (await readReleases(ndf.runner, "/work/web"))?.[0]?.digest as string;
    const { process, clock } = await setup(ndf, { sessionPlace: inside(ndf).sessionPlace });
    const answer = to(digest, { issue: null, word, reason });
    expect(await process()(answer)).toEqual([]);
    clock.ms += 14 * 60_000;
    expect(await process()(answer)).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "queue", `--ask=${text}`]]);
    clock.ms += 60_000;
    expect(await process()(answer)).toEqual([expect.objectContaining({ state: "session_answer_failed", issue: null, reason: "launch_failed" })]);
    expect(ndf.calls).toHaveLength(1);
  });
});

describe("ndf ask の質問へ回答を渡す（#629）", () => {
  const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
  const QUESTION = "0123456789abcdef0123456789abcdef";
  type AskAnswer = Extract<LaneInstruction, { kind: "ask_answer" }>;
  const to = (over: Partial<AskAnswer> = {}): AskAnswer => ({ kind: "ask_answer", container_id: SESSION, repository: "acme/web", issue: null, answer_id: ANSWER, digest: "d".repeat(64), question_id: QUESTION, option: "足さない", note: null, by: "acme-dev", ...over });

  /** 偽の NDF の質問の保存先。先に効いた 1 つだけを残し、同じ回答は効かせずに成功を返す。会話へ渡した回数を数える */
  function fakeAsk() {
    const fake = {
      settled: null as string | null,
      retracted: false,
      delivered: 0,
      calls: [] as string[][],
      kill: false,
      runner: (async (args) => {
        fake.calls.push([...args]);
        // マシンが止まって、打ったかが分からないまま終わった
        if (fake.kill) throw Object.assign(new Error("killed"), { code: "ETIMEDOUT" });
        const said = args.filter((a) => a.startsWith("--option=") || a.startsWith("--note=")).join(" ");
        if (fake.retracted || (fake.settled !== null && fake.settled !== said)) return json(4, { status: "stopped", cause: { kind: "precondition", detail: "取り下げ済みなので受けない" } });
        if (fake.settled === null) {
          fake.settled = said;
          fake.delivered += 1;
        }
        return json(0, { status: "ok", items: [], metrics: { applied: fake.delivered === 1 } });
      }) as CommandRunner,
    };
    return fake;
  }
  const placeOf = (ndf: CommandRunner): LaneRunnerDeps["sessionPlace"] => async (id) =>
    id === SESSION ? { container_id: id, run: (command) => (command === "git" ? git : command === "sh" ? async () => ({ code: 0, stdout: "web", stderr: "" }) : ndf) } : null;

  it("コンテナの中のクローンで ndf ask answer を打つ。結果は質問が待たなくなったことで API が決める", async () => {
    const ask = fakeAsk();
    const { process } = await setup(fakeNdf(), { sessionPlace: placeOf(ask.runner) });
    expect(await process()(to({ note: "--approve" }))).toEqual([]);
    expect(ask.calls).toEqual([["--output-format=json", "ask", "answer", QUESTION, "--option=足さない", "--note=--approve", "--by=acme-dev"]]);
    expect(ask.delivered).toBe(1);
  });

  it("渡す前にマシンが止まって起き直しても、同じ指示で打ち直し、回答は 1 回だけ効く", async () => {
    const ask = fakeAsk();
    const { process, clock } = await setup(fakeNdf(), { sessionPlace: placeOf(ask.runner) });
    ask.kill = true;
    expect(await process()(to())).toEqual([]);
    expect(ask.delivered).toBe(0);
    ask.kill = false;
    // 起き直した nd ランタイムは、間を空けてから打ち直す
    expect(await process()(to())).toEqual([]);
    expect(ask.calls).toHaveLength(1);
    clock.ms += 60_000;
    expect(await process()(to())).toEqual([]);
    // 質問がまだ一覧に残る間に、もう一度受け取っても、NDF は同じ回答を 2 度効かせない
    clock.ms += 60_000;
    expect(await process()(to())).toEqual([]);
    expect(ask.calls).toHaveLength(3);
    expect(ask.delivered).toBe(1);
  });

  it("取り下げられた質問には渡さず、理由を返す。コンテナが動いていなければ打たない", async () => {
    const ask = fakeAsk();
    ask.retracted = true;
    const { process } = await setup(fakeNdf(), { sessionPlace: placeOf(ask.runner) });
    expect(await process()(to())).toEqual([{ answer_id: ANSWER, container_id: SESSION, repository: "acme/web", issue: null, digest: "d".repeat(64), state: "session_answer_failed", reason: "approval_changed", text: "取り下げ済みなので受けない" }]);
    const other = to({ container_id: "ses_01890a5d-ac96-774b-bcce-000000000002", answer_id: "01890a5d-ac96-774b-bcce-0000000000a2" });
    expect(await process()(other)).toEqual([expect.objectContaining({ state: "session_answer_failed", reason: "launch_failed" })]);
    expect(ask.delivered).toBe(0);
  });
});

describe("runCommand: レーンの指示", () => {
  it.each([{}, { send_declined: true }])("知らされた指示を受け取って起動し、結果を送り、レーンの進みを載せる。会話を送らない設定でも動く（%o）", async (state) => {
    h = await createHarness({ server: { interval: 60 }, state: { lane_repos: [{ path: repo, repo: "acme/web", concurrency: null }], ...state } });
    const server = h.server;
    const ndf = fakeNdf();
    ndf.run = async () => {
      ndf.items = [item(12, "running", { tmux: { server: "ndf", session: "acme", attach: "tmux -L ndf attach -t acme" } })];
      return json(0, {});
    };
    server.instructions = [start({ repository: "acme/web", issues: [12] })];
    server.lanes = [{ lane_id: LANE, generation: 1, repository: "acme/web", issues: [12] }];
    h.start({ ndf: ndf.runner, git });
    await h.runUntil(() => server.laneResults.length > 0 && server.heartbeats.at(-1)?.lane_runs?.[0]?.items.length === 1);
    expect(server.laneResults).toEqual([{ lane_id: LANE, generation: 1, state: "launched" }]);
    expect(server.heartbeats.at(-1)?.lane_runs).toEqual([{ lane_id: LANE, generation: 1, status_version: "1", items: [expect.objectContaining({ issue: 12, result: "running", attach: "tmux -L ndf attach -t acme" })] }]);
    // 進みを読むだけの許し（--run-repo）の一覧には出さない
    expect(server.heartbeats.flatMap((beat) => beat.runs ?? [])).toEqual([]);
    expect(ndf.calls).toHaveLength(1);
    expect(server.invalid).toBe(0);
    expect(JSON.parse(await readFile(join(h.dir, LANE_INSTRUCTIONS_FILE), "utf8"))).toMatchObject({ records: [{ key: LANE, generation: 1, result: { state: "launched" } }] });
  });

  it("応答を検証できない間は、新しい指示を実行せず、流しているものを止めない。検証できたら、報告してから続ける", async () => {
    const time = { now: () => START_MS };
    const api = await makeInstallation(createClock(() => time.now()));
    h = await createHarness({ server: { interval: 60 }, state: { lane_repos: [{ path: repo, repo: "acme/web", concurrency: null }], response_trust: { key: api.key } } });
    const { server, clock } = h;
    time.now = () => clock.now();
    server.signer = api.sign;
    const ndf = fakeNdf();
    ndf.run = async () => {
      ndf.items = [item(12, "running")];
      return json(0, {});
    };
    server.instructions = [start({ repository: "acme/web", issues: [12] })];
    h.start({ ndf: ndf.runner, git });
    await h.runUntil(() => server.laneResults.length === 1);

    // 署名できない相手が、止める指示と新しい指示を返す
    server.signer = null;
    const next = { ...start({ repository: "acme/web", issues: [14] }), lane_id: "lane_01890a5d-ac96-774b-bcce-000000000002" } as LaneInstruction;
    server.instructions = [start({ generation: 2, kind: "stop", issues: [12] }), next];
    const before = server.paths.length;
    await h.runFor(1_800_000);
    expect(server.paths.length).toBeGreaterThan(before);
    expect(server.paths.slice(before)).not.toContain("/v1/machine/lane_instructions/list");
    expect(ndf.calls).toHaveLength(1);
    expect((await readState(h.dir))?.response_unverified).toBe(true);

    server.signer = api.sign;
    server.instructions = [next];
    server.heartbeats.length = 0;
    await h.runUntil(() => server.laneResults.length === 2 && server.heartbeats.length >= 2);
    expect(ndf.calls).toHaveLength(2);
    expect(server.heartbeats[0]?.reports).toEqual(["response_unverified"]);
    expect(server.heartbeats.at(-1)?.reports).toBeUndefined();
  });
});
