import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApprovalEvidence, approvalEvidence } from "@nd-factory/contracts/approval-evidence";
import { type ApprovalAnswer, approvalAnswerResult, approvalRequest } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AnswerRunnerDeps, APPROVAL_ANSWERS_FILE, createAnswerRunner } from "../src/approval-answers.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { readSupervisorApprovals, readRunApprovals } from "../src/ndf-runs.ts";
import { askOf } from "../src/session-asks.ts";
import { approvalKey, keepWaiting, readSessionApprovals, sessionApprovalDue, waitingPlaces } from "../src/session-approvals.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

const T0 = Date.parse("2026-12-13T15:00:00Z");
const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const OTHER_SESSION = "ses_01890a5d-ac96-774b-bcce-000000000002";
const ANSWER = "01890a5d-ac96-774b-bcce-0000000000a1";
/** コンテナの中のクローンの場所 */
const CLONE = "/work/web";
type Evidence = Pick<AnswerRunnerDeps, "takesEvidence" | "placeEvidence">;
/** 開発のセッション。証拠を置こうとしたら落とす */
const NO_EVIDENCE: Evidence = {
  takesEvidence: async () => false,
  placeEvidence: async () => {
    throw new Error("開発のセッションに証拠を置いた");
  },
};

/** コンテナが動いていないので、仕事を頼まない */
const NO_JOBS = localJobs(() => async () => {
  throw new Error("動いていないコンテナでコマンドを打った");
});

let root: string;
let dir: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-answers-")));
  dir = join(root, "state");
  await mkdir(dir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const json = (code: number, value: unknown): CommandResult => ({ code, stdout: JSON.stringify(value), stderr: "" });
const item = (issue: number, result: string, over: Record<string, unknown> = {}) => ({ name: `#${issue}`, result, step: "build", reason: null, pr: null, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", ...over });
const waits = (what: string) => item(12, "waiting", { step: "approve_requirement", approval: { what } });

/** コンテナの中の偽の ndf。`--status` は今の `items` を返し、ほかは `run` が答える（既定は成功）。打った引数を残す */
function fakeNdf(items: unknown[] = []) {
  const fake = {
    items,
    version: { code: 0, stdout: "ndf 12.2.4\n", stderr: "" } as CommandResult,
    calls: [] as string[][],
    run: async (_args: readonly string[]): Promise<CommandResult> => json(0, { status: "ok", items: [], metrics: {} }),
    runner: (async (args, opts): Promise<CommandResult> => {
      if (args[0] === "--version") return fake.version;
      expect(opts?.cwd).toBe(CLONE);
      if (args.includes("--status")) return json(0, { items: fake.items, metrics: { status_version: 1 } });
      fake.calls.push([...args]);
      return await fake.run(args);
    }) as CommandRunner,
  };
  return fake;
}

async function setup(ndf: CommandRunner, evidence: Evidence = NO_EVIDENCE) {
  const clock = { ms: T0 };
  const problems: string[] = [];
  const run = (command: string): CommandRunner =>
    command === "git" ? async () => ({ code: 0, stdout: "git@github.com:acme/web.git\n", stderr: "" }) : command === "sh" ? async () => ({ code: 0, stdout: "web", stderr: "" }) : ndf;
  /** 新しいプロセス（状態ディレクトリだけが残る）。答えを渡して、結果を返す */
  const process = () => {
    const runner = createAnswerRunner({
      dir,
      nowMs: () => clock.ms,
      isRunning: async (id) => id === SESSION,
      jobs: localJobs((_id, command) => run(command)),
      ...evidence,
      onDone: () => undefined,
      onProblem: (reason) => problems.push(reason),
    });
    return async (...answers: ApprovalAnswer[]) => {
      runner.accept(answers);
      await runner.idle();
      const results = [...runner.results()];
      for (const result of results) expect(approvalAnswerResult.safeParse(result).error).toBeUndefined();
      runner.sent(results);
      return results;
    };
  };
  return { clock, problems, process };
}

describe("セッションの承認へ答えを渡す", () => {
  type RunAnswer = Extract<ApprovalAnswer, { kind: "approval" }>;
  const to = (digest: string, over: Partial<RunAnswer> = {}): RunAnswer => ({ kind: "approval", container_id: SESSION, repository: "acme/web", issue: 12, answer_id: ANSWER, digest, word: "approved", reason: null, ...over });
  const answerTo = async (ndf: ReturnType<typeof fakeNdf>, over: Partial<RunAnswer> = {}): Promise<RunAnswer> => to((await readRunApprovals(ndf.runner, CLONE))?.[0]?.digest as string, over);
  const failure = { answer_id: ANSWER, container_id: SESSION, repository: "acme/web", issue: 12, state: "failed" };

  const APPROVE = ["--output-format=json", "run", "12", "--approve", "--detach"];
  const REJECT = ["--output-format=json", "run", "12", "--reject=危険が足りない", "--detach"];

  it.each(["12.2.4", "12.2.10", "12.3.0", "13.0.0"])("答えを付け直さない版（%s）では、承認も差し戻しも打つ", async (version) => {
    for (const [over, args] of [[{}, APPROVE], [{ word: "request_changes", reason: "危険が足りない" }, REJECT]] as const) {
      const ndf = fakeNdf([waits("設計の方針")]);
      ndf.version = { code: 0, stdout: `ndf ${version}\n`, stderr: "" };
      const { process } = await setup(ndf.runner);
      expect(await process()(await answerTo(ndf, over))).toEqual([]);
      expect(ndf.calls).toEqual([args]);
      await rm(join(dir, APPROVAL_ANSWERS_FILE));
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
    const { process } = await setup(ndf.runner);
    for (const over of [{}, { word: "request_changes", reason: "危険が足りない" }] as const) {
      expect(await process()(await answerTo(ndf, over))).toMatchObject([{ ...failure, reason: "answer_unavailable", text: null }]);
    }
    expect(ndf.calls).toEqual([]);
  });

  it("--approve を打った直後に落ちても、起きた後に次の承認を通さない（I5）", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const { process, clock } = await setup(ndf.runner);
    const answer = await answerTo(ndf);
    ndf.run = async () => {
      // 打った後、NDF は次の承認で待つところまで進んだ。結果を記す前に落ちる
      ndf.items = [waits("本番へのマージ")];
      throw new Error("落ちた");
    };
    expect(await process()(answer)).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "run", "12", "--approve", "--detach"]]);
    clock.ms += 600_000;
    expect(await process()(answer)).toEqual([]);
    expect(ndf.calls).toHaveLength(1);
  });

  it("読んだ後に承認の中身が変わったか、もう待っていなければ渡さない（I5）", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const { process } = await setup(ndf.runner);
    const answer = await answerTo(ndf);
    for (const items of [[waits("書き直した方針")], [item(12, "running")]]) {
      ndf.items = items;
      expect(await process()(answer)).toMatchObject([{ ...failure, reason: "approval_changed", text: null }]);
    }
    expect(ndf.calls).toEqual([]);
  });

  it("同じ承認で待ったままなら 60 秒ごとに 3 回まで打ち、NDF の理由を添えて失敗にする", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    ndf.run = async () => json(3, { cause: { kind: "precondition", detail: "別のセッションがある" } });
    const { process, clock } = await setup(ndf.runner);
    const answer = await answerTo(ndf, { word: "request_changes", reason: "--approve" });
    const take = process();
    for (let i = 0; i < 3; i += 1) {
      expect(await take(answer)).toEqual([]);
      expect(await take(answer)).toEqual([]);
      clock.ms += 60_000;
    }
    expect(ndf.calls).toEqual(Array.from({ length: 3 }, () => ["--output-format=json", "run", "12", "--reject=--approve", "--detach"]));
    expect(await take(answer)).toMatchObject([{ ...failure, reason: "launch_failed", text: "別のセッションがある" }]);
  });

  it("コンテナが動いていないか、答えのリポジトリのクローンがコンテナに無ければ、打たずに理由を返す", async () => {
    const ndf = fakeNdf([waits("設計の方針")]);
    const { process } = await setup(ndf.runner);
    const results = await process()(await answerTo(ndf, { container_id: OTHER_SESSION }), await answerTo(ndf, { repository: "acme/other", answer_id: "01890a5d-ac96-774b-bcce-0000000000a2" }));
    expect(results).toMatchObject([
      { state: "failed", reason: "launch_failed", text: "セッションのコンテナが動いていない" },
      { state: "failed", reason: "launch_failed", text: "コンテナに origin が acme/other のクローンが無い" },
    ]);
    expect(ndf.calls).toEqual([]);
  });

  it.each([
    ["approved", null, "2.4.0 で出す"],
    ["request_changes", "来週にする", "2.4.0 はまだ出さない。理由: 来週にする"],
  ] as const)("リリースの確認の答えは、要望として 1 回だけ渡す（%s）。確認が残ったままなら、待った後に失敗にする", async (word, reason, text) => {
    const ndf = fakeNdf([{ kind: "release", name: "minor", repo: "/work/web", result: "asking", reason: "2.4.0 を出しますか", pulls: [] }]);
    const digest = (await readSupervisorApprovals(ndf.runner, "/work/web"))?.[0]?.digest as string;
    const { process, clock } = await setup(ndf.runner);
    const answer = to(digest, { issue: null, word, reason });
    expect(await process()(answer)).toEqual([]);
    clock.ms += 14 * 60_000;
    expect(await process()(answer)).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "supervisor", `--ask=${text}`]]);
    clock.ms += 60_000;
    expect(await process()(answer)).toEqual([expect.objectContaining({ state: "failed", issue: null, reason: "launch_failed" })]);
    expect(ndf.calls).toHaveLength(1);
  });
});

