import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { type LaneRun, laneRunItem, type LaneRunItem, NDF_STATUS_VERSION, type WatchedLane } from "@nd-factory/contracts/machine-endpoint";
import { NDF_QUEUE_STATUS_ARGS, NDF_STATUS_ARGS, ndfQueueAskArgs, ndfQueueRelease, ndfRunArgs, type NdfRunCommand, ndfStatusItem, ndfStatusOutput } from "@nd-factory/contracts/ndf-run";
import { type LaneReport, RUN_REASON_MAX, runEntry, RUNS_MAX, type RunEntry } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { ATTACH_MAX, CONFIG_DIR_MAX, ISSUE_RESULT, STOP_TEXT_MAX } from "@nd-factory/contracts/rows/sprints";
import { githubRepo } from "@nd-factory/contracts/values";
import { redact } from "@nd-factory/core/redact";
import { type Approval, approvalOf, cut, type ReleaseApproval, releaseOf } from "./approvals.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { isErrno } from "./state.ts";

// `ndf run` を、NDF の公開の口だけで読む・起動する・止める。進み具合は `ndf run --status`、画面から流せる版かは `ndf run --help`、答えを渡せる版かは `ndf --version` で見る。
// 打つコマンドと出力の形を知るのはこのモジュールだけにする。起動と停止を打つかどうかは lanes.ts が決める。読めないものは送らず、理由だけを返す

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

const attachSchema = z.string().min(1).max(ATTACH_MAX);
/** 止まった理由（NDF 12.2.4 以降）。種類は訳さずに送る。添える値は、形が違えばそれだけを落とす */
const stopSchema = z.looseObject({
  kind: ISSUE_RESULT,
  detail: z.string(),
  at: z.iso.datetime({ offset: true }),
  config_dir: z.string().min(1).max(CONFIG_DIR_MAX).nullish().catch(null),
  // NDF は分までで書く（`2026-01-02T05:00+09:00`）
  resets_at: z.union([z.iso.datetime({ offset: true, precision: -1 }), z.iso.datetime({ offset: true })]).nullish().catch(null),
  attach: attachSchema.nullish().catch(null),
});
/** つなぐコマンドと止まった理由は、固定の点の NDF の契約のスキーマにまだ載っていない。無くても形が違っても、ほかの項目は読む */
const laneItemSchema = ndfStatusItem.extend({ tmux: z.looseObject({ attach: attachSchema }).nullish().catch(null), stop: stopSchema.nullish().catch(null) });

type RejectReason = "repo_missing" | "not_found" | "too_old" | "timeout" | "failed" | "version" | "shape";
/** `item` は読めなかった Issue（`#<番号>`）。リポジトリの全体を読めなければ、打ったコマンド */
export type RunRepo = { path: string; sending: number; rejected: { item: string; reason: RejectReason }[] };
/** 1 つのリポジトリの `--status` の、レーンの課題へ載せる形と、承認を待つ課題の承認資料。知らない版ならどちらも空 */
export type RepoStatus = { path: string; status_version: string; items: LaneRunItem[]; approvals: Approval[] };
export type NdfRuns = { runs: RunEntry[]; repos: RunRepo[]; statuses: RepoStatus[] };


/** `ndf` が引数の誤りで終わったときの終了コード */
const USAGE_ERROR_CODE = 2;
/** 起動だけを確かめて戻るのを待つ上限と、止まるのを待つ上限（ミリ秒）。`ndf run --stop` は、自分で 60 秒まで待ってから戻る */
const LAUNCH_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 90_000;

/** 打った結果。`ok` は終了コード 0、`unusable` は引数の誤り（何も始めていない）、`unknown` は時間切れ（始まったかが分からない） */
export type LaneCommandResult = { state: "ok" | "unusable" | "failed" | "unknown"; text: string | null };

const failureSchema = z.looseObject({ cause: z.looseObject({ kind: z.string(), detail: z.string().nullish() }).nullish(), summary: z.string().nullish() });

