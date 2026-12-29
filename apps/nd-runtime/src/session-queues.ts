import { posix } from "node:path";
import { NDF_SUPERVISOR_NAMES, type NdfSupervisorName, ndfTakesOrder } from "@nd-factory/contracts/ndf-run";
import { omittedItems, pickItems } from "@nd-factory/contracts/queue-order";
import {
  QUEUE_ITEMS_MAX,
  QUEUE_OMITTED_MAX,
  QUEUE_OUTPUT_MAX,
  QUEUE_REASON_MAX,
  QUEUE_RUNS_MAX,
  QUEUE_STEPS_MAX,
  QUEUE_TALKS_MAX,
  QUEUE_TITLE_MAX,
  QUEUE_TOGETHER_MAX,
  QUEUE_VERIFIES_MAX,
  talkId,
  type QueueItem,
  queueItem,
  type QueueRun,
  queueRun,
  type QueueRunTarget,
  type QueueStep,
  queueStep,
  type QueueTalk,
  queueTalk,
  type SessionQueue,
  sessionQueue,
  type TitleMissing,
} from "@nd-factory/contracts/rows/local";
import { NDF_UNFINISHED_RESULTS } from "@nd-factory/contracts/ndf-run";
import { SUB_PATROL_KINDS_MAX, SUB_PATROL_REPOSITORIES_MAX, SUB_PATROL_TRIGGERS_MAX, type SubPatrolTimes } from "@nd-factory/contracts/rows/local/sub-patrols";
import { type IssueTracker, redmineUrl } from "@nd-factory/contracts/values";
import type { queueFacts, RepoFacts } from "@nd-factory/contracts/runtime-channel/queues";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { cut, inScreenWords } from "./approvals.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { readDeliveryFlows } from "./delivery-flow.ts";
import { planFactsOf } from "./plan-facts.ts";
import { SESSION_ENV } from "./session-shell.ts";

// セッションのコンテナの中のキュー（`ndf supervisor --status`）と実行（`ndf run --status`）を読み、送る形にする
// （docs/nd-factory/detail/session-queues.md の「セッションのキュー」）。
// 送るのは決めた項目だけで、パス（リポジトリはディレクトリの名前にする）・アカウント・判断の記録は載せない。人の読む文は伏せてから切る。
// NDF の状態の語は訳さずに送る。項目を持たない前の NDF では、その項目を null にし、読めたものだけで出す

/** 1 回の `ndf` を待つ上限（ミリ秒） */
const READ_TIMEOUT_MS = 30_000;
/** 工程ごとの経過を読む実行の数の上限。1 件ごとに `ndf` を打つので、フロントが詳細を開いている実行と、動いているものと止まったものだけに絞る */
const DETAILS_MAX = 5;
/** 終わった実行を出す長さ（ミリ秒） */
const DONE_KEEP_MS = 7 * 86_400_000;
/** 工程ごとの経過を読む実行の状態（`ndf run --status` の語） */
const DETAIL_RESULTS = new Set(["running", "stopped", "stopped_by_user", "lost", "waiting"]);
/**
 * 終わっていない実行の状態（動いている・待つ・止まった）。ほかの語（`done`・`partial`・`skipped_closed`・`closed_after_stop` と、知らない語）は
 * 終わった実行と扱い、7 日で送らない。NDF が終わりの語を足しても、行が溜まり続けないためである（#1415）
 */
const UNFINISHED_RESULTS = new Set(["running", "waiting", "queued", "stopped", "stopped_by_user", "lost"]);
const isFinished = (result: string): boolean => !UNFINISHED_RESULTS.has(result);
/**
 * セッションのリポジトリの作業場所。コンテナを作るときに、リポジトリの名前を環境変数に渡している（session-manager/container.ts）。
 * コンテナの既定の場所は git の外で、`ndf` はそこでは読めない。入れないときの sh の終了コードは 2 で、知らない名前を断る `ndf` と同じなので、1 にする
 */
const IN_REPO = `cd "/work/$ND_RELAY_CONTAINER_NAME" || exit 1; ${SESSION_ENV}exec ndf --output-format=json "$@"`;

/** サブリポジトリの作業場所（$1）で `ndf` を打つスクリプト。before は打つ前に行うこと */
const inSubRepo = (before: string): string => `cd "$1" || exit 1; if [ "$1" -ef "/work/$ND_RELAY_CONTAINER_NAME" ]; then echo '{"items":[],"main":true}'; exit 0; fi; ${before}shift; ${SESSION_ENV}exec ndf --output-format=json "$@"`;

/**
 * サブリポジトリ（同じセッションの `ndf supervisor` が流すほかのリポジトリ。#1147）の作業場所（$1）で `ndf` を打つ。
 * 主リポジトリと同じ場所なら打たず、主リポジトリだという印を返す。主リポジトリの分は IN_REPO で読むので重ねない。
 * 計画にある場所だけを読むので、計画に入ったことのある印を clone の隣の .nd に置く。session.sh の join_plan が、人が外したものを見分けるのに使う（#2191）
 */
export const IN_SUB_REPO = inSubRepo('touch "${1%/*}/.nd/planned-${1##*/}" 2> /dev/null; ');
/** 計画の外で、セッションの停止が止めた実行を持つサブリポジトリの作業場所（$1）で `ndf` を打つ。計画に入ったことのある印は置かない（#2450） */
const IN_STOPPED_REPO = inSubRepo("");
/** クローン（$1）の中で、実行の状態を読む。主リポジトリも同じ形で読む */
const RUNS_IN_CLONE = `cd "$1" || exit 1; ${SESSION_ENV}exec ndf --output-format=json run --status`;
/** `metrics.repos` のうち、実行を読むリポジトリの数の上限（主リポジトリを含む）。1 つごとに `ndf` を 1 回打つため */
const REPOS_MAX = 4;

/** リポジトリの Issue と PR を 1 回でまとめて読む。`{owner}` と `{repo}` は、`gh` が作業場所のリポジトリに置き換える */
const READ_ISSUES = `gh api graphql -F owner='{owner}' -F name='{repo}' -f`;
const ISSUES = `cd "/work/$ND_RELAY_CONTAINER_NAME" && exec ${READ_ISSUES} query="$1"`;
/** サブリポジトリ（$1）の Issue を、そのリポジトリの中の `gh` で読む。主リポジトリの同じ番号と取り違えない */
const SUB_ISSUES = `cd "$1" && exec ${READ_ISSUES} query="$2"`;
/**
 * リポジトリの clone の `.ndf/project.json` を、1 つずつ 1 行にして出す。無ければ空の行。改行は JSON の文字列の中に現れないので、消しても値は変わらない。
 * パスの読み方は ORIGINS と同じ。コンテナの中で打てれば 0 で終わる
 */
const PROJECTS = 'cd "/work/$ND_RELAY_CONTAINER_NAME" || exit 1; for p; do cat "$p/.ndf/project.json" 2> /dev/null | tr -d "\r\n"; echo; done';
/** 1 回の読み取りで Redmine から読むチケットの数の上限（リポジトリごと）。1 件ごとに `ndf` を打つので、残りは次の回に読む */
const TICKETS_MAX = 10;
/** チケット 1 つだけの失敗（`ndf tickets show` の `metrics.error`）。ほかの失敗は残りのチケットも読めないとみなし、その回はそこでやめる */
const TICKET_FAILURES = new Set(["not_found", "forbidden"]);
/** NDF が、GitHub のラベルの代わりにチケットへ書くマーカーの章の見出し（ai-plugins の `run/issues_redmine.py` の `MARKS`）。1 行に 1 つ `- <名前>` で並ぶ */
const TICKET_MARKS = "ndf のマーカー";

/** 覚える題の数の上限（リポジトリごと）。超えたら古いものから忘れる */
const TITLES_MAX = 256;

/**
 * 計画が待たせている Issue のラベル（#1864）。`ndf: waiting` は着手の条件待ち（ai-plugins の `run/start_conditions.py` の `LABEL`）、
 * `ndf: watch` は検証困難から切り出して見張る Issue（`queue/verify_results.py` の `WATCH_LABEL`）。NDF のラベルの名前が変わったらここを直す
 */
const PLAN_WAIT_LABELS = ["ndf: waiting", "ndf: watch"];
/** 止まった実行の Issue の状態と、見つからなかった Issue を読み直すまでの長さ（ミリ秒） */
const STATES_EVERY_MS = 5 * 60_000;
/**
 * 主リポジトリの clone の場所の 1 行と、セッションの停止で止めている途中の実行と、止めた実行の記録（session.sh が書く）の末尾。途中の記録は、止めた記録を書いた後に消えるので、先に読む。
 * 記録が無くても 0 で終わるので、0 でなければコンテナの中で打てていない
 */
const INTERRUPTED = "printf '{\"main\":\"/work/%s\"}\\n' \"$ND_RELAY_CONTAINER_NAME\"; cat /work/.nd/runs-stopping 2> /dev/null; tail -n 100 /work/.nd/runs-interrupted 2> /dev/null || true";

/**
 * リポジトリの clone の origin を 1 行ずつ出す。読めなければ空の行。パスはセッションのリポジトリの作業場所から読む（NDF の repo は絶対パスだが、
 * キューの無い実行は `.` を読む）
 */
const ORIGINS = 'cd "/work/$ND_RELAY_CONTAINER_NAME" || exit 1; for p; do git -C "$p" remote get-url origin 2> /dev/null || echo; done';
/** GitHub の origin の URL から owner/name を取る。https（資格情報の付いたものも）・ssh の形を受け、資格情報は捨てる */
const GITHUB_ORIGIN = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;
/** origin の URL を GitHub の owner/name にする。GitHub でなければ null */
export const githubOfOrigin = (url: string): string | null => GITHUB_ORIGIN.exec(url.trim())?.[1] ?? null;

/**
 * 1 つのリポジトリの Issue の題（計画か管理先から読めたもの）と、管理先から読めた状態。settled は、Issue が閉じたか PR がマージされたかで、
 * まだ 1 度も読めていなければ null。held は、計画が待たせている Issue（PLAN_WAIT_LABELS のラベルがある）か。missing は、最後に読んだときにその Issue だけを
 * 読めなかった理由の種類で、読めていれば null。source は titles と states の管理先。
 * halted は、Redmine を読むのを途中でやめた理由の種類で、まだ尋ねていないチケットの題が無い理由にも使う。やめていなければ null
 */
