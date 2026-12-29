import type { BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import { useMemo } from "react";
import { useExtensionReady } from "../../app/browser-extension.ts";
import type { OneItem, RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { browserPagePath, titleKeyOf } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { BrowserInstallGuide, BrowserUpdateGuide } from "../shared/browser-install-guide.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { Unread } from "../work/work-notes.tsx";
import { type ConnectionTarget, DEVELOPER_ENDED, DeveloperTag, ElsewhereBar, useSessionConnection } from "./browser-connection.tsx";
import { disconnectBrowser } from "./browser-link.ts";
import { BrowserPresence } from "./browser-presence.tsx";

// R29 PC の Chrome の接続専用のページ（docs/nd-factory/detail/browser-card.md の「接続専用のページ」）。アプリの窓で会話しながら、ふだんの Chrome のタブで接続を持つ。
// 枠の外に描き、会話と一覧は読まない。持ち主本人でないか、フィーチャートグル local_browser が Off なら、API がセッションの名前を 404 で断るので、接続も読まない

type Session = OneItem<"browser_connections.get_session">;

export function BrowserPageScreen({ client, io, params }: RouteScreenProps<"R29">) {
  const { t } = useI18n();
  const { machineId = "", containerId = "" } = params;
  const returnTo = browserPagePath(machineId, containerId);
  const spec = useMemo(
    (): ReadSpec<"R29", Session> => ({
      reads: [{ op: "browser_connections.get_session", item: { machine_id: machineId, session_id: containerId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => parts["browser_connections.get_session"] as Session,
    }),
    [machineId, containerId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const session = valueOf(read);
  return (
    <main className="nd-browser-page">
      <div className="nd-browser-page-card" data-part="browser-page" data-state={session === null ? undefined : "rows"}>
        <h1>{t(titleKeyOf("R29"))}</h1>
        {session === null ? (
          <Unread read={read} />
        ) : (
          <>
            <p>{session.name === null ? t("local.browser.page.noName") : t("local.browser.page.session", { name: session.name })}</p>
            <BrowserPresence client={client} io={io} />
            <Connection client={client} io={io} machineId={machineId} sessionId={containerId} returnTo={returnTo} />
            <p className="nd-note">{t("local.browser.page.keepOpen")}</p>
          </>
        )}
      </div>
    </main>
  );
}

const DISCONNECTED: MessageKey = "local.browser.ended.disconnected";
/** 切れた理由の文言。無い理由は、途中で切れたと出す */
const ENDED_KEYS: Partial<Record<BrowserEndReason, MessageKey>> = {
  refused: DISCONNECTED,
  page: DISCONNECTED,
  finished: DISCONNECTED,
  icon: DISCONNECTED,
  banner: DISCONNECTED,
  busy: "local.browser.ended.busy",
  // idle と max_duration は、前の版の API が切った接続の行にだけ残る
  idle: "local.browser.ended.idle",
  max_duration: "local.browser.ended.maxDuration",
};

type SessionConnection = ReturnType<typeof useSessionConnection<"R29">>;

const linkedStatusOf = ({ scope, isAutomatic }: NonNullable<SessionConnection["link"]>): MessageKey =>
  scope !== null ? "local.browser.on" : isAutomatic ? "local.browser.connecting" : "local.browser.waiting";

/** つながっていないときの、状態の 1 文・開発者モードの頼みか・開発者モードで操作した後に切れたか。ended は、頼みがあって切れているか */
function unlinkedStatusOf({ latest, end, isOwn, shown }: Pick<SessionConnection, "latest" | "end" | "isOwn" | "shown">): { ended: boolean; status: MessageKey; isDeveloper: boolean; wasDeveloper: boolean } {
  if (latest === undefined) return { ended: false, status: "local.browser.page.noRequest", isDeveloper: false, wasDeveloper: false };
  if (shown !== null) return { ended: false, status: "local.browser.asked", isDeveloper: latest.developer_mode === true, wasDeveloper: false };
  // このページで切れた理由は、API の一覧に載る前から分かる。中継が切れただけなら、ほかのページから切ったかもしれないので、一覧の理由を先に見る
  const ownEnd = isOwn && end?.connection_id === latest.connection_id ? end : null;
  const own = ownEnd?.reason;
  const reason = own === undefined || own === "lost" ? (latest.end_reason ?? own) : own;
  return {
    ended: true,
    status: (reason && ENDED_KEYS[reason]) ?? "local.browser.ended.lost",
    isDeveloper: false,
    // 断った接続は、一度も操作できていない
    wasDeveloper: reason !== "refused" && (ownEnd?.wasDeveloper ?? latest.developer_mode),
  };
}

/** 今の状態の 1 文と、そのときに押せるボタン 1 つ */
function Connection(target: ConnectionTarget<"R29">) {
  const { t } = useI18n();
  const { io, sessionId } = target;
  const connection = useSessionConnection(target);
  const { read, latest, link, automatic, shown, connecting, failure, connect } = connection;
  const ready = useExtensionReady();

  if (link !== null && link.session_id === sessionId) {
    return (
      <>
        <Status text={linkedStatusOf(link)} isDeveloper={link.isDeveloper} />
        <div className="nd-browser-page-actions">
          <Button variant="primary" onClick={() => disconnectBrowser("page")}>
            {t("local.browser.disconnect")}
          </Button>
        </div>
      </>
    );
  }
  if (valueOf(read) === null) return <Unread read={read} />;
  if (shown?.kind === "elsewhere") return <ElsewhereBar {...target} connection={shown.row} />;
  if ((automatic.connecting && !connecting) || automatic.reconnecting === "trying") return <Status text="local.browser.connecting" />;

  const { ended, status, isDeveloper, wasDeveloper } = unlinkedStatusOf(connection);
  return (
    <>
      <Status text={status} isDeveloper={isDeveloper} />
      {wasDeveloper ? <p data-part="developer-ended">{t(DEVELOPER_ENDED)}</p> : null}
      {ready ? (
        <div className="nd-browser-page-actions">
          <Button variant="primary" needsConnection={!io.online()} disabled={latest === undefined || connecting} onClick={() => void (latest && connect(latest))}>
            {t(ended ? "local.browser.reconnect" : "local.browser.connect")}
          </Button>
        </div>
      ) : (
        <BrowserInstallGuide titleKey="local.browser.page.guideTitle" lastKey="local.browser.guideLast" />
      )}
      <BrowserUpdateGuide io={io} />
      {failure === null ? null : (
        <p className="nd-error" role="alert">
          {t(failure)}
        </p>
      )}
    </>
  );
}

function Status({ text, isDeveloper = false }: { text: MessageKey; isDeveloper?: boolean }) {
  const { t } = useI18n();
  return (
    <p role="status" data-part="browser-status">
      <strong>{t(text)}</strong>
      <DeveloperTag on={isDeveloper} />
    </p>
  );
}
