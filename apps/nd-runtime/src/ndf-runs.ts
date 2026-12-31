import { askIdOf, knowsStatusVersion, NDF_RUN_STATUS_VERSIONS, NDF_STATUS_ARGS, NDF_SUPERVISOR_NAMES, NDF_SUPERVISOR_STATUS_VERSIONS, NDF_SUPERVISOR_STATUS_ARGS, ndfRunArgs, ndfRunOnceArgs, type NdfRunCommand, ndfStatusItem, ndfStatusOutput, ndfSupervisorAnswerArgs, ndfSupervisorAskArgs, ndfSupervisorAsking, ndfSupervisorOrderArgs, ndfVersionAtLeast } from "@nd-factory/contracts/ndf-run";
import { STOP_TEXT_MAX } from "@nd-factory/contracts/rows/common";
import type { PlanFacts } from "@nd-factory/contracts/runtime-channel/queues";
import { z } from "zod";
import { githubRepo } from "@nd-factory/contracts/values";
import { redact } from "@nd-factory/core/redact";
import { type Approval, approvalOf, cut, isOnGithub, type SupervisorApproval, supervisorApprovalOf } from "./approvals.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { planFactsOf } from "./plan-facts.ts";
import { repoPathOf } from "./session-queue-items.ts";
import { isErrno } from "./state.ts";

// セッションのコンテナの中の `ndf run` を、NDF の公開の口だけで読み、答えを渡す。待っている承認は `ndf run --status`、答えを渡せる版かは `ndf --version` で見る。
// 打つコマンドと出力の形を知るのはこのモジュールだけにする。答えを打つかどうかは approval-answers.ts が決める

/** 打つ間隔（ミリ秒）。前に打ち始めてから数える */
export const RUNS_POLL_MS = 60_000;
/**
 * 待っている質問と承認が増減したかを見る、軽い印を出す sh の文（docs/nd-factory/detail/decisions.md の「質問が出てから行が出るまで」）。`ndf` は起こさない。
 * 印は、回答を待つ質問（`settled.json` の無いもの。形を直して人へ出したら `forwarded.json` が増える）・動いている `ndf run` のプロセス（承認を待つと終わる）・
 * スーパーバイザーの計画の履歴の大きさ（判断と、起動した子の終わりで増える）から作る。中身は読まない。NDF が置き方を変えて見えなくなっても、RUNS_POLL_MS ごとの読み取りが拾う
 */
export const WAITING_MARK_SCRIPT = `s="\${NDF_STATE_HOME:-\${XDG_STATE_HOME:-$HOME/.local/state}}/ndf"
{
  for q in "$s"/ask/*/question.json; do
    d="\${q%question.json}"
    [ -f "$q" ] && [ ! -e "\${d}settled.json" ] || continue
    printf "%s\\n" "$q"
    [ ! -e "\${d}forwarded.json" ] || printf "forwarded\\n"
  done
  LC_ALL=C grep -alE "/(src|bin/start\\.py).run.[0-9]" /proc/[0-9]*/cmdline
  find "$s/queue/history" -type f -printf "%f %s\\n"
} 2>/dev/null | cksum`;
/** 1 つのリポジトリで待つ上限（ミリ秒） */
const RUNS_TIMEOUT_MS = 30_000;
/** `ndf` の出力の JSON が壊れているか、外側の形が違う。待っているものが無いとは言えない（#3609） */
export const OUTPUT_BROKEN = "output_broken";
/** 待っているものと、待っているかもしれないのに形に合わず除いた数 */
export type WaitsRead<T> = { readonly waits: T[]; readonly unknown: number };

/** `ndf` の出力の JSON を `shape` で読む */
export function outputOf<T>(shape: z.ZodType<T>, stdout: string): T | typeof OUTPUT_BROKEN {
  try {
    return shape.safeParse(JSON.parse(stdout)).data ?? OUTPUT_BROKEN;
  } catch {
    return OUTPUT_BROKEN;
  }
}