type IssueState = RepoFacts["states"] extends Map<number, infer S> ? S : never;
/**
 * セッションごとに覚えておく、Issue の値と、前の回に読めなかった理由。titles と states は主リポジトリの分で、subs はサブリポジトリの作業場所ごとの分。
 * origins は、clone のパスごとの GitHub の owner/name（GitHub でなければ null）。origin は変わらないので、1 度読めたら読み直さない。
 * unlisted は、続きを始められず、NDF の一覧に無い実行（リポジトリと Issue の番号）で、次の回に題と状態を読む。
 * talkPaths は、実行の会話の ID ごとの、コンテナの会話ログの置き場（projects/）の下のパス。人が開いた会話の会話ログを読むのに使い、送らない。
 * secretsAt は、シークレットを渡し直した時刻（ミリ秒）。それより前に読めなかったものは、間を空けずに読み直す。
 * plan は、最後に読めた計画の番号と順（#2615。上限で切る前の全部）で、送らない。まだ読めていなければ null。
 * acceptance は、最後に読めた計画の受け入れテストの行と、読んだ時刻。送る形にするのは acceptance-tests.ts。まだ読めていないか、行を持たない前の NDF なら null。
 * flows は、開発の流れの指標の、リポジトリごとの最後の値と次に読む時刻（delivery-flow.md）。
 * talksOutside は、収集コンテナが実パスを置き場の外かリンクと見た会話の ID で、要約に outside の印を付ける（#1458）
 */
export type IssueFacts = z.infer<typeof queueFacts>;

/** 1 つのセッションの、残しておく題。path はサブリポジトリの作業場所で、主リポジトリは null。source は題の管理先で、無いもの（前の版が書いた題を含む）は GitHub */
const savedTitles = z.array(z.object({ path: z.string().nullable(), source: z.literal("redmine").optional(), titles: z.array(z.tuple([z.int().min(1), z.string().max(QUEUE_TITLE_MAX)])) }));
export type SavedTitles = z.infer<typeof savedTitles>;
/** 残しておく題のファイルの形（セッションの ID ごと） */
export const savedTitlesFile = z.record(z.string(), savedTitles);
/** nd ランタイムを起動し直しても出せるよう残す題。題は伏せてある */
export const titlesToSave = (facts: IssueFacts): SavedTitles =>
  [[null, facts] as const, ...facts.subs].flatMap(([path, { source, titles }]) => (titles.size === 0 ? [] : [{ path, ...(source === "github" ? {} : { source }), titles: [...titles] }]));
/** 覚えている値の初め。残しておいた題があれば、それから始める */
export function newIssueFacts(saved: SavedTitles = []): IssueFacts {
  const factsFrom = (path: string | null): RepoFacts => {
    const found = saved.find((one) => one.path === path);
    return { source: found?.source ?? "github", halted: null, titles: new Map(found?.titles), states: new Map() };
  };
  const subs = new Map(saved.flatMap(({ path }) => (path === null ? [] : [[path, factsFrom(path)] as const])));
  return { ...factsFrom(null), subs, origins: new Map(), unread: [], secretsAt: 0, unlisted: [], talkPaths: new Map(), talksOutside: new Set(), plan: null, acceptance: null, flows: new Map() };
}
/** 覚える会話ログのパスの数の上限。超えたら古いものから忘れる */
const TALK_PATHS_MAX = 256;

/** 実行を読むリポジトリ。path が null なら主リポジトリ（セッションのリポジトリ）で、name は送るディレクトリの名前（主リポジトリで分からなければ `-`） */
/** unplanned は、計画に無く、停止の記録があるので読むサブリポジトリ */
type Repo = { readonly path: string | null; readonly name: string; readonly unplanned?: boolean };
const MAIN: Repo = { path: null, name: "-" };
/** リポジトリの中で sh のスクリプトを打つ引数。主リポジトリは main、サブリポジトリは sub に、作業場所を先頭の引数で渡す */
const shIn = (repo: Repo, main: string, sub: string, ...args: readonly string[]): string[] => (repo.path === null ? ["sh", "-c", main, "sh", ...args] : ["sh", "-c", sub, "sh", repo.path, ...args]);

const looseText = z.string().nullish().catch(null);
const looseInt = z.int().nullish().catch(null);
const looseTime = z.iso.datetime({ offset: true }).nullish().catch(null);

const statusOutput = z.looseObject({
  metrics: z.looseObject({
    status_version: z.unknown(),
    state: looseText,
    concurrency: looseInt,
    running: looseInt,
    repos: z.array(z.unknown()).nullish().catch(null),
    // 項目が無い（12.4.25 より前の NDF）と、形の違うものを分ける
    talks: z.array(z.unknown()).optional().catch(undefined),
    // 受け入れテストの行（devbasex/ai-plugins#7246）。項目が無ければ、行を持たない前の NDF
    acceptance_tests: z.array(z.unknown()).optional().catch(undefined),
  }),
  items: z.array(z.unknown()),
});

const waitSchema = z.looseObject({
  kind: z.string(),
  issues: z.array(z.looseObject({ repo: z.string(), number: z.int() })).nullish().catch(null),
});
// スロットの状態と、マージの工程の中の今（#1734）。返さない前の NDF では無い
const slotSchema = { slot: looseText, merge_phase: looseText };
/** スロットの状態とマージの工程の中の今を、語として写す。無いものは項目を付けない */
function slotOf(raw: { slot?: string | null; merge_phase?: string | null }): Pick<QueueItem, "slot" | "merge_phase"> {
  return { ...(raw.slot == null || raw.slot === "" ? {} : { slot: word(raw.slot) }), ...(raw.merge_phase == null || raw.merge_phase === "" ? {} : { merge_phase: word(raw.merge_phase) }) };
}
const queueItemSchema = z.looseObject({
  kind: z.string(),
  name: z.string(),
  repo: z.string(),
  result: z.string(),
  reason: looseText,
  title: looseText,
  position: looseInt,
  // 計画の全体で何番目に始まる見込みか（devbasex/ai-plugins#7228）。返さない前の NDF では無い
  start_position: looseInt,
  // 確認の Issue が確かめる元の Issue の番号の一覧（#1580）。返さない前の NDF では無い
  verifies: z.array(z.unknown()).nullish().catch(null),
  // 項目が無い（前の NDF）と、形の違うものを分ける
  waits: z.array(z.unknown()).optional().catch(undefined),
  // locked の項目の、ロックを持つマシンと今の工程。マシンの名前はフロントに出さないので読まない（#1658）
  holder: z.looseObject({ step: looseText }).optional().catch(undefined),
  // 運用の Issue の次の手順（#2513）。返さない前の NDF と、形の違うものでは無い
  operation: z
    .looseObject({ step: z.looseObject({ number: z.int().min(1), who: z.string(), text: z.string(), why: looseText }).nullable(), together: z.array(z.unknown()).nullish().catch(null) })
    .optional()
    .catch(undefined),
  // 始めたリリースの進み（devbasex/ai-plugins#7043）。返さない前の NDF と、出すかを問うだけの行では step の項目が無い
  step: looseText,
  version: looseText,
  pr: looseInt,
  started_at: looseTime,
  ...slotSchema,
});

