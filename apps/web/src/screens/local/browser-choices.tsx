import { useEffect, useMemo, useState } from "react";
import { askPublicKey, useExtensionReady } from "../../app/browser-extension.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { Unread } from "../work/work-notes.tsx";
import type { ConnectionTarget } from "./browser-connection.tsx";
import type { BrowserConnection, LocalBrowser } from "./browser-link.ts";

// 別の PC の Chrome を選ぶ一覧（docs/nd-factory/detail/browser-choice.md）。会話のカードで開いたときだけ読む。つなぐのは、選ばれた Chrome で開いているフロントである

/** 選べるようになったことと、つながらなかったことを読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;
/** 選べない理由。ready は選べるので無い */
const REASONS: Record<Exclude<LocalBrowser["presence"], "ready">, MessageKey> = {
  closed: "local.browser.choices.closed",
  in_use: "local.browser.choices.inUse",
  not_allowed: "local.browser.choices.notAllowed",
};

type Props = ConnectionTarget<"R17"> & { connectionId: BrowserConnection["connection_id"] };

export function BrowserChoices({ client, io, machineId, sessionId, returnTo, connectionId }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R17", LocalBrowser[]> => ({
      reads: [{ op: "local_browsers.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<LocalBrowser>(parts["local_browsers.list"]),
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  usePollWhile(read.reload, true, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.failed" });
  // この Chrome は、カードの「接続」でつなぐ
  const ready = useExtensionReady();
  const [ownKey, setOwnKey] = useState<string | null>(null);
  useEffect(() => {
    if (ready) void askPublicKey().then(setOwnKey);
  }, [ready]);
  const browsers = valueOf(read)?.filter((browser) => browser.public_key !== ownKey);
  const waiting = browsers?.find((browser) => browser.chosen_connection_id === connectionId);
  /** 選んだことが API に載っているのを見た Chrome。載らなくなってもつながっていなければ、つながらなかった */
  const [awaited, setAwaited] = useState<LocalBrowser["local_browser_id"] | null>(null);
  if (waiting !== undefined && waiting.local_browser_id !== awaited) setAwaited(waiting.local_browser_id);
  if (browsers === undefined) return <Unread read={read} />;

  const online = io.online();
  const choose = ({ local_browser_id }: LocalBrowser) => {
    setAwaited(null);
    action.run("browser_connections.choose", { local_browser_id }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: connectionId } }, "result.confirmed", () => action.setNote(null));
  };
  return (
    <section className="nd-browser-choices" data-part="browser-choices" aria-label={t("local.browser.choices.title")}>
      {browsers.length === 0 ? <p className="nd-note">{t("local.browser.choices.none")}</p> : null}
      <ul>
        {browsers.map((browser) => {
          const reason = browser.presence === "ready" ? null : REASONS[browser.presence];
          const note = `browser-choice-${browser.local_browser_id}`;
          return (
            <li key={browser.local_browser_id} data-browser={browser.local_browser_id}>
              <Button needsConnection={!online} disabled={reason !== null || waiting !== undefined || action.busy} aria-describedby={reason === null ? undefined : note} onClick={() => choose(browser)}>
                {t("local.browser.choices.connect", { name: browser.name })}
              </Button>
              {reason === null ? null : (
                <span id={note} className="nd-note">
                  {t(reason)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {waiting === undefined ? null : <p role="status">{t("local.browser.choices.waiting", { name: waiting.name })}</p>}
      {waiting === undefined && awaited !== null && !action.busy ? (
        <p className="nd-error" role="alert">
          {t("local.browser.choices.failed")}
        </p>
      ) : null}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </section>
  );
}
