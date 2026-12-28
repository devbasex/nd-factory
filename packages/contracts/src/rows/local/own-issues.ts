import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, issueTracker, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, uuid } from "../common.ts";
import { QUEUE_REASON_MAX, QUEUE_TITLE_MAX, queueItem, titleMissing } from "./session-queues.ts";

// 計画に無い自分の Issue / チケット（#2275。docs/nd-factory/detail/own-issues.md）

/** 1 回に返す Issue / チケットの数の上限。残りは、リポジトリごとの件数と一覧へのリンクにする */
export const OWN_ISSUES_MAX = 50;
/** 1 つのセッションで並ぶ読む頼みの数（自分が担当のものと、自分が起票したもの） */
export const OWN_ISSUES_READS = 2;
/** 1 つのセッションの、読むリポジトリの数の上限（セッションに伝えるプロジェクトのリポジトリの数と同じ） */
export const OWN_ISSUES_REPOSITORIES_MAX = 100;

// 本人がつないだ GitHub のアカウントの、数値の利用者 ID。名前（login）は変えられるので使わない
export const githubUserId = z.string().regex(/^[1-9]\d{0,19}$/);
const GITHUB_USERS_MAX = 10;
/** 本人がつないだ GitHub のアカウントの全部。nd ランタイムは、コンテナの gh のアカウントがこのどれかと同じときだけ読み、計画に入れる */
export const githubUserIds = z.array(githubUserId).min(1).max(GITHUB_USERS_MAX);

const webUrl = z.url({ protocol: /^https?$/ }).max(500);
const issueNumber = z.int().min(1);

// 読めない理由。not_linked は nd-factory に GitHub のアカウントをつないでいない、runtime_outdated は nd ランタイムが読む頼みを扱えない、
// not_running はセッションが動いていない、machine_offline はマシンとつながっていないか一時停止している（ここまでは API が決める）、
// signed_out はコンテナの gh がログインしていない、account_mismatch はコンテナの gh のアカウントがつないだアカウントと違う、unreachable は GitHub に届かない、other はほか
export const ownIssuesProblem = z.enum(["not_linked", "runtime_outdated", "not_running", "machine_offline", "signed_out", "account_mismatch", "unreachable", "other"]);
// 計画に無い理由。out_of_scope は流してよい範囲の外、repo_not_in_plan は計画に無いリポジトリ、repo_left は計画から外したリポジトリ（1 件だけ実行できる）
const outsideReason = z.enum(["out_of_scope", "repo_not_in_plan", "repo_left"]);

// リポジトリ 1 つ。tracker は管理先が GitHub でないときだけ付く。unread はそのリポジトリだけを読めなかった理由（Redmine の資格情報が無いなど）。
// rest は issues に載せなかった分の件数と、管理先の一覧へのリンク。at_least は、読む回数の上限に達して、件数がこれより多いかもしれない印
export const ownIssuesRepository = z.strictObject({
  github: githubRepo,
  tracker: issueTracker.optional(),
  unread: titleMissing.optional(),
  rest: z.strictObject({ count: z.int().min(1), url: webUrl, at_least: z.literal(true).optional() }).optional(),
});
/** 担当者 1 人の名前の長さと、1 つの Issue に載せる担当者の数の上限 */
export const OWN_ISSUES_ASSIGNEE_MAX = 100;
export const OWN_ISSUES_ASSIGNEES_MAX = 10;
// Issue / チケット 1 つ。reason は分からなければ null。assignees は担当者の名前で、自分が起票したものを読んだときだけ付く。空なら担当者がいない
export const ownIssue = z.strictObject({
  github: githubRepo,
  number: issueNumber,
  title: z.string().max(QUEUE_TITLE_MAX),
  url: webUrl,
  updated_at: utcDateTime,
  reason: outsideReason.nullable(),
  assignees: z.array(z.string().max(OWN_ISSUES_ASSIGNEE_MAX)).max(OWN_ISSUES_ASSIGNEES_MAX).optional(),
});
// 読んだ結果。problem があれば何も読んでいない。issues は更新の新しい順
export const ownIssuesFound = z.strictObject({
  problem: ownIssuesProblem.nullable(),
  repositories: z.array(ownIssuesRepository).max(OWN_ISSUES_REPOSITORIES_MAX),
  issues: z.array(ownIssue).max(OWN_ISSUES_MAX),
});
export type OwnIssuesFound = z.infer<typeof ownIssuesFound>;
/** 読めた分だけの結果の印。同じ頼みの続きの結果が後から届く */
export const ownIssuesMore = z.literal(true);

// 自分が起票し、自分が担当でないものを読む印（#3063）。無ければ、自分が担当のものを読む
export const ownIssuesAuthored = z.literal(true).optional();

// セッション 1 つの、最後の読む頼みと最後の結果の行（MACHINE#<マシン> / OWN_ISSUES#<セッションの ID>。自分が起票したものは、末尾に #AUTHORED を付けた別の行）。found の read_id が行の read_id と違うか、found に more があれば、頼みの結果を待っている。
// セッションを削除すると消す
export const ownIssuesRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  authored: ownIssuesAuthored,
  read_id: uuid,
  asked_at: utcDateTime,
  github_user_ids: githubUserIds,
  found: ownIssuesFound.extend({ read_id: uuid, at: utcDateTime, more: ownIssuesMore.optional() }).nullable(),
  expire_at: expireAt,
});
export type OwnIssuesRow = z.infer<typeof ownIssuesRow>;
export const ownIssuesKey = (row: Pick<OwnIssuesRow, "machine_id" | "session_id" | "authored">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `OWN_ISSUES#${row.session_id}${row.authored === true ? "#AUTHORED" : ""}` });
export const ownIssuesCodec = rowCodec({ latest: { version: 1, schema: ownIssuesRow }, writeVersion: 1, keyOf: ownIssuesKey });

/** セッション 1 つに残す、計画に入れる頼みの数の上限 */
export const QUEUE_ADDS_MAX = 20;
// 計画への入れ方。plan は計画に入れて、順番待ちの before の項目の前に置く（null は末尾。before がもう順番待ちに無ければ先頭）。
// run_once は、計画から外したリポジトリの 1 件だけを実行し、リポジトリを計画へ戻さない（並び順は持たない）
export const queueAddHow = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("plan"), before: queueItem.shape.name.nullable() }), z.strictObject({ kind: z.literal("run_once") })]);
// 計画に入れる頼み 1 つ。state は pending（待ち）・applied（NDF が受けた）・failed（断られた）で、problem は断られた理由（NDF の文か nd ランタイムの文）。at は state が変わった時刻
export const queueAdd = z.strictObject({
  add_id: uuid,
  github: githubRepo,
  tracker: z.enum(["github", "redmine"]),
  number: issueNumber,
  how: queueAddHow,
  github_user_ids: githubUserIds,
  state: z.enum(["pending", "applied", "failed"]),
  problem: z.string().max(QUEUE_REASON_MAX).nullable(),
  at: utcDateTime,
});
export type QueueAdd = z.infer<typeof queueAdd>;
