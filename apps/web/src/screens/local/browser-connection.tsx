import { BROWSER_RESUME_MS } from "@nd-factory/core/browser-relay";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { APP_WINDOW_MEDIA, openInBrowserTab } from "../../app/app-window.ts";
import { useExtensionAdded, useExtensionOutdated, useExtensionReady } from "../../app/browser-extension.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { browserPagePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { messageId, SystemMessagesContext } from "../../ui/system-messages.ts";
import { useMedia } from "../documents/media.ts";
import { BrowserInstallGuide, BrowserUpdateGuide } from "../shared/browser-install-guide.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { addOrigins, type BrowserConnection, type BrowserEnd, type BrowserLink, connectBrowser, ConnectError, type ConnectionPlace, type ConnectionRoute, disconnectBrowser, ownBrowser, skipOrigins, useBrowserLink, useLastEnd } from "./browser-link.ts";

// 手元の Chrome への接続のカードと帯と、途中で切れたことのトースト（docs/nd-factory/detail/browser-card.md）。
// フィーチャートグル local_browser が Off の間は、会話のページ（local-session.tsx）がどちらも描かないので、API も呼ばない

/** AI の頼みと、切れたことを読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;
/** 本人か AI が終わりにした切れ方。途中で切れたのではないので、何も出さない */
const FINISHED_REASONS: ReadonlySet<BrowserConnection["end_reason"]> = new Set(["refused", "page", "finished", "icon", "banner"]);

const joined = (origins: readonly string[]): string => origins.join(" ・ ");

/** 接続の相手のセッションと、その接続を読み書きする口 */
export type ConnectionTarget<R extends ConnectionRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  machineId: string;
  sessionId: string;
  returnTo: string;
};
type CardProps = ConnectionTarget<"R17"> & {
  /** 出しているカードが変わったら呼ぶ。会話を末尾まで見ている人に、カードの全体を見せるため */
  onShown: (key: string) => void;
  /** 別のページでつながっている接続が変わったら呼ぶ。無ければ null。帯（BrowserBar）が出す */
  onElsewhere: (connectionId: ConnectionId | null) => void;
};
type ConnectionId = BrowserConnection["connection_id"];

/** 出すもの。無ければ null。elsewhere はカードでなく帯に出す */
type Shown = { kind: "ask" | "waiting" | "elsewhere"; row: BrowserConnection } | { kind: "widen"; row: BrowserConnection; origins: readonly string[] };
/** `isOwn` は、開いている行が、このページで切れた接続か。`end` は、このページで最後に切れた接続 */
function shownOf(row: BrowserConnection | undefined, link: BrowserLink | null, isOwn: boolean, end: BrowserEnd | null): Shown | null {
  if (row === undefined) return null;
  if (link?.connection_id === row.connection_id) {
    if (link.scope === null) return { kind: "waiting", row };
    const origins = row.origins.filter((origin) => !link.asked.includes(origin));
    return origins.length === 0 ? null : { kind: "widen", row, origins };
  }
  if (row.state === "open") return isOwn ? null : { kind: "elsewhere", row };
  // 切れた接続は頼みに戻らない。つなぐ前に読んだ行が残っているだけである
  return row.state === "requested" && row.connection_id !== end?.connection_id ? { kind: "ask", row } : null;
}

/** 別のページの接続を見ている間の数え。1 回だけの値（challenge）は、つなぐたびに替わる */
type Watched = { readonly challenge: string; readonly opens: number; readonly losts: number };
/** 続けて何回読めたら、つながっている・途中で切れたとみなすか。読み直した直後の一覧は、切れた接続をまだ開いていると返し、終わりにした直後の一覧は、理由が書かれるまで途中で切れたと返すことがある */
const SURE_READS = 2;
/** 中継が途切れただけなら、つないだページがつなぎ直すのを待ってから、切れたとみなす */
const RESUME_READS = Math.ceil(BROWSER_RESUME_MS / POLL_MS) + SURE_READS;
const RESUMABLE_REASONS: ReadonlySet<BrowserConnection["end_reason"]> = new Set(["lost", "unreachable"]);
function watchNext(before: Watched | null, row: BrowserConnection): Watched | null {
  const same = before?.challenge === row.challenge ? before : { challenge: row.challenge, opens: 0, losts: 0 };
  if (row.state === "open") return { ...same, opens: same.opens + 1, losts: 0 };
  return row.state === "closed" && !FINISHED_REASONS.has(row.end_reason) && same.opens >= SURE_READS ? { ...same, losts: same.losts + 1 } : null;
}

