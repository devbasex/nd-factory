import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useExtensionAdded, useExtensionReady } from "../../app/browser-extension.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { BrowserInstallGuide, BrowserUpdateGuide } from "../shared/browser-install-guide.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { addOrigins, type BrowserConnection, type BrowserLink, connectBrowser, ConnectError, disconnectBrowser, ownBrowser, skipOrigins, useBrowserLink } from "./browser-link.ts";

// 手元の Chrome への接続のカードと帯（docs/nd-factory/detail/browser-card.md）。
// フィーチャートグル local_browser が Off の間は、会話のページ（local-session.tsx）がどちらも描かないので、API も呼ばない

/** AI の頼みと、切れたことを読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;
/** 切れた接続のカードを出しておく長さ。過ぎても、AI がもう一度頼めば新しいカードが出る */
const ENDED_SHOWN_MS = 60 * 60_000;

/** つながっていない接続の見出し。表に無い理由は、切れたとだけ出す */
const ENDED_TITLES: Partial<Record<NonNullable<BrowserConnection["end_reason"]>, MessageKey>> = {
  refused: "local.browser.ended.refused",
  busy: "local.browser.ended.busy",
  idle: "local.browser.ended.idle",
  max_duration: "local.browser.ended.maxDuration",
};
const titleOf = ({ state, end_reason }: BrowserConnection): MessageKey => (state === "requested" ? "local.browser.asked" : ((end_reason && ENDED_TITLES[end_reason]) ?? "local.browser.ended.other"));

const joined = (origins: readonly string[]): string => origins.join(" ・ ");

type CardProps = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  machineId: string;
  sessionId: string;
  returnTo: string;
  /** 出しているカードが変わったら呼ぶ。会話を末尾まで見ている人に、カードの全体を見せるため */
  onShown: (key: string) => void;
  /** 別のページでつながっている接続が変わったら呼ぶ。無ければ null。帯（BrowserBar）が出す */
  onElsewhere: (connectionId: ConnectionId | null) => void;
};
type ConnectionId = BrowserConnection["connection_id"];

/** 出すもの。無ければ null。elsewhere はカードでなく帯に出す */
type Shown = { kind: "connect" | "waiting" | "elsewhere"; row: BrowserConnection } | { kind: "widen"; row: BrowserConnection; origins: readonly string[] };
/** `held` は、このページが接続を持っていた間に読んだ 1 回だけの値。つなぐたびに替わるので、同じなら、このページで切れた接続である */
function shownOf(row: BrowserConnection | undefined, link: BrowserLink | null, held: string | null, nowMs: number): Shown | null {
  if (row === undefined) return null;
  if (link?.connection_id === row.connection_id) {
    if (link.scope === null) return { kind: "waiting", row };
    const origins = row.origins.filter((origin) => !link.asked.includes(origin));
    return origins.length === 0 ? null : { kind: "widen", row, origins };
  }
  if (row.state === "open") return row.challenge === held ? { kind: "connect", row: { ...row, state: "closed" } } : { kind: "elsewhere", row };
  return row.state === "closed" && nowMs - Date.parse(row.updated_at) > ENDED_SHOWN_MS ? null : { kind: "connect", row };
}

