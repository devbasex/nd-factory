import type { OperationName } from "@nd-factory/contracts/operations";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { StepUpPorts } from "@nd-factory/core/step-up";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { createConfirmHandler } from "./confirmations.ts";
import { createMethodHandlers } from "./methods.ts";
import { createPasskeys } from "./passkeys.ts";
import { UNBUILT } from "./refusal.ts";

// 多要素認証のモジュール（docs/nd-factory/mfa.md の「API」）。パスキーと、手段の種類によらない処理がある。
// 認証アプリの確かめは #3714、控えのコードは #3715 が作る。それまでは、トグルが On でも断る

export { dropConfirmation } from "./sign-in-rows.ts";
export { createStepUpPorts } from "./step-up.ts";

type MfaOperationName = Extract<OperationName, `mfa_${string}`>;

type MfaModuleDeps = { readonly flags: Pick<FeatureFlags, "isOn">; readonly stepUp: StepUpPorts; readonly webOrigin: string; readonly log: Logger };

const unbuilt: Handler = async () => UNBUILT;

export function createMfaHandlers({ flags, stepUp, webOrigin, log }: MfaModuleDeps): Readonly<Record<MfaOperationName, Handler>> {
  const guarded = (handler: Handler): Handler => whenFlagOn(flags, "mfa", handler);
  const passkeys = createPasskeys({ webOrigin, log });
  const methods = createMethodHandlers({ stepUp, passkeys });
  return {
    "mfa_methods.list": guarded(methods.list),
    "mfa_challenges.create": guarded(methods.challenge),
    "mfa_methods.create": guarded(methods.create),
    "mfa_methods.update": guarded(methods.update),
    "mfa_methods.delete": guarded(methods.remove),
    "mfa_recovery_codes.create": guarded(unbuilt),
    "mfa_confirmations.create": guarded(createConfirmHandler({ stepUp, passkeys })),
    "mfa_recoveries.create": guarded(unbuilt),
  };
}
