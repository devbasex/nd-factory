import { type ReactNode, useContext } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";

// 無くした・壊れた PC の切り離し（docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。オフラインの PC の「この PC を切り離す」と、切り離した後に本人が行う残りの手順。
// PC に届かないので、登録の解除はサーバーの側だけで行う。PC に残ったログインは、発行元のページで本人が外す

/** 切り離した PC の名前と、そのセッションに渡したシークレットの名前（値は無い） */
export type DetachedMachine = { readonly name: string; readonly secretNames: readonly string[] };

type SignOut = { readonly id: "claude" | "github" | "codex" | "aws" | "google"; readonly urls: readonly string[] };
// ログインを外す所。発行元のページなので、外のリンクで開く
const SIGN_OUTS: readonly SignOut[] = [
  { id: "claude", urls: ["https://claude.ai/settings"] },
  { id: "github", urls: ["https://github.com/settings/sessions", "https://github.com/settings/applications"] },
  { id: "codex", urls: ["https://chatgpt.com/#settings/Security"] },
  { id: "aws", urls: ["https://console.aws.amazon.com/iam/"] },
  { id: "google", urls: ["https://myaccount.google.com/connections"] },
];

/** オフラインの PC の「この PC を切り離す」。つながっている PC の分は connected-detach.tsx が出す */
export function DetachButton({ machine, online, busy, onPress }: { machine: ListRow<"machines.list">; online: boolean; busy: boolean; onPress: () => void }) {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("machine_detach") === true;
  if (!isOn || machine.state !== "offline") return null;
  return (
    <div data-part="machine-detach">
      <p className="nd-note">{t("local.detach.lead")}</p>
      <Button needsConnection={!online} disabled={busy} onClick={onPress}>
        {t("local.detach.button")}
      </Button>
    </div>
  );
}

const Step = ({ textKey, children }: { textKey: MessageKey; children?: ReactNode }) => {
  const { t } = useI18n();
  return (
    <li>
      {t(textKey)}
      {children}
    </li>
  );
};

/** 切り離した後の残りの手順。登録を解除した PC は一覧から消えるので、閉じるまでページの上に出す */
export function DetachedSteps({ detached, onClose }: { detached: DetachedMachine; onClose: () => void }) {
  const { t } = useI18n();
  const { name, secretNames } = detached;
  return (
    <section data-part="machine-detached" aria-label={t("local.detach.steps.title", { name })}>
      <p role="status">
        <strong>{t("local.detach.steps.title", { name })}</strong>
      </p>
      <p>{t("local.detach.steps.lead")}</p>
      <ol>
        {SIGN_OUTS.map(({ id, urls }) => (
          <Step key={id} textKey={`local.detach.steps.${id}`}>
            {urls.map((url) => (
              <p key={url}>
                <a href={url} target="_blank" rel="noopener noreferrer">
                  {url.replace("https://", "")}
                </a>
              </p>
            ))}
          </Step>
        ))}
        {secretNames.length === 0 ? (
          <Step textKey="local.detach.steps.noSecrets" />
        ) : (
          <Step textKey="local.detach.steps.secrets">
            <ul data-part="detached-secrets">
              {secretNames.map((secret) => (
                <li key={secret}>
                  <code>{secret}</code>
                </li>
              ))}
            </ul>
            <p>
              <Link to={`${routePath("R14")}?item=secrets`} target="_blank">
                {t("local.detach.steps.openSecrets")}
              </Link>
            </p>
          </Step>
        )}
      </ol>
      <p className="nd-note">{t("local.detach.steps.found")}</p>
      <Button onClick={onClose}>{t("local.detach.steps.close")}</Button>
    </section>
  );
}
