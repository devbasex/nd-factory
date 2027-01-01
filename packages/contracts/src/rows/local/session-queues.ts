import { z } from "zod";
import { idOf } from "../../ids.ts";
import { NDF_SUPERVISOR_NAMES } from "../../ndf-run.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, issueTracker, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, uuid } from "../common.ts";
import { sessionProblem } from "./session-problems.ts";
import { SUB_PATROL_REPOSITORIES_MAX, SUB_PROBLEMS_MAX, subPatrolTimes, subProblem } from "./sub-patrols.ts";

// セッションのキューの行

// キューの理由（停止の理由など）の長さ（字）の上限
export const QUEUE_REASON_MAX = 500;
// キューの項目の数の上限。並び順の指示（queueOrder）も使うので、ここに置く
export const QUEUE_ITEMS_MAX = 60;
// キューの項目のリポジトリのディレクトリの名前（パスでない）と、項目の名前
const queueRepo = z.string().min(1).max(128).regex(/^[^/]+$/);
// セッションのキューの実行の 1 件を指す値（queueRun の repo と issue）。進捗のパネルが詳細を開いた実行を、API を通して nd ランタイムへ伝える（#1371）
export const queueRunTarget = z.strictObject({ repo: queueRepo, issue: z.int().min(1) });
export type QueueRunTarget = z.infer<typeof queueRunTarget>;
const queueItemName = z.string().min(1).max(64);

// 最後に指示した、止まった実行の続き。run_updated_at は、指示したときの実行の最終更新（同じ止まりへの指示かを見分ける）、at は state が変わった時刻。
// run_step と run_reason は、指示したときに止まっていた工程（ID）と理由で、続きがまた止まったときに同じ所で止まったかを見分ける。#974 より前に指示したものには無い
export const continuedRun = z.strictObject({
  issue: z.int().min(1),
  run_updated_at: utcDateTime,
  run_step: z.string().min(1).max(64).nullable().optional(),
  run_reason: z.string().max(QUEUE_REASON_MAX).nullable().optional(),
  state: z.enum(["starting", "started", "failed"]),
  problem: sessionProblem.nullable(),
  at: utcDateTime,
});
// 「承認待ち・問い合わせ」から外した実行。最終更新が until より後になったら（もう一度動いたら）、また出す
export const DISMISSED_RUNS_MAX = 30;
export const dismissedRun = z.strictObject({ issue: z.int().min(1), until: utcDateTime });
// 「承認待ち・問い合わせ」で対処済みにした、実行の無いキューの項目（リリースの失敗など）。理由が違えば新しい失敗として、また出す
export const dismissedItem = z.strictObject({ repo: queueRepo, name: queueItemName, reason: z.string().max(QUEUE_REASON_MAX).nullable() });
// 捌く者が人へ回した失敗（#1507）。項目と理由で失敗を指し、why は人へ回すわけ、todo は人がすること、at は回した時刻
export const FAILURE_TEXT_MAX = 1_000;
export const failureText = z.string().min(1).max(FAILURE_TEXT_MAX);
// 失敗への対処の頼み 1 つ（#1656）。at は頼んだ時刻、by は頼んだ会話の役（会話の行がもう無ければ無い）。頼むのは段の数（多くて 3 回）だけ
export const FAILURE_ASKS_MAX = 3;
export const failureAsk = z.strictObject({ at: utcDateTime, by: z.enum(["butler", "organizer"]).optional() });
export type FailureAsk = z.infer<typeof failureAsk>;
// kind は、捌く者が回した（escalated。無ければこれ）か、段を尽くしても捌かれず API が書いた（unhandled）か、PC の接続が長く切れていて捌けず API が書いた（disconnected。#3606）か。asks は unhandled と disconnected の経過（頼んだ順）
export const escalatedFailure = dismissedItem.extend({ why: failureText, todo: failureText, at: utcDateTime, kind: z.enum(["escalated", "unhandled", "disconnected"]).optional(), asks: z.array(failureAsk).max(FAILURE_ASKS_MAX).optional() });
export type EscalatedFailure = z.infer<typeof escalatedFailure>;
// 最後に指示した、順番待ちの並び順（#1580。session-queues.md の「順番待ちの並び順」）。repo はキューの項目のリポジトリのディレクトリの名前、github は打つ clone の owner/name、
// names はそのリポジトリの順番待ちの項目の名前を先に流すものから並べたもの。state は pending（nd ランタイムへ渡す前か、打った結果を待つ）・applied（NDF が受けた）・
// failed（渡せなかった）で、problem は渡せなかった理由（NDF の文か nd ランタイムの文）。at は state が変わった時刻
export const queueOrderState = z.enum(["pending", "applied", "failed"]);
export const queueOrder = z.strictObject({
  order_id: uuid,
  repo: queueRepo,
  github: githubRepo,
  names: z.array(queueItemName).min(1).max(QUEUE_ITEMS_MAX),
  state: queueOrderState,
  problem: z.string().max(QUEUE_REASON_MAX).nullable(),
  at: utcDateTime,
});
export type QueueOrder = z.infer<typeof queueOrder>;

