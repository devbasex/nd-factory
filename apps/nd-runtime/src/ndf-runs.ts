import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { type LaneReport, RUN_REASON_MAX, runEntry, RUNS_MAX, type RunEntry } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import type { CommandResult, CommandRunner } from "./command.ts";
import { isErrno } from "./state.ts";

// `ndf run` の進み具合を、NDF の公開の口 `ndf run --status` から読む。画面から流せる版かは `ndf run --help` で見る。
// 打つコマンドと出力の形を知るのはこのモジュールだけにする。打つのはこの 2 つの読むだけのコマンドに限る。読めないものは送らず、理由だけを返す

/** 打つ間隔（ミリ秒）。前に打ち始めてから数える */
export const RUNS_POLL_MS = 60_000;
/** 1 つのリポジトリで待つ上限（ミリ秒） */
export const RUNS_TIMEOUT_MS = 30_000;
/** 知っている出力の形の版（`metrics.status_version`） */
const STATUS_VERSION = 1;
/** 終わった Issue を出す長さ（ミリ秒）。進行中と止まったものは、件数の上限まで出す */
const DONE_KEEP_MS = 7 * 86_400_000;

/** NDF の状態の語から、画面へ送る状態へ。承認待ちと、プロセスが落ちたものは、人が動かすまで進まないので止まったものとして出す */
const STATE_OF = { running: "running", stopped: "stopped", waiting: "stopped", lost: "stopped", done: "done", partial: "done" } as const;
const LOST_REASON = "ndf run のプロセスが途中で終わった";

const okSchema = z.looseObject({ metrics: z.looseObject({ status_version: z.unknown().refine((value) => value !== undefined) }), items: z.array(z.unknown()) });
const invalidSchema = z.looseObject({ cause: z.looseObject({ kind: z.literal("invalid") }) });
const itemSchema = z.looseObject({
  name: z.string().regex(/^#\d+$/),
  result: z.enum(["running", "stopped", "waiting", "lost", "done", "partial"]),
  step: z.string().nullable(),
  reason: z.string().nullable(),
  pr: z.int().nullable(),
  usd: z.number(),
  updated_at: z.iso.datetime({ offset: true }),
});

type RejectReason = "repo_missing" | "not_found" | "too_old" | "timeout" | "failed" | "version" | "shape";
/** `item` は読めなかった Issue（`#<番号>`）。リポジトリの全体を読めなければ、打ったコマンド */
export type RunRepo = { path: string; sending: number; rejected: { item: string; reason: RejectReason }[] };
export type NdfRuns = { runs: RunEntry[]; repos: RunRepo[] };

const COMMAND = ["run", "--status"] as const;

/** リポジトリの並びから、進行中と止まったものを先に、それぞれ新しい順で、上限までの進み具合を返す。止める合図のほかでは投げない */
export async function readNdfRuns(ndf: CommandRunner, repos: readonly string[], nowMs: number, signal?: AbortSignal): Promise<NdfRuns> {
  const found: { repo: string; entry: RunEntry }[] = [];
  const results: RunRepo[] = [];
  for (const repo of repos) {
    signal?.throwIfAborted();
    const read = await readRepo(ndf, repo, signal);
    if (typeof read === "string") {
      results.push({ path: repo, sending: 0, rejected: [{ item: `ndf ${COMMAND.join(" ")}`, reason: read }] });
      continue;
    }
    results.push({ path: repo, sending: 0, rejected: read.rejected });
    for (const entry of read.entries) {
      if (entry.state !== "done" || nowMs - Date.parse(entry.updated_at) <= DONE_KEEP_MS) found.push({ repo, entry });
    }
  }
  found.sort((a, b) => Number(a.entry.state === "done") - Number(b.entry.state === "done") || b.entry.updated_at.localeCompare(a.entry.updated_at));
  const sending = found.slice(0, RUNS_MAX);
  for (const result of results) result.sending = sending.filter((item) => item.repo === result.path).length;
  return { runs: sending.map((item) => item.entry), repos: results };
}

/** 画面から流すのに要る `ndf run --detach` を知っているか。版の数字は比べず、使い方の出力で見る。使えるなら null。止める合図のほかでは投げない */
export async function ndfLaneProblem(ndf: CommandRunner, signal?: AbortSignal): Promise<LaneReport["problems"][number] | null> {
  try {
    const { code, stdout } = await ndf(["run", "--help"], { timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    return code !== 0 ? "ndf_failed" : stdout.includes("--detach") ? null : "ndf_too_old";
  } catch (error) {
    signal?.throwIfAborted();
    return isErrno(error, "ENOENT") ? "ndf_missing" : "ndf_failed";
  }
}

async function readRepo(ndf: CommandRunner, repo: string, signal?: AbortSignal): Promise<{ entries: RunEntry[]; rejected: RunRepo["rejected"] } | RejectReason> {
  // 作業ディレクトリが無いときの起動の失敗は、コマンドが無いときと同じ ENOENT になるので、先に見分ける
  if ((await stat(repo).catch(() => null))?.isDirectory() !== true) return "repo_missing";
  let result: CommandResult;
  try {
    result = await ndf(COMMAND, { cwd: repo, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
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
  const output = okSchema.safeParse(json);
  if (!output.success) return "shape";
  if (output.data.metrics.status_version !== STATUS_VERSION) return "version";
  const entries: RunEntry[] = [];
  const rejected: RunRepo["rejected"] = [];
  output.data.items.forEach((item, i) => {
    const entry = entryOf(repo, item);
    if (entry !== null) entries.push(entry);
    else rejected.push({ item: z.looseObject({ name: itemSchema.shape.name }).safeParse(item).data?.name ?? `${i + 1} 件目`, reason: "shape" });
  });
  return { entries, rejected };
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
    // 上限で切るとき、サロゲートペアの片方を残さない
    reason: state === "stopped" ? (reason?.slice(0, RUN_REASON_MAX).replace(/[\uD800-\uDBFF]$/, "") ?? null) : null,
    usd,
    updated_at: new Date(updated_at).toISOString(),
  });
  return entry.success ? entry.data : null;
}
