import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalEvidence } from "@nd-factory/contracts/approval-evidence";
import type { ApprovalAnswer, ApprovalAnswerResult } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import { evidenceOf, isHumanOnly } from "./approval-evidence.ts";
import type { CommandRunner } from "./command.ts";
import type { Approval, SupervisorApproval } from "./approvals.ts";
import { answerSupervisor, type NdfCommandResult, ndfTakesAnswers, readRunApprovals, readSupervisorApprovals, runNdfCommand } from "./ndf-runs.ts";
import { createSerialResults, type SerialResults } from "./serial-results.ts";
import { cloneFor, type SessionPlace } from "./session-approvals.ts";
import { answerAsk, readAsks } from "./session-asks.ts";
import { isErrno, writeFileAtomic } from "./state.ts";

// フロントからの答えを、セッションのコンテナの中の `ndf run`・`ndf supervisor`・`ndf ask` へ渡す（docs/nd-factory/detail/runner.md）。
// 起き直した後も打つ回数の上限を守れるように、打つ前にファイルへ書く

/** 打った答えの記録（状態ディレクトリの中） */
export const APPROVAL_ANSWERS_FILE = "approval-answers.json";
const RECORDS_MAX = 200;
/** 証拠を書けずに承認を渡さなかったとき、人へ見せる理由 */
const NO_EVIDENCE = "承認の証拠をセッションのコンテナに書けなかったので、承認を渡していない";
/** 答えを打った後、まだ打ち直さない間と、打つ回数の上限 */
type Retry = { readonly waitMs: number; readonly tries: number };
/** 同じ承認か質問をまだ待っているときは、60 秒ごとに 3 回まで打つ */
const ANSWER_RETRY: Retry = { waitMs: 60_000, tries: 3 };
/** スーパーバイザーが待つもの（リリースの確認など）の答えは、`ndf supervisor` の次の判断が読むまで待つ。打ち直すと同じ要望が重なるので、1 回だけ打つ */
const SUPERVISOR_RETRY: Retry = { waitMs: 15 * 60_000, tries: 1 };

/** `at` は最後に打つ前の時刻。`text` は答えを打ったときの NDF の理由 */
const recordSchema = z.object({ answer_id: z.string(), at: z.int(), tries: z.int(), text: z.string().nullable().optional() });
type Record = z.infer<typeof recordSchema>;
const fileSchema = z.object({ records: z.array(recordSchema) });

type RunAnswer = Extract<ApprovalAnswer, { kind: "approval" }>;
type AskAnswer = Extract<ApprovalAnswer, { kind: "ask" }>;

export type AnswerRunnerDeps = {
  dir: string;
  nowMs: () => number;
  /** 動いているセッションのコンテナ。無ければ null */
  sessionPlace: (containerId: string) => Promise<SessionPlace | null>;
  /** 本人の答えの証拠を置くセッション（ミッションのセッション）か。調べられなければ投げる */
  takesEvidence: (containerId: string) => Promise<boolean>;
  /** 証拠を、中の利用者が書けない所に置く。置けたら真 */
  placeEvidence: (containerId: string, evidence: ApprovalEvidence) => Promise<boolean>;
  signal?: AbortSignal | undefined;
  /** 答えを 1 つ打ち終えた（送る結果ができたか、待っている承認を読み直すとよい） */
  onDone: () => void;
  /** 思わぬ失敗。答えは残るので、次に受け取ったときに続ける */
  onProblem: (reason: string) => void;
};

/** 受け取った答えを、裏で 1 つずつ順に処理する。処理の途中と、結果を送っていない答えは二重に受けない */
export type AnswerRunner = SerialResults<ApprovalAnswer, ApprovalAnswerResult>;

const failed = (i: ApprovalAnswer, reason: ApprovalAnswerResult["reason"], text: string | null): ApprovalAnswerResult => ({
  answer_id: i.answer_id,
  container_id: i.container_id,
  repository: i.repository,
  issue: i.issue,
  digest: i.digest,
  state: "failed",
  reason,
  text,
});