/** 項目から待っているものを読む。`field` が `waiting` のほかの語と読める項目は、待っていないと分かるので数えない。残りのうち、`read` が読めないものを数える */
export function waitsOf<T>(items: readonly unknown[], field: "result" | "state", waiting: string, read: (item: unknown) => T | null): WaitsRead<T> {
  const found = items.filter((item) => (z.looseObject({ [field]: z.string() }).safeParse(item).data?.[field] ?? waiting) === waiting).map(read);
  const waits = found.filter((one) => one !== null);
  return { waits, unknown: found.length - waits.length };
}

/** 待っている承認と、その Issue の PR の番号 */
export type RunApproval = Approval & { pr: number | null };

/** `ndf` が引数の誤りで終わったときの終了コード */
const USAGE_ERROR_CODE = 2;
/** 答えを渡して戻るのを待つ上限（ミリ秒） */
const ANSWER_TIMEOUT_MS = 60_000;

/**
 * 打った結果。`ok` は終了コード 0、`unusable` は引数の誤り（何も始めていない）、`unknown` は時間切れ（始まったかが分からない）、
 * `refused` は決まった形の答えを NDF が今の待ちと照らして受けなかった（先頭が違うなど。`text` が NDF の理由）
 */
export type NdfCommandResult = { state: "ok" | "unusable" | "failed" | "unknown" | "refused"; text: string | null };
/** NDF が前提の違い（今の待ちと合わないなど）で断ったときの、原因の種類 */
const PRECONDITION = "precondition";

const failureSchema = z.looseObject({ cause: z.looseObject({ kind: z.string(), detail: z.string().nullish() }).nullish(), summary: z.string().nullish() });

/** 答えのコマンドを打つ。終了コードと NDF の理由の文だけを返す。止める合図のほかでは投げない */
export const runNdfCommand = async (ndf: CommandRunner, path: string, command: NdfRunCommand, signal?: AbortSignal): Promise<NdfCommandResult> => {
  const { state, text } = await runNdf(ndf, path, ndfRunArgs(command), signal);
  return { state, text };
};

/** `ndf supervisor` を打つ。改名の前の版は、知らない名前を引数の誤りとして何もせずに断るので、前の名前で打ち直す */
const supervisorOf =
  (ndf: CommandRunner): CommandRunner =>
  async (args, opts) => {
    const [name, before] = NDF_SUPERVISOR_NAMES;
    const result = await ndf(args, opts);
    return result.code === USAGE_ERROR_CODE ? await ndf(args.map((arg) => (arg === name ? before : arg)), opts) : result;
  };

/**
 * スーパーバイザーが待つものへ答える。承認を待つ Issue・版上げの PR・PR を作らないリリースは、対象と人が読んだ資料の先頭のコミットを持つ決まった形（`ndf supervisor --approve`・`--reject`）で、
 * 判断の AI を通さずに渡す。その口を持たない前の版（引数の誤りで何もせずに断る）と、その形で答えられないものだけ、人の要望の文として次の判断へ渡す。
 * 止める合図のほかでは投げない
 */
export async function answerSupervisor(ndf: CommandRunner, path: string, waiting: SupervisorApproval, answer: { word: "approved" | "request_changes"; reason: string | null }, signal?: AbortSignal): Promise<NdfCommandResult> {
  const supervisor = supervisorOf(ndf);
  const head = waiting.material.merge?.head ?? null;
  if (waiting.target !== null && head !== null) {
    const shape = answer.word === "approved" ? { word: answer.word } : { word: answer.word, reason: answer.reason ?? "" };
    const ran = await runNdf(supervisor, path, ndfSupervisorAnswerArgs({ target: waiting.target, head, ...shape }), signal);
    if (ran.state !== "unusable") return { state: ran.kind === PRECONDITION && ran.state === "failed" ? "refused" : ran.state, text: ran.text };
  }
  const { reply } = waiting;
  const { state, text } = await runNdf(supervisor, path, ndfSupervisorAskArgs(answer.word === "approved" ? reply.approved : `${reply.rejected}${answer.reason ?? ""}`), signal);
  return { state, text };
}