// NOTE: 現状固定（#801 のリファクタリングの前に、リリースの確認の答えと回答の打ち直しの分岐を固定する）。根拠は仕様でなく今の出力
describe("リリースの確認の答えと、回答の打ち直し（現状固定）", () => {
  const RELEASE = { kind: "release", name: "minor", repo: "/work/web", result: "asking", reason: "2.4.0 を出しますか", pulls: [] };
  const release = (digest: string, over: Partial<ApprovalAnswer> = {}): ApprovalAnswer =>
    ({ kind: "approval", container_id: SESSION, repository: "acme/web", issue: null, answer_id: ANSWER, digest, word: "approved", reason: null, ...over }) as ApprovalAnswer;

  it("改名の前の NDF では、確認を前の名前（ndf queue）で読み、答えも前の名前で 1 回だけ効かせる（#854）", async () => {
    const ndf = fakeNdf([RELEASE]);
    const before: CommandRunner = async (args, opts) => (args.includes("supervisor") ? json(2, { cause: { kind: "invalid" } }) : await ndf.runner(args, opts));
    const digest = (await readSupervisorApprovals(before, "/work/web"))?.[0]?.digest as string;
    const { process } = await setup(before);
    expect(await process()(release(digest))).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "queue", "--ask=2.4.0 で出す"]]);
  });

  it("リリースの確認の要望を打てなければ、待たずに NDF の理由を添えて失敗にする", async () => {
    const ndf = fakeNdf([RELEASE]);
    ndf.run = async () => json(3, { cause: { kind: "precondition", detail: "キューが止まっている" } });
    const digest = (await readSupervisorApprovals(ndf.runner, "/work/web"))?.[0]?.digest as string;
    const { process } = await setup(ndf.runner);
    expect(await process()(release(digest))).toMatchObject([{ state: "failed", issue: null, reason: "launch_failed", text: "キューが止まっている" }]);
    expect(ndf.calls).toEqual([["--output-format=json", "supervisor", "--ask=2.4.0 で出す"]]);
  });

  it("リリースの確認を待っていなければ、打たずに渡さない。打った後に待たなくなれば何も返さない", async () => {
    const ndf = fakeNdf([RELEASE]);
    const digest = (await readSupervisorApprovals(ndf.runner, "/work/web"))?.[0]?.digest as string;
    const { process, clock } = await setup(ndf.runner);
    const answer = release(digest);
    ndf.items = [];
    expect(await process()(answer)).toMatchObject([{ state: "failed", issue: null, reason: "approval_changed", text: null }]);
    expect(ndf.calls).toEqual([]);
    ndf.items = [RELEASE];
    expect(await process()(answer)).toEqual([]);
    ndf.items = [];
    clock.ms += 20 * 60_000;
    expect(await process()(answer)).toEqual([]);
    expect(ndf.calls).toHaveLength(1);
  });

  it("回答を打って結果が分からなければ 60 秒ごとに 3 回まで打ち、4 回目は打たずに最後の理由を添えて失敗にする", async () => {
    const calls: string[][] = [];
    const runner = (async (args) => {
      calls.push([...args]);
      throw Object.assign(new Error("killed"), { code: "ETIMEDOUT" });
    }) as CommandRunner;
    const { process, clock } = await setup(runner);
    const ask = { kind: "ask", container_id: SESSION, repository: "acme/web", issue: null, answer_id: ANSWER, digest: "d".repeat(64), question_id: "0123456789abcdef0123456789abcdef", option: "足さない", note: null, by: "acme-dev" } as ApprovalAnswer;
    const take = process();
    for (let i = 0; i < 3; i += 1) {
      expect(await take(ask)).toEqual([]);
      clock.ms += 60_000;
    }
    expect(await take(ask)).toMatchObject([{ state: "failed", reason: "launch_failed", text: "ndf が時間内に戻らなかった" }]);
    expect(calls).toHaveLength(3);
  });
});

