import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { mfaConfirmationCodec, mfaConfirmationKey, mfaPhoneRequestKey, mfaRecoveryKey } from "@nd-factory/contracts/rows/mfa";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import type { HumanPrincipal } from "@nd-factory/core/auth";
import { cond, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { RowKey } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load } from "../projects/rows.ts";

// サインイン 1 回に結ぶ追加認証の行（docs/nd-factory/mfa.md の「保つ長さと単位」）を書く件と消す件。
// 消す件は、行の有無を読まずに、サインアウトや接続の確定と同じトランザクションで消す

type SignIn = Pick<HumanPrincipal, "cognitoSub" | "sessionId">;

export const signInRef = ({ cognitoSub, sessionId }: SignIn) => ({ cognito_sub: cognitoSub, session_id: sessionId });

/** 呼んだ本人のサインイン。多要素認証の操作は、認可が本人のログインだけを通す */
export function signInOf({ principal }: Pick<HandlerContext, "principal">): HumanPrincipal {
  if (principal.kind !== "human") throw new Error("多要素認証の操作に、本人でない主体が届いた");
  return principal;
}

/** 今のサインインを、その手段で確かめたばかりにする件 */
export async function confirmationWrite(ctx: HandlerContext, methodId: Id<"mfa">): Promise<TransactItem> {
  const me = signInOf(ctx);
  const at = ctx.clock.iso();
  const columns = { ...signInRef(me), user_id: me.userId, method_id: methodId, last_critical_at: at, expire_at: expireAtSeconds(Date.parse(at) + STEP_UP_LIFETIME_MS) };
  const read = await load(ctx.db, mfaConfirmationCodec, mfaConfirmationKey(signInRef(me)), "users");
  if (read === null) return putIfAbsent({ table: "users", item: rowToCreate(mfaConfirmationCodec, { ...columns, version: 1 }), onConflict: "rebuild" });
  return replaceRead({ table: "users", codec: mfaConfirmationCodec, read, next: { ...read.row, ...columns }, onConflict: "rebuild" });
}

// 行があってもなくても消えたことにする
const drop = (key: RowKey): TransactItem => ({ table: "users", op: "delete", key, condition: cond.or(cond.exists("pk"), cond.notExists("pk")), onConflict: "fail" });

/** 確認済みと、そのサインインが出したスマートフォンで確かめる依頼を消す。手元の Chrome をつないだとき */
export const dropStepUp = (signIn: SignIn): TransactItem[] => [drop(mfaConfirmationKey(signInRef(signIn))), drop(mfaPhoneRequestKey(signInRef(signIn)))];

/** 登録し直しの途中を消す。新しい手段を登録したとき */
export const dropRecovery = (signIn: SignIn): TransactItem => drop(mfaRecoveryKey(signInRef(signIn)));

/** 確認済み・出した依頼・登録し直しの途中を消す。サインアウトのとき */
export const dropSignInRows = (signIn: SignIn): TransactItem[] => [...dropStepUp(signIn), dropRecovery(signIn)];