/**
 * 順番待ちの並び順を、打つ所（path）のリポジトリの計画へ渡す（#1580）。並び順を受けるのは `supervisor` の名前を受ける版だけなので、前の名前では打ち直さない。
 * 受けない前の版は unusable。止める合図のほかでは投げない
 */
export async function orderSupervisor(ndf: CommandRunner, path: string, names: readonly string[], signal?: AbortSignal): Promise<NdfCommandResult> {
  const { state, text } = await runNdf(ndf, path, ndfSupervisorOrderArgs(names), signal);
  return { state, text };
}

/** 人の要望を、打つ所（path）のリポジトリの計画へ送る。名指しした Issue は、範囲の外でも流れる。止める合図のほかでは投げない */
export async function askSupervisor(ndf: CommandRunner, path: string, text: string, signal?: AbortSignal): Promise<NdfCommandResult> {
  const { state, text: reason } = await runNdf(supervisorOf(ndf), path, ndfSupervisorAskArgs(text), signal);
  return { state, text: reason };
}

/** Issue 1 件だけを、計画に入れずに流し始める。止める合図のほかでは投げない */
export async function runOnce(ndf: CommandRunner, path: string, issue: number, signal?: AbortSignal): Promise<NdfCommandResult> {
  const { state, text } = await runNdf(ndf, path, ndfRunOnceArgs(issue), signal);
  return { state, text };
}

