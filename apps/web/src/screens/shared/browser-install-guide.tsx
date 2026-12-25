import { useEffect, useState } from "react";
import { url } from "virtual:nd-browser-extension";
import { askReload, useExtensionOutdated } from "../../app/browser-extension.ts";
import { canWriteFolder, type ExtensionFolder, forgetFolder, pickFolder, rememberedFolder, rememberFolder, writeExtension } from "../../app/extension-folder.ts";
import type { ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { holdingSwitch } from "../../ui/draft.ts";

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
 * 押した結果。written はフォルダーに書いた（初めて入れるとき）、foreign は別のフォルダーを選んだ、failed は書けなかった。
 * ほかは更新のときだけで、otherFolder は Chrome が読み込んでいるのが別のフォルダー、manual は自分で読み込み直せない古い拡張機能
 */
type Result = "written" | "foreign" | "failed" | "reloading" | "waiting" | "otherFolder" | "manual";
const RELOADS = { now: "reloading", disconnected: "waiting", unchanged: "otherFolder" } as const;

/** 拡張機能のフォルダーに書く。`folder` は前に選んだもので、無ければ null、読み終えるまで undefined */
function useFolderWrite(task: "install" | "update", { download }: Pick<ScreenIo, "download">) {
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
    if ((await writeExtension(target, task, download!)) === "foreign") {
      await forget();
      return "foreign";
    }
    setFolder(target);
    // 覚えられなくても、次に選び直せばよい
    await rememberFolder(target).catch(() => undefined);
    if (task === "install") return "written";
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

function ResultNote({ result, messages }: { result: Result | null; messages: Partial<Record<Result, MessageKey>> }) {
  const { t } = useI18n();
  const key = result === null ? undefined : messages[result];
  if (key === undefined) return null;
  const isError = result === "foreign" || result === "failed" || result === "otherFolder";
  return (
    <p className={isError ? "nd-error" : "nd-note"} role={isError ? "alert" : "status"}>
      {t(key)}
    </p>
  );
}

const INSTALL_RESULTS = { written: "screens.me.browsers.guide.written", foreign: "screens.me.browsers.guide.foreign", failed: "screens.me.browsers.guide.failed" } as const;

/**
 * 手元の Chrome の拡張機能が無いか、この nd-factory をまだ足していないときの案内。ページからはどちらかを見分けられないので、続けて書く。
 * lastKey は、登録の後にすること。無ければ、登録で終わる
 */
export function BrowserInstallGuide({ io, titleKey, lastKey }: { io: Pick<ScreenIo, "download">; titleKey: MessageKey; lastKey?: MessageKey }) {
  const { t } = useI18n();
  const { writable, disabled, result, press } = useFolderWrite("install", io);
  return (
    <div data-part="install-guide">
      <p>{t(titleKey)}</p>
      <ol>
        <li>
          {writable ? (
            <>
              {t("screens.me.browsers.guide.folder")}
              <Button disabled={disabled} onClick={() => void press(null)}>
                {t("screens.me.browsers.guide.pick")}
              </Button>
              <ResultNote result={result} messages={INSTALL_RESULTS} />
            </>
          ) : null}
          {!writable || result === "failed" ? (
            <>
              {t("screens.me.browsers.guide.unzip")} <DownloadLink />
            </>
          ) : null}
        </li>
        <li>{t("screens.me.browsers.guide.load")}</li>
        <li>{t("screens.me.browsers.guide.use")}</li>
        {lastKey === undefined ? null : <li>{t(lastKey)}</li>}
      </ol>
    </div>
  );
}

/** 入っている拡張機能が配布中のものより古いときだけ出す、更新の案内。新しくなると消える */
export function BrowserUpdateGuide({ io }: { io: Pick<ScreenIo, "download"> }) {
  return useExtensionOutdated() ? <UpdateGuide io={io} /> : null;
}

const UPDATE_RESULTS = {
  foreign: "screens.me.browsers.update.foreign",
  failed: "screens.me.browsers.update.failed",
  reloading: "screens.me.browsers.update.reloading",
  waiting: "screens.me.browsers.update.waiting",
  otherFolder: "screens.me.browsers.update.otherFolder",
  manual: "screens.me.browsers.update.manual",
} as const;

function UpdateGuide({ io }: { io: Pick<ScreenIo, "download"> }) {
  const { t } = useI18n();
  const { writable, folder, disabled, result, press } = useFolderWrite("update", io);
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
          <ResultNote result={result} messages={UPDATE_RESULTS} />
          {result === "manual" ? (
            <Button disabled={disabled} onClick={() => void press(null)}>
              {t("screens.me.browsers.update.repick")}
            </Button>
          ) : null}
        </>
      ) : null}
      {!writable || result === "failed" ? <ZipUpdate /> : null}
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
