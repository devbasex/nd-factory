import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalRequest, heartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAnswerRunner } from "../src/approval-answers.ts";
import { ndApprovalsCommand } from "../src/approvals-preview.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { readSessionApprovals, sessionApprovalDue, type SessionPlace, unreadRepositories, waitingPlaces } from "../src/session-approvals.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// 主リポジトリでないクローンで、計画を通さず直に打った `ndf run` が待つ承認（#3821）

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const MAIN = "/work/web";
/** ディレクトリの名前が、リポジトリの名前と違うクローン */
const OTHER = "/work/sandbox-copy";
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const FAILED: CommandResult = { code: 1, stdout: "", stderr: "作り物の失敗" };

// 中身は作り物
const merge = (head: string) => ({ what: "本番へのマージ", pulls: ["https://github.com/acme/sandbox/pull/62"], head: head.repeat(40), into: "main へマージする", deploys_checked: [], risks: [] });
const run = (name: string, head = "a") => ({ name, result: "waiting", step: "approve_merge", reason: null, pr: 62, usd: 0, updated_at: "2026-12-31T00:00:00+00:00", approval: merge(head) });
const planned = (name: string, repo: string, head = "a") => ({ kind: "issue", name, repo, result: "asking", reason: "承認を待っている", approval: merge(head) });

type Clone = { origin: string | null; runs?: unknown[] | CommandResult; tracker?: CommandResult };
type Container = { clones: Record<string, Clone>; plan?: unknown[]; list?: CommandResult };

/** 主リポジトリが web のコンテナ。`ndf run --status` は打った場所のクローンの分だけを、計画はどこで打っても同じものを返す。答えを打った場所と引数を残す */
function containerOf({ clones, plan = [], list }: Container) {
  const answers: { cwd: string | undefined; args: string[] }[] = [];
  const items = (rows: unknown[]) => ok(JSON.stringify({ status: "ok", items: rows, metrics: { status_version: 1, ask_version: 1 } }));
  const ndf: CommandRunner = async (args, opts) => {
    if (args[0] === "--version") return ok("ndf 12.21.4\n");
    if (args.includes("list")) return items([]);
    if (!args.includes("--status")) {
      answers.push({ cwd: opts?.cwd, args: [...args] });
      return items([]);
    }
    if (args.includes("supervisor")) return items(plan);
    const runs = clones[opts?.cwd ?? ""]?.runs ?? [];
    return Array.isArray(runs) ? items(runs) : runs;
  };
  const git: CommandRunner = async (_args, opts) => {
    const origin = clones[opts?.cwd ?? ""]?.origin ?? null;
    return origin === null ? FAILED : ok(`https://github.com/${origin}.git\n`);
  };
  const sh: CommandRunner = async (args) => {
    if (args[1]?.includes("ND_RELAY_CONTAINER_NAME") === true) return ok("web");
    if (args[1]?.includes("/work/*/.git") === true) return list ?? ok(Object.keys(clones).map((path) => `${path}\n`).join(""));
    return clones[args.at(-1) ?? ""]?.tracker ?? ok("");
  };
  const place: SessionPlace = { container_id: SESSION, run: (command) => (command === "git" ? git : command === "sh" ? sh : ndf) };
  return { place, answers };
}

const web = (runs: Clone["runs"] = []): Clone => ({ origin: "acme/web", runs });
const sandbox = (runs: Clone["runs"], rest: Partial<Clone> = {}): Clone => ({ origin: "acme/sandbox", runs, ...rest });
const read = async (container: Container) => await readSessionApprovals([containerOf(container).place]);
const rowsOf = (places: Awaited<ReturnType<typeof read>>) => places.flatMap(({ approvals }) => approvals.map(({ repository, issue, source }) => [repository, issue, source]));

