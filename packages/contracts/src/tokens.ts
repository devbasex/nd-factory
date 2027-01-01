import { z } from "zod";
import { type IdKind, UUID_V7_PATTERN } from "./ids.ts";

// 委任と登録の token の形と、署名した JWT の主張の形。委任と登録の token は頭の後に行を区切りの鍵で強い整合で読むための 2 つの ID を置き、
// 最後に秘密の部分（32 バイトの base64url、43 字）を置く（docs/nd-factory/detail/api.md の「認証と主体」）

// Cognito のアプリのクライアントの token の寿命（ミリ秒）。refresh token はサインインから数え、ローテーションで延ばさない。
// スタックはすべてのアプリのクライアントの寿命をこの値で指定し、core はセッションの取り消しの行を残す長さをこの値から作る
export const REFRESH_TOKEN_LIFETIME_MS = 2_592_000_000; // 30 日
export const ACCESS_TOKEN_LIFETIME_MS = 900_000; // 15 分

// 追加認証を求めない長さ（ミリ秒）。最後の重要な操作から数える（docs/nd-factory/mfa.md の「保つ長さと単位」）
export const STEP_UP_LIFETIME_MS = 7_200_000; // 2 時間

// 控えのコードを使ってから、新しい手段を登録し直せる長さ（ミリ秒。docs/nd-factory/mfa.md の「手段をすべて失ったとき」）
export const MFA_RECOVERY_LIFETIME_MS = 900_000; // 15 分

// ミッションの証明の寿命（ミリ秒）
export const MISSION_TOKEN_LIFETIME_MS = 3_600_000; // 1 時間
export const CONNECTOR_PROOF_LIFETIME_MS = 3_600_000; // 1 時間

const SECRET_PART = "[A-Za-z0-9_-]{43}";

// 委任・登録・ミッションの証明の token の頭。token を見分ける側（core の authenticate など）もこの値を使う
export const DELEGATION_TOKEN_PREFIX = "ndfd_";
export const MACHINE_TOKEN_PREFIX = "ndfm_";
export const MISSION_TOKEN_PREFIX = "ndfs_";

function tokenPattern(prefix: string, first: IdKind, second: IdKind): RegExp {
  return new RegExp(`^${prefix}${first}_${UUID_V7_PATTERN}\\.${second}_${UUID_V7_PATTERN}\\.${SECRET_PART}$`);
}

// ndfd_<利用者の ID>.<委任の ID>.<秘密の部分>
export const delegationToken = z.string().regex(tokenPattern(DELEGATION_TOKEN_PREFIX, "usr", "dlg"));

// ndfm_<利用者の ID>.<マシンの ID>.<秘密の部分>（マシンは持ち主の利用者に登録する。チームの ID は持たない）
export const machineToken = z.string().regex(tokenPattern(MACHINE_TOKEN_PREFIX, "usr", "mch"));

// ndfs_<利用者の ID>.<セッションの ID>.<秘密の部分>（ミッションの証明。docs/nd-factory/mission-freedom.md の「ミッションの証明」）
export const missionToken = z.string().regex(tokenPattern(MISSION_TOKEN_PREFIX, "usr", "ses"));

// ndfr_<利用者の ID>.<マシンの ID>.<秘密の部分>（コマンド 1 つの登録の登録コード。フロントが作り、10 分で 1 回だけ使える）
export const registrationCode = z.string().regex(tokenPattern("ndfr_", "usr", "mch"));