const stepSchema = z.looseObject({
  id: z.string(),
  label: z.string().nullish().catch(null),
  state: z.string(),
  seconds: looseInt,
  retries: z.int().nullish().catch(null),
  output: z.looseObject({ text: z.string(), truncated: z.boolean().nullish().catch(null) }).nullish().catch(null),
});
const tokenCount = z.int().min(0);
const runTokensSchema = z.looseObject({ input_tokens: tokenCount, output_tokens: tokenCount, cache_creation_input_tokens: tokenCount, cache_read_input_tokens: tokenCount });
const runItemSchema = z.looseObject({
  name: z.string().regex(/^#\d+$/),
  result: z.string(),
  step: looseText,
  reason: looseText,
  position: looseInt,
  pr: looseInt,
  usd: z.number().nullish().catch(null),
  tokens: runTokensSchema.optional().catch(undefined),
  usd_metered: z.number().nullish().catch(null),
  started_at: z.iso.datetime({ offset: true }).nullish().catch(null),
  updated_at: z.iso.datetime({ offset: true }),
  step_progress: z.array(z.unknown()).optional().catch(undefined),
  ...slotSchema,
});

/** NDF の `talks` の 1 件（talks.schema.json）。会話ログのパス（transcript）は、有るかだけを読む */
const talkSchema = z.looseObject({
  key: z.string(),
  form: z.string(),
  session: looseText,
  transcript: looseText,
  started_at: z.iso.datetime({ offset: true }),
  ended_at: looseTime,
  keep_until: looseTime,
  calls: z.array(z.looseObject({ step: looseText, fallback: looseText })).catch([]),
});

/** 人の読む文。秘密の形に当たる行を伏せてから切る（切ってから伏せると、切れ目で形が崩れた秘密を見逃す） */
export function safeText(text: string, max: number): string {
  return cut(
    text
      .split("\n")
      .map((line) => redact(line) as string)
      .join("\n"),
    max,
  );
}

/** 出力の末尾。伏せてから、前の方を切る */
function safeTail(text: string, max: number): { text: string; cut: boolean } {
  const safe = safeText(text, Number.MAX_SAFE_INTEGER);
  if (safe.length <= max) return { text: safe, cut: false };
  return { text: safe.slice(safe.length - max).replace(/^[\uDC00-\uDFFF]/, ""), cut: true };
}

/** NDF が送った数。下限より小さいか無ければ null */
const atLeast = (value: number | null | undefined, min: number): number | null => (value != null && value >= min ? value : null);
const word = (text: string): string => cut(text, 32) || "-";
const repoName = (path: string): string => cut(posix.basename(path) || "-", 128);
/** 最後の行の JSON */
const lastJson = (stdout: string): unknown => JSON.parse(stdout.trim().split("\n").at(-1) ?? "");

/** NDF が送った番号の並び。1 以上の整数だけを、重ねず小さい順に、上限まで */
const numbersOf = (raw: readonly unknown[] | null | undefined, max: number): number[] =>
  [...new Set((raw ?? []).filter((n): n is number => Number.isInteger(n) && (n as number) >= 1))].sort((a, b) => a - b).slice(0, max);

/** 確認の Issue が確かめる元の Issue の番号。1 つも無ければ項目を付けない */
function verifiesOf(raw: readonly unknown[] | null | undefined): { verifies?: number[] } {
  const numbers = numbersOf(raw, QUEUE_VERIFIES_MAX);
  return numbers.length === 0 ? {} : { verifies: numbers };
}

/** 運用の Issue の次の手順。文は Issue の本文から来るので、伏せてから切る。NDF が返さなければ項目を付けない */
function operationOf(raw: z.infer<typeof queueItemSchema>["operation"]): Pick<QueueItem, "operation"> {
  if (raw === undefined) return {};
  const { step, together } = raw;
  return {
    operation: {
      step: step === null ? null : { number: step.number, who: word(step.who), text: safeText(step.text, QUEUE_REASON_MAX), why: step.why == null ? null : safeText(step.why, QUEUE_REASON_MAX) },
      together: numbersOf(together, QUEUE_TOGETHER_MAX),
    },
  };
}

/** 始めたリリースの進み（#1968）。リリースでない項目と、進みを返さない行では項目を付けない */
function releaseProgressOf({ kind, step, version, pr, started_at }: z.infer<typeof queueItemSchema>): Pick<QueueItem, "release_progress"> {
  if (kind !== "release" || step === undefined) return {};
  const textOf = (text: string | null | undefined): string | null => (text == null || text === "" ? null : cut(text, 64));
  return { release_progress: { step: textOf(step), version: textOf(version), pr: atLeast(pr, 1), started_at: started_at == null ? null : new Date(started_at).toISOString() } };
}

/** キューの 1 件。形が違えば null */
function queueItemOf(raw: unknown): QueueItem | null {
  const parsed = queueItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { kind, name, repo, result, reason, title, position, start_position, waits, verifies, holder, operation } = parsed.data;
  const item = queueItem.safeParse({
    kind: word(kind),
    repo: repoName(repo),
    name: cut(name, 64),
    result: word(result),
    // NDF の質問の文の語を、フロントの語にそろえる
    reason: reason == null ? null : safeText(inScreenWords(reason), QUEUE_REASON_MAX),
    title: title == null ? null : safeText(title, QUEUE_TITLE_MAX),
    position: atLeast(position, 1),
    ...(start_position != null && start_position >= 1 ? { start_position } : {}),
    ...verifiesOf(verifies),
    ...(holder === undefined ? {} : { holder: { step: holder.step == null || holder.step === "" ? null : cut(holder.step, 64) } }),
    ...operationOf(operation),
    ...releaseProgressOf(parsed.data),
    ...slotOf(parsed.data),
    waits:
      waits === undefined
        ? null
        : waits.flatMap((w) => {
            const one = waitSchema.safeParse(w).data;
            return one === undefined ? [] : [{ kind: word(one.kind), issues: (one.issues ?? []).filter((i) => i.number >= 1 && i.repo.length > 0 && i.repo.length <= 141).slice(0, 10) }];
          }).slice(0, 8),
  });
  return item.success ? item.data : null;
}

function stepOf(raw: unknown): QueueStep | null {
  const parsed = stepSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { id, label, state, seconds, retries, output } = parsed.data;
  const tail = output == null ? null : safeTail(output.text, QUEUE_OUTPUT_MAX);
  const step = queueStep.safeParse({
    id: cut(id, 64),
    label: cut(label ?? id, 128),
    state: word(state),
    seconds: atLeast(seconds, 0),
    retries: atLeast(retries, 0) ?? 0,
    output: tail === null || output == null ? null : { text: tail.text, truncated: output.truncated === true || tail.cut },
  });
  return step.success ? step.data : null;
}

/**
 * NDF が返した会話ログのパス（コンテナの中の絶対パス）を、コンテナの会話ログの置き場の下のパス（「<フォルダ>/<会話の ID>.jsonl」）にする。
 * セッションのコンテナでは、~/.claude/projects も NDF のアカウントごとの projects/ も、共有ディレクトリの projects/ を指す。形が違えば null（置き場の外とみなし、読まない）
 */
export function talkPathOf(transcript: string): string | null {
  if (!transcript.startsWith("/") || transcript.split("/").includes("..")) return null;
  const found = /\/projects\/([^/\\]+)\/([A-Za-z0-9_-]{1,128}\.jsonl)$/.exec(transcript);
  return found === null ? null : `${found[1]}/${found[2]}`;
}

/** 値を新しいものとして覚える。上限を超えたら古いものから忘れる */
function remember<K, V>(known: Map<K, V>, key: K, value: V, max: number): void {
  known.delete(key);
  known.set(key, value);
  for (const old of known.keys()) {
    if (known.size <= max) break;
    known.delete(old);
  }
}

/**
 * 会話の要約の 1 件。工程は呼んだ順に重ねずに並べ、替えた理由は最後のものを取る。key が keep に当たらないか、形が違えば null。
 * 会話ログのパスは送らず、置き場の中なら paths に覚え、外なら outside の印を付ける
 */
function queueTalkOf(raw: unknown, keep: (key: string) => boolean, { talkPaths: paths, talksOutside }: TalkFacts): QueueTalk | null {
  const parsed = talkSchema.safeParse(raw);
  if (!parsed.success || !keep(parsed.data.key)) return null;
  const { form, session, transcript, started_at, ended_at, keep_until, calls } = parsed.data;
  const path = transcript == null || transcript === "" ? null : talkPathOf(transcript);
  const iso = (at: string | null | undefined): string | null => (at == null ? null : new Date(at).toISOString());
  const fallback = calls.findLast((call) => call.fallback != null && call.fallback !== "")?.fallback;
  const talk = queueTalk.safeParse({
    form: word(form),
    session: session == null || session === "" ? null : cut(session, 128),
    steps: [...new Set(calls.flatMap(({ step }) => (step == null || step === "" ? [] : [cut(step, 64)])))].slice(0, QUEUE_STEPS_MAX),
    started_at: iso(started_at),
    ended_at: iso(ended_at),
    keep_until: iso(keep_until),
    transcript: transcript != null && transcript !== "",
    fallback: fallback == null ? null : word(fallback),
    ...(transcript != null && transcript !== "" && (path === null || (session != null && talksOutside.has(session))) ? { outside: true as const } : {}),
  });
  if (!talk.success) return null;
  if (path !== null && talk.data.session !== null && talkId.safeParse(talk.data.session).success) remember(paths, talk.data.session, path, TALK_PATHS_MAX);
  return talk.data;
}

/** 会話の要約の並び。NDF が `talks` を返さなければ null */
/** 会話ログのパスを覚える所と、置き場の外と分かった会話 */
type TalkFacts = Pick<IssueFacts, "talkPaths" | "talksOutside">;

const talksOf = (raw: readonly unknown[] | undefined, keep: (key: string) => boolean, facts: TalkFacts): QueueTalk[] | null =>
  raw === undefined ? null : raw.flatMap((one) => queueTalkOf(one, keep, facts) ?? []).slice(0, QUEUE_TALKS_MAX);

/** 計画の判断の会話のキー（`supervisor:<リポジトリ>:judge`） */
const isJudgeTalk = (key: string): boolean => key.startsWith("supervisor:") && key.endsWith(":judge");

/** 実行のトークン量。量を返さない版と、まだ使っていない実行では undefined */
function runTokensOf(raw: z.infer<typeof runTokensSchema> | undefined): QueueRun["tokens"] {
  if (raw === undefined) return undefined;
  const used = raw.input_tokens + raw.output_tokens + raw.cache_creation_input_tokens;
  return used + raw.cache_read_input_tokens === 0 ? undefined : { used, cache_read: raw.cache_read_input_tokens };
}

/** 実行の 1 件。`steps` は工程ごとの経過を持つ版で 1 件を指して読んだときだけで、ほかは null。形が違えば null */
function queueRunOf(repo: string, raw: unknown): QueueRun | null {
  const parsed = runItemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { name, result, step, reason, position, pr, usd, usd_metered, started_at, updated_at, step_progress } = parsed.data;
  const tokens = runTokensOf(parsed.data.tokens);
  const steps = step_progress === undefined ? null : step_progress.flatMap((s) => stepOf(s) ?? []).slice(0, QUEUE_STEPS_MAX);
  const run = queueRun.safeParse({
    repo,
    issue: Number(name.slice(1)),
    result: word(result),
    step: step == null || step === "" ? null : cut(step, 64),
    reason: reason == null ? null : safeText(reason, QUEUE_REASON_MAX),
    ...(position != null && position >= 1 ? { position } : {}),
    pr: atLeast(pr, 1),
    usd: atLeast(usd, 0) ?? 0,
    ...(tokens === undefined ? {} : { tokens }),
    ...(usd_metered != null && usd_metered > 0 ? { usd_metered } : {}),
    started_at: started_at == null ? null : new Date(started_at).toISOString(),
    updated_at: new Date(updated_at).toISOString(),
    steps,
    ...slotOf(parsed.data),
  });
  return run.success ? run.data : null;
}

/** 読めなかった理由の種類。出力の文は載せない */
const causeSchema = z.looseObject({ cause: z.looseObject({ kind: z.string().regex(/^[a-z_]{1,32}$/) }) });
type Read = { ok: true; json: unknown } | { ok: false; refused: boolean; reason: string };
/** キューか実行の読み取りの結果。読めなければ、理由の種類 */
type Found<T> = { value: T } | { unread: string };

type Run = (args: readonly string[]) => Promise<CommandResult | null>;
/** コンテナの中でコマンドを打つ手段。run の出力は、渡したシークレットの値を伏せてある。rawRun は伏せないので、人の読む文を出さないものにだけ使う。status は、主リポジトリの `ndf` に渡す引数だけを受け、伏せた出力を返す */
type Exec = { readonly run: Run; readonly rawRun: Run; readonly status: Run; readonly talks: TalkFacts };

async function readJson(exec: Pick<Exec, "run">, args: readonly string[]): Promise<Read> {
  const result = await exec.run(args);
  // 時間切れか、docker を起動できない
  if (result === null) return { ok: false, refused: false, reason: "no_reply" };
  let json: unknown;
  try {
    json = lastJson(result.stdout);
  } catch {
    // 知らないサブコマンドは、JSON でなく使い方を出して止まる版がある
    return { ok: false, refused: result.code === 2, reason: result.code === 0 ? "not_json" : `exit_${result.code}` };
  }
  if (result.code !== 0) {
    const kind = causeSchema.safeParse(json).data?.cause.kind;
    return { ok: false, refused: kind === "invalid" || result.code === 2, reason: kind ?? `exit_${result.code}` };
  }
  return { ok: true, json };
}

/** セッションのリポジトリの中で `ndf` を打つ */
const ndfIn = (repo: Repo, ...args: readonly string[]): string[] => shIn(repo, IN_REPO, repo.unplanned === true ? IN_STOPPED_REPO : IN_SUB_REPO, ...args);
/** 主リポジトリの中で `ndf` を打つ、コマンドの名前と引数 */
export const inMainRepo = (...args: readonly string[]): [command: string, ...args: string[]] => ["sh", "-c", IN_REPO, "sh", ...args];
/** 主リポジトリの、番号を指さない `--status` を読む */
const readMainStatus = (exec: Exec, name: string): Promise<Read> => readJson({ run: exec.status }, [name, "--status"]);
const readNdfIn = (exec: Exec, repo: Repo, ...args: readonly string[]): Promise<Read> => readJson(exec, ndfIn(repo, ...args));

/** 計画の無いキュー */
const NO_PLAN = { status_version: "none", state: null, concurrency: null, running: null, items: [] } satisfies Partial<SessionQueue>;

type Plan = Omit<SessionQueue, "runs" | "unread">;
/** `metrics.repos` の 1 件の作業場所。文字列か、`repo` を持つ形 */
const repoPathOf = (raw: unknown): string | null => (typeof raw === "string" ? raw : (z.looseObject({ repo: z.string() }).safeParse(raw).data?.repo ?? null));

/**
 * キューの部分と、サブリポジトリかもしれない作業場所（`metrics.repos`。どれが主リポジトリかは中で見分ける）。
 * 1 つしか流していなければ、それは主リポジトリなので空にする。clones は、キューの送る名前（ディレクトリの名前）ごとの clone のパスで、origin を読むのに使い、送らない。
 * patrols は、サブリポジトリの clone のパスごとの、次の巡回の時期。
 * `ndf supervisor` を前の名前でも知らない版なら、計画の無いキュー
 */
async function readPlan(exec: Exec, facts: Pick<IssueFacts, "plan" | "acceptance">, nowMs: number): Promise<Found<{ plan: Plan; paths: string[]; clones: ReadonlyMap<string, string>; patrols: ReadonlyMap<string, SubPatrolTimes> }>> {
  const { command, read } = await readSupervisor(exec);
  if (!read.ok) return read.refused ? { value: { plan: NO_PLAN, paths: [], clones: new Map(), patrols: new Map() } } : { unread: read.reason };
  const output = statusOutput.safeParse(read.json);
  if (!output.success) return { unread: "shape" };
  facts.plan = planFactsOf(read.json, nowMs);
  const { metrics, items } = output.data;
  facts.acceptance = metrics.acceptance_tests === undefined ? null : { at: nowMs, rows: metrics.acceptance_tests };
  const all = items.flatMap((raw) => queueItemOf(raw) ?? []);
  const planned = pickItems(all, QUEUE_ITEMS_MAX);
  const omitted = omittedItems(all, planned).slice(0, QUEUE_OMITTED_MAX);
  // 送る名前（ディレクトリの名前）ごとの clone のパス。origin を読むのに使い、送らない
  const clones = new Map(items.flatMap((raw) => queueItemSchema.safeParse(raw).data?.repo ?? []).map((path) => [repoName(path), path] as const));
  // 同じ名前の作業場所は 1 つにまとめる。送る値はディレクトリの名前で分けるため
  const named = new Map(
    (metrics.repos ?? []).flatMap((raw) => {
      const path = repoPathOf(raw);
      return path === null || path === "" ? [] : [[repoName(path), path] as const];
    }),
  );
  return { value: { paths: named.size < 2 ? [] : [...named.values()].slice(0, REPOS_MAX), clones, patrols: patrolsOf(metrics.repos ?? []), plan: { ...planOf(command, metrics, planned, await takesOrder(exec, command, planned), exec.talks), ...(omitted.length === 0 ? {} : { omitted }) } } };
}

/**
 * 順番待ちの並び順を受ける版か。`--status` は受けることを知らせないので `ndf --version` で見分ける（#1580）。
 * 受けるのは今の名前（supervisor）を受ける版だけなので、前の名前で読んだときと、動かす順番待ちの項目が無いときは打たない
 */
async function takesOrder(exec: Exec, command: NdfSupervisorName, planned: Plan["items"]): Promise<boolean> {
  if (command !== "supervisor" || !planned.some((item) => item.result === "queued")) return false;
  const result = await exec.rawRun(["ndf", "--version"]);
  return result?.code === 0 && ndfTakesOrder(result.stdout);
}

/** `ndf supervisor --status` を読む。今の名前を知らない版なら、前の名前で読み直す。読んだ名前を添える */
async function readSupervisor(exec: Exec): Promise<{ command: NdfSupervisorName; read: Read }> {
  const [name, before] = NDF_SUPERVISOR_NAMES;
  const read = await readMainStatus(exec, name);
  if (read.ok || !read.refused) return { command: name, read };
  return { command: before, read: await readMainStatus(exec, before) };
}

const outsideWhy = z.looseObject({ outside_why: z.looseObject({ no_assignee: z.array(z.unknown()).catch([]), other_assignee: z.array(z.unknown()).catch([]) }) });
/** 担当者のために計画から外れた Issue の数。理由を分けて返さない前の NDF と、外れたものが無いときは付けない（#2235） */
function outsideOf(repos: readonly unknown[]): Pick<SessionQueue, "outside_assignee"> {
  const whys = repos.flatMap((raw) => outsideWhy.safeParse(raw).data?.outside_why ?? []);
  const none = whys.reduce((sum, why) => sum + why.no_assignee.length, 0);
  const others = whys.reduce((sum, why) => sum + why.other_assignee.length, 0);
  return none + others === 0 ? {} : { outside_assignee: { none, others } };
}

const outsideCount = z.looseObject({ outside: z.int().min(0) });
/** 範囲の外なので計画から外れた Issue の数。返さない前の NDF と、外れたものが無いときは付けない（#1968） */
function outsideTotal(repos: readonly unknown[]): Pick<SessionQueue, "outside"> {
  const outside = repos.reduce<number>((sum, raw) => sum + (outsideCount.safeParse(raw).data?.outside ?? 0), 0);
  return outside === 0 ? {} : { outside };
}

const patrolTrigger = z.looseObject({ trigger: z.string().min(1).max(64), every: z.number(), at: looseTime, left: z.int().min(0).nullish().catch(null) });
const patrolRepo = z.looseObject({ repo: z.string(), sub_patrols: z.looseObject({ error: z.null(), patrols: z.array(z.looseObject({ kind: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), triggers: z.array(z.unknown()) })) }) });
/** サブリポジトリごとの次の巡回の時期。巡回の設定で決めないリポジトリ（null）・NDF が読めなかったもの（error）・返さない前の NDF では載せない */
function patrolsOf(repos: readonly unknown[]): Map<string, SubPatrolTimes> {
  return new Map(
    repos.flatMap((raw) => {
      const found = patrolRepo.safeParse(raw).data;
      if (found === undefined) return [];
      const times = found.sub_patrols.patrols.slice(0, SUB_PATROL_KINDS_MAX).map(({ kind, triggers }) => ({
        kind,
        triggers: triggers.flatMap((one) => patrolTrigger.safeParse(one).data ?? []).slice(0, SUB_PATROL_TRIGGERS_MAX).map(({ trigger, every, at, left }) => ({ trigger, every, at: at == null ? null : new Date(at).toISOString(), left: left ?? null })),
      }));
      return [[found.repo, times] as const];
    }),
  );
}

