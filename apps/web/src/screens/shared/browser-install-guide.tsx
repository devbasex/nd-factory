import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";

const INSTALL_GUIDE = "https://github.com/devbasex/nd-factory/blob/main/docs/operations/browser-extension.md";

/** 手元の Chrome の拡張機能が無いか、この nd-factory をまだ足していないときの案内。ページからはどちらかを見分けられないので、続けて書く。lastKey は、足した後にすること */
export function BrowserInstallGuide({ titleKey, lastKey }: { titleKey: MessageKey; lastKey: MessageKey }) {
  const { t } = useI18n();
  return (
    <div data-part="install-guide">
      <p>{t(titleKey)}</p>
      <ol>
        <li>
          {t("screens.me.browsers.guide.install")}{" "}
          <a className="nd-inline" href={INSTALL_GUIDE} target="_blank" rel="noopener noreferrer">
            {t("screens.me.browsers.guide.open")}
          </a>
        </li>
        <li>{t("screens.me.browsers.guide.use")}</li>
        <li>{t(lastKey)}</li>
      </ol>
    </div>
  );
}
