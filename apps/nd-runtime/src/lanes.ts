import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LaneInstruction, LaneInstructionResult } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import type { Approval, ReleaseApproval } from "./approvals.ts";
import { answerRelease, githubRepoOf, type LaneCommandResult, ndfTakesAnswers, readLaneStatus, readReleases, runLaneCommand } from "./ndf-runs.ts";
import { cloneOf, type SessionPlace } from "./session-approvals.ts";
import { answerAsk } from "./session-asks.ts";
import { isErrno, type LaneRepo, readState, writeFileAtomic } from "./state.ts";

// 画面からの指示を受けて `ndf run` を起動し、止め、答えを渡す（docs/nd-factory/detail/runner.md）。
// 同じ指示で 2 回起動しないように、打つ前にファイルへ書く。打つのは、持ち主がこのマシンで許したリポジトリだけ

/** 打った指示の記録（状態ディレクトリの中）。前の世代の指示を見分けるため、済んだ後も残す */
export const LANE_INSTRUCTIONS_FILE = "lane-instructions.json";
const RECORDS_MAX = 200;
/** 答えを打った後、同じ承認をまだ待っているときに打ち直すまでと、打つ回数の上限 */
const ANSWER_RETRY_MS = 60_000;
const ANSWER_TRIES = 3;
/** リリースの確認の答えは、`ndf queue` の次の判断が読むまで待つ。打ち直すと同じ要望が重なるので、1 回だけ打つ */
const RELEASE_WAIT_MS = 15 * 60_000;

/** `key` は、起動ならレーンの ID、答えなら答えの ID。`at` は最後に打つ前の時刻 */
const recordSchema = z.object({
  key: z.string(),
  generation: z.int(),
  at: z.int(),
  tries: z.int(),
  /** 起動の結果。まだ分からなければ無い */
  result: z.discriminatedUnion("state", [z.object({ state: z.literal("launched") }), z.object({ state: z.literal("failed"), reason: z.enum(["launch_failed", "ndf_unusable"]), text: z.string().nullable() })]).optional(),
  /** 答えを打ったときの NDF の理由 */
  text: z.string().nullable().optional(),
});
type Record = z.infer<typeof recordSchema>;
const fileSchema = z.object({ records: z.array(recordSchema) });

type Launch = Extract<LaneInstruction, { kind: "start" | "resume" | "stop" }>;
type Answer = Extract<LaneInstruction, { kind: "answer" | "session_answer" }>;
type AskAnswer = Extract<LaneInstruction, { kind: "ask_answer" }>;

export type LaneRunnerDeps = {
  dir: string;
  ndf: CommandRunner;
  git: CommandRunner;
  nowMs: () => number;
  /** 動いているセッションのコンテナ。無ければ null */
  sessionPlace: (containerId: string) => Promise<SessionPlace | null>;
  signal?: AbortSignal | undefined;
  /** 指示を 1 つ終えた（送る結果ができたか、進みを読み直すとよい） */
  onDone: () => void;
  /** 思わぬ失敗と、まだ止まらない指示。指示は残るので、次に受け取ったときに続ける */
  onProblem: (reason: string) => void;
};

export type LaneRunner = {
  /** 受け取った指示を、裏で 1 つずつ順に処理する。処理の途中と、結果を送っていない指示は二重に受けない */
  accept(instructions: readonly LaneInstruction[]): void;
  /** まだ送っていない結果 */
  results(): readonly LaneInstructionResult[];
  /** 結果をサーバーが受けた（か、受けないと分かった） */
  sent(results: readonly LaneInstructionResult[]): void;
  /** 受け取った指示をすべて処理し終えるまで待つ */
  idle(): Promise<void>;
};

const keyOf = (i: LaneInstruction | LaneInstructionResult): string => ("answer_id" in i ? i.answer_id : `${i.lane_id}#${i.generation}`);