/** 会話の末尾のカード。AI が頼んだ接続を、本人がつなぐ・つなぎ直す・断る */
export function BrowserCard({ client, io, machineId, sessionId, returnTo, onShown, onElsewhere }: CardProps) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R17", BrowserConnection[]> => ({
      reads: [{ op: "browser_connections.list", item: { machine_id: machineId, session_id: sessionId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<BrowserConnection>(parts["browser_connections.list"]),
    }),
    [machineId, sessionId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  usePollWhile(read.reload, true, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.failed" });
  const link = useBrowserLink();
  const ready = useExtensionReady();
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const nameOf = (os: string) => t("screens.me.browsers.defaultName", { os });
  // 失敗しても、「接続」を押したときに登録する
  useExtensionAdded(() => void ownBrowser(client, io, nameOf).catch(() => undefined));
  // 新しい順に返る。生きている頼みか接続は、1 つのセッションに 1 つだけ
  const latest = valueOf(read)?.[0];
  const [held, setHeld] = useState<string | null>(null);
  if (latest !== undefined && link?.connection_id === latest.connection_id && latest.challenge !== held) setHeld(latest.challenge);
  const shown = shownOf(latest, link, held, io.clock.epochMs());
  const elsewhere = shown?.kind === "elsewhere" ? shown.row.connection_id : null;
  const key = shown === null || elsewhere !== null ? "" : `${shown.row.connection_id}/${shown.kind}/${shown.row.state}`;
  useEffect(() => onShown(key), [key, onShown]);
  useEffect(() => onElsewhere(elsewhere), [elsewhere, onElsewhere]);
  if (shown === null || shown.kind === "elsewhere") return null;

  const online = io.online();
  const { row } = shown;
  const connect = async () => {
    setFailure(null);
    setConnecting(true);
    try {
      await connectBrowser(client, io, row, nameOf);
    } catch (error) {
      const reason = error instanceof ConnectError ? error.reason : null;
      setFailure(reason === null ? "local.browser.failed" : reason === "no_answer" ? "screens.me.browsers.noAnswer" : reasonKey(reason));
    } finally {
      setConnecting(false);
    }
  };
  const refuse = () => action.run("browser_connections.close", { reason: "refused" }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: row.connection_id } }, "local.browser.ended.refused", () => action.setNote(null));

  if (shown.kind === "waiting") {
    return (
      <Card title="local.browser.waiting" row={row} origins={row.origins}>
        <p>{t("local.browser.waitingHint")}</p>
        <Button onClick={() => disconnectBrowser("refused")}>{t("local.browser.refuse")}</Button>
      </Card>
    );
  }
  if (shown.kind === "widen") {
    const { origins } = shown;
    return (
      <Card title="local.browser.widen" row={row} origins={origins}>
        <Button variant="primary" onClick={() => addOrigins(origins)}>
          {t("local.browser.add")}
        </Button>
        <Button onClick={() => skipOrigins(origins)}>{t("local.browser.skip")}</Button>
      </Card>
    );
  }
  const requested = row.state === "requested";
  return (
    <Card title={titleOf(row)} row={row} origins={row.origins}>
      {ready ? (
        <Button variant="primary" needsConnection={!online} disabled={connecting || action.busy} onClick={() => void connect()}>
          {t(requested ? "local.browser.connect" : "local.browser.reconnect")}
        </Button>
      ) : (
        <BrowserInstallGuide io={io} titleKey="local.browser.guideTitle" lastKey="local.browser.guideLast" />
      )}
      {requested ? (
        <Button needsConnection={!online} disabled={connecting || action.busy} onClick={refuse}>
          {t("local.browser.refuse")}
        </Button>
      ) : null}
      <BrowserUpdateGuide io={io} />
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

function Card({ title, row, origins, children }: { title: MessageKey; row: BrowserConnection; origins: readonly string[]; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="nd-browser-card" data-part="browser-card" aria-labelledby="browser-card-title">
      <h2 id="browser-card-title">{t(title)}</h2>
      <p>{t("local.browser.purpose", { purpose: row.purpose })}</p>
      <p>{t("local.browser.sites", { origins: joined(origins) })}</p>
      <p className="nd-note">{t("local.browser.power")}</p>
      {children}
    </section>
  );
}

type BarProps = Pick<CardProps, "client" | "io" | "machineId" | "sessionId" | "returnTo"> & { elsewhere: ConnectionId | null };

/** 会話の上の帯。このセッションの AI が Chrome を操作できる間だけ出し、1 回で切る。別のページでつながっている間は、そのことだけを出す */
export function BrowserBar({ elsewhere, ...place }: BarProps) {
  const { t } = useI18n();
  const link = useBrowserLink();
  if (link === null || link.scope === null || link.session_id !== place.sessionId) return elsewhere === null ? null : <ElsewhereBar {...place} connectionId={elsewhere} />;
  const { origins, tabs } = link.scope;
  return (
    <div className="nd-browser-bar" role="status" data-part="browser-bar">
      <p>
        <strong>{t("local.browser.on")}</strong> <span className="nd-note">{t("local.browser.scope", { origins: joined(origins), tabs })}</span>
      </p>
      <Button variant="primary" onClick={() => disconnectBrowser("page")}>
        {t("local.browser.disconnect")}
      </Button>
    </div>
  );
}

/** 別のページでつながっている接続の帯。このページは接続を持たないので、API から切る */
function ElsewhereBar({ client, io, machineId, sessionId, returnTo, connectionId }: Omit<BarProps, "elsewhere"> & { connectionId: ConnectionId }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.disconnectFailed" });
  const online = io.online();
  const disconnect = () => action.run("browser_connections.close", { reason: "page" }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: connectionId } }, "local.browser.ended.other", () => action.setNote(null));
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