describe("ndf ask の質問へ回答を渡す（#629）", () => {
  const QUESTION = "0123456789abcdef0123456789abcdef";
  type AskAnswer = Extract<ApprovalAnswer, { kind: "ask" }>;
  const to = (over: Partial<AskAnswer> = {}): AskAnswer => ({ kind: "ask", container_id: SESSION, repository: "acme/web", issue: null, answer_id: ANSWER, digest: "d".repeat(64), question_id: QUESTION, option: "足さない", note: null, by: "acme-dev", ...over });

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
  it("コンテナの中のクローンで ndf ask answer を打つ。結果は質問が待たなくなったことで API が決める", async () => {
    const ask = fakeAsk();
    const { process } = await setup(ask.runner);
    expect(await process()(to({ note: "--approve" }))).toEqual([]);
    expect(ask.calls).toEqual([["--output-format=json", "ask", "answer", QUESTION, "--option=足さない", "--note=--approve", "--by=acme-dev"]]);
    expect(ask.delivered).toBe(1);
  });

  it("渡す前にマシンが止まって起き直しても、同じ回答で打ち直し、回答は 1 回だけ効く", async () => {
    const ask = fakeAsk();
    const { process, clock } = await setup(ask.runner);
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
    const { process } = await setup(ask.runner);
    expect(await process()(to())).toEqual([{ answer_id: ANSWER, container_id: SESSION, repository: "acme/web", issue: null, digest: "d".repeat(64), state: "failed", reason: "approval_changed", text: "取り下げ済みなので受けない" }]);
    const other = to({ container_id: OTHER_SESSION, answer_id: "01890a5d-ac96-774b-bcce-0000000000a2" });
    expect(await process()(other)).toEqual([expect.objectContaining({ state: "failed", reason: "launch_failed" })]);
    expect(ask.delivered).toBe(0);
  });
});

