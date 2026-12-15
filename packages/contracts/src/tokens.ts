import { z } from "zod";
import { type IdKind, idOf, UUID_V7_PATTERN } from "./ids.ts";

// 委任と登録の token の形と、署名した JWT の主張の形。委任と登録の token は頭の後に行を区切りの鍵で強い整合で読むための 2 つの ID を置き、
// 最後に秘密の部分（32 バイトの base64url、43 字）を置く（docs/nd-factory/detail/api.md の「認証と主体」）

// Cognito のアプリのクライアントの token の寿命（ミリ秒）。refresh token はサインインから数え、ローテーションで延ばさない。
// スタックはすべてのアプリのクライアントの寿命をこの値で指定し、core はセッションの取り消しの行を残す長さをこの値から作る
export const REFRESH_TOKEN_LIFETIME_MS = 2_592_000_000; // 30 日
export const ACCESS_TOKEN_LIFETIME_MS = 900_000; // 15 分

const SECRET_PART = "[A-Za-z0-9_-]{43}";

// 委任と登録の token の頭。token を見分ける側（core の authenticate など）もこの値を使う
export const DELEGATION_TOKEN_PREFIX = "ndfd_";
export const MACHINE_TOKEN_PREFIX = "ndfm_";

function tokenPattern(prefix: string, first: IdKind, second: IdKind): RegExp {
  return new RegExp(`^${prefix}${first}_${UUID_V7_PATTERN}\\.${second}_${UUID_V7_PATTERN}\\.${SECRET_PART}$`);
}

// ndfd_<利用者の ID>.<委任の ID>.<秘密の部分>
export const delegationToken = z.string().regex(tokenPattern(DELEGATION_TOKEN_PREFIX, "usr", "dlg"));

// ndfm_<利用者の ID>.<マシンの ID>.<秘密の部分>（マシンは持ち主の利用者に登録する。チームの ID は持たない）
export const machineToken = z.string().regex(tokenPattern(MACHINE_TOKEN_PREFIX, "usr", "mch"));

// ndfr_<利用者の ID>.<マシンの ID>.<秘密の部分>（コマンド 1 つの登録の登録コード。画面が作り、10 分で 1 回だけ使える）
export const registrationCode = z.string().regex(tokenPattern("ndfr_", "usr", "mch"));

// nd-factory 自身が Ed25519 で署名する JWT（ランナー）の主張の形。発行するのはランナーの起こし（#6）で、
// 照らすのは core の authenticate（照らしの関数は core に置く）。両方が同じ形を読むよう、形はここだけに置く。
// aud（宛先）・exp（期限、UNIX の秒）・token_use（経路ごとの用途）・sub・project_id・generation を持つ。
// lane の語（宛先・用途・sub の ID の頭）は、ホステッドの 1 回の実行を指す。スプリントとレーンの廃止（#632）とは別の作りで、形はホステッドを作る #372 が決め直す。
// DB セットアップ関数は HTTP のルートを持たず非同期で呼ばれるため、token を持たない（#13 に合わせて外した）。
// 主張の追加（iat など）は拒まない。JSON Schema で表せる形だけで書く

export const RUNNER_AUDIENCE = "lane";

// ランナーの token の用途。引き換えの経路だけ exchange、ほかは実行の token の lane
export const RUNNER_TOKEN_USES = ["exchange", "lane"] as const;

const expiresAtSeconds = z.number();

// sub は実行の ID、generation は割り当ての世代の番号
export const runnerTokenClaims = z.object({
  aud: z.literal(RUNNER_AUDIENCE),
  exp: expiresAtSeconds,
  token_use: z.enum(RUNNER_TOKEN_USES),
  sub: idOf("lane"),
  project_id: idOf("prj"),
  generation: z.number().int(),
});

export type RunnerTokenClaims = z.infer<typeof runnerTokenClaims>;
