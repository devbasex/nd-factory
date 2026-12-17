import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalAnswer, ApprovalAnswerResult } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import type { Approval, ReleaseApproval } from "./approvals.ts";
import { answerRelease, type NdfCommandResult, ndfTakesAnswers, readReleases, readRunApprovals, runNdfCommand } from "./ndf-runs.ts";
import { cloneOf, type SessionPlace } from "./session-approvals.ts";
import { answerAsk } from "./session-asks.ts";
import { isErrno, writeFileAtomic } from "./state.ts";

// 画面からの答えを、セッションのコンテナの中の `ndf run`・`ndf supervisor`・`ndf ask` へ渡す（docs/nd-factory/detail/runner.md）。
// 起き直した後も打つ回数の上限を守れるように、打つ前にファイルへ書く

/** 打った答えの記録（状態ディレクトリの中） */
export const APPROVAL_ANSWERS_FILE = "approval-answers.json";
const RECORDS_MAX = 200;
/** 答えを打った後、まだ打ち直さない間と、打つ回数の上限 */
type Retry = { readonly waitMs: number; readonly tries: number };
/** 同じ承認か質問をまだ待っているときは、60 秒ごとに 3 回まで打つ */
const ANSWER_RETRY: Retry = { waitMs: 60_000, tries: 3 };
/** リリースの確認の答えは、`ndf supervisor` の次の判断が読むまで待つ。打ち直すと同じ要望が重なるので、1 回だけ打つ */
const RELEASE_RETRY: Retry = { waitMs: 15 * 60_000, tries: 1 };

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
  signal?: AbortSignal | undefined;
  /** 答えを 1 つ打ち終えた（送る結果ができたか、待っている承認を読み直すとよい） */
  onDone: () => void;
  /** 思わぬ失敗。答えは残るので、次に受け取ったときに続ける */
  onProblem: (reason: string) => void;
};

export type AnswerRunner = {
  /** 受け取った答えを、裏で 1 つずつ順に処理する。処理の途中と、結果を送っていない答えは二重に受けない */
  accept(answers: readonly ApprovalAnswer[]): void;
  /** まだ送っていない結果 */
  results(): readonly ApprovalAnswerResult[];
  /** 結果をサーバーが受けた（か、受けないと分かった） */
  sent(results: readonly ApprovalAnswerResult[]): void;
  /** 受け取った答えをすべて処理し終えるまで待つ */
  idle(): Promise<void>;
};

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
  const working = new Set<string>();
  let pending: ApprovalAnswerResult[] = [];
  let tail: Promise<void> = Promise.resolve();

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

  /** 答えを打つ場所。セッションのコンテナの中のクローンが、答えのリポジトリと違えばその理由 */
  const placeOf = async (i: ApprovalAnswer): Promise<{ path: string; ndf: CommandRunner } | string> => {
    const session = await deps.sessionPlace(i.container_id);
    const clone = session === null ? null : await cloneOf(session, signal);
    if (session === null || clone === null) return "セッションのコンテナが動いていない";
    return clone.repository.toLowerCase() === i.repository.toLowerCase() ? { path: clone.path, ndf: session.run("ndf") } : `コンテナのクローンの origin が ${i.repository} でない`;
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

  /** リリースの確認の答え（issue が null）と、Issue の承認の答えで違うところ */
  type AnswerRoute = {
    readonly retry: Retry;
    readonly read: () => Promise<readonly (Approval | ReleaseApproval)[] | null>;
    /** 答えを打ってよい NDF か */
    readonly usable: () => Promise<boolean>;
    readonly run: (waiting: Approval | ReleaseApproval) => Promise<NdfCommandResult>;
    /** 打てなかったと分かれば、待たずに理由を返すか */
    readonly failFast: boolean;
  };
  const routeOf = (i: RunAnswer, place: { path: string; ndf: CommandRunner }): AnswerRoute => {
    const { issue } = i;
    if (issue === null) {
      return {
        retry: RELEASE_RETRY,
        read: () => readReleases(place.ndf, place.path, signal),
        usable: async () => true,
        run: (waiting) => answerRelease(place.ndf, place.path, "level" in waiting ? waiting.level : "", i, signal),
        failFast: true,
      };
    }
    return {
      retry: ANSWER_RETRY,
      read: () => readRunApprovals(place.ndf, place.path, signal),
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
    const route = routeOf(i, place);
    const approvals = await route.read();
    if (approvals === null) return null;
    const waiting = approvals.find((a) => a.issue === i.issue && a.digest === i.digest);
    const before = await recordOf(i);
    // 打った後に待たなくなったか、別の承認を待つようになったら、渡っている。届いたことは、待っている承認の知らせを受けた API が決める
    if (waiting === undefined) return before === undefined ? failed(i, "approval_changed", null) : null;
    const next = retryOf(before, route.retry);
    if (next === "wait") return null;
    if (next === "spent") return failed(i, "launch_failed", before?.text ?? null);
    if (!(await route.usable())) return failed(i, "answer_unavailable", null);
    const ran = await recorded(i, before, () => route.run(waiting));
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
    const ran = await recorded(i, before, () => answerAsk(place.ndf, place.path, i, signal));
    // 取り下げたか、違う回答が先に効いた質問には、もう渡せない
    return ran.state === "closed" ? failed(i, "approval_changed", ran.text) : null;
  };

  return {
    accept: (answers) => {
      for (const i of answers) {
        if (working.has(i.answer_id) || pending.some((r) => r.answer_id === i.answer_id)) continue;
        working.add(i.answer_id);
        tail = tail
          .then(async () => {
            if (signal?.aborted === true) return;
            const result = await (i.kind === "approval" ? answerRun(i) : answerQuestion(i));
            if (result !== null) pending.push(result);
          })
          .catch(() => {
            if (signal?.aborted !== true) deps.onProblem("error");
          })
          .finally(() => {
            working.delete(i.answer_id);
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
