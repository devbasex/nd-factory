import type { OperationName } from "@nd-factory/contracts/operations";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { StepUpPorts } from "@nd-factory/core/step-up";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import type { DirectCipher } from "../secrets/encrypt.ts";
import { createConfirmHandler } from "./confirmations.ts";
import { createMethodHandlers } from "./methods.ts";
import { createPasskeys } from "./passkeys.ts";
import { createRecoveryHandlers } from "./recovery.ts";
import { createTotpVerifier } from "./totp.ts";

// 多要素認証のモジュール（docs/nd-factory/mfa.md の「API」）。パスキーと認証アプリ、手段の種類によらない処理、控えのコードがある

export { dropConfirmation } from "./sign-in-rows.ts";
export { createStepUpPorts } from "./step-up.ts";

type MfaOperationName = Extract<OperationName, `mfa_${string}`>;

type MfaModuleDeps = { readonly flags: Pick<FeatureFlags, "isOn">; readonly stepUp: StepUpPorts; readonly webOrigin: string; readonly cipher: DirectCipher; readonly log: Logger };

export function createMfaHandlers({ flags, stepUp, webOrigin, cipher, log }: MfaModuleDeps): Readonly<Record<MfaOperationName, Handler>> {
  const guarded = (handler: Handler): Handler => whenFlagOn(flags, "mfa", handler);
  const passkeys = createPasskeys({ webOrigin, log });
  const totp = createTotpVerifier({ webOrigin, cipher });
  const methods = createMethodHandlers({ stepUp, passkeys, totp });
  const recovery = createRecoveryHandlers({ stepUp });
  return {
    "mfa_methods.list": guarded(methods.list),
    "mfa_challenges.create": guarded(methods.challenge),
    "mfa_methods.create": guarded(methods.create),
    "mfa_methods.update": guarded(methods.update),
    "mfa_methods.delete": guarded(methods.remove),
    "mfa_recovery_codes.create": guarded(recovery.recreate),
    "mfa_confirmations.create": guarded(createConfirmHandler({ stepUp, passkeys, totp })),
    "mfa_recoveries.create": guarded(recovery.recover),
  };
}