describe("キューだけにある承認待ちへの答え（#1016）", () => {
  // 形は NDF 12.4.4 の `ndf supervisor --status` の項目（中身は作り物）
  const MERGE = { what: "本番へのマージ", pulls: ["https://github.com/acme/web/pull/5"], head: "0123456789abcdef0123456789abcdef01234567", into: "main へマージする", deploys_checked: [], risks: [] };
  const APPROVAL = { kind: "issue", name: "#7", repo: CLONE, result: "asking", reason: "本番へのマージを承認するか", title: "絞り込み", approval: MERGE };
  const QUESTION = { kind: "issue", name: "#8", repo: CLONE, result: "asking", reason: "閉じてよいか", title: "古い" };
  const PULL = { kind: "release", name: "minor", repo: CLONE, result: "asking", reason: "版上げの PR を本番へマージするか", approval: { ...MERGE, what: "本番へのリリース", version: "2.4.0", pr: "https://github.com/acme/web/pull/31" } };
  // NDF 12.10.0 の、版上げの PR を作らないリリースの項目（#2306）
  const COMMIT = { ...PULL, reason: "本番へ出すか", approval: { ...PULL.approval, version: "2026.12.24-1225", pr: "", commit: `https://github.com/acme/web/commit/${MERGE.head}`, unreleased: "まだ出さない変更は 0 件", links: [] } };
  const answerOf = (digest: string, issue: number | null, over: Partial<RunAnswer> = {}): RunAnswer => ({ kind: "approval", container_id: SESSION, repository: "acme/web", issue, answer_id: ANSWER, digest, word: "approved", reason: null, ...over });
  type RunAnswer = Extract<ApprovalAnswer, { kind: "approval" }>;
  const digestOf = async (ndf: ReturnType<typeof fakeNdf>, name: string) => (await readSupervisorApprovals(ndf.runner, CLONE))?.find((a) => (a.issue === null ? name === "release" : `#${a.issue}` === name))?.digest as string;
  const asked = (ndf: ReturnType<typeof fakeNdf>) => ndf.calls.filter((args) => args.some((arg) => arg.startsWith("--ask=")));
  const place = (ndf: ReturnType<typeof fakeNdf>) => ({
    container_id: SESSION,
    run: (command: string): CommandRunner =>
      command === "git" ? async () => ({ code: 0, stdout: "git@github.com:acme/web.git\n", stderr: "" }) : command === "sh" ? async () => ({ code: 0, stdout: "web", stderr: "" }) : ndf.runner,
  });

  /** 決まった形の答え（`--approve`・`--reject`。devbasex/ai-plugins#6399）を持たない前の版。知らない引数を終了コード 2 で断る */
  const withoutAnswerCommand = (ndf: ReturnType<typeof fakeNdf>) => {
    ndf.run = async (args) => (args.some((arg) => /^--(approve|reject)=/.test(arg)) ? json(2, { cause: { kind: "invalid" } }) : json(0, { status: "ok", items: [], metrics: {} }));
  };
  const answered = (ndf: ReturnType<typeof fakeNdf>) => ndf.calls.filter((args) => args.some((arg) => /^--(approve|reject)=/.test(arg)));

  it.each([
    ["#7", APPROVAL, 7, "approved", null, ["--approve=7", `--head=${MERGE.head}`]],
    ["#7", APPROVAL, 7, "request_changes", "テストが足りない", ["--reject=7", `--head=${MERGE.head}`, "--reason=テストが足りない"]],
    ["release", PULL, null, "approved", null, ["--approve=release", `--head=${MERGE.head}`]],
    ["release", PULL, null, "request_changes", "--approve", ["--reject=release", `--head=${MERGE.head}`, "--reason=--approve"]],
    ["release", COMMIT, null, "approved", null, ["--approve=release", `--head=${MERGE.head}`]],
    ["release", COMMIT, null, "request_changes", "まだ早い", ["--reject=release", `--head=${MERGE.head}`, "--reason=まだ早い"]],
  ] as const)("新しい NDF では、%s の承認・却下を文でなく、対象とフロントが見せた資料の先頭のコミットを持つ決まった形で 1 回だけ渡す（%s・%s）", async (name, item, issue, word, reason, args) => {
    const ndf = fakeNdf([item]);
    const { process, clock } = await setup(ndf.runner);
    const answer = answerOf(await digestOf(ndf, name), issue, { word, reason });
    expect(await process()(answer)).toEqual([]);
    clock.ms += 60_000;
    expect(await process()(answer)).toEqual([]);
    expect(ndf.calls).toEqual([["--output-format=json", "supervisor", ...args]]);
    expect(asked(ndf)).toEqual([]);
  });

  it("NDF が先頭の違いで答えを断ったら、文で送り直さず、NDF の理由を添えて答えの前の待ちへ戻す", async () => {
    const ndf = fakeNdf([APPROVAL]);
    const why = "#7 への回答を記録しない: 回答した先頭 0123456789ab は今の先頭 fedcba987654 と違う";
    ndf.run = async () => json(3, { status: "stopped", cause: { kind: "precondition", detail: why } });
    const { process } = await setup(ndf.runner);
    expect(await process()(answerOf(await digestOf(ndf, "#7"), 7))).toEqual([{ answer_id: ANSWER, container_id: SESSION, repository: "acme/web", issue: 7, digest: await digestOf(ndf, "#7"), state: "failed", reason: "approval_changed", text: why }]);
    expect(ndf.calls).toEqual([["--output-format=json", "supervisor", "--approve=7", `--head=${MERGE.head}`]]);
  });

  it.each([
    ["#7", APPROVAL, 7, "approved", null, "#7 を承認する"],
    ["#7", APPROVAL, 7, "request_changes", "テストが足りない", "#7 を却下する。理由: テストが足りない"],
    ["#8", QUESTION, 8, "request_changes", "まだ使う", "#8 を却下する。理由: まだ使う"],
    ["release", PULL, null, "approved", null, "#31 を承認する"],
    ["release", PULL, null, "request_changes", "来週にする", "#31 はまだ出さない。理由: 来週にする"],
  ] as const)("決まった形の答えを持たない前の NDF と、質問には、%s の承認・却下を NDF の質問が挙げる例の形でスーパーバイザーへ 1 回だけ渡す（%s・%s）", async (name, item, issue, word, reason, text) => {
    const ndf = fakeNdf([item]);
    withoutAnswerCommand(ndf);
    const { process, clock } = await setup(ndf.runner);
    const answer = answerOf(await digestOf(ndf, name), issue, { word, reason });
    expect(await process()(answer)).toEqual([]);
    clock.ms += 60_000;
    expect(await process()(answer)).toEqual([]);
    expect(asked(ndf)).toEqual([["--output-format=json", "supervisor", `--ask=${text}`]]);
    // 決まった形は、承認の対象（Issue の承認・版上げの PR）にだけ試す。前の版は新しい名前と前の名前のどちらでも断る。質問には試さない
    expect(answered(ndf)).toHaveLength(name === "#8" ? 0 : 2);
  });

  it("承認の依頼にし、答えた後にキューが待たなくなれば、待っている承認からも消える", async () => {
    const ndf = fakeNdf([APPROVAL, QUESTION, PULL]);
    const before = await readSessionApprovals([place(ndf)]);
    expect(before[0]?.approvals.map(({ issue, step }) => [issue, step])).toEqual([
      [7, "approve_merge"],
      [8, "supervisor_ask"],
      [null, "release_pull"],
    ]);
    const { process } = await setup(ndf.runner);
    expect(await process()(answerOf(await digestOf(ndf, "#8"), 8))).toEqual([]);
    ndf.items = [APPROVAL, PULL];
    expect(await process()(answerOf(await digestOf(ndf, "#8"), 8))).toEqual([]);
    expect(waitingPlaces(await readSessionApprovals([place(ndf)]))[0]?.digests).toEqual(before[0]?.approvals.filter(({ issue }) => issue !== 8).map(({ digest }) => digest));
  });

  describe("計画の承認と `ndf ask` の質問が同じコンテナで待つとき（#1205）", () => {
    // `ndf ask list` の回答を待つ質問（中身は作り物）
    const ASK = { version: 1, id: "0123456789abcdef0123456789abcdef", source: "ndf-ask:environment", question: "有料の検証環境を足すか", blocked: "e2e の場所が決まらない", findings: ["環境は 1 つ（src/env.ts:10）"], evidence: [{ kind: "file", ref: "src/env.ts:10", excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }], options: [{ label: "足す", changes: "費用が増える", compare: { 費用: "増える" } }, { label: "足さない", changes: "待つ", compare: { 費用: "変わらない" } }], recommendation: { option: "足さない", reason: "待ちは 1 日" }, reversible: "後から足せる", repo: CLONE, session: "0c1d2e3f-0000-4000-8000-000000000001", asked_at: "2026-12-13T23:00:00+09:00", state: "waiting", answer: null, retracted: null, delivered_at: null };
    const waitingAll = async () => {
      const ndf = fakeNdf([APPROVAL, PULL]);
      ndf.run = async (args) => (args.includes("ask") ? json(0, { status: "ok", items: [ASK], metrics: { ask_version: 1 } }) : json(0, { status: "ok", items: [], metrics: {} }));
      return await readSessionApprovals([place(ndf)]);
    };

    it("送る依頼は、計画の承認（リリースの PR を含む）も質問も、どれも API の形（approvalRequest）に通る", async () => {
      const places = await waitingAll();
      const approvals = places[0]?.approvals ?? [];
      expect(approvals.map(({ step }) => step)).toEqual(["approve_merge", "release_pull", "ask"]);
      const sent = approvals.map(({ digest }) => sessionApprovalDue([{ container_id: SESSION, digest }], places));
      for (const request of sent) expect(approvalRequest.safeParse(request).error?.issues).toBeUndefined();
      expect(sent.map((request) => request?.pr)).toEqual([null, 31, null]);
    });

    it("先頭の依頼が拒まれても、資料が変わるまで飛ばして後ろの質問を送る。待たなくなった印は捨てる", async () => {
      const places = await waitingAll();
      const wanted = (places[0]?.approvals ?? []).map(({ digest }) => ({ container_id: SESSION, digest }));
      const rejected = new Set<string>();
      expect(sessionApprovalDue(wanted, places, rejected)?.step).toBe("approve_merge");
      rejected.add(approvalKey(wanted[0]!));
      rejected.add(approvalKey(wanted[1]!));
      expect(sessionApprovalDue(wanted, places, rejected)?.step).toBe("ask");
      keepWaiting(rejected, [{ ...places[0]!, approvals: places[0]!.approvals.slice(1) }]);
      expect([...rejected]).toEqual([approvalKey(wanted[1]!)]);
    });
  });

  describe("計画の行と `ndf ask` の質問が同じ判断を指すとき（#1309）", () => {
    // 形は NDF 12.4.13 の `decide:` の質問と、それを待つ計画の行（中身は作り物）
    const ID = "c6c498f20123456789abcdef01234567";
    const ASK = { version: 1, id: ID, source: "ndf-ask:decision", question: "成功を付ける時点をどちらで作るか", blocked: "#9 の作り方が決まらない", findings: ["Webhook と定期の読みがある"], evidence: [{ kind: "issue", ref: "#9", excerpt: "decide: どちらで作るか", clipped: false, redacted: false }], options: [{ label: "承認", changes: "Webhook で作る" }, { label: "取り下げ", changes: "作らない" }], recommendation: { option: "承認", reason: "早い" }, asked_at: "2026-12-18T09:00:00+09:00", state: "waiting", answer: null };
    const PLAN = { kind: "issue", name: "#9", repo: CLONE, result: "asking", reason: `決めることを待つ: decide: どちらで作るか（\`ndf ask show ${ID}\` で根拠を読み、\`ndf ask answer ${ID} --option 承認\` で回答する）`, title: "成功を付ける" };
    const read = async (asks: unknown[], items: unknown[] = [PLAN, APPROVAL]) => {
      const ndf = fakeNdf(items);
      ndf.run = async (args) => (args.includes("ask") ? json(0, { status: "ok", items: asks, metrics: { ask_version: 1 } }) : json(0, { status: "ok", items: [], metrics: {} }));
      return ((await readSessionApprovals([place(ndf)]))[0]?.approvals ?? []).map(({ issue, step }) => [issue, step]);
    };

    it("フロントに出すのは `ndf ask` の質問の 1 行だけで、承認ゲート（材料を持つ行）は今のとおり承認の行に出る", async () => {
      expect(await read([ASK])).toEqual([
        [7, "approve_merge"],
        [null, "ask"],
      ]);
    });

    it("質問に答えた後、計画の行が理由を書き換える前も、計画の行の側から出さない", async () => {
      expect(await read([{ ...ASK, state: "answered", answer: { option: "承認", note: null, by: "acme", at: "2026-12-18T10:00:00+09:00" } }])).toEqual([[7, "approve_merge"]]);
    });

    it("理由が指す質問が `ndf ask list` に無ければ、計画の行を質問の行として出す（問いを落とさない）", async () => {
      expect(await read([])).toEqual([
        [9, "supervisor_ask"],
        [7, "approve_merge"],
      ]);
    });

    it("承認の材料を持つ行は、理由が質問の ID を書いていても承認の行に出す", async () => {
      expect(await read([ASK], [{ ...APPROVAL, reason: PLAN.reason }])).toEqual([
        [7, "approve_merge"],
        [null, "ask"],
      ]);
    });
  });

  it("`ndf run` が同じ Issue の承認を待つときは、`ndf run` の依頼 1 つにし、答えも `ndf run` へ渡す", async () => {
    const run = item(7, "waiting", { step: "approve_merge", pr: 5, approval: MERGE });
    const ndf = fakeNdf([run, APPROVAL]);
    const approvals = (await readSessionApprovals([place(ndf)]))[0]?.approvals ?? [];
    expect(approvals.map(({ issue, pr }) => [issue, pr])).toEqual([[7, 5]]);
    const { process } = await setup(ndf.runner);
    expect(await process()(answerOf(approvals[0]!.digest, 7))).toEqual([]);
    expect(ndf.calls.filter((args) => args.includes("run"))).toEqual([["--output-format=json", "run", "7", "--approve", "--detach"]]);
    expect(asked(ndf)).toEqual([]);
  });
});

