import { url } from "virtual:nd-browser-extension";
import { useExtensionOutdated } from "../../app/browser-extension.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";

/** 展開したときのフォルダーの名前にもなる */
const FILE_NAME = "nd-factory-chrome.zip";

function DownloadLink() {
  const { t } = useI18n();
  return (
    <a className="nd-inline" href={url} download={FILE_NAME}>
      {t("screens.me.browsers.guide.download")}
    </a>
  );
}

/**
 * 手元の Chrome の拡張機能が無いか、この nd-factory をまだ足していないときの案内。ページからはどちらかを見分けられないので、続けて書く。
 * lastKey は、登録の後にすること。無ければ、登録で終わる
 */
export function BrowserInstallGuide({ titleKey, lastKey }: { titleKey: MessageKey; lastKey?: MessageKey }) {
  const { t } = useI18n();
  return (
    <div data-part="install-guide">
      <p>{t(titleKey)}</p>
      <ol>
        <li>
          {t("screens.me.browsers.guide.unzip")} <DownloadLink />
        </li>
        <li>{t("screens.me.browsers.guide.load")}</li>
        <li>{t("screens.me.browsers.guide.use")}</li>
        {lastKey === undefined ? null : <li>{t(lastKey)}</li>}
      </ol>
    </div>
  );
}

/** 入っている拡張機能が配布中のものより古いときだけ出す、更新の手順 */
export function BrowserUpdateGuide() {
  const { t } = useI18n();
  if (!useExtensionOutdated()) return null;
  return (
    <div data-part="update-guide">
      <p>{t("screens.me.browsers.update.title")}</p>
      <ol>
        <li>
          {t("screens.me.browsers.guide.unzip")} <DownloadLink />
        </li>
        <li>{t("screens.me.browsers.update.replace")}</li>
        <li>{t("screens.me.browsers.update.reload")}</li>
        <li>{t("screens.me.browsers.update.reopen")}</li>
      </ol>
    </div>
  );
}
