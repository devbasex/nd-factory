import { z } from "zod";
import { idOf } from "../ids.ts";
import { NDF_SUPERVISOR_NAMES } from "../ndf-run.ts";
import { defaultBranchFacts, defaultBranchWanted, ownIssuesWanted, queueAddResult, queueAddWanted } from "../operations/machine-endpoint.ts";
import { deliveryFlow, ownIssue, OWN_ISSUES_ASSIGNEES_MAX, OWN_ISSUES_MAX, ownIssuesFound, QUEUE_TITLE_MAX, queueRunTarget, sessionQueue, storageStage } from "../rows/local.ts";
import { ACCEPTANCE_TESTS_MAX, acceptanceTest, acceptanceTestsHeading } from "../rows/local/acceptance-tests.ts";
import { githubRepo, utcDateTime } from "../values.ts";
import { commandCwd } from "./command.ts";

// 通り道の形のうち、キューの範囲。セッションのキューの組み立て・並び順・計画への追加・自分の Issue・受け入れテストの読み取りと、同時実行の割り振り（#2917）

export const OPERATIONS = [] as const;

const sessionId = idOf("ses");
const nowMs = z.int().min(0);
const count = z.int().min(0);
const issueNumber = z.int().min(1);

/** Map を、通り道では組の並びで送る。番号のキーでも、覚えた順を保つ */
const mapOf = <K extends z.ZodType, V extends z.ZodType>(key: K, value: V) =>
  z.codec(z.array(z.tuple([z.unknown(), z.unknown()])), z.map(key, value), {
    decode: (pairs) => new Map(pairs) as Map<z.input<K>, z.input<V>>,
    encode: (map): [unknown, unknown][] => [...map],
  });
const setOf = <V extends z.ZodType>(value: V) =>
  z.codec(z.array(z.unknown()), z.set(value), {
    decode: (values) => new Set(values) as Set<z.input<V>>,
    encode: (set): unknown[] => [...set],
  });

// `ndf supervisor --status` の結果のうち、計画に無い自分の Issue / チケットを決めるのに使う値。repos のキーは clone の場所で、at は読んだ時刻。
// リポジトリの outside は流してよい範囲の外にある番号、queued は順番待ちの項目の名前（並び順）。wishes は `ndf supervisor --ask` の要望を NDF が判断した結果
export const planFacts = z.strictObject({
  at: nowMs,
  repos: mapOf(z.string(), z.strictObject({ leaving: z.boolean(), numbers: setOf(z.int()), outside: setOf(z.int()), queued: z.array(z.string()) })),
  wishes: z.array(z.strictObject({ repo: z.string(), text: z.string(), at: z.string(), refused: z.boolean(), reasons: z.array(z.string()) })),
});
export type PlanFacts = z.infer<typeof planFacts>;

// セッションごとに覚えておく値。本体が持ち、読むたびに渡して、読んだ後のものを受け取る。項目の意味は apps/nd-runtime/src/session-queues.ts の IssueFacts にある
const repoFacts = z.strictObject({
  source: z.enum(["github", "redmine"]),
  halted: z.string().nullable(),
  titles: mapOf(count, z.string().max(QUEUE_TITLE_MAX)),
  states: mapOf(count, z.strictObject({ at: nowMs, settled: z.boolean().nullable(), held: z.boolean(), missing: z.string().nullable() })),
});
export type RepoFacts = z.infer<typeof repoFacts>;
export const queueFacts = repoFacts.extend({
  subs: mapOf(z.string(), repoFacts),
  origins: mapOf(z.string(), githubRepo.nullable()),
  unread: z.array(z.string()),
  secretsAt: nowMs,
  unlisted: z.array(z.strictObject({ repo: z.strictObject({ path: z.string().nullable(), name: z.string(), unplanned: z.boolean().optional() }), issue: issueNumber })),
  // 値は、会話ログの置き場の下のパス（「<フォルダ>/<会話の ID>.jsonl」）
  talkPaths: mapOf(z.string(), z.string().regex(/^(?!\.\.?\/)[^/\\]+\/[A-Za-z0-9_-]{1,128}\.jsonl$/)),
  talksOutside: setOf(z.string()),
  plan: planFacts.nullable(),
  acceptance: z.strictObject({ at: nowMs, rows: z.array(z.unknown()) }).nullable(),
  flows: mapOf(z.string().nullable(), z.strictObject({ nextAt: z.number(), flow: deliveryFlow.nullable() })),
});

// 1 つのリポジトリの受け入れテストの一覧。total は待っているものが無い行の全部の数で、tests は上限までの行
export const acceptanceList = z.strictObject({ github: githubRepo, ...acceptanceTestsHeading.shape, tests: z.array(acceptanceTest).max(ACCEPTANCE_TESTS_MAX) });
export type AcceptanceList = z.infer<typeof acceptanceList>;