export function createLaneRunner(deps: LaneRunnerDeps): LaneRunner {
  const { dir, ndf, git, nowMs, signal } = deps;
  const working = new Set<string>();
  let pending: LaneInstructionResult[] = [];
  let tail: Promise<void> = Promise.resolve();

  const readRecords = async (): Promise<Record[]> => {
    try {
      return fileSchema.parse(JSON.parse(await readFile(join(dir, LANE_INSTRUCTIONS_FILE), "utf8"))).records;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw error;
    }
  };
  const writeRecord = async (record: Record): Promise<void> => {
    const rest = (await readRecords()).filter((r) => r.key !== record.key);
    await writeFileAtomic(join(dir, LANE_INSTRUCTIONS_FILE), `${JSON.stringify({ records: [...rest, record].slice(-RECORDS_MAX) })}\n`, 0o600);
  };

  /** 許したリポジトリの元のクローン。許していないか、`origin` が指示のリポジトリと違えば、その理由 */
  const placeOf = async (repository: string): Promise<LaneRepo | string> => {
    const name = repository.toLowerCase();
    const place = (await readState(dir))?.lane_repos?.find((r) => r.repo.toLowerCase() === name);
    if (place === undefined) return `このマシンで流すことを許していないリポジトリ: ${repository}`;
    const origin = await githubRepoOf(git, place.path, signal);
    return origin?.toLowerCase() === name ? place : `許した場所のクローンの origin が ${repository} でない`;
  };

  const launch = async (i: Launch): Promise<LaneInstructionResult | null> => {
    const ident = { lane_id: i.lane_id, generation: i.generation };
    const known = (await readRecords()).find((r) => r.key === i.lane_id);
    // 前の世代の指示。新しい世代をもう打っている
    if (known !== undefined && known.generation > i.generation) return null;
    const before = known?.generation === i.generation ? known : undefined;
    // 結果を送り終える前に応答を失った。打たずに、同じ結果を送り直す
    if (before?.result !== undefined) return { ...ident, ...before.result };
    const place = await placeOf(i.repository);
    if (typeof place === "string") return { ...ident, state: "failed", reason: "launch_failed", text: place };

    // 記録の時刻は秒までのことがあるので、1 秒の余りを見る
    const started = async (since: number): Promise<boolean> => {
      const status = await readLaneStatus(ndf, place.path, signal);
      return status?.items.some((item) => i.issues.includes(item.issue) && (item.result === "running" || Date.parse(item.updated_at) >= since - 1_000)) === true;
    };
    let result: Record["result"];
    // 打った後に落ちた。進んでいれば、済んだことにする
    if (before !== undefined && (await started(before.at))) result = { state: "launched" };
    else {
      const at = nowMs();
      await writeRecord({ key: i.lane_id, generation: i.generation, at, tries: 1 });
      const ran = await runLaneCommand(ndf, place.path, { kind: "start", issues: i.issues, concurrency: place.concurrency }, signal);
      if (ran.state === "ok" || (ran.state === "unknown" && (await started(at)))) result = { state: "launched" };
      else result = { state: "failed", reason: ran.state === "unusable" ? "ndf_unusable" : "launch_failed", text: ran.text };
    }
    await writeRecord({ key: i.lane_id, generation: i.generation, at: nowMs(), tries: 1, result });
    return { ...ident, ...result };
  };

  /** 止める。何度打っても同じなので記録しない。まだ動いているか進みを読めなければ結果を返さず、次に受け取ったときにまた打つ */
  const stop = async (i: Launch): Promise<LaneInstructionResult | null> => {
    const place = await placeOf(i.repository);
    if (typeof place === "string") {
      deps.onProblem("stop_not_allowed");
      return null;
    }
    await runLaneCommand(ndf, place.path, { kind: "stop", issues: i.issues }, signal);
    const status = await readLaneStatus(ndf, place.path, signal);
    const items = status?.items.filter((item) => i.issues.includes(item.issue)) ?? [];
    if (status === null || items.some((item) => item.result === "running")) {
      deps.onProblem("stop_not_finished");
      return null;
    }
    return { lane_id: i.lane_id, generation: i.generation, state: "stopped", status_version: status.status_version, items };
  };

  /** 答えを打つ場所。レーンは、持ち主が許したリポジトリだけ。セッションのコンテナは、その会話のために作ったものなので許しを見ない */
  const answerPlaceOf = async (i: Answer | AskAnswer): Promise<{ path: string; ndf: CommandRunner; inside: boolean } | string> => {
    if (i.kind === "answer") {
      const place = await placeOf(i.repository);
      return typeof place === "string" ? place : { path: place.path, ndf, inside: false };
    }
    const session = await deps.sessionPlace(i.container_id);
    const clone = session === null ? null : await cloneOf(session, signal);
    if (session === null || clone === null) return "セッションのコンテナが動いていない";
    return clone.repository.toLowerCase() === i.repository.toLowerCase() ? { path: clone.path, ndf: session.run("ndf"), inside: true } : `コンテナのクローンの origin が ${i.repository} でない`;
  };

  /** 答えを渡す。打つ直前に読み直し、人が読んだ承認をまだ待っているときだけ打つ（I5） */
  const answer = async (i: Answer): Promise<LaneInstructionResult | null> => {
    const failed = (reason: Extract<LaneInstructionResult, { state: "answer_failed" }>["reason"], text: string | null): LaneInstructionResult =>
      i.kind === "answer"
        ? { lane_id: i.lane_id, generation: i.generation, answer_id: i.answer_id, issue: i.issue, state: "answer_failed", reason, text }
        : { answer_id: i.answer_id, container_id: i.container_id, repository: i.repository, issue: i.issue, digest: i.digest, state: "session_answer_failed", reason, text };
    const { issue } = i;
    const place = await answerPlaceOf(i);
    if (typeof place === "string") return failed("launch_failed", place);
    const approvals: readonly (Approval | ReleaseApproval)[] | null = issue === null ? await readReleases(place.ndf, place.path, signal) : ((await readLaneStatus(place.ndf, place.path, signal, place.inside))?.approvals ?? null);
    if (approvals === null) return null;
    const waiting = approvals.find((a) => a.issue === issue && a.digest === i.digest);
    const before = (await readRecords()).find((r) => r.key === i.answer_id);
    // 打った後に待たなくなったか、別の承認を待つようになったら、渡っている。届いたことは、進みを受けた API が決める
    if (waiting === undefined) return before === undefined ? failed("approval_changed", null) : null;
    if (before !== undefined && nowMs() - before.at < (issue === null ? RELEASE_WAIT_MS : ANSWER_RETRY_MS)) return null;
    if (before !== undefined && before.tries >= (issue === null ? 1 : ANSWER_TRIES)) return failed("launch_failed", before.text ?? null);
    // 古い NDF は、落ちて起動し直すときに答えを付け直し、読んでいない次の承認を通しうる（I5）
    if (issue !== null && !(await ndfTakesAnswers(place.ndf, signal))) return failed("answer_unavailable", null);
    const record: Record = { key: i.answer_id, generation: i.kind === "answer" ? i.generation : 1, at: nowMs(), tries: (before?.tries ?? 0) + 1 };
    await writeRecord(record);
    const ran: LaneCommandResult =
      issue === null
        ? await answerRelease(place.ndf, place.path, "level" in waiting ? waiting.level : "", i, signal)
        : await runLaneCommand(place.ndf, place.path, i.word === "approved" ? { kind: "approve", issue } : { kind: "reject", issue, reason: i.reason ?? "" }, signal);
    if (ran.text !== null) await writeRecord({ ...record, text: ran.text });
    // 打てなかったと分かれば、待たずに理由を返す
    return issue === null && (ran.state === "failed" || ran.state === "unusable") ? failed("launch_failed", ran.text) : null;
  };

  /**
   * `ndf ask` の質問へ回答を渡す。NDF は同じ回答を 1 回だけ効かせ、会話へも 1 回だけ渡すので、起き直した後も同じ指示で打ち直してよい。
   * 届いたかは、質問が回答を待たなくなったのを見た API が決める。打ち直すのは間を空けてから
   */
  const askAnswer = async (i: AskAnswer): Promise<LaneInstructionResult | null> => {
    const failed = (reason: "approval_changed" | "launch_failed", text: string | null): LaneInstructionResult => ({
      answer_id: i.answer_id,
      container_id: i.container_id,
      repository: i.repository,
      issue: null,
      digest: i.digest,
      state: "session_answer_failed",
      reason,
      text,
    });
    const before = (await readRecords()).find((r) => r.key === i.answer_id);
    if (before !== undefined && nowMs() - before.at < ANSWER_RETRY_MS) return null;
    if (before !== undefined && before.tries >= ANSWER_TRIES) return failed("launch_failed", before.text ?? null);
    const place = await answerPlaceOf(i);
    if (typeof place === "string") return failed("launch_failed", place);
    const record: Record = { key: i.answer_id, generation: 1, at: nowMs(), tries: (before?.tries ?? 0) + 1 };
    await writeRecord(record);
    const ran = await answerAsk(place.ndf, place.path, i, signal);
    if (ran.text !== null) await writeRecord({ ...record, text: ran.text });
    // 取り下げたか、違う回答が先に効いた質問には、もう渡せない
    return ran.state === "closed" ? failed("approval_changed", ran.text) : null;
  };

  const handle = (i: LaneInstruction): Promise<LaneInstructionResult | null> =>
    i.kind === "answer" || i.kind === "session_answer" ? answer(i) : i.kind === "ask_answer" ? askAnswer(i) : i.kind === "stop" ? stop(i) : launch(i);

  return {
    accept: (instructions) => {
      for (const i of instructions) {
        const key = `${i.kind === "stop" ? "stop" : ""}${keyOf(i)}`;
        if (working.has(key) || pending.some((r) => keyOf(r) === keyOf(i) && (r.state === "stopped") === (i.kind === "stop"))) continue;
        working.add(key);
        tail = tail
          .then(async () => {
            if (signal?.aborted === true) return;
            const result = await handle(i);
            if (result !== null) pending.push(result);
          })
          .catch(() => {
            if (signal?.aborted !== true) deps.onProblem("error");
          })
          .finally(() => {
            working.delete(key);
            deps.onDone();
          });
      }
    },
    results: () => pending,
    sent: (results) => {
      pending = pending.filter((r) => !results.includes(r));
    },
    idle: () => tail,
  };
}