describe("ほかのクローンの `ndf run` が待つ承認を読む", () => {
  it("主リポジトリの `ndf run --status` が空でも、そのクローンの origin と Issue の番号で 1 行載り、フロントへ送れる", async () => {
    const places = await read({ clones: { [MAIN]: web(), [OTHER]: sandbox([run("#61")]) } });
    expect(rowsOf(places)).toEqual([["acme/sandbox", 61, "run"]]);
    const waiting = waitingPlaces(places);
    expect(heartbeatRequest.shape.approvals_waiting.safeParse(waiting).error).toBeUndefined();
    expect(waiting).toMatchObject([{ complete: true, digests: { length: 1 } }]);
    const request = sessionApprovalDue([{ container_id: SESSION, digest: waiting[0]!.digests[0]! }], places);
    expect(approvalRequest.safeParse(request).error).toBeUndefined();
    expect(request).toMatchObject({ repository: "acme/sandbox", issue: 61, step: "approve_merge", issuer: "worker" });
  });

  it.each([
    ["同じクローン", { [MAIN]: web(), [OTHER]: sandbox([run("#61")]) }, OTHER],
    ["同じリポジトリの別のクローン", { [MAIN]: web(), "/work/sandbox": sandbox([]), [OTHER]: sandbox([run("#61")]) }, "/work/sandbox"],
  ])("計画も同じリポジトリの同じ Issue を待てば 1 行だけ載る: 計画の作業場所が%s", async (_name, clones, repo) => {
    expect(rowsOf(await read({ clones, plan: [planned("#61", repo)] }))).toEqual([["acme/sandbox", 61, "run"]]);
  });

  it("計画だけが待つ、ほかのクローンの別の Issue は、今までどおり計画の行で載る", async () => {
    expect(rowsOf(await read({ clones: { [MAIN]: web(), [OTHER]: sandbox([run("#61")]) }, plan: [planned("#70", OTHER)] }))).toEqual([
      ["acme/sandbox", 61, "run"],
      ["acme/sandbox", 70, "plan"],
    ]);
  });

  it("主リポジトリとほかのクローンが同じ番号の Issue を待てば、リポジトリの名前の違う 2 行が載る", async () => {
    const places = await read({ clones: { [MAIN]: web([run("#61", "b")]), [OTHER]: sandbox([run("#61")]) } });
    expect(rowsOf(places)).toEqual([
      ["acme/web", 61, "run"],
      ["acme/sandbox", 61, "run"],
    ]);
    expect(new Set(waitingPlaces(places)[0]?.digests).size).toBe(2);
  });

  it("計画が受け持たないリリースの承認は、ほかのクローンでも黙って消さずに読めない 1 件と数える", async () => {
    const release = { kind: "release", name: "patch", result: "waiting", step: "wait_approval", reason: null, pr: 40, usd: 0 };
    expect(waitingPlaces(await read({ clones: { [MAIN]: web(), [OTHER]: sandbox([release]) } }))).toMatchObject([{ complete: false, unread: [{ reason: "item_unknown", count: 1 }] }]);
  });
});