/** 読んだキューの値から、送るキューの部分を作る。項目も作業場所も無ければ状態は null */
function planOf(command: NdfSupervisorName, metrics: z.infer<typeof statusOutput>["metrics"], planned: Plan["items"], order: boolean, talks: TalkFacts): Plan {
  const empty = planned.length === 0 && (metrics.repos ?? []).length === 0;
  return {
    command,
    status_version: cut(JSON.stringify(metrics.status_version ?? null), 64),
    state: empty || metrics.state == null ? null : word(metrics.state),
    concurrency: atLeast(metrics.concurrency, 1),
    running: atLeast(metrics.running, 0),
    items: planned,
    ...withTalks(talksOf(metrics.talks, isJudgeTalk, talks)),
    ...(order ? { order: true as const } : {}),
    ...outsideOf(metrics.repos ?? []),
    ...outsideTotal(metrics.repos ?? []),
  };
}

/** 計画の判断の会話の要約。NDF が返さなければ付けない */
const withTalks = (talks: QueueTalk[] | null): { talks?: QueueTalk[] } => (talks === null ? {} : { talks });

/** まだ読んでいない clone の origin を 1 回で読み、`origins` に覚える。読めなければ（コンテナの中で打てない）次の回に読み直す */
async function readOrigins(exec: Exec, paths: readonly string[], origins: IssueFacts["origins"]): Promise<void> {
  const unread = paths.filter((path) => !origins.has(path));
  if (unread.length === 0) return;
  const result = await exec.rawRun(["sh", "-c", ORIGINS, "sh", ...unread]);
  if (result?.code !== 0) return;
  const lines = result.stdout.split("\n");
  unread.forEach((path, index) => origins.set(path, githubOfOrigin(lines[index] ?? "")));
}