/** この Chrome とつなぐ。つなげなければ、その理由の文言を返す */
async function connectTo<R extends ConnectionRoute>(client: RouteClient<R>, io: ScreenIo, place: ConnectionPlace, nameOf: (os: string) => string): Promise<MessageKey | null> {
  try {
    await connectBrowser(client, io, place, nameOf);
    return null;
  } catch (error) {
    const reason = error instanceof ConnectError ? error.reason : null;
    return reason === null ? "local.browser.failed" : reason === "no_answer" ? "screens.me.browsers.noAnswer" : reasonKey(reason);
  }
}

/** 途中で切れたことと、つなぎ直せなかったことを、トーストで出す関数 */
function useLostToast(client: CardProps["client"], io: ScreenIo) {
  const { t } = useI18n();
  const store = useContext(SystemMessagesContext);
  const raise = (place: ConnectionPlace, title: MessageKey): void => {
    const id = { scope: `browser-connection:${place.session_id}`, kind: "lost" };
    const reconnect = async () => {
      const failure = await connectTo(client, io, place, (os) => t("screens.me.browsers.defaultName", { os }));
      if (failure === null) store.close(messageId(id));
      else raise(place, failure);
    };
    // 印は毎回替える。同じ端末のほかのタブで見せ終えていても、このページで開いていた会話のことは出す
    store.sync([id.scope], [{ ...id, mark: newIdempotencyKey(io.clock), style: "notice", title: t(title), detail: <Reconnect io={io} onPress={reconnect} /> }]);
  };
  return raise;
}

function Reconnect({ io, onPress }: { io: ScreenIo; onPress: () => Promise<void> }) {
  const { t } = useI18n();
  const ready = useExtensionReady();
  const inApp = useMedia(APP_WINDOW_MEDIA);
  const [connecting, setConnecting] = useState(false);
  // アプリの窓は接続を持てない。接続し直すのは、接続専用のページから行う
  if (!ready || inApp) return null;
  const press = () => {
    setConnecting(true);
    void onPress();
  };
  return (
    <div className="nd-toast-actions">
      <Button variant="primary" needsConnection={!io.online()} disabled={connecting} onClick={press}>
        {t("local.browser.reconnect")}
      </Button>
    </div>
  );
}

