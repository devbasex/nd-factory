import { useEffect, useState } from "react";
import { url } from "virtual:nd-browser-extension";
import { askReload, useExtensionOutdated } from "../../app/browser-extension.ts";
import { canWriteFolder, type ExtensionFolder, forgetFolder, pickFolder, rememberedFolder, rememberFolder, writeExtension } from "../../app/extension-folder.ts";
import type { ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { holdingSwitch } from "../../ui/draft.ts";
import { STORE_ITEM_ID } from "./store-item.ts";

/** Chrome ウェブストアの、この拡張機能のページ */
const STORE_URL = `https://chromewebstore.google.com/detail/${STORE_ITEM_ID}`;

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
 * 押した結果。foreign は別のフォルダーを選んだ、failed は書けなかった、otherFolder は Chrome が読み込んでいるのが別のフォルダー、manual は自分で読み込み直せない古い拡張機能
 */
type Result = "foreign" | "failed" | "reloading" | "waiting" | "otherFolder" | "manual";
const RELOADS = { now: "reloading", disconnected: "waiting", unchanged: "otherFolder" } as const;

/** 拡張機能のフォルダーに書く。`folder` は前に選んだもので、無ければ null、読み終えるまで undefined */
function useFolderWrite({ download }: Pick<ScreenIo, "download">) {
  const writable = canWriteFolder() && download !== undefined;
  const [folder, setFolder] = useState<ExtensionFolder | null>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (writable) void rememberedFolder().then(setFolder, () => setFolder(null));
  }, [writable]);

  const forget = async () => {
    setFolder(null);
    await forgetFolder().catch(() => undefined);
  };
  const write = async (target: ExtensionFolder): Promise<Result> => {
    if ((await writeExtension(target, download!)) === "foreign") {
      await forget();
      return "foreign";
    }
    setFolder(target);
    // 覚えられなくても、次に選び直せばよい
    await rememberFolder(target).catch(() => undefined);
    const when = await askReload();
    if (when === "unchanged") await forget();
    return when === null ? "manual" : RELOADS[when];
  };
  /** `target` に書く。null なら選ばせる */
  const press = async (target: ExtensionFolder | null) => {
    setResult(null);
    setBusy(true);
    try {
      await holdingSwitch(async () => {
        const picked = target ?? (await pickFolder());
        if (picked !== null) setResult(await write(picked));
      });
    } catch {
      setResult("failed");
    } finally {
      setBusy(false);
    }
  };
  return { writable, folder, disabled: busy || folder === undefined, result, press };
}

const UPDATE_RESULTS = {
  foreign: "screens.me.browsers.update.foreign",
  failed: "screens.me.browsers.update.failed",
  reloading: "screens.me.browsers.update.reloading",
  waiting: "screens.me.browsers.update.waiting",
  otherFolder: "screens.me.browsers.update.otherFolder",
  manual: "screens.me.browsers.update.manual",
} as const satisfies Record<Result, MessageKey>;

function ResultNote({ result }: { result: Result | null }) {
  const { t } = useI18n();
  if (result === null) return null;
  const isError = result === "foreign" || result === "failed" || result === "otherFolder";
  return (
    <p className={isError ? "nd-error" : "nd-note"} role={isError ? "alert" : "status"}>
      {t(UPDATE_RESULTS[result])}
    </p>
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
          {t("screens.me.browsers.guide.store")}{" "}
          <a className="nd-inline" href={STORE_URL} target="_blank" rel="noopener noreferrer">
            {t("screens.me.browsers.guide.openStore")}
          </a>
          <p className="nd-note">{t("screens.me.browsers.guide.warning")}</p>
        </li>
        <li>{t("screens.me.browsers.guide.use")}</li>
        {lastKey === undefined ? null : <li>{t(lastKey)}</li>}
      </ol>
    </div>
  );
}

/** フォルダーから読み込んだ拡張機能が、配布中のものより古いときだけ出す、更新の案内。新しくなると消える */
export function BrowserUpdateGuide({ io }: { io: Pick<ScreenIo, "download"> }) {
  return useExtensionOutdated() ? <UpdateGuide io={io} /> : null;
}

function UpdateGuide({ io }: { io: Pick<ScreenIo, "download"> }) {
  const { t } = useI18n();
  const { writable, folder, disabled, result, press } = useFolderWrite(io);
  return (
    <div data-part="update-guide">
      <p>{t("screens.me.browsers.update.title")}</p>
      {writable ? (
        <>
          {folder === null ? (
            <p>
              {t("screens.me.browsers.update.first")} {t("screens.me.browsers.update.where")}
            </p>
          ) : null}
          <Button variant="primary" disabled={disabled} onClick={() => void press(folder ?? null)}>
            {t(folder === null ? "screens.me.browsers.update.pick" : "screens.me.browsers.update.run")}
          </Button>
          <ResultNote result={result} />
          {result === "manual" ? (
            <Button disabled={disabled} onClick={() => void press(null)}>
              {t("screens.me.browsers.update.repick")}
            </Button>
          ) : null}
        </>
      ) : null}
      {!writable || result === "failed" ? <ZipUpdate /> : null}
      <p className="nd-note">{t("screens.me.browsers.update.toStore")}</p>
    </div>
  );
}

function ZipUpdate() {
  const { t } = useI18n();
  return (
    <ol>
      <li>
        {t("screens.me.browsers.guide.unzip")} <DownloadLink />
      </li>
      <li>
        {t("screens.me.browsers.update.replace")} {t("screens.me.browsers.update.where")}
      </li>
      <li>{t("screens.me.browsers.update.reload")}</li>
    </ol>
  );
}