const redmineProject = z.looseObject({ issues: z.looseObject({ primary: z.literal("redmine"), redmine: z.looseObject({ url: z.string() }).nullish().catch(null) }) });
/**
 * `.ndf/project.json` の中身から、チケットの管理先。Redmine でなければ（設定が無い・読めない・ほかの値）null で、NDF と同じく GitHub とみなす。
 * URL はリポジトリに置かれ、公開してよいときだけ書く値なので伏せない（伏せると、同じ値をシークレットに渡したセッションでリンクが消える）
 */
export function trackerOfProject(text: string): IssueTracker | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const project = redmineProject.safeParse(json).data;
  if (project === undefined) return null;
  return { kind: "redmine", url: redmineUrl.safeParse(project.issues.redmine?.url.replace(/\/+$/, "")).data ?? null };
}

/** 管理先が Redmine の clone のパスと、その管理先。設定は変わるので毎回読む。コンテナの中で打てなければ、GitHub と取り違えないよう理由を返す */
async function readTrackers(exec: Exec, paths: readonly string[]): Promise<Found<ReadonlyMap<string, IssueTracker>>> {
  const result = await exec.rawRun(["sh", "-c", PROJECTS, "sh", ...paths]);
  if (result?.code !== 0) return { unread: result === null ? "no_reply" : `exit_${result.code}` };
  const lines = result.stdout.split("\n");
  return {
    value: new Map(
      paths.flatMap((path, index) => {
        const tracker = trackerOfProject(lines[index] ?? "");
        return tracker === null ? [] : [[path, tracker] as const];
      }),
    ),
  };
}

/** 終わっていないものを先に、新しい順に並べ、上限で切る */
const newestFirst = <T extends { readonly run: QueueRun }>(runs: readonly T[]): T[] =>
  [...runs].sort((a, b) => Number(isFinished(a.run.result)) - Number(isFinished(b.run.result)) || b.run.updated_at.localeCompare(a.run.updated_at)).slice(0, QUEUE_RUNS_MAX);

/** 読んだ実行と、読んだリポジトリ */
type RepoRun = { readonly repo: Repo; readonly run: QueueRun };

/**
 * 1 つのリポジトリの実行。キューにある Issue と、動いている・止まったもの・最近終わったものを、動いているものから新しい順に。
 * main は、サブリポジトリとして読んだ作業場所が主リポジトリだったか（そのときは実行を読んでいない）。listed は、送らないものも含めて NDF の一覧にある Issue の番号
 */
async function readRuns(exec: Exec, repo: Repo, issues: ReadonlySet<number>, nowMs: number): Promise<Found<{ runs: RepoRun[]; main: boolean; listed: ReadonlySet<number> }>> {
  const read = await (repo.path === null ? readMainStatus(exec, "run") : readNdfIn(exec, repo, "run", "--status"));
  if (!read.ok) return read.refused ? { value: { runs: [], main: false, listed: new Set() } } : { unread: read.reason };
  const output = z.looseObject({ items: z.array(z.unknown()), main: z.literal(true).optional().catch(undefined) }).safeParse(read.json).data;
  if (output === undefined) return { unread: "shape" };
  const all = output.items.flatMap((raw) => queueRunOf(repo.name, raw) ?? []);
  const kept = all.filter((run) => issues.has(run.issue) || !isFinished(run.result) || nowMs - Date.parse(run.updated_at) <= DONE_KEEP_MS);
  return { value: { runs: newestFirst(kept.map((run) => ({ repo, run }))), main: output.main === true, listed: new Set(all.map(({ issue }) => issue)) } };
}

/** `ndf run` が流している実行の状態。CI かほかの Issue のマージの順番を待つ実行も `running` である */
const FLOWING_RESULTS = new Set(["running", "queued"]);
/** 1 行が流している Issue の番号。リリースの実行の行は、`name` が番号でなく上げる版の段（`minor` など）なので、Issue の行として読まない */
const flowingOfRow = z.union([
  z.looseObject({ kind: z.literal("release") }).transform((): number[] => []),
  runItemSchema.pick({ name: true, result: true }).transform(({ name, result }) => (FLOWING_RESULTS.has(result) ? [Number(name.slice(1))] : [])),
]);
const runStateOutput = z.looseObject({ items: z.array(flowingOfRow) });

/**
 * クローンで `ndf run` が流している Issue の番号。`sh` は、セッションのコンテナの中で sh を打つ。
 * 流していないことを確かめるのに使うので、リリースの実行のほかに 1 件でも形が違えば、読めなかったものとして null を返す
 */
