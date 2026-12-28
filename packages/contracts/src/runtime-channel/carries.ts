import { z } from "zod";
import { idOf } from "../ids.ts";
import { SESSION_CARRY_RECIPIENTS_MAX } from "../rows/local.ts";
import { CARRY_PARTS, CARRY_REFUSALS, carryFacts, carryOmitted, carryRestored } from "../session-carry.ts";

// 通り道の形のうち、別の PC で再開するためのコピーの範囲（docs/nd-factory/session-move.md の「本体とコンテナの分け方」）。
// 本体が付けた番号で始め、終わるまで同じ側に頼む。受け取りキーの秘密鍵は、仕事にも操作にも載せない

const carryId = z.int().min(1);
// 1 回に運ぶ中身（base64）
const chunk = z.base64().max(1_400_000);
const part = z.enum(CARRY_PARTS);
// まだ答えられない。もう一度頼む
const waiting = z.strictObject({ state: z.literal("waiting") });
const refused = z.strictObject({ state: z.literal("refused"), reason: z.enum(CARRY_REFUSALS) });

const sealRead = z.discriminatedUnion("state", [
  waiting,
  refused,
  // 暗号文の続き。最初の分を終えてから、後の分に移る
  z.strictObject({ state: z.literal("data"), part, data: chunk }),
  // 2 つの分とも終わった。分ごとの、外したもの
  z.strictObject({ state: z.literal("sealed"), omitted: z.strictObject({ first: z.array(carryOmitted), rest: z.array(carryOmitted) }) }),
]);
export type CarrySealRead = z.infer<typeof sealRead>;
const restoreRead = z.discriminatedUnion("state", [waiting, refused, z.strictObject({ state: z.literal("restored"), restored: carryRestored })]);
export type CarryRestoreRead = z.infer<typeof restoreRead>;
// 暗号文は 2 回送る。check は壊れていないかを終わりまで確かめるだけで、restore で作業場所へ戻す
const pass = z.enum(["check", "restore"]);
export type CarryRestorePass = z.infer<typeof pass>;

export const JOBS = {
  // 止まったセッションの中身をまとめ、宛先の公開鍵で暗号化し始める
  carry_seal_open: { params: z.strictObject({ carry_id: carryId, facts: carryFacts, recipients: z.array(z.string().min(1).max(4_096)).min(1).max(SESSION_CARRY_RECIPIENTS_MAX) }), result: z.null() },
  carry_seal_read: { params: z.strictObject({ carry_id: carryId }), result: sealRead },
  // 受け取ったコピーを戻し始める。file_key は、このコピー 1 つだけを開ける鍵（age の file key。base64）
  carry_restore_open: { params: z.strictObject({ carry_id: carryId, part, facts: carryFacts, file_key: z.base64().length(24) }), result: z.null() },
  // 暗号文の続きを渡す。受け取れるまで答えない。over が真なら、もう受けないので、結果を読む
  carry_restore_write: { params: z.strictObject({ carry_id: carryId, pass, data: chunk, end: z.boolean() }), result: z.strictObject({ over: z.boolean() }) },
  carry_restore_read: { params: z.strictObject({ carry_id: carryId }), result: restoreRead },
  // 途中ならやめさせ、一時のコンテナが無くなるか、戻すコマンドを止めるまで待つ。終わった後も 1 回頼む
  carry_close: { params: z.strictObject({ carry_id: carryId }), result: z.null() },
} as const;

const session = { session_id: idOf("ses") };

export const OPERATIONS = [
  // 止まったセッションのコピーをまとめる一時のコンテナを、本体のひな形で作り直す。イメージ・マウント・ネットワークは選べない
  z.strictObject({ name: z.literal("carry_container_create"), ...session }),
  // 一時のコンテナの中で中身をまとめる。結果は commandOutcome
  z.strictObject({ name: z.literal("carry_container_pack"), facts: carryFacts }),
  // まとめた中身を読み始める。続きは session_stream_read で読む。file は、まとめた答えにあるもの
  z.strictObject({ name: z.literal("carry_container_read"), ...session, file: z.string().regex(/^\/tmp\/nd-carry-[A-Za-z0-9]{1,16}\/(?:first|rest)\.tar\.zst$/) }),
  z.strictObject({ name: z.literal("carry_container_remove"), ...session }),
] as const;