/** 1 つのセッションの接続を読み続け、出すものと、つなぐ操作を返す。会話のカードと、接続専用のページ（browser-page.tsx）が使う */
export function useSessionConnection<R extends ConnectionRoute>({ client, io, machineId, sessionId, returnTo }: ConnectionTarget<R>) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<R, BrowserConnection[]> => ({
      reads: [{ op: "browser_connections.list", item: { machine_id: machineId, session_id: sessionId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<BrowserConnection>(parts["browser_connections.list"]),
    }),
    [machineId, sessionId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  usePollWhile(read.reload, true, POLL_MS, io);
  const link = useBrowserLink();
  const end = useLastEnd();
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const nameOf = (os: string) => t("screens.me.browsers.defaultName", { os });
  // 失敗しても、「接続」を押したときに登録する
  useExtensionAdded(() => void ownBrowser(client, io, nameOf).catch(() => undefined));
  // 新しい順に返る。生きている頼みか接続は、1 つのセッションに 1 つだけ
  const latest = valueOf(read)?.[0];
  const [held, setHeld] = useState<string | null>(null);
  if (latest !== undefined && link?.connection_id === latest.connection_id && latest.challenge !== held) setHeld(latest.challenge);
  // このページが接続を持っていた間に読んだ値と同じなら、このページの接続である
  const isOwn = latest !== undefined && (link?.connection_id === latest.connection_id || latest.challenge === held);
  const connect = async (place: ConnectionPlace) => {
    setFailure(null);
    setConnecting(true);
    setFailure(await connectTo(client, io, place, nameOf));
    setConnecting(false);
  };
  return { read, latest, link, end, isOwn, shown: shownOf(latest, link, isOwn, end), connecting, failure, connect };
}

/** 会話の末尾のカード。AI が頼んだ接続を、本人がつなぐ・断る。このページで開いている間に途中で切れたら、トーストを 1 回出す */
export function BrowserCard({ client, io, machineId, sessionId, returnTo, onShown, onElsewhere }: CardProps) {
  const { t } = useI18n();
  const { latest, end, isOwn, shown, connecting, failure, connect } = useSessionConnection({ client, io, machineId, sessionId, returnTo });
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.failed" });
  const raise = useLostToast(client, io);
  const ready = useExtensionReady();
  const outdated = useExtensionOutdated();
  const inApp = useMedia(APP_WINDOW_MEDIA);
  const [guideOpen, setGuideOpen] = useState(false);
  const elsewhere = shown?.kind === "elsewhere" ? shown.row.connection_id : null;
  const key = shown === null || elsewhere !== null ? "" : `${shown.row.connection_id}/${shown.kind}`;
  useEffect(() => onShown(key), [key, onShown]);
  useEffect(() => onElsewhere(elsewhere), [elsewhere, onElsewhere]);
  const known = useRef(end);
  useEffect(() => {
    if (end === known.current) return;
    known.current = end;
    if (end !== null && end.session_id === sessionId && !FINISHED_REASONS.has(end.reason)) raise(end, end.reason === "busy" ? "local.browser.ended.busy" : "local.browser.ended.lost");
    // raise は描くたびに作るが、出すのは切れたときの 1 回だけ
  }, [end, sessionId]);
  const watched = useRef<Watched | null>(null);
  useEffect(() => {
    watched.current = latest === undefined || isOwn ? null : watchNext(watched.current, latest);
    const sure = RESUMABLE_REASONS.has(latest?.end_reason ?? null) ? RESUME_READS : SURE_READS;
    if (latest !== undefined && watched.current !== null && watched.current.losts >= sure) {
      watched.current = null;
      raise(latest, "local.browser.ended.lost");
    }
    // 読み直すたびに行の実体が替わるので、1 回の読み直しで 1 回だけ数える
  }, [latest]);
  if (shown === null || shown.kind === "elsewhere") return null;

  const online = io.online();
  const { row } = shown;
  const refuse = () => action.run("browser_connections.close", { reason: "refused" }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: row.connection_id } }, "result.confirmed", () => action.setNote(null));

  if (shown.kind === "waiting") {
    return <Card title="local.browser.waiting" row={row} origins={row.origins} actions={<Button onClick={() => disconnectBrowser("refused")}>{t("local.browser.refuse")}</Button>} />;
  }
  if (shown.kind === "widen") return <WidenCard row={row} origins={shown.origins} />;
  const actions = (
    <>
      {inApp ? (
        <BrowserPageLinks path={browserPagePath(machineId, sessionId)} />
      ) : ready ? (
        <Button variant="primary" needsConnection={!online} disabled={connecting || action.busy} onClick={() => void connect(row)}>
          {t("local.browser.connect")}
        </Button>
      ) : null}
      {inApp || (ready && !outdated) ? null : (
        <button type="button" className="nd-link-button" aria-expanded={guideOpen} onClick={() => setGuideOpen(!guideOpen)}>
          {t(ready ? "local.browser.update" : "local.browser.setup")}
        </button>
      )}
      <Button needsConnection={!online} disabled={connecting || action.busy} onClick={refuse}>
        {t("local.browser.refuse")}
      </Button>
    </>
  );
  return (
    <Card title="local.browser.asked" row={row} origins={row.origins} actions={actions}>
      {guideOpen && !ready ? <BrowserInstallGuide io={io} titleKey="local.browser.guideTitle" lastKey="local.browser.guideLast" /> : null}
      {guideOpen ? <BrowserUpdateGuide io={io} /> : null}
      {failure === null ? null : (
        <p className="nd-error" role="alert">
          {t(failure)}
        </p>
      )}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </Card>
  );
}

/** アプリの窓で「接続」の代わりに出す、接続専用のページへのリンク。ブラウザーで開けないときのために、コピーも置く */
function BrowserPageLinks({ path }: { path: string }) {
  const { t } = useI18n();
  return (
    <>
      <Button variant="primary" onClick={() => openInBrowserTab(path)}>
        {t("local.browser.openPage")}
      </Button>
      <CopyButton text={new URL(path, location.origin).href} labelKey="local.browser.copyLink" named className="nd-button" />
    </>
  );
}

/** つないだ後に AI が足すよう頼んだサイトを、足すか見送る。答えられるのは、接続を持つページだけ */
export function WidenCard({ row, origins }: { row: BrowserConnection; origins: readonly string[] }) {
  const { t } = useI18n();
  const actions = (
    <>
      <Button variant="primary" onClick={() => addOrigins(origins)}>
        {t("local.browser.add")}
      </Button>
      <Button onClick={() => skipOrigins(origins)}>{t("local.browser.skip")}</Button>
    </>
  );
  return <Card title="local.browser.widen" row={row} origins={origins} actions={actions} />;
}

type CardParts = { title: MessageKey; row: BrowserConnection; origins: readonly string[]; actions: ReactNode; children?: ReactNode };

/** 見出しとボタンの 1 行と、目的の 1 行。サイトと、許すと AI ができることは「詳細」に畳む */
function Card({ title, row, origins, actions, children }: CardParts) {
  const { t } = useI18n();
  return (
    <section className="nd-browser-card" data-part="browser-card" aria-labelledby="browser-card-title">
      <div className="nd-browser-card-head">
        <h2 id="browser-card-title">{t(title)}</h2>
        <div className="nd-browser-card-actions">{actions}</div>
      </div>
      <div className="nd-browser-card-about">
        <p>{t("local.browser.purpose", { purpose: row.purpose })}</p>
        <details>
          <summary>{t("local.browser.details")}</summary>
          {origins.length === 0 ? null : <p>{t("local.browser.sites", { origins: joined(origins) })}</p>}
          <p className="nd-note">{t("local.browser.power")}</p>
        </details>
      </div>
      {children}
    </section>
  );
}

type BarProps = ConnectionTarget<"R17"> & { elsewhere: ConnectionId | null };

/** 会話の上の帯。このセッションの AI が Chrome を操作できる間だけ出し、1 回で切る。別のページでつながっている間は、そのことだけを出す */
export function BrowserBar({ elsewhere, ...place }: BarProps) {
  const { t } = useI18n();
  const link = useBrowserLink();
  if (link === null || link.scope === null || link.session_id !== place.sessionId) return elsewhere === null ? null : <ElsewhereBar {...place} connectionId={elsewhere} />;
  const { origins, tabs } = link.scope;
  return (
    <div className="nd-browser-bar" role="status" data-part="browser-bar">
      <p>
        <strong>{t("local.browser.on")}</strong> <span className="nd-note">{origins.length === 0 ? t("local.browser.tabs", { tabs }) : t("local.browser.scope", { origins: joined(origins), tabs })}</span>
      </p>
      <Button variant="primary" onClick={() => disconnectBrowser("page")}>
        {t("local.browser.disconnect")}
      </Button>
    </div>
  );
}

/** 別のページでつながっている接続の帯。このページは接続を持たないので、API から切る */
export function ElsewhereBar<R extends ConnectionRoute>({ client, io, machineId, sessionId, returnTo, connectionId }: ConnectionTarget<R> & { connectionId: ConnectionId }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.disconnectFailed" });
  const online = io.online();
  const disconnect = () => action.run("browser_connections.close", { reason: "page" }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: connectionId } }, "result.confirmed", () => action.setNote(null));
  return (
    <div className="nd-browser-bar" role="status" data-part="browser-bar">
      <p>{t("local.browser.elsewhere")}</p>
      <Button needsConnection={!online} disabled={action.busy} onClick={disconnect}>
        {t("local.browser.disconnect")}
      </Button>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </div>
  );
}
