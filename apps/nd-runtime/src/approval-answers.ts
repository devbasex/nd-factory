import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalEvidence } from "@nd-factory/contracts/approval-evidence";
import type { ApprovalAnswer, ApprovalAnswerResult } from "@nd-factory/contracts/machine-endpoint";
import type { SessionJobResult, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { z } from "zod";
import { evidenceOf, isHumanOnly } from "./approval-evidence.ts";
import { createSerialResults, type SerialResults } from "./serial-results.ts";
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
export const fileSchema = z.object({ records: z.array(recordSchema) });

type RunAnswer = Extract<ApprovalAnswer, { kind: "approval" }>;
type AskAnswer = Extract<ApprovalAnswer, { kind: "ask" }>;

export type AnswerRunnerDeps = {
  dir: string;
  nowMs: () => number;
  /** セッションのコンテナが動いているか */
  isRunning: (containerId: string) => Promise<boolean>;
  /** 待っているものを読み、答えを NDF へ渡す（session-jobs.ts） */
  jobs: Pick<SessionJobs, "find_answer" | "takes_answers" | "give_answer">;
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

  type Found = Extract<SessionJobResult<"find_answer">, { state: "found" }>;
  /** 答えを渡す所と、今待っているもの。セッションが動いていないか、中に答えのリポジトリのクローンが無ければ、その理由の文 */
  const find = async (i: ApprovalAnswer, checks: () => Promise<boolean>): Promise<Found | "unread" | "gone" | { problem: string }> => {
    if (!(await deps.isRunning(i.container_id))) return { problem: "セッションのコンテナが動いていない" };
    const found = await deps.jobs.find_answer({ answer: i, check: await checks() });
    if (found.state === "no_clone") return { problem: `コンテナに origin が ${i.repository} のクローンが無い` };
    return found.state === "found" ? found : found.state;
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

  /** 答えを渡す。打つ直前に読み直し、人が読んだ承認をまだ待っているときだけ打つ（I5） */
  const answerRun = async (i: RunAnswer): Promise<ApprovalAnswerResult | null> => {
    const found = await find(i, async () => true);
    if (found === "unread") return null;
    if (typeof found === "object" && "problem" in found) return failed(i, "launch_failed", found.problem);
    const before = await recordOf(i);
    // 打った後に待たなくなったか、別の承認を待つようになったら、渡っている。届いたことは、待っている承認の知らせを受けた API が決める
    if (found === "gone" || found.held === null) return before === undefined ? failed(i, "approval_changed", null) : null;
    const { path, held } = found;
    // スーパーバイザーが待つもの（`reply` を持つ）は、打てなかったと分かれば、待たずに理由を返す
    const supervised = "reply" in held;
    const next = retryOf(before, supervised ? SUPERVISOR_RETRY : ANSWER_RETRY);
    if (next === "wait") return null;
    if (next === "spent") return failed(i, "launch_failed", before?.text ?? null);
    // 古い NDF は、落ちて起動し直すときに答えを付け直し、読んでいない次の承認を通しうる（I5）
    if (!supervised && !(await deps.jobs.takes_answers({ session_id: i.container_id }))) return failed(i, "answer_unavailable", null);
    if (!(await evidenced(i, held))) return failed(i, "launch_failed", NO_EVIDENCE);
    const ran = await recorded(i, before, async () => await deps.jobs.give_answer({ answer: i, path, held }));
    // 人が読んだ後に待ちが変わった（先頭が進んだなど）と NDF が断れば、その理由を添えて、答えの前の待ちへ戻す
    if (ran.state === "refused") return failed(i, "approval_changed", ran.text);
    return supervised && (ran.state === "failed" || ran.state === "unusable") ? failed(i, "launch_failed", ran.text) : null;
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
    // ミッションのセッションでは、質問を読み直して、人が読んだものと同じかと、人だけが答える承認かを確かめる
    const found = await find(i, async () => await deps.takesEvidence(i.container_id));
    if (found === "unread") return null;
    if (found === "gone") return before === undefined ? failed(i, "approval_changed", null) : null;
    if ("problem" in found) return failed(i, "launch_failed", found.problem);
    const { path, held } = found;
    if (held !== null && !(await evidenced(i, held))) return failed(i, "launch_failed", NO_EVIDENCE);
    const ran = await recorded(i, before, async () => await deps.jobs.give_answer({ answer: i, path, held }));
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