// セッションのキュー（docs/nd-factory/detail/session-queues.md の「セッションのキュー」）。nd ランタイムがコンテナの中の `ndf supervisor --status` と
// `ndf run --status` から決めた項目だけを写す。パス・アカウント・判断の記録は載せない。NDF の状態の語は訳さずに送り、知らない語も通す
export const QUEUE_RUNS_MAX = 30;
export const QUEUE_STEPS_MAX = 30;
// 題・工程の出力の末尾の長さ（字）の上限。理由の上限（QUEUE_REASON_MAX）は、コンテナの行が使うので上に置く
export const QUEUE_TITLE_MAX = 256;
export const QUEUE_OUTPUT_MAX = 4_000;
// 確認の Issue 1 つが確かめる元の Issue の番号の数の上限
export const QUEUE_VERIFIES_MAX = 50;
// 運用の Issue の、続けて同じ人が行う手順の番号の数の上限
export const QUEUE_TOGETHER_MAX = 50;
// NDF の状態と種類の語
const queueWord = z.string().min(1).max(32);
// 上限で切った一覧の、送らなかった数（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）。切っていないときと、前の nd ランタイムでは無い（#3687）
const restCount = z.int().min(1).optional();
// 待っている理由。issues は blocked by の完了を待つ相手（GitHub の owner/name と番号）
export const queueWait = z.strictObject({ kind: queueWord, issues: z.array(z.strictObject({ repo: z.string().min(1).max(141), number: z.int().min(1) })).max(10), issues_rest: restCount });
// 流している実行の、`ndf supervisor` のスロットの状態（slot。held 使っている・freed マージを待つ間返した・wanted 取り直しを待っている・no_slot 持たない）と、
// マージの工程の中で何をしているか（merge_phase。resolving_conflict・fixing・waiting_slot・waiting_others・waiting_ci）。NDF の語を訳さずに通す。
// 流していない項目と、返さない前の NDF（devbasex/ai-plugins#6766 より前）・前の nd ランタイムでは無い（#1734）
const queueSlotShape = { slot: queueWord.optional(), merge_phase: queueWord.optional() };
// 題が null の理由。管理先が Redmine で、nd ランタイムがチケットを読めなかったときだけ付く。no_cli は redmine-cli が見つからない、auth は認証できない、
// forbidden はチケットを見る権限が無い、connect は Redmine につながらない、not_found はチケットが無い、other はほか。前の nd ランタイムは送らない（#2440）
export const titleMissing = z.enum(["no_cli", "auth", "forbidden", "connect", "not_found", "other"]);
export type TitleMissing = z.infer<typeof titleMissing>;
// キューの 1 件。title・position・waits は、項目を持たない前の NDF では null
export const queueItem = z.strictObject({
  kind: queueWord,
  repo: queueRepo,
  // Issue なら #<番号>、バージョンを出す判断なら種別、切れた認証なら種類
  name: queueItemName,
  result: queueWord,
  reason: z.string().max(QUEUE_REASON_MAX).nullable(),
  title: z.string().max(QUEUE_TITLE_MAX).nullable(),
  title_missing: titleMissing.optional(),
  position: z.int().min(1).nullable(),
  // 計画の全体で何番目に始まる見込みか（NDF が返す値。devbasex/ai-plugins#7228）。position はリポジトリの中の順だけを表す。
  // 順番待ちでない項目・始まらない理由のある項目と、返さない前の NDF・前の nd ランタイムでは無い（#2625）
  start_position: z.int().min(1).optional(),
  waits: z.array(queueWait).max(8).nullable(),
  // リポジトリの GitHub の owner/name。nd ランタイムが clone の origin から読む。読めないものと前の nd ランタイムでは無い（フロントは repo から引く）
  github: githubRepo.optional(),
  tracker: issueTracker.optional(),
  // 今の結果と理由で初めて届いた時刻。NDF は項目の時刻を返さないので、API が受けたときに付ける（nd ランタイムは送らない）。付ける前に届いたものには無い
  since: utcDateTime.optional(),
  // マージ後の確かめを流す項目（確認の Issue）なら、確かめる元の Issue の番号の一覧（同じリポジトリ。重ねず小さい順）。1 つの確かめが環境ごとに
  // 複数の Issue をまとめる。ほかの項目と、返さない前の NDF では無い（#1580）
  verifies: z.array(z.int().min(1)).min(1).max(QUEUE_VERIFIES_MAX).optional(),
  // ほかのマシンが流している Issue（result が locked）の今の工程。工程が分からない（前のバージョンの NDF が掛けたロック）なら null。
  // ほかの項目と、返さない前の NDF・前の nd ランタイムでは無い（#1658）
  holder: z.strictObject({ step: z.string().min(1).max(64).nullable() }).optional(),
  // オーガナイザーへ渡している運用の Issue（result が handed か operation_answered）の、次の手順（step。who は行う人で ai か human、why は人が行う理由）と、
  // 続けて同じ人が行う手順の番号（together）。手順が無いか全部済んでいれば step が null。ほかの項目と、返さない前の NDF・前の nd ランタイムでは無い（#2513）
  operation: z
    .strictObject({
      step: z.strictObject({ number: z.int().min(1), who: queueWord, text: z.string().max(QUEUE_REASON_MAX), why: z.string().max(QUEUE_REASON_MAX).nullable() }).nullable(),
      together: z.array(z.int().min(1)).max(QUEUE_TOGETHER_MAX),
    })
    .optional(),
  // 始めたリリース（kind が release）の進み。step は今のステップの ID（wait_ci・publish など。始めたばかりで分からなければ null）、version は出すバージョン。
  // 出すかを問うだけの行と、ほかの項目と、返さない前の NDF（devbasex/ai-plugins#7043 より前）・前の nd ランタイムでは無い（#1968）
  release_progress: z
    .strictObject({ step: z.string().min(1).max(64).nullable(), version: z.string().min(1).max(64).nullable(), pr: z.int().min(1).nullable(), started_at: utcDateTime.nullable() })
    .optional(),
  // 上限で切った、確かめる元の Issue（verifies）・待っている理由（waits）・続けて行う手順（together）の、送らなかった数
  rest: z.strictObject({ verifies: restCount, waits: restCount, together: restCount }).optional(),
  ...queueSlotShape,
});
export type QueueItem = z.infer<typeof queueItem>;
// 工程ごとの経過の 1 行。output は失敗した工程の出力の末尾（伏せてから切る）
export const queueStep = z.strictObject({
  id: z.string().min(1).max(64),
  label: z.string().max(128),
  state: queueWord,
  seconds: z.int().min(0).nullable(),
  retries: z.int().min(0),
  output: z.strictObject({ text: z.string().max(QUEUE_OUTPUT_MAX), truncated: z.boolean() }).nullable(),
});
export type QueueStep = z.infer<typeof queueStep>;
// 実行の会話の要約の数の上限（1 件の実行か、計画の判断の分）
export const QUEUE_TALKS_MAX = 16;
// 実行の会話（`ndf run` と `ndf supervisor` が工程の中で呼ぶ AI の会話）の要約の 1 件。NDF の `talks` の 1 件を写す
// （docs/nd-factory/detail/session-queues.md の「実行の会話の履歴」）。会話ログのパスは送らず、有るか（transcript）だけを送る。
// form は呼んだ形（resume・secretary）、session は会話の ID、steps は会話の中で呼んだ工程を呼んだ順に、fallback は今の形へ替えた理由（替えていなければ null）
export const queueTalk = z.strictObject({
  form: queueWord,
  session: z.string().min(1).max(128).nullable(),
  steps: z.array(z.string().min(1).max(64)).max(QUEUE_STEPS_MAX),
  steps_rest: restCount,
  started_at: utcDateTime,
  ended_at: utcDateTime.nullable(),
  keep_until: utcDateTime.nullable(),
  transcript: z.boolean(),
  fallback: queueWord.nullable(),
  // 会話ログのパスが、そのコンテナの会話ログの置き場の外を指していた（nd ランタイムは読まない）。置き場の中なら付かない。前の nd ランタイムは送らない
  outside: z.literal(true).optional(),
});
export type QueueTalk = z.infer<typeof queueTalk>;
// 実行（ndf run）の 1 件。steps は、工程ごとの経過を返さない前の NDF と、詳しく読まなかった Issue では null
// title は、nd ランタイムが計画にあった間に覚えたか、管理先（GitHub か Redmine）から読んだ題で、読めなければ null。前の nd ランタイムは送らない。API は、題の無い値を受けたら前に届いた題を引き継ぐ
export const queueRun = z.strictObject({
  repo: queueRepo,
  // リポジトリの GitHub の owner/name（queueItem の github と同じ）
  github: githubRepo.optional(),
  tracker: issueTracker.optional(),
  issue: z.int().min(1),
  title: z.string().max(QUEUE_TITLE_MAX).nullable().optional(),
  title_missing: titleMissing.optional(),
  result: queueWord,
  step: z.string().min(1).max(64).nullable(),
  reason: z.string().max(QUEUE_REASON_MAX).nullable(),
  // まだ始めていない実行（queued）にだけ付く並び順。前の nd ランタイムは送らない
  position: z.int().min(1).optional(),
  pr: z.int().min(1).nullable(),
  // API の単価で換算した額の累計。月額固定では払う額と合わないので、フロントに出さない
  usd: z.number().min(0),
  // トークン量の累計。used は入力・出力・キャッシュの書き込みの和で、cache_read（キャッシュの読み取り）を含まない。
  // 量を返さない前の NDF と、まだ使っていない実行では付けない。前の nd ランタイムは送らない
  tokens: z.strictObject({ used: z.int().min(0), cache_read: z.int().min(0) }).optional(),
  // usd のうち、従量で払った額。払っていなければ付けない。前の nd ランタイムは送らない
  usd_metered: z.number().min(0).optional(),
  started_at: utcDateTime.nullable(),
  updated_at: utcDateTime,
  steps: z.array(queueStep).max(QUEUE_STEPS_MAX).nullable(),
  steps_rest: restCount,
  // steps が null の理由。not_read は nd ランタイムが読まなかった（周期の読み取りの数の上限か、詳細を開いていない）か読めなかった、
  // unsupported は `ndf run --status <番号>` が工程ごとの経過を返さなかった。steps が null のときだけ付く。前の nd ランタイムは送らない（フロントは not_read とみなす。#1371）
  steps_missing: z.enum(["not_read", "unsupported"]).optional(),
  // 実行の会話の要約。null は `ndf run --status <番号>` が会話の対応（talks）を返さなかった（NDF 12.4.25 より前）。
  // 詳しく読まなかった実行と、前の nd ランタイムでは付かない（#1458）
  talks: z.array(queueTalk).max(QUEUE_TALKS_MAX).nullable().optional(),
  talks_rest: restCount,
  // セッションの停止で止めた実行にだけ付く。人が `ndf run --stop` で止めたものと見分ける
  interrupted: z.literal(true).optional(),
  // セッションの再開で続きを始められなかった理由（コマンドの出力の末尾）。始められなかった実行にだけ付く。前の nd ランタイムは送らない
  continue_problem: z.string().max(QUEUE_REASON_MAX).optional(),
  // 止まった実行（NDF_UNFINISHED_RESULTS）の Issue が閉じたか PR がマージされたか。nd ランタイムが管理先と GitHub から読めたときだけ付き、
  // 読めていない実行（再起動の直後・読む数の上限で後に回した・読めなかった）と、ほかの結果の実行には無い。前の nd ランタイムは true だけを送る（#1307）
  settled: z.boolean().optional(),
  // 止まった実行（NDF_UNFINISHED_RESULTS）の Issue を計画が待たせているか（NDF が付ける条件待ちのラベル `ndf: waiting` か、切り出した Issue のラベル
  // `ndf: watch` がある。Redmine ではチケットの NDF のマーカー）。settled と同じ読み方で読めて、ラベルがあるときだけ付く。前の nd ランタイムは送らない（#1864）。
  // 計画が待機か条件待ちに置いた項目を QUEUE_ITEMS_MAX の上限のために送らなかったときも、計画に無いのと見分けるために付く（#3595）
  held: z.literal(true).optional(),
  // 止まったまま計画に載っていない実行が、今の結果と理由で初めて届いた時刻。queueItem の since と同じく API が付ける（#1507）
  since: utcDateTime.optional(),
  ...queueSlotShape,
});
export type QueueRun = z.infer<typeof queueRun>;
// 上限のために送らなかったキューの項目の数。リポジトリ・状態・確認の Issue か（verifies）ごとに数える（#2625）
export const QUEUE_OMITTED_MAX = 60;
const queueOmitted = z.strictObject({ repo: queueRepo, result: queueWord, verifies: z.literal(true).optional(), count: z.int().min(1) });
// 開発の流れの指標（docs/nd-factory/detail/delivery-flow.md。#1834）。`ndf run --report` の週ごとの集計のうち、いちばん新しい週の値を、リポジトリごとに 1 件送る。
// Issue の番号・題・人の名前は載せない。repo は GitHub の owner/name（NDF が返さなければ clone のディレクトリの名前）、week は ISO 8601 の週（UTC）
export const DELIVERY_FLOWS_MAX = 4;
const isoWeek = z.string().regex(/^\d{4}-W\d{2}$/);
const flowPlace = { repo: z.string().min(1).max(141) };
export const deliveryFlow = z.discriminatedUnion("kind", [
  // 2 つの指標は、どちらの値もあるときだけ、対で送る。*_change は compared_with の週との差（増えれば正）。
  // worse は、時間の中央値か取り消しの割合が増えたか。grown は、時間が延びた週に、Issue 1 件あたりの平均が最も増えた待ちで、増えたものが無ければ null
  z.strictObject({
    kind: z.literal("measured"),
    ...flowPlace,
    week: isoWeek,
    compared_with: isoWeek,
    merged: z.int().min(0),
    pr_to_merge_seconds: z.number().min(0),
    pr_to_merge_change: z.number(),
    reverted: z.int().min(0),
    reverted_change: z.int(),
    worse: z.boolean(),
    grown: z.strictObject({ wait: z.enum(["ci", "queue", "human"]), seconds: z.number().positive() }).nullable(),
  }),
  // 値を出さない理由。no_record はマージの記録がまだ無い、first_week は比べる前の週が無い、few はどちらかの週の件数が少ない、no_value は NDF が 2 つの値のどちらかを出せない
  z.strictObject({ kind: z.literal("not_shown"), ...flowPlace, week: isoWeek.nullable(), reason: z.enum(["no_record", "first_week", "few", "no_value"]) }),
]);
export type DeliveryFlow = z.infer<typeof deliveryFlow>;
// state は計画の状態（running・pausing・paused）で、計画が無ければ null。concurrency は同時実行の上限、running は上限と比べる実行中の数で、
// どちらも項目を持たない前の NDF では null。command は、そのコンテナの NDF が受ける `ndf supervisor` の名前で、フロントの案内に使う。前の nd ランタイムは送らない。
// unread は、キューか実行のどちらかを読めなかったときにだけ付く。読めた分だけを持ち、無いとは言えない。項目を持たない前の NDF と見分ける
export const sessionQueue = z.strictObject({
  command: z.enum(NDF_SUPERVISOR_NAMES).optional(),
  status_version: z.string().min(1).max(64),
  unread: z.literal(true).optional(),
  state: queueWord.nullable(),
  concurrency: z.int().min(1).nullable(),
  running: z.int().min(0).nullable(),
  items: z.array(queueItem).max(QUEUE_ITEMS_MAX),
  // 項目を絞ったときだけ付く。前の nd ランタイムは、絞っても付けない
  omitted: z.array(queueOmitted).min(1).max(QUEUE_OMITTED_MAX).optional(),
  runs: z.array(queueRun).max(QUEUE_RUNS_MAX),
  // 計画の判断（`ndf supervisor`）の会話の要約。`ndf supervisor --status` が会話の対応（talks）を返さない NDF と、前の nd ランタイムでは付かない（#1458）
  talks: z.array(queueTalk).max(QUEUE_TALKS_MAX).optional(),
  // コンテナの NDF が順番待ちの並び順を受ける（`ndf supervisor --order`。#1580）。受けない前の NDF と、前の nd ランタイムでは無い
  order: z.literal(true).optional(),
  // 担当者のために計画から外れた開いている Issue の数（計画のリポジトリの合計。#2235）。none は担当者がいない、others はほかの人が担当している。
  // どちらも 0 のときと、理由を分けて返さない前の NDF・前の nd ランタイムでは無い
  outside_assignee: z.strictObject({ none: z.int().min(0), others: z.int().min(0) }).optional(),
  // 実行してよい範囲の外なので計画から外れた開いている Issue の数（計画のリポジトリの合計。担当者のための分を含む）。何も動いていない理由に使う。
  // 0 のときと、返さない前の NDF・前の nd ランタイムでは無い（#1968）
  outside: z.int().min(1).optional(),
  // サブリポジトリごとの次の巡回の時期（docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）。リポジトリは GitHub の owner/name で持つ。
  // 巡回の設定で決まるサブリポジトリが計画に無いときと、返さない前の NDF・前の nd ランタイムでは無い
  sub_patrols: z.array(z.strictObject({ repository: githubRepo, times: subPatrolTimes })).min(1).max(SUB_PATROL_REPOSITORIES_MAX).optional(),
  // 取得か計画へ加えられないサブリポジトリと理由（#3684）。どれも無いときと、前の nd ランタイムでは無い
  sub_problems: z.array(subProblem).min(1).max(SUB_PROBLEMS_MAX).optional(),
  // 開発の流れの指標。まだ 1 度も読めていないときと、前の nd ランタイムでは無い（#1834）
  delivery_flows: z.array(deliveryFlow).min(1).max(DELIVERY_FLOWS_MAX).optional(),
  // 上限で切った一覧の、送らなかった数。items は omitted にも入らなかった項目、runs は実行、repositories は実行を読まなかったリポジトリ、
  // talks は計画の判断の会話、sub_patrols は次の巡回の時期（契機ごとに 1 件）
  rest: z.strictObject({ items: restCount, runs: restCount, repositories: restCount, talks: restCount, sub_patrols: restCount }).optional(),
});
export type SessionQueue = z.infer<typeof sessionQueue>;
export type QueueOmitted = z.infer<typeof queueOmitted>;

