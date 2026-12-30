import { mfaConfirmationKey, mfaRecoveryKey } from "@nd-factory/contracts/rows/mfa";
import type { HumanPrincipal } from "@nd-factory/core/auth";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { RowKey } from "@nd-factory/core/db";

// サインイン 1 回に結ぶ追加認証の行（docs/nd-factory/mfa.md の「保つ長さと単位」）を消す件。
// 行の有無を読まずに、サインアウトや接続の確定と同じトランザクションで消す

type SignIn = Pick<HumanPrincipal, "cognitoSub" | "sessionId">;

export const signInRef = ({ cognitoSub, sessionId }: SignIn) => ({ cognito_sub: cognitoSub, session_id: sessionId });

// 行があってもなくても消えたことにする
const drop = (key: RowKey): TransactItem => ({ table: "users", op: "delete", key, condition: cond.or(cond.exists("pk"), cond.notExists("pk")), onConflict: "fail" });

/** 確認済みを消す。手元の Chrome をつないだとき */
export const dropConfirmation = (signIn: SignIn): TransactItem => drop(mfaConfirmationKey(signInRef(signIn)));

/** 確認済みと、登録し直しの途中を消す。サインアウトのとき */
export const dropSignInRows = (signIn: SignIn): TransactItem[] => [dropConfirmation(signIn), drop(mfaRecoveryKey(signInRef(signIn)))];