describe("ほかのクローンの一部を読めない回", () => {
  const READ = "/work/api";
  const readable: Clone = { origin: "acme/api", runs: [run("#5", "c")] };

  it.each([
    ["ndf run --status が失敗", "output_broken", sandbox(FAILED)],
    ["ndf run --status の出力が壊れている", "output_broken", sandbox(ok("{"))],
    ["origin", "origin_unreadable", sandbox([run("#61")], { origin: null })],
    ["チケットの管理先", "tracker_unreadable", sandbox([run("#61")], { tracker: FAILED })],
  ] as const)("全部は読めなかったと理由を添えて送り、読めたクローンの承認は載せる: %s", async (_name, reason, broken) => {
    const places = await read({ clones: { [MAIN]: web([run("#7", "d")]), [OTHER]: broken, [READ]: readable } });
    expect(rowsOf(places)).toEqual([
      ["acme/web", 7, "run"],
      ["acme/api", 5, "run"],
    ]);
    // complete が偽の間、API は一覧に無い依頼を取り消さない
    expect(waitingPlaces(places)).toMatchObject([{ complete: false, unread: [{ reason, count: 1 }] }]);
  });

  it.each([
    ["失敗", FAILED],
    ["壊れた出力", ok("{")],
  ])("読めないクローンの origin が分かれば、そのリポジトリの名前だけを添える: %s（#3868）", async (_name, broken) => {
    const names = unreadRepositories(await read({ clones: { [MAIN]: web([run("#7", "d")]), [OTHER]: sandbox(broken), "/work/sandbox": sandbox(broken), [READ]: readable } }));
    expect(names).toEqual([{ container_id: SESSION, repositories: ["acme/sandbox"] }]);
    expect(heartbeatRequest.shape.approvals_unread_repositories.safeParse(names).error).toBeUndefined();
  });

  it.each<[string, Container]>([
    ["名前の分からないクローンも読めない", { clones: { [MAIN]: web(), [OTHER]: sandbox(FAILED), "/work/scratch": { origin: null, runs: FAILED } } }],
    ["主リポジトリの出力が壊れている", { clones: { [MAIN]: web(ok("{")), [OTHER]: sandbox(FAILED) } }],
    ["読めたクローンに形に合わない項目がある", { clones: { [MAIN]: web(), [OTHER]: sandbox(FAILED), [READ]: { origin: "acme/api", runs: [{ ...run("#5"), name: "5" }] } } }],
    ["クローンの一覧を読めない", { clones: { [MAIN]: web(), [OTHER]: sandbox(FAILED) }, list: FAILED }],
    ["送る上限を超えた", { clones: { [MAIN]: web(Array.from({ length: 51 }, (_, i) => run(`#${i + 100}`))), [OTHER]: sandbox(FAILED) } }],
    ["全部を読めた", { clones: { [MAIN]: web(), [READ]: readable } }],
  ])("どのリポジトリが読めていないかを言い切れないか、全部を読めていれば、名前を添えない: %s（#3868）", async (name, container) => {
    const places = await read(container);
    expect(unreadRepositories(places)).toEqual([]);
    expect(waitingPlaces(places)[0]?.complete).toBe(name === "全部を読めた");
  });

  it("クローンの一覧を読めなければ、主リポジトリの承認だけを、全部は読めなかったとして送る", async () => {
    const places = await read({ clones: { [MAIN]: web([run("#7", "d")]), [OTHER]: sandbox([run("#61")]) }, list: FAILED });
    expect(rowsOf(places)).toEqual([["acme/web", 7, "run"]]);
    expect(waitingPlaces(places)).toMatchObject([{ complete: false, unread: [{ reason: "output_broken", count: 1 }] }]);
  });

  it("待つ承認の無いクローンは、origin が GitHub を指さなくても、読めなかったと数えない", async () => {
    expect(waitingPlaces(await read({ clones: { [MAIN]: web(), "/work/scratch": { origin: null } } }))).toMatchObject([{ complete: true, digests: [] }]);
  });

  it("nd-approvals は、読めなかったことを知らせて 1 で終わる", async () => {
    const err: string[] = [];
    const io = { home: "/nonexistent", out: () => undefined, err: (line: string) => err.push(line) } as unknown as Io;
    expect(await ndApprovalsCommand([], io, containerOf({ clones: { [MAIN]: web(), [OTHER]: sandbox(FAILED) } }).place.run)).toBe(1);
    expect(err.join("\n")).toContain("ndf を読めない");
  });

  it("nd-approvals は、読めなかったクローンの場所と、ndf が返した理由を、クローンごとに 1 行で出す（#3868）", async () => {
    const err: string[] = [];
    const io = { home: "/nonexistent", out: () => undefined, err: (line: string) => err.push(line) } as unknown as Io;
    const stopped: CommandResult = { code: 1, stdout: JSON.stringify({ status: "stopped", summary: "止まった", cause: { kind: "config", detail: "無くした項目が残る: .ndf/project.json の x\nndf settings migrate を打つ" } }), stderr: "" };
    await ndApprovalsCommand([], io, containerOf({ clones: { [MAIN]: web(), [OTHER]: sandbox(stopped), "/work/scratch": { origin: null, runs: FAILED } } }).place.run);
    const lines = err.filter((line) => line.includes("/work/"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/\/work\/sandbox-copy.*acme\/sandbox.*無くした項目が残る: \.ndf\/project\.json の x ndf settings migrate を打つ$/);
    expect(lines[1]).toMatch(/\/work\/scratch.*終了コード 1/);
  });
});

describe("ほかのクローンの `ndf run` の承認へ答える", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-clones-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ["approved", null, "--approve"],
    ["request_changes", "直してほしい", "--reject"],
  ] as const)("同じ番号の実行が主リポジトリにあっても、承認を待つクローンでだけ打つ: %s", async (word, reason, flag) => {
    // 名前どおりの場所にも同じリポジトリのクローンがあるが、そこでは何も待っていない
    const { place, answers } = containerOf({ clones: { [MAIN]: web([run("#61", "b")]), "/work/sandbox": sandbox([]), [OTHER]: sandbox([run("#61")]) } });
    const [read] = await readSessionApprovals([place]);
    const digest = read!.approvals.find(({ repository }) => repository === "acme/sandbox")!.digest;
    const runner = createAnswerRunner({
      dir,
      nowMs: () => Date.parse("2026-12-31T00:00:00Z"),
      isRunning: async () => true,
      jobs: localJobs((_id, command) => place.run(command)),
      takesEvidence: async () => false,
      placeEvidence: async () => true,
      onDone: () => undefined,
      onProblem: () => undefined,
    });
    runner.accept([{ kind: "approval", container_id: SESSION, repository: "acme/sandbox", issue: 61, answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", digest, word, reason }]);
    await runner.idle();
    expect(runner.results()).toEqual([]);
    expect(answers.map(({ cwd }) => cwd)).toEqual([OTHER]);
    expect(answers[0]!.args.join(" ")).toContain(flag);
  });

  it("クローンの一覧を読めない間は、承認がもう無いとも、クローンが無いとも言わない", async () => {
    const { place } = containerOf({ clones: { [MAIN]: web(), [OTHER]: sandbox([run("#61")]) }, list: FAILED });
    const answer = { kind: "approval", container_id: SESSION, repository: "acme/sandbox", issue: 61, answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", digest: "d".repeat(64), word: "approved", reason: null } as const;
    expect(await localJobs((_id, command) => place.run(command)).find_answer({ answer, check: true })).toEqual({ state: "unread" });
  });
});