// セッションのキューの行（MACHINE#<マシン> / QUEUE#<セッションの ID>）。nd ランタイムが送った最新の値で丸ごと上書きし、セッションを削除すると消す
export const sessionQueueRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  queue: sessionQueue,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionQueueRow = z.infer<typeof sessionQueueRow>;
export const sessionQueueKey = (row: Pick<SessionQueueRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `QUEUE#${row.session_id}` });

// 持ち主が進捗のパネルで詳細を開いている実行と、最後に読んだ時刻の行（MACHINE#<マシン> / QUEUE_VIEW。#1371）。開いている間だけ、nd ランタイムにその 1 件の工程ごとの経過を読むよう頼む。
// repo と issue は、セッションのキューの実行（queueRun）の値
export const queueViewRow = overwriteRow(1, { machine_id: idOf("mch"), session_id: idOf("ses"), ...queueRunTarget.shape, viewed_at: utcDateTime, expire_at: expireAt });
export type QueueViewRow = z.infer<typeof queueViewRow>;
export const queueViewKey = (row: Pick<QueueViewRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "QUEUE_VIEW" });
export const sessionQueueCodec = rowCodec({ latest: { version: 1, schema: sessionQueueRow }, writeVersion: 1, keyOf: sessionQueueKey });
export const queueViewCodec = rowCodec({ latest: { version: 1, schema: queueViewRow }, writeVersion: 1, keyOf: queueViewKey });