/** 指示のコマンドを打つ。終了コードと NDF の理由の文だけを返す。止める合図のほかでは投げない */
export const runLaneCommand = (ndf: CommandRunner, path: string, command: NdfRunCommand, signal?: AbortSignal): Promise<LaneCommandResult> => runNdf(ndf, path, ndfRunArgs(command), command.kind === "stop" ? STOP_TIMEOUT_MS : LAUNCH_TIMEOUT_MS, signal);

/** リリースの確認の答えを、人の要望として次の判断へ渡す。止める合図のほかでは投げない */
export const answerRelease = (ndf: CommandRunner, path: string, level: string, answer: { word: "approved" | "request_changes"; reason: string | null }, signal?: AbortSignal): Promise<LaneCommandResult> =>
  runNdf(ndf, path, ndfQueueAskArgs(answer.word === "approved" ? `${level.toUpperCase()} で出す` : `まだ出さない。理由: ${answer.reason ?? ""}`), LAUNCH_TIMEOUT_MS, signal);

async function runNdf(ndf: CommandRunner, path: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<LaneCommandResult> {
  let result: CommandResult;
  try {
    result = await ndf(args, { cwd: path, timeoutMs, ...(signal === undefined ? {} : { signal }) });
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

/** 知っている版の `status_version`（JSON の文字） */
const KNOWN_STATUS_VERSION = JSON.stringify(NDF_STATUS_VERSION);

/** 1 つのリポジトリの進み。読めないか、知らない版なら null。`inside` は、パスがセッションのコンテナの中のもの（ホストでは在るかを確かめられない） */
export async function readLaneStatus(ndf: CommandRunner, path: string, signal?: AbortSignal, inside = false): Promise<RepoStatus | null> {
  const read = await readRepo(ndf, path, signal, inside);
  signal?.throwIfAborted();
  return typeof read === "string" || read.status.status_version !== KNOWN_STATUS_VERSION ? null : { path, ...read.status };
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
  const statuses: RepoStatus[] = [];
  for (const repo of repos) {
    signal?.throwIfAborted();
    const read = await readRepo(ndf, repo, signal);
    if (typeof read === "string") {
      results.push({ path: repo, sending: 0, rejected: [{ item: `ndf ${NDF_STATUS_ARGS.join(" ")}`, reason: read }] });
      continue;
    }
    results.push({ path: repo, sending: 0, rejected: read.rejected });
    statuses.push({ path: repo, ...read.status });
    for (const entry of read.entries) {
      if (entry.state !== "done" || nowMs - Date.parse(entry.updated_at) <= DONE_KEEP_MS) found.push({ repo, entry });
    }
  }
  found.sort((a, b) => Number(a.entry.state === "done") - Number(b.entry.state === "done") || b.entry.updated_at.localeCompare(a.entry.updated_at));
  const sending = found.slice(0, RUNS_MAX);
  for (const result of results) result.sending = sending.filter((item) => item.repo === result.path).length;
  return { runs: sending.map((item) => item.entry), repos: results, statuses };
}

/** 画面から流すのに要る引数。`--stop` の無い版では、始めた後に止められない */
const NEEDED_OPTIONS = ["--detach", "--stop"] as const;

/** 画面から流すのに要る引数を知っているか。版の数字は比べず、使い方の出力で見る。使えるなら null。止める合図のほかでは投げない */
export async function ndfLaneProblem(ndf: CommandRunner, signal?: AbortSignal): Promise<LaneReport["problems"][number] | null> {
  try {
    const { code, stdout } = await ndf(["run", "--help"], { timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    return code !== 0 ? "ndf_failed" : NEEDED_OPTIONS.every((option) => stdout.includes(option)) ? null : "ndf_too_old";
  } catch (error) {
    signal?.throwIfAborted();
    return isErrno(error, "ENOENT") ? "ndf_missing" : "ndf_failed";
  }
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

async function readRepo(ndf: CommandRunner, repo: string, signal?: AbortSignal, inside = false): Promise<{ entries: RunEntry[]; rejected: RunRepo["rejected"]; status: Omit<RepoStatus, "path"> } | RejectReason> {
  // 作業ディレクトリが無いときの起動の失敗は、コマンドが無いときと同じ ENOENT になるので、先に見分ける
  if (!inside && (await stat(repo).catch(() => null))?.isDirectory() !== true) return "repo_missing";
  let result: CommandResult;
  try {
    result = await ndf(NDF_STATUS_ARGS, { cwd: repo, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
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
  const status_version = JSON.stringify(output.data.metrics.status_version).slice(0, 64);
  if (output.data.metrics.status_version !== NDF_STATUS_VERSION) {
    return { entries: [], rejected: [{ item: `ndf ${NDF_STATUS_ARGS.join(" ")}`, reason: "version" }], status: { status_version, items: [], approvals: [] } };
  }
  const entries: RunEntry[] = [];
  const rejected: RunRepo["rejected"] = [];
  output.data.items.forEach((item, i) => {
    const entry = entryOf(repo, item);
    if (entry !== null) entries.push(entry);
    else rejected.push({ item: z.looseObject({ name: itemSchema.shape.name }).safeParse(item).data?.name ?? `${i + 1} 件目`, reason: "shape" });
  });
  const lane = output.data.items.flatMap(laneItemOf);
  return { entries, rejected, status: { status_version, items: lane.map((i) => i.item), approvals: lane.flatMap((i) => i.approval ?? []) } };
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

function stopOf({ kind, detail, at, config_dir, resets_at, attach }: z.infer<typeof stopSchema>): LaneRunItem["stop"] {
  return {
    kind,
    detail: cut(detail, STOP_TEXT_MAX),
    at: new Date(at).toISOString(),
    ...(config_dir == null ? {} : { config_dir }),
    ...(resets_at == null ? {} : { resets_at: new Date(resets_at).toISOString() }),
    ...(attach == null ? {} : { attach }),
  };
}

function laneItemOf(item: unknown): { item: LaneRunItem; approval: Approval | null }[] {
  const parsed = laneItemSchema.safeParse(item);
  if (!parsed.success) return [];
  const { name, result, step, pr, usd, updated_at, reason, unmet } = parsed.data;
  const approval = result === "waiting" && step !== null ? approvalOf(Number(name.slice(1)), step, parsed.data.approval) : null;
  const sent = laneRunItem.safeParse({
    issue: Number(name.slice(1)),
    result,
    step,
    pr,
    reason: reason === null ? null : cut(reason, STOP_TEXT_MAX),
    unmet: (unmet ?? []).flatMap((text) => cut(text, 200) || []).slice(0, 10),
    usd,
    updated_at: new Date(updated_at).toISOString(),
    ...(approval === null ? {} : { approval_digest: approval.digest }),
    ...(parsed.data.stop == null ? {} : { stop: stopOf(parsed.data.stop) }),
    ...(result !== "running" || parsed.data.tmux == null ? {} : { attach: parsed.data.tmux.attach }),
  });
  return sent.success ? [{ item: sent.data, approval }] : [];
}

/** リポジトリのディレクトリの `origin` が指す GitHub の `owner/name`。読めなければ null */
export async function githubRepoOf(git: CommandRunner, path: string, signal?: AbortSignal): Promise<string | null> {
  const result = await git(["remote", "get-url", "origin"], { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  const name = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(result?.stdout.trim() ?? "")?.[1];
  return githubRepo.safeParse(name).data ?? null;
}

/** 前の応答が指すレーンの課題の進み。リポジトリを読めないレーンは載せない（サーバーは前の状態を残す） */
export function laneRunsOf(lanes: readonly WatchedLane[], statuses: readonly (RepoStatus & { repository: string | null })[]): LaneRun[] {
  return lanes.flatMap(({ lane_id, generation, repository, issues }): LaneRun[] => {
    const status = statuses.find((s) => s.repository?.toLowerCase() === repository.toLowerCase());
    return status === undefined ? [] : [{ lane_id, generation, status_version: status.status_version, items: status.items.filter((item) => issues.includes(item.issue)) }];
  });
}
