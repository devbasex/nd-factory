import { z } from "zod";
import { idOf } from "../ids.ts";
import { sessionHandoffDocument, sharedDocumentPlace } from "../operations/machine-endpoint.ts";
import { consultationDiff, ndfAccountName, SESSION_HANDOFFS_MAX } from "../rows/local.ts";

// 通り道の形のうち、認証と文書の範囲。引継ぎ文書・共有文書・相談の差分・クラウドの証明の入れ替えの仕事と、Claude アカウントのログインの待ちのコンテナの操作

const session = { session_id: idOf("ses") };

export const JOBS = {
  // hook が写した引継ぎ文書を読む。too_large は、大きさか数の上限で写さなかった数。まだ無いか読めなければ null
  read_handoffs: { params: z.strictObject(session), result: z.strictObject({ handoffs: z.array(sessionHandoffDocument).max(SESSION_HANDOFFS_MAX), too_large: z.int().min(0) }).nullable() },
  // 共有文書の置き場と `nd-doc` を置く。place が null なら消す。できたら真
  // 結果は置く手順の終了コード（0 なら置けた）。断られたか、終わらなければ null
  place_documents: { params: z.strictObject({ ...session, place: sharedDocumentPlace.nullable() }), result: z.int().nullable() },
  // 相談の、push していない差分を作る。差分が無ければ diff が null。相談でないか読めなければ、全体が null
  read_consultation_diff: { params: z.strictObject(session), result: z.strictObject({ diff: consultationDiff.nullable() }).nullable() },
  // クラウドの 1 時間の証明を、本体が受け取ったもの（received）に入れ替えるか、空にする（none）。値は載せない。できたら真
  renew_cloud_tokens: { params: z.strictObject({ ...session, tokens: z.enum(["received", "none"]) }), result: z.boolean() },
} as const;

export const OPERATIONS = [
  // ログインの待ちのコンテナを、本体のひな形で起こす。同じログインの残りは先に消す
  z.strictObject({ name: z.literal("login_container_create"), login_id: idOf("aul") }),
  // 待ちのコンテナの中で、ログインの 1 段目（claude-url）か 2 段目（claude-code）を打つ。input は、2 段目が標準入力で受ける認証コード。結果は commandOutcome
  z.strictObject({ name: z.literal("login_container_exec"), login_id: idOf("aul"), command: z.enum(["claude-url", "claude-code"]), account: ndfAccountName, input: z.string().max(65_536).optional() }),
  // 待ちのコンテナを消す。login_id が null なら、このマシンに残っているものをすべて消す
  z.strictObject({ name: z.literal("login_container_remove"), login_id: idOf("aul").nullable() }),
] as const;
