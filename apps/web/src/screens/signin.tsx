import type { WebConfig } from "@nd-factory/contracts/web-config";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { TopBar } from "../ui/top-bar.tsx";

type Idp = WebConfig["idps"][number];

const ACTION_KEYS: Record<Idp, MessageKey> = { google: "signin.idps.google", github: "signin.idps.github" };

// R1。選択肢は画面の設定の値の idps だけから出す。設定していない IdP は選べない。
// moved が真なら、画面の URL が変わり、サインインと通知の端末の追加をし直すことを案内する（#693）
export type SigninProps = { idps: readonly Idp[]; onSignin: (idp: Idp) => void; offline: boolean; moved?: boolean };

export function SigninScreen({ idps, onSignin, offline, moved = false }: SigninProps) {
  const { t } = useI18n();
  return (
    <section data-state="signin">
      <TopBar title={t("signin.title")} description={t("signin.description")} />
      {moved ? <p role="note">{t("signin.moved")}</p> : null}
      {idps.map((idp) => (
        <Button key={idp} variant="primary" needsConnection={offline} onClick={() => onSignin(idp)}>
          {t(ACTION_KEYS[idp])}
        </Button>
      ))}
    </section>
  );
}
