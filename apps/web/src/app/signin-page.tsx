import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { SigninScreen } from "../screens/signin.tsx";
import type { BootState, IdpError } from "./boot.ts";

// IdP か Cognito が断って戻したときに、サインインのページに出す理由（#1157）
const IDP_ERROR_KEYS: Record<IdpError, MessageKey> = { denied: "signin.idpError.denied", other: "signin.idpError.other" };

// サインインのページ。起動の状態にある告知（確定できなかった・IdP の側の誤り・移ってきた）とやり直しだけを出す
export function Signin({ state, online }: { state: Extract<BootState, { kind: "signin" }>; online: boolean }) {
  const { t } = useI18n();
  return (
    <SigninScreen
      idps={state.idps}
      offline={!online}
      moved={state.moved === true}
      onSignin={(idp) => void state.signin(idp)}
      {...(state.restart === undefined ? {} : { onRestart: () => void state.restart?.() })}
    >
      {state.failed ? <p role="alert">{t("signin.failed")}</p> : null}
      {state.idpError === undefined ? null : (
        <p role="alert" data-part="idp-error">
          {t(IDP_ERROR_KEYS[state.idpError])}
        </p>
      )}
    </SigninScreen>
  );
}
