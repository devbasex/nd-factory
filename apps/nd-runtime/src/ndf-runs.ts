import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { NDF_QUEUE_STATUS_ARGS, NDF_STATUS_ARGS, NDF_STATUS_VERSION, ndfQueueAskArgs, ndfQueueRelease, ndfRunArgs, type NdfRunCommand, ndfStatusItem, ndfStatusOutput } from "@nd-factory/contracts/ndf-run";
import { STOP_TEXT_MAX } from "@nd-factory/contracts/rows/common";
import { RUN_REASON_MAX, runEntry, RUNS_MAX, type RunEntry } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { githubRepo } from "@nd-factory/contracts/values";
import { redact } from "@nd-factory/core/redact";
import { type Approval, approvalOf, cut, type ReleaseApproval, releaseOf } from "./approvals.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { isErrno } from "./state.ts";

// `ndf run` を、NDF の公開の口だけで読み、答えを渡す。進み具合は `ndf run --status`、答えを渡せる版かは `ndf --version` で見る。
// 打つコマンドと出力の形を知るのはこのモジュールだけにする。答えを打つかどうかは approval-answers.ts が決める。読めないものは送らず、理由だけを返す

/** 打つ間隔（ミリ秒）。前に打ち始めてから数える */
export const RUNS_POLL_MS = 60_000;
/** 1 つのリポジトリで待つ上限（ミリ秒） */
export const RUNS_TIMEOUT_MS = 30_000;
/** 終わった Issue を出す長さ（ミリ秒）。進行中と止まったものは、件数の上限まで出す */
const DONE_KEEP_MS = 7 * 86_400_000;

/** NDF の状態の語から、画面へ送る状態へ。承認待ちと、プロセスが落ちたものは、人が動かすまで進まないので止まったものとして出す */
const STATE_OF = { running: "running", stopped: "stopped", waiting: "stopped", lost: "stopped", done: "done", partial: "done" } as const;
const LOST_REASON = "ndf run のプロセスが途中で終わった";

const invalidSchema = z.looseObject({ cause: z.looseObject({ kind: z.literal("invalid") }) });
const itemSchema = ndfStatusItem.extend({ result: z.enum(["running", "stopped", "waiting", "lost", "done", "partial"]) });

type RejectReason = "repo_missing" | "not_found" | "too_old" | "timeout" | "failed" | "version" | "shape";
/** `item` は読めなかった Issue（`#<番号>`）。リポジトリの全体を読めなければ、打ったコマンド */
export type RunRepo = { path: string; sending: number; rejected: { item: string; reason: RejectReason }[] };
/** 待っている承認と、その Issue の PR の番号 */
export type RunApproval = Approval & { pr: number | null };
type NdfRuns = { runs: RunEntry[]; repos: RunRepo[] };

/** `ndf` が引数の誤りで終わったときの終了コード */
const USAGE_ERROR_CODE = 2;
/** 答えを渡して戻るのを待つ上限（ミリ秒） */
const ANSWER_TIMEOUT_MS = 60_000;

/** 打った結果。`ok` は終了コード 0、`unusable` は引数の誤り（何も始めていない）、`unknown` は時間切れ（始まったかが分からない） */
export type NdfCommandResult = { state: "ok" | "unusable" | "failed" | "unknown"; text: string | null };

const failureSchema = z.looseObject({ cause: z.looseObject({ kind: z.string(), detail: z.string().nullish() }).nullish(), summary: z.string().nullish() });

/** 答えのコマンドを打つ。終了コードと NDF の理由の文だけを返す。止める合図のほかでは投げない */
export const runNdfCommand = (ndf: CommandRunner, path: string, command: NdfRunCommand, signal?: AbortSignal): Promise<NdfCommandResult> => runNdf(ndf, path, ndfRunArgs(command), signal);

/** リリースの確認の答えを、人の要望として次の判断へ渡す。止める合図のほかでは投げない */
export const answerRelease = (ndf: CommandRunner, path: string, level: string, answer: { word: "approved" | "request_changes"; reason: string | null }, signal?: AbortSignal): Promise<NdfCommandResult> =>
  runNdf(ndf, path, ndfQueueAskArgs(answer.word === "approved" ? `${level.toUpperCase()} で出す` : `まだ出さない。理由: ${answer.reason ?? ""}`), signal);