/** 計画の番号と順を今読む。計画が無いか `ndf supervisor` の無い版なら空、読めなければ null。止める合図のほかでは投げない */
export async function readPlanFacts(ndf: CommandRunner, path: string, nowMs: number, signal?: AbortSignal): Promise<PlanFacts | null> {
  try {
    const result = await supervisorOf(ndf)(NDF_SUPERVISOR_STATUS_ARGS, { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    if (result.code !== 0) return result.code === USAGE_ERROR_CODE ? { at: nowMs, repos: new Map(), wishes: [] } : null;
    return planFactsOf(JSON.parse(result.stdout), nowMs);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** 打った結果と、0 でない終了コードで終わったときの NDF の原因の種類（読めなければ null） */
type RanNdf = { state: Exclude<NdfCommandResult["state"], "refused">; text: string | null; kind: string | null };

/** `ndf` が終了コードを返さなかったときの、人へ見せる理由の文 */
function notRunText(error: unknown): string {
  if (isErrno(error, "ETIMEDOUT")) return "ndf が時間内に戻らなかった";
  return isErrno(error, "ENOENT") ? "ndf が見つからない" : "ndf を起動できなかった";
}

async function runNdf(ndf: CommandRunner, path: string, args: readonly string[], signal?: AbortSignal): Promise<RanNdf> {
  let result: CommandResult;
  try {
    result = await ndf(args, { cwd: path, timeoutMs: ANSWER_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    signal?.throwIfAborted();
    return { state: isErrno(error, "ETIMEDOUT") ? "unknown" : "failed", text: notRunText(error), kind: null };
  }
  if (result.code === 0) return { state: "ok", text: null, kind: null };
  const { kind, text } = failureOf(result);
  return { state: result.code === USAGE_ERROR_CODE ? "unusable" : "failed", text, kind };
}

/** 0 でない終了コードで終わった `ndf` の、原因の種類（読めなければ null）と、人へ見せる理由の文 */
export function failureOf(result: CommandResult): { kind: string | null; text: string } {
  let failure: z.infer<typeof failureSchema> | undefined;
  try {
    failure = failureSchema.safeParse(JSON.parse(result.stdout)).data;
  } catch {
    failure = undefined;
  }
  // 理由の文は訳さずに添える。伏せてから切る（切ってから伏せると、秘密の形が崩れて当たらない）
  const text = failure?.cause?.detail ?? failure?.summary ?? null;
  return { kind: failure?.cause?.kind ?? null, text: text === null ? `ndf が終了コード ${result.code} で終わった` : cut(redact(text) as string, STOP_TEXT_MAX) };
}

/** セッションのコンテナの中のクローンで、待っている承認。読めないか、壊れているか、知らない版なら null */
export async function readRunApprovals(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<RunApproval[] | null> {
  const read = await readRunWaits(ndf, path, signal);
  return read === null || read === OUTPUT_BROKEN ? null : read.waits;
}

/** `releases` は、人の承認を待つリリースの数。計画が問うもので、ここからは答えを渡せないので、待っている承認にも形に合わない数にも入れない（#3645） */
export type RunWaits = WaitsRead<RunApproval> & { readonly releases: number };
const isRelease = (item: unknown): boolean => z.looseObject({ kind: z.literal("release") }).safeParse(item).success;

/** `waits` は readRunWaits の値。待ちを読めなければ、`why` に人へ見せる理由の文を持つ */
type RunWaitsRead = { readonly waits: RunWaits; readonly why: null } | { readonly waits: typeof OUTPUT_BROKEN | null; readonly why: string };

/** readRunWaits と同じく読み、読めなかった理由の文を添える */
export async function readRunWaitsOr(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<RunWaitsRead> {
  let result: CommandResult;
  try {
    result = await ndf(NDF_STATUS_ARGS, { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    signal?.throwIfAborted();
    return { waits: null, why: notRunText(error) };
  }
  signal?.throwIfAborted();
  if (result.code !== 0) return { waits: null, why: failureOf(result).text };
  const output = outputOf(ndfStatusOutput, result.stdout);
  if (output === OUTPUT_BROKEN) return { waits: output, why: "ndf の出力が壊れている" };
  if (!knowsStatusVersion(NDF_RUN_STATUS_VERSIONS, output.metrics.status_version)) return { waits: null, why: "ndf run --status の形の版を読めない。NDF か nd ランタイムの更新が要る" };
  const releases = waitsOf(output.items.filter(isRelease), "result", "waiting", (item) => item).waits.length;
  return { waits: { ...waitsOf(output.items.filter((item) => !isRelease(item)), "result", "waiting", runApprovalOf), releases }, why: null };
}

/** セッションのコンテナの中のクローンで、待っている承認と、形に合わず除いた数。読めないか、知らない版なら null。止める合図のほかでは投げない */
export async function readRunWaits(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<RunWaits | typeof OUTPUT_BROKEN | null> {
  return (await readRunWaitsOr(ndf, path, signal)).waits;
}

/**
 * 1 つのリポジトリで、`ndf supervisor` が人の承認か回答を待つもの（リリースの確認・リリースの PR の承認・Issue の承認と質問）。無ければ空、読めなければ null。
 * `ndf supervisor` の無い版と、計画の無いリポジトリは空にする。止める合図のほかでは投げない
 */
export async function readSupervisorApprovals(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<SupervisorApproval[] | null> {
  const askings = await readSupervisorAskings(ndf, path, signal);
  // 計画はセッションのコンテナに 1 つで、ほかのリポジトリの項目も入る
  return askings === null || askings === UNKNOWN_VERSION || askings === OUTPUT_BROKEN ? null : askings.waits.flatMap(({ repo, approval }) => (repo === null || repo === path ? [approval] : []));
}

/** `ndf supervisor --status` の形の版（`metrics.status_version`）を知らないので、承認を読めない（#1608）。NDF か nd ランタイムの更新が要る */
export const UNKNOWN_VERSION = "unknown_version";

/**
 * `ndf supervisor` が人の承認か回答を待つものを、計画の項目の作業場所（`repo`。持たない前の版は null）ごとに読む。計画はセッションのコンテナに 1 つなので、
 * ほかのリポジトリの項目も返す。`ask` は、承認の材料を持たない行の理由が指す `ndf ask` の質問の ID（無ければ null）。
 * 無ければ空、読めなければ null、形の版を知らなければ UNKNOWN_VERSION、壊れていれば OUTPUT_BROKEN（どれも、待っている承認が無いとは言えない）。止める合図のほかでは投げない
 */
export async function readSupervisorAskings(ndf: CommandRunner, path: string, signal?: AbortSignal): Promise<SupervisorWaits | typeof UNKNOWN_VERSION | typeof OUTPUT_BROKEN | null> {
  try {
    const result = await supervisorOf(ndf)(NDF_SUPERVISOR_STATUS_ARGS, { cwd: path, timeoutMs: RUNS_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    if (result.code !== 0) return result.code === USAGE_ERROR_CODE ? NO_ASKINGS : null;
    const output = outputOf(ndfStatusOutput, result.stdout);
    if (output === OUTPUT_BROKEN) return output;
    if (!knowsStatusVersion(NDF_SUPERVISOR_STATUS_VERSIONS, output.metrics.status_version)) return UNKNOWN_VERSION;
    return { ...waitsOf(output.items.filter((item) => !isAskedElsewhere(item)), "result", "asking", supervisorAskingOf), takesRelease: (repoPath) => takesReleaseOf(output, repoPath, path) };
  } catch (error) {
    signal?.throwIfAborted();
    return isErrno(error, "ENOENT") ? NO_ASKINGS : null;
  }
}

type SupervisorAsking = { repo: string | null; ask: string | null; approval: SupervisorApproval };
/** `takesRelease` は、その場所のリポジトリのリリースの承認を計画が受け持つか */
type SupervisorWaits = WaitsRead<SupervisorAsking> & { readonly takesRelease: (repoPath: string) => boolean };
const NO_ASKINGS: SupervisorWaits = { waits: [], unknown: 0, takesRelease: () => false };

/** 計画を回しているプロセスがあり（`runner`）、一時停止していないときの、流しているリポジトリ */
const runningPlan = z.looseObject({ state: z.literal("running"), runner: z.looseObject({}), repos: z.array(z.unknown()) });
const releaseAsking = z.looseObject({ kind: z.literal("release"), result: z.literal("asking"), repo: z.string().nullish(), approval: z.unknown().refine((value) => value !== undefined) });

/**
 * `path` のリポジトリのリリースの承認を、計画が受け持つか。作業場所を持たない行は、計画を読んだ場所（`readAt`）のものとみなす。もう問うているか、計画が動いていて、問うときを自分で決める（まだ問わない・人が「まだ出さない」と答えた）なら真。
 * 出すかどうかの確認だけの行（`approval` が無い）は、リリースの承認を問うていない
 */
function takesReleaseOf({ items, metrics }: z.infer<typeof ndfStatusOutput>, path: string, readAt: string): boolean {
  const asks = items.some((item) => {
    const row = releaseAsking.safeParse(item).data;
    return row !== undefined && (row.repo ?? readAt) === path;
  });
  return asks || (runningPlan.safeParse(metrics).data?.repos.some((raw) => repoPathOf(raw) === path) ?? false);
}

/** 計画の行では問わない項目か。検証依頼などのほかの種類は `ndf ask` の側で読み、GitHub の上で待つものは回答を求めない。どちらも読めなかったとは数えない */
function isAskedElsewhere(item: unknown): boolean {
  const kind = z.looseObject({ kind: z.string() }).safeParse(item).data?.kind;
  return (kind !== undefined && !ndfSupervisorAsking.shape.kind.safeParse(kind).success) || isOnGithub(item);
}

function supervisorAskingOf(item: unknown): SupervisorAsking | null {
  const asking = ndfSupervisorAsking.safeParse(item).data;
  const approval = asking === undefined ? null : supervisorApprovalOf(asking);
  if (asking === undefined || approval === null) return null;
  const ask = asking["approval"] == null && typeof asking["reason"] === "string" ? askIdOf(asking["reason"]) : null;
  return { repo: asking.repo ?? null, ask, approval };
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
  return result?.code === 0 && ndfVersionAtLeast(result.stdout, ANSWER_SAFE_VERSION);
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
