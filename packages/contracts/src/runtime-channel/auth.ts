import { z } from "zod";
import { idOf } from "../ids.ts";
import { sessionHandoffDocument, sharedDocumentPlace } from "../operations/machine-endpoint.ts";
import { authLoginProblem, authUrl, authUserCode, consultationDiff, NDF_AUTHS_MAX, ndfAccountName, ndfAuthKind, ndfAuthStatus, SESSION_HANDOFFS_MAX } from "../rows/local.ts";

// 通り道の形のうち、認証と文書の範囲。引継ぎ文書・共有文書・相談の差分・クラウドの証明の入れ替えと、NDF の認証（ログイン・状態・認証を外す）の仕事と、その下で使う操作

const session = { session_id: idOf("ses") };
const login = { login_id: idOf("aul") };
// デバイスの形（URL とコードを出し、相手のサービスでの許可を待つ）でログインする認証
const deviceKind = ndfAuthKind.exclude(["claude"]);
export type DeviceKind = z.infer<typeof deviceKind>;

// NDF の認証の 1 段の結果。problem は、フロントへ返す失敗の種類（できたら null）。trouble は、調べるために記録へ残す理由のコード
const authStep = z.strictObject({ problem: authLoginProblem.nullable(), trouble: z.string().regex(/^[a-z_]{1,80}$/).nullable() });
export type AuthStep = z.infer<typeof authStep>;

export const JOBS = {
  // hook が写した引継ぎ文書を読む。too_large は、大きさか数の上限で写さなかった数。complete は、一覧が全部でない（写さなかったものか、読めないものがある）ときだけ false。まだ無いか読めなければ null
  read_handoffs: { params: z.strictObject(session), result: z.strictObject({ handoffs: z.array(sessionHandoffDocument).max(SESSION_HANDOFFS_MAX), too_large: z.int().min(0), complete: z.literal(false).optional() }).nullable() },
  // 共有文書の置き場と `nd-doc` を置く。place が null なら消す。できたら真
  // 結果は置く手順の終了コード（0 なら置けた）。断られたか、終わらなければ null
  place_documents: { params: z.strictObject({ ...session, place: sharedDocumentPlace.nullable() }), result: z.int().nullable() },
  // 相談の、push していない差分を作る。差分が無ければ diff が null。相談でないか読めなければ、全体が null
  read_consultation_diff: { params: z.strictObject(session), result: z.strictObject({ diff: consultationDiff.nullable() }).nullable() },
  // クラウドの 1 時間の証明を、本体が受け取ったもの（received）に入れ替えるか、空にする（none）。値は載せない。できたら真
  renew_cloud_tokens: { params: z.strictObject({ ...session, tokens: z.enum(["received", "none"]) }), result: z.boolean() },

  // Claude アカウントのログインの 1 段目。待ちのコンテナを起こし、認可の URL を読む。url は、できたときだけ入る
  auth_login_url: { params: z.strictObject({ ...login, account: ndfAccountName }), result: authStep.extend({ url: authUrl.nullable() }) },
  // 2 段目。本体が開いた認証コードを、1 段目の待ちへ渡す
  auth_login_code: { params: z.strictObject({ ...login, account: ndfAccountName, code: z.string().max(65_535) }), result: authStep },
  // デバイスの形のログインを始める。始められなければ失敗する。CLI は始めた側だけが持つので、auth_device_wait は同じ側に頼む
  auth_device_open: { params: z.strictObject({ ...login, kind: deviceKind }), result: z.null() },
  // URL とコードが出るか、CLI が終わるまで待つ。しばらく何も無ければ、end が null のまま返る。end の code は CLI の終了コードで、分からなければ null
  auth_device_wait: {
    params: z.strictObject(login),
    result: z.strictObject({ waiting: z.strictObject({ url: authUrl, user_code: authUserCode }).nullable(), end: z.strictObject({ code: z.int().nullable() }).nullable() }),
  },
  // ログインの CLI とコンテナを止める。もう無くてもよい
  auth_login_stop: { params: z.strictObject(login), result: z.null() },
  // 認証を 1 つ外す
  auth_logout: { params: z.strictObject({ kind: ndfAuthKind, account: ndfAccountName.nullable() }), result: authStep },
  // 認証の状態を読む。イメージがまだ無いか、読めなければ null
  read_auth_statuses: { params: z.strictObject({}), result: z.strictObject({ statuses: z.array(ndfAuthStatus).max(NDF_AUTHS_MAX).nullable() }) },
} as const;

export const OPERATIONS = [
  // ログインの待ちのコンテナを、本体のひな形で起こす。同じログインの残りは先に消す
  z.strictObject({ name: z.literal("login_container_create"), ...login }),
  // 待ちのコンテナの中で、ログインの 1 段目（claude-url）か 2 段目（claude-code）を打つ。input は、2 段目が標準入力で受ける認証コード。結果は commandOutcome
  z.strictObject({ name: z.literal("login_container_exec"), ...login, command: z.enum(["claude-url", "claude-code"]), account: ndfAccountName, input: z.string().max(65_536).optional() }),
  // 待ちのコンテナを消す。login_id が null なら、このマシンに残っているものをすべて消す
  z.strictObject({ name: z.literal("login_container_remove"), login_id: idOf("aul").nullable() }),
  // デバイスの形のログインの CLI を、認証ボリュームだけをマウントした一時のコンテナで起こし、出力を開いたままにする。同じログインの残りは先に消す。
  // 結果は streamOpened。読む・書く・閉じるのは session_stream_* で行い、読み終わりに終了コードが付く。閉じると、コンテナも消す
  z.strictObject({ name: z.literal("login_device_open"), ...login, kind: deviceKind }),
  // 認証の状態を読む・認証を 1 つ外す手順を、一時のコンテナで打つ。結果は commandOutcome。状態は、イメージがまだ無ければ null
  z.strictObject({ name: z.literal("auth_status") }),
  z.strictObject({ name: z.literal("auth_logout"), kind: ndfAuthKind, account: ndfAccountName.nullable() }),
] as const;