describe("サブリポジトリ（同じコンテナの別のクローン）の承認（#1229）", () => {
  const MAIN = "/work/factory";
  const SUB = "/work/plugins";
  const ORIGINS: Record<string, string> = { [MAIN]: "git@github.com:acme/factory.git", [SUB]: "https://github.com/acme/plugins.git" };
  const MERGE = { what: "本番へのマージ", pulls: ["https://github.com/acme/plugins/pull/5"], head: "0123456789abcdef0123456789abcdef01234567", into: "main へマージする", deploys_checked: [], risks: [] };
  // 計画はコンテナに 1 つで、主リポジトリとサブリポジトリの項目が並ぶ（形は NDF 12.4.4 の `ndf supervisor --status`。中身は作り物）
  const SUB_APPROVAL = { kind: "issue", name: "#7", repo: SUB, result: "asking", reason: "本番へのマージを承認するか", title: "絞り込み", approval: MERGE };
  const MAIN_QUESTION = { kind: "issue", name: "#8", repo: MAIN, result: "asking", reason: "閉じてよいか", title: "古い" };
  const ELSEWHERE = { ...SUB_APPROVAL, name: "#9", repo: "/home/someone/plugins" };
  // 質問は計画と同じくコンテナに 1 か所に置かれ、`repo` は質問を出したリポジトリ（形は NDF 12.4.14 の ask.schema.json。中身は作り物）
  const QUESTION = { version: 1, id: "0123456789abcdef0123456789abcdef", source: "ndf-ask:decision", question: "#7 の作り方をどちらにするか", blocked: "#7 が進まない", findings: ["2 つの案がある"], evidence: [{ kind: "issue", ref: "#7", excerpt: "絞り込み", clipped: false, redacted: false }], options: [{ label: "承認", changes: "作る" }, { label: "取り下げ", changes: "作らない" }], recommendation: { option: "承認", reason: "早い" }, repo: SUB, session: null, asked_at: "2026-12-18T09:00:00+09:00", state: "waiting" };
  const VERIFY = { version: 1, id: "fedcba9876543210fedcba9876543210", kind: "verification", source: "ndf-ask:verification", request: { title: "画面で絞り込めること", target: { ref: "#6479", title: "絞り込み", version: "1.2.0" }, purpose: "済むと #6479 を閉じられる", why_you: "本物の画面が要る", cost: "約 5 分", preparation: "なし", steps: [{ open: "一覧", do: "絞り込む", expect: "1 行になる" }], rollback: "なし" }, repo: SUB, session: null, asked_at: "2026-12-18T09:00:00+09:00", state: "waiting" };

  /** 主リポジトリが `main`（`/work/<main>`）のコンテナ。`clones` はコンテナの中のクローン。どの場所で打っても同じ計画を返す。打った場所と引数を残す */
  function container(containerId: string, main: string, clones: readonly string[], items: unknown[], asks: unknown[] = []) {
    const calls: { cwd: string | undefined; args: string[] }[] = [];
    const ndf: CommandRunner = async (args, opts) => {
      if (args[0] === "--version") return { code: 0, stdout: "ndf 12.4.4\n", stderr: "" };
      if (args.includes("--status")) return json(0, { items, metrics: { status_version: 1 } });
      if (args.includes("list")) return json(0, { status: "ok", items: asks, metrics: { ask_version: 1 } });
      calls.push({ cwd: opts?.cwd, args: [...args] });
      return json(0, { status: "ok", items: [], metrics: {} });
    };
    const git: CommandRunner = async (_args, opts) => {
      const origin = clones.includes(opts?.cwd ?? "") ? ORIGINS[opts?.cwd ?? ""] : undefined;
      return origin === undefined ? { code: 128, stdout: "", stderr: "not a git repository" } : { code: 0, stdout: `${origin}\n`, stderr: "" };
    };
    const sh: CommandRunner = async () => ({ code: 0, stdout: main, stderr: "" });
    // 質問の Issue はどれも開いている（閉じた Issue の質問の取り下げは approvals-preview.test.ts）
    const gh: CommandRunner = async () => ({ code: 0, stdout: "OPEN\n", stderr: "" });
    return { calls, place: { container_id: containerId, run: (command: string): CommandRunner => (command === "git" ? git : command === "sh" ? sh : command === "gh" ? gh : ndf) } };
  }

  it("主リポジトリのコンテナで、計画の asking の repo がサブリポジトリのクローンなら、そのリポジトリの名前で承認の依頼にし、フロントの承認をそのクローンで渡す", async () => {
    const factory = container(SESSION, "factory", [MAIN, SUB], [SUB_APPROVAL, MAIN_QUESTION, ELSEWHERE]);
    const places = await readSessionApprovals([factory.place]);
    expect(places.map(({ repository, approvals }) => ({ repository, approvals: approvals.map(({ repository: r, issue }) => [r, issue]) }))).toEqual([
      {
        repository: "acme/factory",
        approvals: [
          ["acme/factory", 8],
          ["acme/plugins", 7],
        ],
      },
    ]);
    const digest = places[0]!.approvals.find(({ issue }) => issue === 7)!.digest;
    const request = sessionApprovalDue([{ container_id: SESSION, digest }], places);
    expect(approvalRequest.safeParse(request).error?.issues).toBeUndefined();
    expect(request).toMatchObject({ container_id: SESSION, repository: "acme/plugins", issue: 7 });

    // フロントで承認・却下した答えは、サブリポジトリのクローンの中のスーパーバイザーへ渡る
    for (const [word, reason, args] of [
      ["approved", null, ["--approve=7", `--head=${MERGE.head}`]],
      ["request_changes", "テストが足りない", ["--reject=7", `--head=${MERGE.head}`, "--reason=テストが足りない"]],
    ] as const) {
      factory.calls.length = 0;
      const runner = createAnswerRunner({ dir, nowMs: () => T0, isRunning: async (id) => id === SESSION, jobs: localJobs((_id, command) => factory.place.run(command)), ...NO_EVIDENCE, onDone: () => undefined, onProblem: () => undefined });
      runner.accept([{ kind: "approval", container_id: SESSION, repository: "acme/plugins", issue: 7, answer_id: ANSWER, digest, word, reason }]);
      await runner.idle();
      expect(runner.results()).toEqual([]);
      expect(factory.calls).toEqual([{ cwd: SUB, args: ["--output-format=json", "supervisor", ...args] }]);
      await rm(join(dir, APPROVAL_ANSWERS_FILE));
    }
  });

  describe("`ndf ask` の質問と検証依頼（#1327）", () => {
    const rows = (places: Awaited<ReturnType<typeof readSessionApprovals>>) => places.flatMap(({ approvals }) => approvals.map(({ repository, issue, step }) => [repository, issue, step]));

    it("サブリポジトリで出した質問と検証依頼は、主リポジトリでなく、そのサブリポジトリの名前で依頼にし、回答もそのクローンで渡す", async () => {
      const factory = container(SESSION, "factory", [MAIN, SUB], [], [QUESTION, VERIFY, { ...QUESTION, id: "0123456789abcdef0123456789abcde0", repo: MAIN }]);
      const places = await readSessionApprovals([factory.place]);
      expect(rows(places)).toEqual([
        ["acme/factory", null, "ask"],
        ["acme/plugins", null, "ask"],
        ["acme/plugins", 6479, "ask_verification"],
      ]);
      const digest = places[0]!.approvals.find(({ issue }) => issue === 6479)!.digest;
      const request = sessionApprovalDue([{ container_id: SESSION, digest }], places);
      expect(approvalRequest.safeParse(request).error?.issues).toBeUndefined();
      expect(request).toMatchObject({ repository: "acme/plugins", issue: 6479 });
      expect(request).not.toHaveProperty("repo");

      const runner = createAnswerRunner({ dir, nowMs: () => T0, isRunning: async (id) => id === SESSION, jobs: localJobs((_id, command) => factory.place.run(command)), ...NO_EVIDENCE, onDone: () => undefined, onProblem: () => undefined });
      runner.accept([{ kind: "ask", container_id: SESSION, repository: "acme/plugins", issue: 6479, answer_id: ANSWER, digest, question_id: VERIFY.id, option: "期待どおり", note: null, by: "acme-dev" }]);
      await runner.idle();
      expect(factory.calls.map(({ cwd }) => cwd)).toEqual([SUB]);
    });

    it("質問を出したリポジトリが読めない（クローンでない・origin を読めない）質問は、主リポジトリで補って登録しない", async () => {
      const lost = [
        { ...QUESTION, repo: "/home/someone/plugins" },
        { ...VERIFY, repo: "/work/gone" },
      ];
      expect(rows(await readSessionApprovals([container(SESSION, "factory", [MAIN, SUB], [], lost).place]))).toEqual([]);
      // 計画の行も同じ
      expect(rows(await readSessionApprovals([container(SESSION, "factory", [MAIN], [SUB_APPROVAL], []).place]))).toEqual([]);
    });
  });

  describe("同じ PC で 2 つのセッションが動き、計画が別々のとき（#3539）", () => {
    /** 別のセッションが待つ、同じサブリポジトリの別の承認 */
    const OTHER_APPROVAL = { ...SUB_APPROVAL, name: "#9", title: "並べ替え", approval: { ...MERGE, pulls: ["https://github.com/acme/plugins/pull/6"] } };
    type Places = Awaited<ReturnType<typeof readSessionApprovals>>;
    const subsOf = (places: Places, session: string) => (places.find(({ container_id }) => container_id === session)?.approvals ?? []).filter(({ repository }) => repository === "acme/plugins");
    const inBothOrders = async (a: Parameters<typeof readSessionApprovals>[0][number], b: typeof a) => [await readSessionApprovals([a, b]), await readSessionApprovals([b, a])];
    const unreadable = (place: ReturnType<typeof container>["place"]): typeof place => ({ ...place, run: (command) => (command === "ndf" ? async () => ({ code: 1, stdout: "", stderr: "読めない" }) : place.run(command)) });

    it.each([
      ["空", container(OTHER_SESSION, "plugins", [SUB, MAIN], []).place],
      ["読めない", unreadable(container(OTHER_SESSION, "plugins", [SUB, MAIN], []).place)],
      ["別の承認を待つ", container(OTHER_SESSION, "plugins", [SUB, MAIN], [OTHER_APPROVAL]).place],
    ])("サブリポジトリを主リポジトリに持つセッションが始まっても、待つセッションの承認・質問・検証依頼は一覧に残る: 新しいセッションの計画が%s", async (_name, started) => {
      const factory = container(SESSION, "factory", [MAIN, SUB], [SUB_APPROVAL, MAIN_QUESTION], [QUESTION, VERIFY]).place;
      const [alone] = await readSessionApprovals([factory]);
      expect(subsOf([alone!], SESSION).map(({ source }) => source)).toEqual(["plan", "ask", "ask"]);
      for (const places of await inBothOrders(factory, started)) expect(places.find(({ container_id }) => container_id === SESSION)).toEqual(alone);
    });

    it("どちらのセッションもそのリポジトリを主リポジトリに持たず、同じ承認・質問・検証依頼を待つなら、読む順によらず両方の一覧に残る", async () => {
      const first = container(SESSION, "factory", [MAIN, SUB], [SUB_APPROVAL], [QUESTION, VERIFY]).place;
      const second = container(OTHER_SESSION, "factory", [MAIN, SUB], [SUB_APPROVAL], [QUESTION, VERIFY]).place;
      for (const places of await inBothOrders(first, second)) {
        expect(subsOf(places, SESSION).map(({ source }) => source)).toEqual(["plan", "ask", "ask"]);
        expect(subsOf(places, OTHER_SESSION)).toEqual(subsOf(places, SESSION));
      }
    });

    it("同じサブリポジトリの別々の承認を待つなら、どちらの依頼も出て、答えはそれぞれを待つセッションにだけ届く", async () => {
      const sessions = new Map([
        [SESSION, container(SESSION, "factory", [MAIN, SUB], [SUB_APPROVAL])],
        [OTHER_SESSION, container(OTHER_SESSION, "plugins", [SUB, MAIN], [OTHER_APPROVAL])],
      ]);
      const places = await readSessionApprovals([...sessions.values()].map(({ place }) => place));
      const wanted = waitingPlaces(places).flatMap(({ container_id, digests }) => digests.map((digest) => ({ container_id, digest })));
      const requests = wanted.map((one) => sessionApprovalDue([one], places));
      expect(requests).toEqual([expect.objectContaining({ container_id: SESSION, repository: "acme/plugins", issue: 7 }), expect.objectContaining({ container_id: OTHER_SESSION, repository: "acme/plugins", issue: 9 })]);

      const runner = createAnswerRunner({ dir, nowMs: () => T0, isRunning: async (id) => sessions.has(id), jobs: localJobs((id, command) => sessions.get(id)!.place.run(command)), ...NO_EVIDENCE, onDone: () => undefined, onProblem: () => undefined });
      runner.accept(requests.map((request, i) => ({ kind: "approval", container_id: request!.container_id, repository: "acme/plugins", issue: request!.issue, answer_id: `${ANSWER.slice(0, -1)}${i + 1}`, digest: request!.digest, word: "approved", reason: null })));
      await runner.idle();
      expect(runner.results()).toEqual([]);
      expect([...sessions.values()].map(({ calls }) => calls)).toEqual([
        [{ cwd: SUB, args: ["--output-format=json", "supervisor", "--approve=7", `--head=${MERGE.head}`] }],
        [{ cwd: SUB, args: ["--output-format=json", "supervisor", "--approve=9", `--head=${MERGE.head}`] }],
      ]);
    });

    it("計画が待たなくなったサブリポジトリの承認は、別のセッションがあっても一覧から消える", async () => {
      const started = container(OTHER_SESSION, "plugins", [SUB, MAIN], []).place;
      expect(waitingPlaces(await readSessionApprovals([container(SESSION, "factory", [MAIN, SUB], []).place, started])).map(({ digests }) => digests)).toEqual([[], []]);
    });
  });
});