export async function readFlowingIssues(sh: CommandRunner, clone: string): Promise<ReadonlySet<number> | null> {
  const run = async (args: readonly string[]): Promise<CommandResult | null> => await sh(args, { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
  const read = await readJson({ run }, ["-c", RUNS_IN_CLONE, "sh", clone]);
  const output = read.ok ? runStateOutput.safeParse(read.json).data : undefined;
  return output === undefined ? null : new Set(output.items.flat());
}

/** 1 件を指して読んだ値。steps は工程ごとの経過で、NDF が項目を返さなければ unsupported。talks は会話の要約で、NDF が返さなければ null */
type Detail = { readonly steps: QueueStep[] | "unsupported"; readonly talks: QueueTalk[] | null };

/** 1 件の工程ごとの経過と会話の要約。読めなければ null */
async function readDetail(exec: Exec, repo: Repo, issue: number): Promise<Detail | null> {
  const read = await readNdfIn(exec, repo, "run", "--status", String(issue));
  if (!read.ok) return null;
  const item = z.looseObject({ items: z.array(z.unknown()) }).safeParse(read.json).data?.items.find((raw) => queueRunOf(repo.name, raw)?.issue === issue);
  const run = item === undefined ? null : queueRunOf(repo.name, item);
  if (run === null) return null;
  const raw = z.looseObject({ talks: z.array(z.unknown()).optional().catch(undefined) }).parse(item).talks;
  return { steps: run.steps ?? "unsupported", talks: talksOf(raw, (key) => key.startsWith("run:"), exec.talks) };
}

/** 送る工程ごとの経過と、無いときの理由と、会話の要約。読まなかったか読めなかったものは not_read で、会話の要約を付けない */
const detailOf = (read: Detail | null | undefined): Pick<QueueRun, "steps" | "steps_missing" | "talks"> =>
  read == null
    ? { steps: null, steps_missing: "not_read" }
    : { ...(Array.isArray(read.steps) ? { steps: read.steps } : { steps: null, steps_missing: "unsupported" as const }), talks: read.talks };

/** リポジトリの Issue の値。サブリポジトリの分は、初めて読むときに作る */
function factsOf(facts: IssueFacts, repo: Repo): RepoFacts {
  if (repo.path === null) return facts;
  const known = facts.subs.get(repo.path);
  if (known !== undefined) return known;
  const made: RepoFacts = { source: "github", halted: null, titles: new Map(), states: new Map() };
  facts.subs.set(repo.path, made);
  return made;
}

/** 覚えた値を今の管理先に合わせる。前と違えば、同じ番号の無関係な Issue の題と状態なので捨てる */
function followSource(known: RepoFacts, source: RepoFacts["source"]): void {
  if (known.source === source) return;
  known.source = source;
  known.halted = null;
  known.titles.clear();
  known.states.clear();
}

/** 管理先に尋ねる Issue。pr は実行の PR、stopped は止まった実行のもので、片付いたかを読み直すか */
type WantedIssue = { readonly repo: Repo; readonly issue: number; readonly pr: number | null; readonly stopped: boolean };

/** 題を覚えていない Issue と、片付いたかを読み直す Issue か。読めなかった Issue は間を空けて読み直すが、その後にシークレットを渡し直していれば待たない */
function isDue({ issue, stopped }: WantedIssue, { titles, states }: RepoFacts, nowMs: number, secretsAt: number): boolean {
  const state = states.get(issue);
  const fresh = state !== undefined && nowMs - state.at < STATES_EVERY_MS && !(state.missing !== null && state.at <= secretsAt);
  return (stopped && !fresh) || (!titles.has(issue) && !(fresh && state.missing !== null));
}

/** PR の状態を読む GraphQL の項目 */
const pullField = (n: number): string => `p${n}:pullRequest(number:${n}){state}`;

/** Issue と PR をまとめて読む GraphQL の文。Issue の番号が PR を指すこともある。状態は型が違うので、別の名前で受ける */
function issuesQuery(wanted: readonly WantedIssue[]): string {
  const issues = [...new Set(wanted.map(({ issue }) => issue))].map((n) => `i${n}:issueOrPullRequest(number:${n}){...f}`);
  const pulls = [...new Set(wanted.flatMap(({ pr }) => pr ?? []))].map(pullField);
  const labels = "labels(first:100){nodes{name}}";
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${[...issues, ...pulls].join(" ")}}} fragment f on IssueOrPullRequest{... on Issue{title issueState:state ${labels}} ... on PullRequest{title pullState:state ${labels}}}`;
}

const issuesOutput = z.looseObject({
  data: z.looseObject({ repository: z.record(z.string(), z.unknown()).nullish() }).nullish().catch(null),
  errors: z.array(z.looseObject({ type: z.string().regex(/^[A-Z_]{1,32}$/).optional().catch(undefined), path: z.array(z.unknown()).optional().catch(undefined) })).optional().catch(undefined),
});
const issueNode = z.looseObject({ title: z.string(), issueState: looseText, pullState: looseText, labels: z.looseObject({ nodes: z.array(z.looseObject({ name: z.string() })) }).nullish().catch(null) });
const pullNode = z.looseObject({ state: z.string() });

/** GitHub から読めた番号ごとの値。missing は無かったもの、kind は無かったことのほかの失敗の種類 */
type GithubNodes = { readonly nodes: Record<string, unknown>; readonly missing: ReadonlySet<unknown>; readonly kind: string | undefined };

/** リポジトリの GitHub に 1 回問い合わせる。読めなければ理由の種類（`gh` の文は載せない） */
async function askGithub(exec: Exec, repo: Repo, query: string): Promise<Found<GithubNodes>> {
  const result = await exec.run(shIn(repo, ISSUES, SUB_ISSUES, query));
  if (result === null) return { unread: "no_reply" };
  let output: z.infer<typeof issuesOutput> | undefined;
  try {
    output = issuesOutput.safeParse(lastJson(result.stdout)).data;
  } catch {
    // JSON でない。下で終了コードと HTTP の番号から理由を決める
  }
  const errors = output?.errors ?? [];
  // 無い番号が混ざると、`gh` は読めた分を出したうえで 1 で終わる
  const nodes = output?.data?.repository;
  const kind = errors.find(({ type }) => type !== undefined && type !== "NOT_FOUND")?.type?.toLowerCase();
  if (nodes == null) {
    const http = /\bHTTP (\d{3})\b/.exec(result.stderr)?.[1];
    return { unread: kind ?? errors[0]?.type?.toLowerCase() ?? (http === undefined ? (result.code === 0 ? "shape" : `exit_${result.code}`) : `http_${http}`) };
  }
  return { value: { nodes, missing: new Set(errors.flatMap(({ type, path }) => (type === "NOT_FOUND" ? [path?.[1]] : []))), kind } };
}

/** 片付いたか。closed は Issue が閉じているか（分からなければ null）、pull は PR の状態（PR が無ければ null、読めなければ undefined）。片付いていないとは言えなければ前の値 */
const settledBy = (closed: boolean | null, pull: string | null | undefined, known: IssueState | undefined): boolean | null =>
  closed === true || pull === "MERGED" ? true : closed === false && pull !== undefined ? false : (known?.settled ?? null);

/** 1 つのリポジトリの Issue の題と状態を、GitHub への 1 回の問い合わせで読んで覚える。読めなければ前の値のままにし、理由の種類を返す */
async function askIssues(exec: Exec, repo: Repo, wanted: readonly WantedIssue[], { titles, states }: RepoFacts, nowMs: number): Promise<string | null> {
  const read = await askGithub(exec, repo, issuesQuery(wanted));
  if ("unread" in read) return read.unread;
  const { nodes, missing, kind } = read.value;
  let unread = false;
  for (const { issue, pr, stopped } of wanted) {
    const known = states.get(issue);
    const node = issueNode.safeParse(nodes[`i${issue}`]).data;
    if (node === undefined) {
      if (missing.has(`i${issue}`)) states.set(issue, { at: nowMs, settled: known?.settled ?? null, held: known?.held ?? false, missing: "not_found" });
      else unread = true;
      continue;
    }
    remember(titles, issue, safeText(node.title, QUEUE_TITLE_MAX), TITLES_MAX);
    // 止まる前に読んだ状態を、止まった後の片付いた印に使わない
    if (!stopped) continue;
    const state = node.issueState ?? node.pullState;
    const pull = pr === null ? null : pullNode.safeParse(nodes[`p${pr}`]).data?.state;
    const settled = settledBy(state == null ? null : state === "CLOSED" || state === "MERGED", pull, known);
    states.set(issue, { at: nowMs, settled, held: node.labels?.nodes.some(({ name }) => PLAN_WAIT_LABELS.includes(name)) === true, missing: null });
  }
  return unread ? (kind ?? "shape") : null;
}

const ticketOutput = z.looseObject({ metrics: z.looseObject({ subject: z.string(), is_closed: z.boolean(), sections: z.string().nullish().catch(null) }) });
const ticketStop = z.looseObject({ metrics: z.looseObject({ error: z.string().regex(/^[a-z_]{1,32}$/) }) });
type Ticket = { readonly title: string; readonly closed: boolean; readonly held: boolean };

/** Redmine のチケット 1 件。資格情報はコンテナの中の redmine-cli が持つ。読めなければ理由の種類（NDF の文は載せない） */
async function readTicket(exec: Exec, repo: Repo, issue: number): Promise<Found<Ticket>> {
  const result = await exec.run(ndfIn(repo, "tickets", "show", String(issue)));
  if (result === null) return { unread: "no_reply" };
  let json: unknown;
  try {
    json = lastJson(result.stdout);
  } catch {
    // `tickets` を知らない前の NDF は、JSON でなく使い方を出して止まる
    return { unread: result.code === 0 ? "not_json" : `exit_${result.code}` };
  }
  if (result.code !== 0) return { unread: ticketStop.safeParse(json).data?.metrics.error ?? `exit_${result.code}` };
  const ticket = ticketOutput.safeParse(json).data?.metrics;
  if (ticket === undefined) return { unread: "shape" };
  const marks = (ticket.sections ?? "").split(/^## /m).find((section) => section.startsWith(`${TICKET_MARKS}\n`))?.split("\n") ?? [];
  return { value: { title: safeText(ticket.subject, QUEUE_TITLE_MAX), closed: ticket.is_closed, held: PLAN_WAIT_LABELS.some((label) => marks.includes(`- ${label}`)) } };
}

/** 1 つのリポジトリのチケットの題と状態を Redmine から読んで覚える。GitHub で読むのは、止まった実行の PR の状態だけ。読めなければ理由の種類を返す */
async function askTickets(exec: Exec, repo: Repo, due: readonly WantedIssue[], facts: RepoFacts, nowMs: number): Promise<string | null> {
  const { titles, states } = facts;
  const wanted = due.slice(0, TICKETS_MAX);
  const prs = [...new Set(wanted.flatMap(({ pr, stopped }) => (stopped && pr !== null ? [pr] : [])))];
  const pulls = prs.length === 0 ? null : await askGithub(exec, repo, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${prs.map(pullField).join(" ")}}}`);
  const pullOf = (pr: number): string | undefined => (pulls !== null && "value" in pulls ? pullNode.safeParse(pulls.value.nodes[`p${pr}`]).data?.state : undefined);
  let failed: string | null = null;
  facts.halted = null;
  for (const { issue, pr, stopped } of wanted) {
    const known = states.get(issue);
    const read = await readTicket(exec, repo, issue);
    if ("unread" in read) {
      failed ??= read.unread;
      states.set(issue, { at: nowMs, settled: known?.settled ?? null, held: known?.held ?? false, missing: read.unread });
      if (!TICKET_FAILURES.has(read.unread)) {
        facts.halted = read.unread;
        break;
      }
      continue;
    }
    const { title, closed, held } = read.value;
    remember(titles, issue, title, TITLES_MAX);
    // 読めたので、前の回に読めなかった理由を残さない
    if (!stopped) states.delete(issue);
    else states.set(issue, { at: nowMs, settled: settledBy(closed, pr === null ? null : pullOf(pr), known), held, missing: null });
  }
  return failed ?? (pulls !== null && "unread" in pulls ? pulls.unread : null);
}

/** `ndf tickets show` の失敗の種類と、フロントに出す理由。ここに無い種類は other。redmine-cli が見つからない NDF は、手元のコピーを探して no_copy で止まる */
export const TITLE_MISSING: ReadonlyMap<string, TitleMissing> = new Map([
  ["no_cli", "no_cli"],
  ["no_copy", "no_cli"],
  ["auth", "auth"],
  ["forbidden", "forbidden"],
  ["not_found", "not_found"],
  ["connect", "connect"],
  ["timeout", "connect"],
  ["server", "connect"],
]);
/** 題と、管理先が Redmine で題を読めなかったときはその理由。まだ尋ねていないだけなら理由を付けない */
function titleOf({ source, titles, states, halted }: RepoFacts, issue: number): { title: string | null; title_missing?: TitleMissing } {
  const title = titles.get(issue) ?? null;
  const missing = states.get(issue)?.missing ?? halted;
  return title !== null || source !== "redmine" || missing === null ? { title } : { title, title_missing: TITLE_MISSING.get(missing) ?? "other" };
}

/** 題と状態を、リポジトリごとにその管理先から読んで覚える。読めなかった理由（`issue:<理由>`。サブリポジトリはディレクトリの名前を挟む）を返す */
async function readIssues(exec: Exec, wanted: readonly WantedIssue[], facts: IssueFacts, nowMs: number): Promise<string[]> {
  const repos = new Map(wanted.map(({ repo }) => [repo.path, repo] as const));
  const reasons = await Promise.all(
    [...repos.values()].map(async (repo) => {
      const known = factsOf(facts, repo);
      const own = wanted.filter((one) => one.repo.path === repo.path);
      const due = own.filter((one) => isDue(one, known, nowMs, facts.secretsAt));
      const failed = due.length === 0 ? null : await (known.source === "redmine" ? askTickets : askIssues)(exec, repo, due, known, nowMs);
      // 見つからない Issue と読めなかったチケットは、読み直さない回も理由に数える。同じ理由を読み直すたびにログに書かない
      const reason = failed ?? own.map(({ issue }) => known.states.get(issue)?.missing ?? null).find((missing) => missing !== null) ?? null;
      return reason === null ? [] : [repo.path === null ? `issue:${reason}` : `issue:${repo.name}:${reason}`];
    }),
  );
  return reasons.flat();
}

/** 実行に付ける settled と held。読めていなければ付けず、held は計画が待たせているときだけ付ける */
const settledOf = (state: { readonly settled: boolean | null; readonly held: boolean } | undefined): { settled?: boolean; held?: true } => ({
  ...(state === undefined || state.settled === null ? {} : { settled: state.settled }),
  ...(state?.held === true ? { held: true as const } : {}),
});

/**
 * 続きを始められなかった実行。restart は、別の PC から移したときに記録を戻せず、始め直しが要るもの（session-carry-restore.ts の記録）で、
 * ほかは、再開で始められなかったもの（session.sh の記録）
 */
type Unstarted = { readonly repo: Repo; readonly issue: number; readonly updated_at: string; readonly problem: string; readonly restart: boolean };
type StopMarks = { readonly interrupted: (one: RepoRun) => boolean; readonly continueProblem: (one: RepoRun) => string | undefined; readonly unstarted: readonly Unstarted[]; readonly paths: readonly string[] };
/** 停止の記録にあるサブリポジトリの作業場所 */
const stoppedRepo = (path: string): Repo => ({ path, name: repoName(path), unplanned: true });

