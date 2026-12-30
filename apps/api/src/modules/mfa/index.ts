import type { ItemOf } from "@nd-factory/contracts/operation";
import type { Operation, OperationName } from "@nd-factory/contracts/operations";
import type { Handler } from "@nd-factory/core/dispatch";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { UNBUILT } from "./refusal.ts";
import { totpVerifier } from "./totp.ts";

// 多要素認証のモジュール（docs/nd-factory/mfa.md の「API」）。今は、追加認証の判定が読む行と、呼び出しの口だけがある。
// パスキー・一覧・名前・削除は #3713、認証アプリは #3714、控えのコードは #3715 が作る。それまでは、トグルが On でも断る

export { dropConfirmation } from "./sign-in-rows.ts";
export { createStepUpPorts } from "./step-up.ts";

type MfaOperationName = Extract<OperationName, `mfa_${string}`>;
type ConfirmItem = ItemOf<Extract<Operation, { name: "mfa_confirmations.create" }>>;

const unbuilt: Handler = async () => UNBUILT;

/** 認証アプリのコードは確かめ役に渡す。確かめが通った後の、確認済みにする処理はまだ無いので、どの答えでも断る */
const confirmHandler: Handler = async (raw, ctx) => {
  const item = raw as ConfirmItem;
  if (item.kind !== "totp") return UNBUILT;
  const checked = await totpVerifier.checkRegistered(ctx, item.code);
  return checked.ok ? UNBUILT : checked.output;
};

export function createMfaHandlers(flags: Pick<FeatureFlags, "isOn">): Readonly<Record<MfaOperationName, Handler>> {
  const guarded = (handler: Handler): Handler => whenFlagOn(flags, "mfa", handler);
  return {
    "mfa_methods.list": guarded(unbuilt),
    "mfa_challenges.create": guarded(unbuilt),
    "mfa_methods.create": guarded(unbuilt),
    "mfa_methods.update": guarded(unbuilt),
    "mfa_methods.delete": guarded(unbuilt),
    "mfa_recovery_codes.create": guarded(unbuilt),
    "mfa_confirmations.create": guarded(confirmHandler),
    "mfa_recoveries.create": guarded(unbuilt),
  };
}