async function runNdf(ndf: CommandRunner, path: string, args: readonly string[], signal?: AbortSignal): Promise<NdfCommandResult> {
  let result: CommandResult;
  try {
    result = await ndf(args, { cwd: path, timeoutMs: ANSWER_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    signal?.throwIfAborted();
    if (isErrno(error, "ETIMEDOUT")) return { state: "unknown", text: "ndf が時間内に戻らなかった" };
    return { state: "failed", text: isErrno(error, "ENOENT") ? "ndf が見つからない" : "ndf を起動できなかった" };
  }
  if (result.code === 0) return { state: "ok", text: null };
  let failure: z.infer<typeof failureSchema> | undefined;
  try {
    failure = failureSchema.safeParse(JSON.parse(result.stdout)).data;
  } catch {
    failure = undefined;
  }
  // 理由の文は訳さずに添える。伏せてから切る（切ってから伏せると、秘密の形が崩れて当たらない）
  const text = failure?.cause?.detail ?? failure?.summary ?? null;
  return { state: result.code === USAGE_ERROR_CODE ? "unusable" : "failed", text: text === null ? `ndf が終了コード ${result.code} で終わった` : cut(redact(text) as string, STOP_TEXT_MAX) };
}

/** セッションのコンテナの中のクローンで、待っている承認。読めないか、知らない版なら null */
export async function readRunApprovals(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<RunApproval[] | null> {
  const items = await readItems(ndf, path, signal);
  signal?.throwIfAborted();
  return typeof items === "string" ? null : items.flatMap((item) => runApprovalOf(item) ?? []);
}

/**
 * 1 つのリポジトリで、`ndf queue` がバージョンを出すかを人に聞いているもの。無ければ空、読めなければ null。
 * `ndf queue` の無い版と、計画の無いリポジトリは空にする。止める合図のほかでは投げない
 */
export async function readReleases(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<ReleaseApproval[] | null> {
  try {
    const result = await ndf(NDF_QUEUE_STATUS_ARGS, { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    if (result.code !== 0) return result.code === USAGE_ERROR_CODE ? [] : null;
    const output = ndfStatusOutput.safeParse(JSON.parse(result.stdout));
    if (!output.success || output.data.metrics.status_version !== NDF_STATUS_VERSION) return [];
    return output.data.items.flatMap((item) => {
      const release = ndfQueueRelease.safeParse(item).data;
      // 計画はマシンに 1 つで、ほかのリポジトリの項目も入る
      return release === undefined || (release.repo != null && release.repo !== path) ? [] : (releaseOf(release) ?? []);
    });
  } catch (error) {
    signal?.throwIfAborted();
    return error instanceof SyntaxError || isErrno(error, "ENOENT") ? [] : null;
  }
}

/** リポジトリの並びから、進行中と止まったものを先に、それぞれ新しい順で、上限までの進み具合を返す。止める合図のほかでは投げない */
export async function readNdfRuns(ndf: CommandRunner, repos: readonly string[], nowMs: number, signal?: AbortSignal): Promise<NdfRuns> {
  const found: { repo: string; entry: RunEntry }[] = [];
  const results: RunRepo[] = [];
  for (const repo of repos) {
    signal?.throwIfAborted();
    // 作業ディレクトリが無いときの起動の失敗は、コマンドが無いときと同じ ENOENT になるので、先に見分ける
    const exists = (await stat(repo).catch(() => null))?.isDirectory() === true;
    const items = exists ? await readItems(ndf, repo, signal) : "repo_missing";
    if (typeof items === "string") {
      results.push({ path: repo, sending: 0, rejected: [{ item: `ndf ${NDF_STATUS_ARGS.join(" ")}`, reason: items }] });
      continue;
    }
    const rejected: RunRepo["rejected"] = [];
    items.forEach((item, i) => {
      const entry = entryOf(repo, item);
      if (entry === null) rejected.push({ item: z.looseObject({ name: itemSchema.shape.name }).safeParse(item).data?.name ?? `${i + 1} 件目`, reason: "shape" });
      else if (entry.state !== "done" || nowMs - Date.parse(entry.updated_at) <= DONE_KEEP_MS) found.push({ repo, entry });
    });
    results.push({ path: repo, sending: 0, rejected });
  }
  found.sort((a, b) => Number(a.entry.state === "done") - Number(b.entry.state === "done") || b.entry.updated_at.localeCompare(a.entry.updated_at));
  const sending = found.slice(0, RUNS_MAX);
  for (const result of results) result.sending = sending.filter((item) => item.repo === result.path).length;
  return { runs: sending.map((item) => item.entry), repos: results };
}

/**
 * 起動し直しで `--approve`・`--reject` を付け直さなくなった最初の版（devbasex/ai-plugins#5876）。
 * 使い方の出力も進みの形も前の版と同じなので、ここだけは版の数字で見分ける
 */
const ANSWER_SAFE_VERSION = [12, 2, 4] as const;

/** 答えを渡してよい版か。版を読めなければ、渡さない側に倒す。止める合図のほかでは投げない */
export async function ndfTakesAnswers(ndf: CommandRunner, signal?: AbortSignal): Promise<boolean> {
  const result = await ndf(["--version"], { timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  const version = result?.code === 0 ? /^ndf (\d+)\.(\d+)\.(\d+)$/.exec(result.stdout.trim())?.slice(1).map(Number) : undefined;
  if (version === undefined) return false;
  const at = ANSWER_SAFE_VERSION.findIndex((n, i) => version[i] !== n);
  return at === -1 || (version[at] ?? 0) > (ANSWER_SAFE_VERSION[at] ?? 0);
}

/** 1 つのリポジトリの進みの、Issue ごとの項目。形はまだ見ていない */
async function readItems(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<readonly unknown[] | RejectReason> {
  let result: CommandResult;
  try {
    result = await ndf(NDF_STATUS_ARGS, { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    return isErrno(error, "ENOENT") ? "not_found" : isErrno(error, "ETIMEDOUT") ? "timeout" : "failed";
  }
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return result.code === 0 ? "shape" : "failed";
  }
  // `--status` か `run` を知らない版は、引数の誤りとして止まる
  if (result.code !== 0) return invalidSchema.safeParse(json).success ? "too_old" : "failed";
  const output = ndfStatusOutput.safeParse(json);
  if (!output.success) return "shape";
  return output.data.metrics.status_version === NDF_STATUS_VERSION ? output.data.items : "version";
}

function entryOf(repo: string, item: unknown): RunEntry | null {
  const parsed = itemSchema.safeParse(item);
  if (!parsed.success) return null;
  const { name, result, step, pr, usd, updated_at } = parsed.data;
  const state = STATE_OF[result];
  const reason = parsed.data.reason ?? (result === "lost" ? LOST_REASON : null);
  const entry = runEntry.safeParse({
    repo: basename(repo),
    issue: Number(name.slice(1)),
    step,
    pr,
    state,
    reason: state !== "stopped" || reason === null ? null : cut(reason, RUN_REASON_MAX),
    usd,
    updated_at: new Date(updated_at).toISOString(),
  });
  return entry.success ? entry.data : null;
}

function runApprovalOf(item: unknown): RunApproval | null {
  const parsed = ndfStatusItem.safeParse(item);
  if (!parsed.success || parsed.data.result !== "waiting" || parsed.data.step === null) return null;
  const { name, step, pr } = parsed.data;
  const approval = approvalOf(Number(name.slice(1)), step, parsed.data.approval);
  return approval === null ? null : { ...approval, pr };
}

/** リポジトリのディレクトリの `origin` が指す GitHub の `owner/name`。読めなければ null */
export async function githubRepoOf(git: CommandRunner, path: string, signal?: AbortSignal): Promise<string | null> {
  const result = await git(["remote", "get-url", "origin"], { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  const name = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(result?.stdout.trim() ?? "")?.[1];
  return githubRepo.safeParse(name).data ?? null;
}