/**
 * interrupted は、セッションの停止で止めた実行か。止めた後の最終更新までは止めたものとし、もう一度動けば最終更新が進むので当たらなくなる。
 * 止めている途中の実行（最終更新がまだ無い）は、いつの最終更新でも止めたものとする。
 * continueProblem は、セッションの再開で続きを始められなかった理由。unstarted は、その理由のある実行（同じ実行は新しい記録だけ）。paths は、記録にあるサブリポジトリの作業場所で、新しい記録のものから並べる。
 * 記録の clone の場所（repo）が無い行は前の版の session.sh が残したもので、主リポジトリのものとして読む。コンテナの中で打てなければ null
 */
async function readStopMarks(exec: Exec): Promise<StopMarks | null> {
  const result = await exec.run(["sh", "-c", INTERRUPTED]);
  if (result?.code !== 0) return null;
  const line = z.looseObject({ name: z.string(), repo: z.string().optional(), updated_at: z.iso.datetime({ offset: true }).optional(), problem: z.string().optional(), restart: z.literal(true).optional() });
  const lines = result.stdout.split("\n").flatMap((text): unknown[] => {
    try {
      return [JSON.parse(text)];
    } catch {
      return [];
    }
  });
  const main = lines.flatMap((one) => z.looseObject({ main: z.string() }).safeParse(one).data?.main ?? [])[0];
  const marks = lines.flatMap((one) => {
    const mark = line.safeParse(one).data;
    if (mark === undefined) return [];
    const { name, repo, updated_at, problem, restart } = mark;
    return [{ name, path: repo === undefined || repo === main ? null : repo, until: updated_at === undefined ? null : new Date(updated_at).toISOString(), problem, restart }];
  });
  const marksOf = ({ repo, run }: RepoRun) => marks.filter(({ name, path, until }) => path === repo.path && name === `#${run.issue}` && (until === null || run.updated_at <= until));
  const unstarted = new Map(
    marks.flatMap(({ name, path, until, problem, restart }) => (until !== null && problem !== undefined && /^#[1-9]\d*$/.test(name) ? [[`${path ?? ""}${name}`, { repo: path === null ? MAIN : stoppedRepo(path), issue: Number(name.slice(1)), updated_at: until, problem: safeText(problem, QUEUE_REASON_MAX), restart: restart === true }] as const] : [])),
  );
  return {
    unstarted: [...unstarted.values()],
    paths: [...new Set(marks.flatMap(({ path }) => path ?? []).reverse())],
    interrupted: (one) => one.run.result === "stopped_by_user" && marksOf(one).length > 0,
    continueProblem: (one) => {
      const problem = NDF_UNFINISHED_RESULTS.has(one.run.result) ? marksOf(one).findLast((mark) => mark.problem !== undefined)?.problem : undefined;
      return problem === undefined ? undefined : safeText(problem, QUEUE_REASON_MAX);
    },
  };
}

/** コマンドの名前ごとの、セッションのコンテナの中で打つ実行器。masked は、出力から渡したシークレットの値を伏せて返す。status は、主リポジトリの `--status` を、承認の読み取りと出力を共にして打ち、伏せて返す。無ければ masked で打つ */
export type QueueShell = { readonly raw: (command: string) => CommandRunner; readonly masked: (command: string) => CommandRunner; readonly status?: CommandRunner };

/** コンテナの中でコマンドを打つ実行器。打てなければ null を返し、止める合図のほかでは投げない */
function execOf(shell: QueueShell, facts: IssueFacts, signal: AbortSignal | undefined): Exec {
  const tryRun = async (runner: CommandRunner, args: readonly string[]): Promise<CommandResult | null> => {
    try {
      return await runner(args, { timeoutMs: READ_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  };
  const runBy =
    (runnerOf: QueueShell["raw"]): Run =>
    async ([command = "", ...args]) =>
      await tryRun(runnerOf(command), args);
  const run = runBy(shell.masked);
  const { status } = shell;
  return { run, rawRun: runBy(shell.raw), status: async (args) => await (status === undefined ? run(inMainRepo(...args)) : tryRun(status, args)), talks: facts };
}

type PlanItem = Plan["items"][number];
/** 計画の項目の Issue の番号。Issue でなければ null */
const issueOf = (item: PlanItem): number | null => (item.kind === "issue" && /^#\d+$/.test(item.name) ? Number(item.name.slice(1)) : null);

type RunsRead = Awaited<ReturnType<typeof readRuns>>;
/** 計画と、リポジトリごとの実行を読んだ結果。mainName は、作業場所から分かった主リポジトリの名前 */
type RepoReads = {
  readonly plan: Plan | null;
  readonly clones: ReadonlyMap<string, string>;
  readonly patrols: ReadonlyMap<string, SubPatrolTimes>;
  readonly mainName: string | null;
  readonly main: RunsRead;
  readonly subs: readonly { readonly repo: Repo; readonly read: RunsRead }[];
  /** 主リポジトリとキューの、読めなかった理由。印はこの分だけで付ける */
  readonly unread: readonly string[];
  /** サブリポジトリの分も足した、ログに残す理由 */
  readonly logged: readonly string[];
};

/** 計画を読み、そこにあるサブリポジトリと主リポジトリの実行を読む */
async function readRepos(exec: Exec, facts: IssueFacts, nowMs: number): Promise<RepoReads> {
  const planRead = await readPlan(exec, facts, nowMs);
  const { plan, paths, clones, patrols } = "value" in planRead ? planRead.value : { plan: null, paths: [], clones: new Map<string, string>(), patrols: new Map<string, SubPatrolTimes>() };
  const issuesIn = (has: (repo: string) => boolean): Set<number> => new Set((plan?.items ?? []).flatMap((item) => (has(item.repo) ? (issueOf(item) ?? []) : [])));
  // 計画に無いサブリポジトリでも、停止で止めた実行があれば読む。人が直に流した実行の中断と、続けられなかった理由を出すため（#2450）
  const plannedRepos = paths.map((path): Repo => ({ path, name: repoName(path) }));
  const stoppedRepos = ((await readStopMarks(exec))?.paths ?? []).map(stoppedRepo).filter((repo, index, all) => ![...plannedRepos, ...all.slice(0, index)].some(({ name }) => name === repo.name));
  // サブリポジトリを先に読み、どれが主リポジトリの作業場所かを知る。計画の作業場所には、2 つ以上のときだけ主リポジトリが入っている
  const subReads = await Promise.all(
    [...plannedRepos, ...stoppedRepos]
      .slice(0, plannedRepos.length === 0 ? REPOS_MAX - 1 : REPOS_MAX)
      .map(async (repo) => ({ repo, read: await readRuns(exec, repo, issuesIn((name) => name === repo.name), nowMs) })),
  );
  const mainName = subReads.find(({ read }) => "value" in read && read.value.main)?.repo.name ?? null;
  const subs = subReads.filter(({ repo }) => repo.name !== mainName);
  const main = await readRuns(exec, MAIN, issuesIn((name) => !subs.some(({ repo }) => repo.name === name)), nowMs);
  // 印は主リポジトリとキューの分だけで付ける。サブリポジトリの分は、読めなかったことをログに残すだけにする
  const unread = [...("unread" in planRead ? [`supervisor:${planRead.unread}`] : []), ...("unread" in main ? [`run:${main.unread}`] : [])];
  const logged = [...unread, ...subs.flatMap(({ repo, read }) => ("unread" in read ? [`run:${repo.name}:${read.unread}`] : []))];
  return { plan, clones, patrols, mainName, main, subs, unread, logged };
}

/** 読めなかった理由のうち、前の回に無かったものだけを知らせて覚える */
function noteUnread(facts: IssueFacts, onUnread: (reason: string) => void, reasons: string[]): void {
  for (const reason of reasons) if (!facts.unread.includes(reason)) onUnread(reason);
  facts.unread = reasons;
}

/** リポジトリの名前の引き方 */
type Naming = {
  /** 主リポジトリの実行の名前 */
  readonly mainRepoOf: (issue: number) => string;
  /** 名前から作業場所のパス */
  readonly pathOf: (name: string) => string;
  /** 計画の項目の名前から、読んだリポジトリ。分からなければ null */
  readonly planRepoOf: (name: string) => Repo | null;
};

function namingOf({ plan, clones, mainName, subs }: RepoReads): Naming {
  const subOf = (name: string): Repo | undefined => subs.find(({ repo }) => repo.name === name)?.repo;
  const mainItems = (plan?.items ?? []).filter((item) => subOf(item.repo) === undefined);
  return {
    // 作業場所から分かればそれに、分からなければキューの同じ Issue の名前にそろえる。キューに無ければ、キューの最初の主リポジトリの名前
    mainRepoOf: (issue) => mainName ?? mainItems.find((item) => item.name === `#${issue}`)?.repo ?? mainItems[0]?.repo ?? "-",
    // サブリポジトリはその作業場所、キューに無い主リポジトリの実行（`-`）はセッションのリポジトリ
    pathOf: (name) => clones.get(name) ?? subOf(name)?.path ?? ".",
    // 主リポジトリの名前が分かっていて、読んだどのリポジトリでもなければ、番号を取り違えないよう題を覚えない
    planRepoOf: (name) => subOf(name) ?? (mainName === null || name === mainName ? MAIN : null),
  };
}

/** 読めた実行を、リポジトリの名前を付けて新しい順に並べる */
const foundRuns = ({ main, subs }: RepoReads, { mainRepoOf }: Naming): RepoRun[] =>
  newestFirst([
    ...("value" in main ? main.value.runs : []).map(({ repo, run }) => ({ repo, run: { ...run, repo: mainRepoOf(run.issue) } })),
    ...subs.flatMap(({ read }) => ("value" in read ? read.value.runs : [])),
  ]);

type Places = {
  /** リポジトリの GitHub の owner/name と、チケットの管理先 */
  readonly placeOf: (name: string) => Pick<QueueRun, "github" | "tracker">;
  readonly sub_patrols: NonNullable<SessionQueue["sub_patrols"]>;
};

/** リポジトリの GitHub の名前とチケットの管理先を読み、覚えた題と状態を今の管理先に合わせる */
async function readPlaces(exec: Exec, facts: IssueFacts, { plan, patrols, subs }: RepoReads, { pathOf }: Naming, found: readonly RepoRun[]): Promise<Found<Places>> {
  const paths = [...new Set([...(plan?.items ?? []).map((item) => pathOf(item.repo)), ...found.map(({ run }) => pathOf(run.repo))])];
  await readOrigins(exec, [...new Set([...paths, ...patrols.keys()])], facts.origins);
  // フロントはプロジェクトのリポジトリの名前で引くので、GitHub の名前の分からない clone は載せない
  const sub_patrols = [...patrols].flatMap(([path, times]) => {
    const repository = facts.origins.get(path) ?? null;
    return repository === null ? [] : [{ repository, times }];
  }).slice(0, SUB_PATROL_REPOSITORIES_MAX);
  // チケットの管理先。主リポジトリの題と状態の読み先は、キューの名前によらずセッションのリポジトリ（`.`）の設定で決める
  const trackersRead = await readTrackers(exec, [...new Set([".", ...subs.flatMap(({ repo }) => repo.path ?? []), ...paths])]);
  if ("unread" in trackersRead) return { unread: `tracker:${trackersRead.unread}` };
  const trackers = trackersRead.value;
  for (const repo of [MAIN, ...subs.map((sub) => sub.repo)]) followSource(factsOf(facts, repo), trackers.get(repo.path ?? ".")?.kind ?? "github");
  const placeOf = (name: string): ReturnType<Places["placeOf"]> => {
    const path = pathOf(name);
    const [github, tracker] = [facts.origins.get(path) ?? null, trackers.get(path)];
    return { ...(github === null ? {} : { github }), ...(tracker === undefined ? {} : { tracker }) };
  };
  return { value: { placeOf, sub_patrols } };
}

type PlannedIssue = { readonly item: PlanItem; readonly repo: Repo; readonly issue: number };

/** 計画の Issue と、そのリポジトリ */
const plannedIssues = (plan: Plan | null, { planRepoOf }: Naming): PlannedIssue[] =>
  (plan?.items ?? []).flatMap((item) => {
    const issue = issueOf(item);
    const repo = issue === null ? null : planRepoOf(item.repo);
    return issue === null || repo === null ? [] : [{ item, repo, issue }];
  });

/** 読めたリポジトリで、NDF の一覧に無い実行か。番号の同じ Issue が 2 つのリポジトリにあるので、作業場所も合わせて見る */
function isUnlisted({ main, subs }: RepoReads, { repo: { path }, issue }: IssueFacts["unlisted"][number]): boolean {
  const read = path === null ? main : subs.find(({ repo }) => repo.path === path)?.read;
  return read !== undefined && "value" in read && !read.value.listed.has(issue);
}

const isUnfinished = ({ run }: RepoRun): boolean => NDF_UNFINISHED_RESULTS.has(run.result);

/** 題と状態を管理先に尋ねる Issue。実行・計画にだけあるもの・一覧に無い実行の順 */
const wantedIssues = (found: readonly RepoRun[], planned: readonly PlannedIssue[], unlisted: IssueFacts["unlisted"]): WantedIssue[] => [
  ...found.map((one) => ({ repo: one.repo, issue: one.run.issue, pr: one.run.pr, stopped: isUnfinished(one) })),
  ...planned.filter(({ repo, issue }) => !found.some((one) => one.repo.path === repo.path && one.run.issue === issue)).map(({ repo, issue }) => ({ repo, issue, pr: null, stopped: false })),
  ...unlisted.map(({ repo, issue }) => ({ repo, issue, pr: null, stopped: true })),
];

/** 詳細を開いている実行を、状態によらず先に数え、次に動いている実行を数える。止めた実行が多くても、今の進みを読めるようにする。打つ数は合わせて上限まで */
async function readDetails(exec: Exec, found: readonly RepoRun[], viewed: QueueRunTarget | null): Promise<ReadonlyMap<RepoRun, Detail | null>> {
  const isViewed = ({ run }: RepoRun): boolean => viewed !== null && run.repo === viewed.repo && run.issue === viewed.issue;
  const detailed = [
    ...found.filter(isViewed),
    ...found.filter((one) => !isViewed(one) && DETAIL_RESULTS.has(one.run.result)).sort((a, b) => Number(b.run.result === "running") - Number(a.run.result === "running")),
  ].slice(0, DETAILS_MAX);
  const details = new Map<RepoRun, Detail | null>();
  for (const one of detailed) details.set(one, await readDetail(exec, one.repo, one.run.issue));
  return details;
}

/** 読んだ実行に、題・詳細・停止の印・片付いた印を添える */
function sentRunOf(one: RepoRun, known: RepoFacts, placeOf: Places["placeOf"], detail: Detail | null | undefined, marks: StopMarks): QueueRun {
  const { run } = one;
  const problem = marks.continueProblem(one);
  return {
    ...run,
    ...placeOf(run.repo),
    ...titleOf(known, run.issue),
    ...detailOf(detail),
    ...(marks.interrupted(one) ? { interrupted: true as const } : {}),
    ...(problem === undefined ? {} : { continue_problem: problem }),
    // 読めていない実行には付けない。API は、付いていない止まりと、計画が待たせている止まりを会話へ頼まない（#1307・#1864）
    ...settledOf(isUnfinished(one) ? known.states.get(run.issue) : undefined),
  };
}

/** 始められず NDF の一覧に無い実行を、停止の記録から作った、止まった実行 */
function unstartedRunOf({ issue, updated_at, problem, restart }: Unstarted, repo: string, known: RepoFacts, placeOf: Places["placeOf"]): QueueRun {
  const stop = restart ? { result: "stopped" } : { result: "stopped_by_user", interrupted: true as const };
  return { repo, ...placeOf(repo), issue, ...titleOf(known, issue), ...stop, step: null, reason: null, pr: null, usd: 0, started_at: null, updated_at, ...detailOf(null), continue_problem: problem, ...settledOf(known.states.get(issue)) };
}

/**
 * 動いているセッションのコンテナの中のキューと実行を読む。実行は、主リポジトリと、`ndf supervisor` が同じセッションで流すサブリポジトリ（#1147）のものを読み、リポジトリの名前を付ける。`facts` は、このセッションで覚えた Issue の値（呼ぶ側が持ち続ける）。キューも実行も読めないか、読む間にコンテナが止まれば null（送らず、サーバーは前の値を保つ）。片方だけ読めなければ `unread` を付ける。
 * `shell` は、コンテナの中でコマンドを打つ実行器で、`masked` は、このセッションに渡したシークレットの値を出力から伏せる。`onUnread` は、読めなかったもの（supervisor・run・issue・tracker。サブリポジトリの run と issue はディレクトリの名前も）と理由の種類を受ける。前の回と同じ失敗では呼ばない。止める合図のほかでは投げない。
 * `viewed` は、持ち主がフロントで詳細を開いている、このセッションの実行。状態によらず、工程ごとの経過を先に読む（#1371）
 */
export async function readSessionQueue(
  shell: QueueShell,
  nowMs: number,
  facts: IssueFacts,
  onUnread: (reason: string) => void,
  signal?: AbortSignal,
  viewed: QueueRunTarget | null = null,
): Promise<SessionQueue | null> {
  const exec = execOf(shell, facts, signal);
  const reads = await readRepos(exec, facts, nowMs);
  const { subs, unread, logged } = reads;
  if (reads.plan === null && "unread" in reads.main) {
    noteUnread(facts, onUnread, [...logged]);
    return null;
  }
  const naming = namingOf(reads);
  const found = foundRuns(reads, naming);
  const places = await readPlaces(exec, facts, reads, naming, found);
  if ("unread" in places) {
    noteUnread(facts, onUnread, [...logged, places.unread]);
    return null;
  }
  const { placeOf, sub_patrols } = places.value;
  const planned = plannedIssues(reads.plan, naming);
  // 計画にある間に題を覚え、計画から消えた後も読み直さずに使う
  for (const { item, repo, issue } of planned) if (item.title !== null) remember(factsOf(facts, repo).titles, issue, item.title, TITLES_MAX);
  const wanted = wantedIssues(found, planned, facts.unlisted.filter((one) => isUnlisted(reads, one)));
  noteUnread(facts, onUnread, [...logged, ...(await readIssues(exec, wanted, facts, nowMs))]);
  const details = await readDetails(exec, found, viewed);
  // 最後に読む。読む間にコンテナが止まっていれば、ここまでに読めた値も欠けているので送らない
  const marks = await readStopMarks(exec);
  if (marks === null) return null;
  const runs = found.map((one) => sentRunOf(one, factsOf(facts, one.repo), placeOf, details.get(one), marks));
  // 始められず NDF の一覧に無い実行は、記録から止まった実行として足す。始まると一覧に出るので、足さなくなる。上限を超えたら、並びの終わりの実行を外す
  const unlisted = marks.unstarted.filter((one) => isUnlisted(reads, one));
  facts.unlisted = unlisted.map(({ repo, issue }) => ({ repo, issue }));
  const added = unlisted.slice(-QUEUE_RUNS_MAX).map((one) => unstartedRunOf(one, one.repo.path === null ? naming.mainRepoOf(one.issue) : one.repo.name, factsOf(facts, one.repo), placeOf));
  runs.splice(QUEUE_RUNS_MAX - added.length, Infinity, ...added);
  const plan = reads.plan ?? NO_PLAN;
  const items = plan.items.map((item) => {
    const at = planned.find((one) => one.item === item);
    return { ...item, ...(item.title !== null || at === undefined ? {} : titleOf(factsOf(facts, at.repo), at.issue)), ...placeOf(item.repo) };
  });
  const flows = await readDeliveryFlows([MAIN, ...subs.map(({ repo }) => repo)], facts.flows, nowMs, async (repo) => {
    const read = await readNdfIn(exec, repo, "run", "--report");
    return read.ok ? read.json : null;
  });
  return sessionQueue.parse({ ...plan, items, ...(unread.length > 0 ? { unread: true } : {}), runs, ...(flows.length === 0 ? {} : { delivery_flows: flows }), ...(sub_patrols.length === 0 ? {} : { sub_patrols }) });
}
