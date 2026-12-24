import { LOCAL_BROWSER_NAME_MAX } from "@nd-factory/contracts/rows/users";
import { useEffect, useMemo, useState } from "react";
import { askPublicKey, useExtensionReady } from "../app/browser-extension.ts";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, ReadList } from "./shared/settings-parts.tsx";

// R14 の「PC の Chrome」（#2215。docs/nd-factory/local-browser.md の「設定の一覧と登録」）。
// セッションの AI が操作できる Chrome の一覧・登録・名前の変更・削除。フィーチャートグル local_browser が Off の間は、設定の枠が項目ごと出さない

type Browser = ListRow<"local_browsers.list">;

const INSTALL_GUIDE = "https://github.com/devbasex/nd-factory/blob/main/docs/operations/browser-extension.md";

const OS_NAMES: Record<Browser["os"], string> = { macos: "macOS", windows: "Windows", linux: "Linux" };
const osOf = (userAgent: string): Browser["os"] => (/Windows/.test(userAgent) ? "windows" : /Mac/.test(userAgent) ? "macos" : "linux");

// onCount は、読めた数を設定の項目の行へ返す。読めていなければ null
type Props = { client: RouteClient<"R14">; io: ScreenIo; onCount: (count: number | null) => void };

export function LocalBrowserList({ client, io, onCount }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", Browser[]> => ({
      reads: [{ op: "local_browsers.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo: "/me",
      select: (parts) => rowsOf<Browser>(parts["local_browsers.list"]),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo: "/me", failed: "screens.me.failed" });
  const online = io.online();
  const browsers = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const count = browsers?.length ?? null;
  useEffect(() => onCount(count), [count, onCount]);

  const ready = useExtensionReady();
  // この Chrome の拡張機能の公開鍵。まだ受け取っていなければ null
  const [ownKey, setOwnKey] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void askPublicKey().then((key) => {
      if (live && key !== null) setOwnKey(key);
    });
    return () => {
      live = false;
    };
  }, [ready]);
  const [renaming, setRenaming] = useState<Browser | null>(null);

  const register = async () => {
    setAsking(true);
    const key = ownKey ?? (await askPublicKey());
    setAsking(false);
    if (key === null) return action.setNote({ key: "screens.me.browsers.noAnswer", alert: true });
    setOwnKey(key);
    const os = osOf(navigator.userAgent);
    action.run("local_browsers.create", { name: t("screens.me.browsers.defaultName", { os: OS_NAMES[os] }), os, public_key: key }, { ids: {} }, "screens.me.browsers.registered");
  };
  const remove = ({ local_browser_id }: Browser) => action.run("local_browsers.delete", undefined, { ids: { local_browser_id } }, "screens.me.browsers.removed");

  return (
    <section data-part="local-browsers">
      <p className="nd-note">{t("screens.me.browsers.help")}</p>
      {renaming === null ? <ActionNotes action={action} online={online} /> : null}
      <ReadList read={read} emptyKey="screens.me.browsers.empty">
        {(rows) => (
          <ul className="nd-queue" aria-label={t("settings.me.browsers")}>
            {rows.map((browser) => (
              <li key={browser.local_browser_id} data-browser={browser.local_browser_id}>
                <strong>{browser.name}</strong>
                {browser.public_key === ownKey ? <span data-part="this-browser">{t("screens.me.browsers.this")}</span> : null}
                <span className="nd-note">
                  {browser.last_used_at === null ? (
                    t("screens.me.browsers.unused")
                  ) : (
                    <>
                      {t("screens.me.browsers.lastUsed")} <TimeText iso={browser.last_used_at} mode="relative" />
                    </>
                  )}
                </span>
                {browser.origins.length === 0 ? null : <span className="nd-note">{t("screens.me.browsers.origins", { origins: browser.origins.join(" ・ ") })}</span>}
                <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.me.browsers.renameOf", { name: browser.name })} onClick={() => setRenaming(browser)}>
                  {t("screens.me.browsers.rename")}
                </Button>
                <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.me.browsers.removeOf", { name: browser.name })} onClick={() => remove(browser)}>
                  {t("screens.me.browsers.remove")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </ReadList>
      {!ready ? (
        <InstallGuide />
      ) : browsers === null || browsers.some(({ public_key }) => public_key === ownKey) ? null : (
        <p>
          <Button variant="primary" needsConnection={!online} disabled={action.busy || asking} onClick={() => void register()}>
            {t("screens.me.browsers.register")}
          </Button>
        </p>
      )}
      {renaming === null ? null : <RenameDialog browser={renaming} action={action} online={online} onClose={() => setRenaming(null)} />}
      <AskDialog action={action} />
    </section>
  );
}

// 拡張機能が無いか、この nd-factory をまだ足していないときの案内。ページからはどちらかを見分けられないので、続けて書く
function InstallGuide() {
  const { t } = useI18n();
  return (
    <div data-part="install-guide">
      <p>{t("screens.me.browsers.guide.title")}</p>
      <ol>
        <li>
          {t("screens.me.browsers.guide.install")}{" "}
          <a className="nd-inline" href={INSTALL_GUIDE} target="_blank" rel="noopener noreferrer">
            {t("screens.me.browsers.guide.open")}
          </a>
        </li>
        <li>{t("screens.me.browsers.guide.use")}</li>
        <li>{t("screens.me.browsers.guide.register")}</li>
      </ol>
    </div>
  );
}

function RenameDialog({ browser, action, online, onClose }: { browser: Browser; action: SettingsAction; online: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(browser.name);
  const trimmed = name.trim();
  const blocked = action.busy || !online || trimmed === "" || trimmed === browser.name;
  const save = () => {
    if (!blocked) action.run("local_browsers.update", { name: trimmed }, { ids: { local_browser_id: browser.local_browser_id }, check: { version: browser.version } }, "screens.me.browsers.renamed", onClose);
  };
  return (
    <FormDialog open title={t("screens.me.browsers.rename")} body={t("screens.me.browsers.renameHint")} confirmLabel={t("screens.me.browsers.save")} confirmDisabled={blocked} onConfirm={save} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <TextField label={t("screens.me.browsers.name")} value={name} onChange={setName} saved={browser.name} maxLength={LOCAL_BROWSER_NAME_MAX} />
      </form>
      <ActionNotes action={action} online={online} />
    </FormDialog>
  );
}