// NOTE: 現状固定（#1822 のリファクタリングの前に、答えを順に処理する仕組みの振る舞いを固定する）
describe("答えを順に処理する仕組み（現状固定）", () => {
  const question = (): ApprovalAnswer => ({ kind: "ask", container_id: SESSION, repository: "acme/web", issue: null, answer_id: ANSWER, digest: "d".repeat(64), question_id: "0123456789abcdef0123456789abcdef", option: "足さない", note: null, by: "acme-dev" });

  it("思わぬ失敗は onProblem に error を渡し、結果を残さず、次に受け取ったときに続ける。終わるたびに onDone を呼ぶ", async () => {
    const problems: string[] = [];
    let done = 0;
    let broken = true;
    const runner = createAnswerRunner({
      dir,
      nowMs: () => T0,
      isRunning: async () => {
        if (broken) throw new Error("読めない");
        return false;
      },
      jobs: NO_JOBS,
      ...NO_EVIDENCE,
      onDone: () => void (done += 1),
      onProblem: (reason) => problems.push(reason),
    });
    runner.accept([question()]);
    await runner.idle();
    expect(problems).toEqual(["error"]);
    expect(runner.results()).toEqual([]);
    expect(done).toBe(1);
    broken = false;
    runner.accept([question()]);
    await runner.idle();
    expect(runner.results()).toMatchObject([{ answer_id: ANSWER, state: "failed", reason: "launch_failed", text: "セッションのコンテナが動いていない" }]);
    expect(done).toBe(2);
    // 送っていない結果と同じ答えは、二重に受けない
    runner.accept([question()]);
    await runner.idle();
    expect(runner.results()).toHaveLength(1);
    expect(done).toBe(2);
    runner.sent([...runner.results()]);
    expect(runner.results()).toEqual([]);
  });

  it("止める合図の後は処理せず、思わぬ失敗を知らせない。onDone だけを呼ぶ", async () => {
    const problems: string[] = [];
    const stop = new AbortController();
    stop.abort();
    let done = 0;
    let asked = 0;
    const runner = createAnswerRunner({
      dir,
      nowMs: () => T0,
      isRunning: async () => {
        asked += 1;
        return false;
      },
      jobs: NO_JOBS,
      ...NO_EVIDENCE,
      signal: stop.signal,
      onDone: () => void (done += 1),
      onProblem: (reason) => problems.push(reason),
    });
    runner.accept([question()]);
    await runner.idle();
    expect(asked).toBe(0);
    expect(problems).toEqual([]);
    expect(runner.results()).toEqual([]);
    expect(done).toBe(1);
  });
});