export function createAnswerRunner(deps: AnswerRunnerDeps): AnswerRunner {
  const { dir, nowMs, signal } = deps;

  const readRecords = async (): Promise<Record[]> => {
    try {
      return fileSchema.parse(JSON.parse(await readFile(join(dir, APPROVAL_ANSWERS_FILE), "utf8"))).records;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw error;
    }
  };
  const recordOf = async (i: ApprovalAnswer): Promise<Record | undefined> => (await readRecords()).find((r) => r.answer_id === i.answer_id);
  const writeRecord = async (record: Record): Promise<void> => {
    const rest = (await readRecords()).filter((r) => r.answer_id !== record.answer_id);
    await writeFileAtomic(join(dir, APPROVAL_ANSWERS_FILE), `${JSON.stringify({ records: [...rest, record].slice(-RECORDS_MAX) })}\n`, 0o600);
  };

  /** 答えを打つ場所（答えのリポジトリの、主リポジトリかサブリポジトリのクローン）。コンテナの中にそのクローンが無ければその理由 */
  const placeOf = async (i: ApprovalAnswer): Promise<{ path: string; ndf: CommandRunner } | string> => {
    const session = await deps.sessionPlace(i.container_id);
    if (session === null) return "セッションのコンテナが動いていない";
    const clone = await cloneFor(session, i.repository, signal);
    return clone === null ? `コンテナに origin が ${i.repository} のクローンが無い` : { path: clone.path, ndf: session.run("ndf") };
  };

  /** 前に打った記録から、まだ打ち直さない（wait）か、回数が尽きた（spent）か、打つ（go）かを決める */
  const retryOf = (before: Record | undefined, retry: Retry): "wait" | "spent" | "go" => {
    if (before === undefined) return "go";
    if (nowMs() - before.at < retry.waitMs) return "wait";
    return before.tries >= retry.tries ? "spent" : "go";
  };

  /** 打つ前に回数を記し、打った後に NDF の理由を書き足す */
  const recorded = async <T extends { readonly text: string | null }>(i: ApprovalAnswer, before: Record | undefined, run: () => Promise<T>): Promise<T> => {
    const record: Record = { answer_id: i.answer_id, at: nowMs(), tries: (before?.tries ?? 0) + 1 };
    await writeRecord(record);
    const ran = await run();
    if (ran.text !== null) await writeRecord({ ...record, text: ran.text });
    return ran;
  };

  /** `ndf` を打つ前に、本人の答えの証拠を置く。置けないか、証拠を組めなければ偽で、答えを打たない */
  const evidenced = async (i: ApprovalAnswer, waiting: Parameters<typeof evidenceOf>[1]): Promise<boolean> => {
    if (!isHumanOnly(waiting) || !(await deps.takesEvidence(i.container_id))) return true;
    const evidence = evidenceOf(i, waiting);
    if (evidence !== null && (await deps.placeEvidence(i.container_id, evidence))) return true;
    deps.onProblem("evidence_not_placed");
    return false;
  };

  /** スーパーバイザーが待つもの（`reply` を持つ）と、`ndf run` が待つ Issue の承認で、答えの渡し方が違うところ */
  type AnswerRoute = {
    readonly retry: Retry;
    /** 答えを打ってよい NDF か */
    readonly usable: () => Promise<boolean>;
    readonly run: () => Promise<NdfCommandResult>;
    /** 打てなかったと分かれば、待たずに理由を返すか */
    readonly failFast: boolean;
  };
  type Waiting = Approval | SupervisorApproval;
  /** 今待っているもの。`ndf run` が待つ Issue を先に見て、無ければスーパーバイザーが待つものを見る。リリース（issue が null）はスーパーバイザーだけが待つ */
  const readWaiting = async (i: RunAnswer, place: { path: string; ndf: CommandRunner }): Promise<readonly Waiting[] | null> => {
    const runs = i.issue === null ? [] : await readRunApprovals(place.ndf, place.path, signal);
    if (runs === null) return null;
    if (runs.some((a) => a.issue === i.issue && a.digest === i.digest)) return runs;
    return await readSupervisorApprovals(place.ndf, place.path, signal);
  };
  const routeOf = (i: RunAnswer, place: { path: string; ndf: CommandRunner }, waiting: Waiting): AnswerRoute => {
    if ("reply" in waiting) {
      return { retry: SUPERVISOR_RETRY, usable: async () => true, run: () => answerSupervisor(place.ndf, place.path, waiting, i, signal), failFast: true };
    }
    const issue = waiting.issue ?? 0;
    return {
      retry: ANSWER_RETRY,
      // 古い NDF は、落ちて起動し直すときに答えを付け直し、読んでいない次の承認を通しうる（I5）
      usable: () => ndfTakesAnswers(place.ndf, signal),
      run: () => runNdfCommand(place.ndf, place.path, i.word === "approved" ? { kind: "approve", issue } : { kind: "reject", issue, reason: i.reason ?? "" }, signal),
      failFast: false,
    };
  };

  /** 答えを渡す。打つ直前に読み直し、人が読んだ承認をまだ待っているときだけ打つ（I5） */
  const answerRun = async (i: RunAnswer): Promise<ApprovalAnswerResult | null> => {
    const place = await placeOf(i);
    if (typeof place === "string") return failed(i, "launch_failed", place);
    const approvals = await readWaiting(i, place);
    if (approvals === null) return null;
    const waiting = approvals.find((a) => a.issue === i.issue && a.digest === i.digest);
    const before = await recordOf(i);
    // 打った後に待たなくなったか、別の承認を待つようになったら、渡っている。届いたことは、待っている承認の知らせを受けた API が決める
    if (waiting === undefined) return before === undefined ? failed(i, "approval_changed", null) : null;
    const route = routeOf(i, place, waiting);
    const next = retryOf(before, route.retry);
    if (next === "wait") return null;
    if (next === "spent") return failed(i, "launch_failed", before?.text ?? null);
    if (!(await route.usable())) return failed(i, "answer_unavailable", null);
    if (!(await evidenced(i, waiting))) return failed(i, "launch_failed", NO_EVIDENCE);
    const ran = await recorded(i, before, route.run);
    // 人が読んだ後に待ちが変わった（先頭が進んだなど）と NDF が断れば、その理由を添えて、答えの前の待ちへ戻す
    if (ran.state === "refused") return failed(i, "approval_changed", ran.text);
    // 打てなかったと分かれば、待たずに理由を返す
    return route.failFast && (ran.state === "failed" || ran.state === "unusable") ? failed(i, "launch_failed", ran.text) : null;
  };

  /**
   * `ndf ask` の質問へ回答を渡す。NDF は同じ回答を 1 回だけ効かせ、会話へも 1 回だけ渡すので、起き直した後も同じ回答で打ち直してよい。
   * 届いたかは、質問が回答を待たなくなったのを見た API が決める。打ち直すのは間を空けてから
   */
  const answerQuestion = async (i: AskAnswer): Promise<ApprovalAnswerResult | null> => {
    const before = await recordOf(i);
    const next = retryOf(before, ANSWER_RETRY);
    if (next === "wait") return null;
    if (next === "spent") return failed(i, "launch_failed", before?.text ?? null);
    const place = await placeOf(i);
    if (typeof place === "string") return failed(i, "launch_failed", place);
    // ミッションのセッションでは、質問を読み直して、人が読んだものと同じかと、人だけが答える承認かを確かめる
    if (await deps.takesEvidence(i.container_id)) {
      const asks = await readAsks(place.ndf, place.path, signal);
      if (asks === null) return null;
      const waiting = asks.waiting.find((a) => a.digest === i.digest);
      if (waiting === undefined) return before === undefined ? failed(i, "approval_changed", null) : null;
      if (!(await evidenced(i, waiting))) return failed(i, "launch_failed", NO_EVIDENCE);
    }
    const ran = await recorded(i, before, () => answerAsk(place.ndf, place.path, i, signal));
    // 取り下げたか、違う回答が先に効いた質問には、もう渡せない
    return ran.state === "closed" ? failed(i, "approval_changed", ran.text) : null;
  };

  return createSerialResults<ApprovalAnswer, ApprovalAnswerResult>({
    idOf: (i) => i.answer_id,
    skip: (i, pending) => pending.some((r) => r.answer_id === i.answer_id),
    run: (i) => (i.kind === "approval" ? answerRun(i) : answerQuestion(i)),
    signal,
    onDone: deps.onDone,
    onProblem: () => deps.onProblem("error"),
  });
}
