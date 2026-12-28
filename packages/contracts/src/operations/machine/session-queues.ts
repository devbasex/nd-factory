import { z } from "zod";
import { idOf } from "../../ids.ts";
import { OWN_ISSUES_REPOSITORIES_MAX, ownIssuesFound, ownIssuesMore, ownIssuesRow, QUEUE_REASON_MAX, queueAdd, queueOrder } from "../../rows/local.ts";
import { githubRepo } from "../../values.ts";

// 順番待ちの並び順の指示（#1580。session-queues.md の「順番待ちの並び順」）。API が応答に載せ、nd ランタイムが github の clone で `ndf supervisor --order` を打つ
export const queueOrderWanted = z.strictObject({ session_id: idOf("ses"), ...queueOrder.pick({ order_id: true, repo: true, github: true, names: true }).shape });
export type QueueOrderWanted = z.infer<typeof queueOrderWanted>;
// 打った結果。applied は NDF が受けた、failed は渡せなかった（text は理由。伏せてから切る）
export const queueOrderResult = z.strictObject({ session_id: idOf("ses"), order_id: queueOrder.shape.order_id, state: z.enum(["applied", "failed"]), text: z.string().max(QUEUE_REASON_MAX).nullable() });
export type QueueOrderResult = z.infer<typeof queueOrderResult>;

// 計画に無い自分の Issue / チケットを読む頼み（#2275。own-issues.md）。repositories はセッションのプロジェクトのリポジトリで、
// nd ランタイムはこの外を読まない。コンテナの gh のアカウントが github_user_ids のどれとも違えば、読んだものを捨てて account_mismatch を返す。
// authored（自分が起票したものを読む印）は、使える機能 authored_issues を知らせた nd ランタイムにだけ渡す
export const ownIssuesWanted = z.strictObject({ session_id: idOf("ses"), ...ownIssuesRow.pick({ read_id: true, github_user_ids: true, authored: true }).shape, repositories: z.array(githubRepo).min(1).max(OWN_ISSUES_REPOSITORIES_MAX) });
export type OwnIssuesWanted = z.infer<typeof ownIssuesWanted>;
// more は、読めた分だけを先に返した印。同じ read_id の結果がもう 1 度届くまで、API は頼みを待ちのまま残す
export const ownIssuesResult = z.strictObject({ session_id: idOf("ses"), read_id: ownIssuesRow.shape.read_id, found: ownIssuesFound, more: ownIssuesMore.optional() });
export type OwnIssuesResult = z.infer<typeof ownIssuesResult>;
// 計画に入れる頼み。how が plan なのにリポジトリが計画から外れているか、run_once なのに計画にあれば、nd ランタイムは打たずに failed で返す（頼んだ後に変わった）
export const queueAddWanted = z.strictObject({ session_id: idOf("ses"), ...queueAdd.pick({ add_id: true, github: true, tracker: true, number: true, how: true, github_user_ids: true }).shape });
export type QueueAddWanted = z.infer<typeof queueAddWanted>;
// 打った結果。applied は NDF が受けた、failed は断られた（text は理由。伏せてから切る）
export const queueAddResult = z.strictObject({ session_id: idOf("ses"), add_id: queueAdd.shape.add_id, state: z.enum(["applied", "failed"]), text: z.string().max(QUEUE_REASON_MAX).nullable() });
export type QueueAddResult = z.infer<typeof queueAddResult>;