describe("ミッションのセッションに置く承認の証拠（#2418）", () => {
  const AT = "2026-12-13T14:59:00.000Z";
  const HEAD = "0123456789abcdef0123456789abcdef01234567";
  const PULL = "https://github.com/acme/web/pull/5";
  const MERGE = { what: "本番へのマージ", pulls: [PULL], head: HEAD, into: "main へマージする", deploys_checked: [], risks: [] };
  const answer = (digest: string, issue: number | null, over: object = {}): ApprovalAnswer => ({ kind: "approval", container_id: SESSION, repository: "acme/web", issue, answer_id: ANSWER, digest, word: "approved", reason: null, answered_at: AT, ...over }) as ApprovalAnswer;

  /** 証拠を置いた所と `ndf` を打った所を、起きた順に並べる。`asks` は `ndf ask list` の質問 */
  async function mission(items: unknown[], { asks = [], placed = true }: { asks?: unknown[]; placed?: boolean } = {}) {
    const ndf = fakeNdf(items);
    const events: string[] = [];
    const evidences: ApprovalEvidence[] = [];
    ndf.run = async (args) => {
      if (args.includes("list")) return json(0, { status: "ok", items: asks, metrics: { ask_version: 1 } });
      events.push("ndf");
      return json(0, { status: "ok", items: [], metrics: {} });
    };
    const made = await setup(ndf.runner, {
      takesEvidence: async (id) => id === SESSION,
      placeEvidence: async (_id, evidence) => {
        events.push("evidence");
        evidences.push(approvalEvidence.parse(evidence));
        return placed;
      },
    });
    return { ...made, ndf, events, evidences };
  }
  const digestOf = async (ndf: ReturnType<typeof fakeNdf>): Promise<string> => (await readRunApprovals(ndf.runner, CLONE))?.[0]?.digest as string;

  it("Issue の承認では、証拠を置いてから ndf を打つ。証拠に理由の文と利用者の名前は無い", async () => {
    const m = await mission([item(12, "waiting", { step: "approve_merge", pr: 80, approval: MERGE })]);
    const digest = await digestOf(m.ndf);
    expect(await m.process()(answer(digest, 12, { word: "request_changes", reason: "危険が足りない" }))).toEqual([]);
    expect(m.events).toEqual(["evidence", "ndf"]);
    expect(m.evidences).toEqual([{ version: 1, request_id: digest, kind: "release", repository: "acme/web", issue: 12, pull_request: "https://github.com/acme/web/pull/80", head: HEAD, answer: "request_changes", answered_at: AT }]);
  });

  it.each([
    ["要求の承認", item(12, "waiting", { step: "approve_requirement", approval: { what: "これを作ってよいか", acceptance_criteria: ["絞れる"] } }), { kind: "requirement", issue: 12, pull_request: null, head: null }],
    ["設計の承認（#2697）", item(12, "waiting", { step: "approve_design", approval: { what: "設計の方針" } }), { kind: "design", issue: 12, pull_request: null, head: null }],
    ["知らない工程の承認", item(12, "waiting", { step: "approve_new", approval: { what: "新しい承認" } }), { kind: "other", issue: 12 }],
  ])("承認の種類を工程の名前から決める: %s", async (_name, waiting, expected) => {
    const m = await mission([waiting]);
    await m.process()(answer(await digestOf(m.ndf), 12));
    expect(m.evidences).toEqual([expect.objectContaining({ ...expected, answer: "approved" })]);
  });

  it("スーパーバイザーが待つ承認は、資料の Pull Request と先頭のコミットを証拠に書く", async () => {
    const m = await mission([{ kind: "issue", name: "#7", repo: CLONE, result: "asking", reason: "本番へのマージを承認するか", title: "絞り込み", approval: MERGE }]);
    const digest = (await readSupervisorApprovals(m.ndf.runner, CLONE))?.[0]?.digest as string;
    await m.process()(answer(digest, 7));
    expect(m.events).toEqual(["evidence", "ndf"]);
    expect(m.evidences).toEqual([expect.objectContaining({ kind: "release", issue: 7, pull_request: PULL, head: HEAD })]);
  });

  it.each([
    ["書けない", false, {}],
    ["答えた時刻を知らせない前の版の API の答え", true, { answered_at: undefined }],
  ])("証拠を置けなければ、承認を打たずに理由を返し、答え直すと打てる: %s", async (_name, placed, over) => {
    const waiting = [item(12, "waiting", { step: "approve_merge", approval: MERGE })];
    const m = await mission(waiting, { placed });
    const digest = await digestOf(m.ndf);
    expect(await m.process()(answer(digest, 12, over))).toMatchObject([{ state: "failed", reason: "launch_failed", text: expect.stringContaining("承認の証拠") as string }]);
    expect(m.events).not.toContain("ndf");
    expect(m.problems).toEqual(["evidence_not_placed"]);
    const again = await mission(waiting);
    expect(await again.process()(answer(digest, 12))).toEqual([]);
    expect(again.events).toEqual(["evidence", "ndf"]);
  });

  describe("ndf ask の質問", () => {
    const ID = "0123456789abcdef0123456789abcdef";
    const DESIGN = "https://github.com/acme/web/pull/9";
    const evidence = (url: string, excerpt: string) => ({ kind: "issue", ref: url, url, excerpt, clipped: false, redacted: false });
    const question = (over: object = {}) => ({
      version: 1,
      id: ID,
      source: "ndf-ask:decide",
      question: "データを消してよいか",
      blocked: "移行が進まない",
      findings: ["戻せない"],
      evidence: [evidence("https://github.com/acme/web/issues/8", "decide: データを消すか")],
      options: [
        { label: "承認", changes: "消す" },
        { label: "変更", changes: "残す" },
      ],
      recommendation: { option: "承認", reason: "使っていない" },
      asked_at: "2026-12-13T14:00:00+00:00",
      state: "waiting",
      ...over,
    });
    const reply = (asked: object, over: object = {}): ApprovalAnswer => ({ kind: "ask", container_id: SESSION, repository: "acme/web", issue: null, answer_id: ANSWER, digest: askOf(asked)?.digest as string, question_id: ID, option: "承認", note: "急いで", by: "acme-dev", answered_at: AT, ...over }) as ApprovalAnswer;

    it.each([
      ["取り返しのつかない操作", question(), { kind: "irreversible", pull_request: null }],
      ["要求の承認", question({ evidence: [evidence("https://github.com/acme/web/issues/8", "decide: 要求の承認")] }), { kind: "requirement", pull_request: null }],
      ["リンクの PR は承認の対象にしない（#3484）", question({ links: [{ kind: "pr", url: DESIGN, title: "参考の PR" }] }), { kind: "irreversible", pull_request: null }],
      ["廃止した設計の承認を求める行（取り返しのつかない操作と同じ。#1961）", question({ evidence: [evidence("https://github.com/acme/web/issues/8", `decide: 設計の承認: ${DESIGN}`), evidence(DESIGN, "設計の PR")] }), { kind: "irreversible", pull_request: DESIGN }],
    ])("人だけが答える質問では、質問の ID で証拠を置いてから打つ: %s", async (_name, asked, expected) => {
      const m = await mission([], { asks: [asked] });
      expect(await m.process()(reply(asked))).toEqual([]);
      expect(m.events).toEqual(["evidence", "ndf"]);
      expect(m.evidences).toEqual([{ version: 1, request_id: ID, repository: "acme/web", issue: null, head: null, answer: "承認", answered_at: AT, ...expected }]);
    });

    it("オーガナイザーも答えられる質問では、本人の答えと決まらないので証拠を置かずに打つ", async () => {
      const asked = question({ reversible: "後から戻せる" });
      const m = await mission([], { asks: [asked] });
      expect(await m.process()(reply(asked))).toEqual([]);
      expect(m.events).toEqual(["ndf"]);
    });

    it("人が読んだ後に質問が書き換わっていれば、証拠も答えも渡さない", async () => {
      const m = await mission([], { asks: [question({ blocked: "別の話" })] });
      expect(await m.process()(reply(question()))).toMatchObject([{ state: "failed", reason: "approval_changed" }]);
      expect(m.events).toEqual([]);
    });
  });
});