// 題は、本体がシークレットの値を伏せてから切るので、読んだままで返す
const rawOwnIssues = ownIssuesFound.extend({ issues: z.array(ownIssue.extend({ title: z.string(), assignees: z.array(z.string()).max(OWN_ISSUES_ASSIGNEES_MAX).optional() })).max(OWN_ISSUES_MAX) });
export type RawOwnIssues = z.infer<typeof rawOwnIssues>;

// `ndf` を打った結果。unknown は、受けたかが分からない
const ndfResult = z.strictObject({ state: z.enum(["ok", "unusable", "failed", "unknown", "refused"]), text: z.string().nullable() });
const addOutcome = queueAddResult.pick({ state: true, text: true });
// 送る項目の数の上限で切る前の、計画の順番待ちの全部
const orderNames = z.array(z.string().min(1)).min(1);
/** 計画に現れた項目を、落とした位置へ動かす並び。isLate は、動かせなくても待つのをやめるか */
const orderNeeded = z.strictObject({ state: z.literal("order"), path: commandCwd, names: orderNames, isLate: z.boolean() });

export const JOBS = {
  // セッションのキューと実行を読み、送る形にする。読めなければ queue は null。problems は、前の回に無かった、読めなかったものと理由の種類
  read_queue: {
    params: z.strictObject({ session_id: sessionId, now: nowMs, facts: queueFacts, viewed: queueRunTarget.nullable() }),
    result: z.strictObject({ queue: sessionQueue.nullable(), facts: queueFacts, problems: z.array(z.string().max(300)) }),
  },
  // 同時実行の上限を、セッションごとに割り振る。running が null のものは、今回読めなかったセッション
  allot_slots: {
    params: z.strictObject({
      settings: z.strictObject({ container: issueNumber.nullable(), machine: issueNumber.nullable() }),
      memory_bytes: count.nullable(),
      storage_stage: storageStage.nullable(),
      loads: z.array(z.strictObject({ id: sessionId, running: count.nullable(), waiting: count, limit: count.nullable(), planned: z.boolean() })),
      previous: mapOf(sessionId, count),
      last: sessionId.nullable(),
    }),
    result: z.strictObject({ limits: mapOf(sessionId, count), last: sessionId.nullable() }),
  },
  // 割り振った上限を、セッションのスーパーバイザーに伝える
  limit_queue: { params: z.strictObject({ session_id: sessionId, limit: z.int().min(1), command: z.enum(NDF_SUPERVISOR_NAMES) }), result: z.enum(["applied", "no_runner", "failed"]) },
  // リポジトリ（owner/name）のクローンの場所。無ければ null
  find_clone: { params: z.strictObject({ session_id: sessionId, repository: githubRepo }), result: commandCwd.nullable() },
  // 順番待ちの並び順を NDF へ渡す
  order_queue: { params: z.strictObject({ session_id: sessionId, path: commandCwd, names: orderNames }), result: ndfResult },
  // 計画に無い自分の Issue / チケットを読む。more が真なら、読めた分だけの結果で、同じ頼みをもう一度送ると続きを返す
  read_own_issues: { params: z.strictObject({ wanted: ownIssuesWanted, now: nowMs, plan: planFacts.nullable() }), result: z.strictObject({ found: rawOwnIssues, more: z.boolean() }) },
  // 既定のブランチの承認の範囲を読む（#4014）。読めなければ null
  read_default_branch: { params: defaultBranchWanted, result: defaultBranchFacts.nullable() },
  // NDF が勧める承認の範囲を調べる（`ndf project phase`）。勧める値が無ければ value が null、調べられなければ全体が null
  recommend_phase: { params: z.strictObject({ session_id: sessionId }), result: z.strictObject({ value: defaultBranchFacts.shape.phase.unwrap().nullable() }).nullable() },
  // 計画に入れてよいかを確かめる。ask は、まだ計画に無いので NDF へ頼む
  check_queue_add: { params: z.strictObject({ add: queueAddWanted, now: nowMs }), result: z.discriminatedUnion("state", [addOutcome, z.strictObject({ state: z.literal("ask"), path: commandCwd }), orderNeeded]) },
  // 計画に入れるか、1 件だけを流すよう NDF へ頼む
  give_queue_add: { params: z.strictObject({ add: queueAddWanted, path: commandCwd }), result: ndfResult },
  // 頼んだ後に、計画に現れたかを見直す。まだ決まらなければ wait
  settle_queue_add: { params: z.strictObject({ add: queueAddWanted, asked_at: nowMs, now: nowMs, plan: planFacts.nullable() }), result: z.discriminatedUnion("state", [addOutcome, z.strictObject({ state: z.literal("wait") }), orderNeeded]) },
  // キューと一緒に読んだ受け入れテストの行を、リポジトリごとの一覧にする。検証依頼を読めなければ null
  build_acceptance_lists: {
    params: z.strictObject({ session_id: sessionId, rows: z.array(z.unknown()), read_at: utcDateTime, previous: z.array(acceptanceList), origins: queueFacts.shape.origins }),
    result: z.strictObject({ lists: z.array(acceptanceList), dropped: count }).nullable(),
  },
} as const;
