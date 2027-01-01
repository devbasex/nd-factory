import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { overwriteRow, type RowKey, uuid } from "../common.ts";
import { PURGE_PENDING } from "./purges.ts";

// 見張りの行（docs/nd-factory/detail/decisions.md の「見張りの行」）。食い違いとその扱いを持つ、PC ごとの 1 行。
// 依頼の題・文・答え・リポジトリの名前は入れない。数え方と段の決まりは front-check.ts にある

/** 対象と理由の名前。後から足した名前を知らない版も行を読めるよう、一覧で縛らない */
export const frontWord = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const milliseconds = z.int().min(0);

/** 食い違いの候補か、食い違い 1 つ */
const frontCandidate = z.object({
  target: frontWord,
  // 指す値（依頼の要約値か、文・回答の ID）
  ref: z.string().min(1).max(128),
  session_id: idOf("ses"),
  reason: frontWord,
  // 最後に見えた PR の先頭
  head: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
  first_seen_at: utcDateTime,
  // 最後に数えた時刻
  counted_at: utcDateTime,
  // 今の理由の時間と、入れ替わった理由の合計
  reason_ms: milliseconds,
  total_ms: milliseconds,
  // 接続が切れている・一時停止などで止めた、前の理由の時間
  resumes: z.object({ reason: frontWord, reason_ms: milliseconds }).optional(),
  // 続けて上限を超えた回数
  over_rounds: z.int().min(0),
  // 自動で直した回数
  fixes: z.int().min(0),
  // 頼む会話が終わっていたので、始め直した時刻。1 つの食い違いに 1 回だけにする
  restarted_at: utcDateTime.optional(),
  // 会話へ頼んだ時刻と相手
  asked: z.object({ at: utcDateTime, to: z.enum(["butler", "organizer"]) }).optional(),
  // 持ち主へ知らせた時刻
  noticed_at: utcDateTime.optional(),
});
export type FrontCandidate = z.infer<typeof frontCandidate>;
export const FRONT_CANDIDATES_MAX = 100;

/** 照らした記録 1 つ。題・名前・文・依頼を指す値は持たない。nd ランタイムが診断のログの front_checked に 1 行で残す */
export const frontRecord = z.object({
  record_id: uuid,
  session_id: idOf("ses"),
  target: frontWord,
  reason: frontWord,
  // 見つけた数・直した数・頼んだ数・知らせた数
  found: z.int().min(0),
  fixed: z.int().min(0),
  asked: z.int().min(0),
  noticed: z.int().min(0),
  // 食い違いの続いた長さ
  lasted_ms: milliseconds,
});
export const FRONT_RECORDS_MAX = 100;

/** 持ち主へ知らせるものの種類。offline は PC がつながっていない、outdated は nd ランタイムが古い、other は、セッションと会話の状態・計画と実行（front-states.ts）と、知らせる側の版が名前を知らない対象。ほかは食い違いの対象の名前と同じ */
export const frontNoticeKind = z.enum(["offline", "outdated", "request", "talk", "settled_request", "other"]);
export type FrontNoticeKind = z.infer<typeof frontNoticeKind>;
/** セッションの欄に出す、持ち主への知らせ 1 つ */
export const frontNotice = z.strictObject({ kind: frontNoticeKind, noticed_at: utcDateTime });
export type FrontNotice = z.infer<typeof frontNotice>;

// 上書き（MACHINE#<PC> / FRONTCHECK）。依頼を作る書き込みが、同じトランザクションで置いて版を進める。
// 待っているものも食い違いも古い nd ランタイムの控えも無くなれば、読んだときから版が変わっていないときだけ消す
export const frontWatchRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  user_id: idOf("usr"),
  // 待っている依頼か食い違いがある間だけ持ち、連絡の途絶えた PC を探す定期ジョブが索引 purge-pending で引く。片付けの印ではない
  purge_pending: z.literal(PURGE_PENDING).optional(),
  candidates: z.array(frontCandidate).max(FRONT_CANDIDATES_MAX).optional(),
  // PC がつながっていないことを持ち主へ知らせた時刻と、その途絶えの始まり（最後のハートビートの時刻）。つながり直すと始まりが変わるので、次の途絶えはまた知らせる
  offline_noticed: z.object({ since: utcDateTime, at: utcDateTime }).optional(),
  // 使える機能 front_check を知らせない古い nd ランタイムだと初めて見た時刻と、更新を持ち主へ知らせた時刻。新しくなれば消す
  outdated: z.object({ since: utcDateTime, noticed_at: utcDateTime.optional() }).optional(),
  // candidates に入れられず、次の回に回した件数
  candidates_remaining: z.int().min(1).optional(),
  // PC が受け取ったと返すまで送り直す記録
  records: z.array(frontRecord).max(FRONT_RECORDS_MAX).optional(),
});
export type FrontWatchRow = z.infer<typeof frontWatchRow>;
export const frontWatchKey = (row: Pick<FrontWatchRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "FRONTCHECK" });
export const frontWatchCodec = rowCodec({ latest: { version: 1, schema: frontWatchRow }, writeVersion: 1, keyOf: frontWatchKey });
