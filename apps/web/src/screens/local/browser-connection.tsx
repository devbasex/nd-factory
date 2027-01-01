import { BROWSER_RESUME_MS } from "@nd-factory/core/browser-relay";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { APP_WINDOW_MEDIA, openInBrowserTab } from "../../app/app-window.ts";
import { askAllowed, useExtensionAdded, useExtensionOutdated, useExtensionReady } from "../../app/browser-extension.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { browserPagePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { messageId, SystemMessagesContext } from "../../ui/system-messages.ts";
import { useMedia } from "../documents/media.ts";
import { BrowserInstallGuide, BrowserUpdateGuide } from "../shared/browser-install-guide.tsx";
import { ChangeMarksContext, useMarkedReload } from "../shared/change-marks.ts";
import { usePollHidden, useTicker } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { ReasonStep } from "../shared/refusal-next-step.tsx";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { BrowserChoices } from "./browser-choices.tsx";
import {
  automaticOf,
  type BrowserConnection,
  type BrowserEnd,
  type BrowserLink,
  connectAutomatically,
  connectBrowser,
  ConnectError,
  type ConnectionPlace,
  type ConnectionRoute,
  disconnectBrowser,
  followRequest,
  ownBrowser,
  RESUMABLE_REASONS,
  sendStops,
  STOPPED_REASONS,
  useBrowserLink,
  useBrowserStops,
  useLastEnd,
} from "./browser-link.ts";

// 手元の Chrome への接続のカードと帯と、途中で切れたことのトースト（docs/nd-factory/detail/browser-card.md）。
// フィーチャートグル local_browser が Off の間は、会話のページ（local-session.tsx）がどちらも描かないので、API も呼ばない

/** AI の頼みと、切れたことを読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;
/** ページが裏にある間に、AI の頼みを読み直す間隔。AI の側が、つながるのを待つ 50 秒より短くする */
const HIDDEN_POLL_MS = 15_000;
/** 終わりにした接続を知らせる題。開発者モードの接続でだけ出す */
const ENDED: MessageKey = "local.browser.ended.disconnected";
/** 本人か AI が終わりにした切れ方。途中で切れたのではないので、開発者モードの接続のほかでは何も出さない */
const FINISHED_REASONS: ReadonlySet<BrowserConnection["end_reason"]> = new Set([...STOPPED_REASONS, "finished"]);

/** 開発者モードの接続が切れた後の案内。接続専用のページも出す */
export const DEVELOPER_ENDED: MessageKey = "local.browser.developer.ended";

/** 開発者モードの接続の印。開発者モードでなければ何も出さない */
export function DeveloperTag({ on }: { on: boolean }) {
  if (!on) return null;
  return (
    <>
      {" "}
      <StatusBadge tone="neutral" labelKey="local.browser.developer.tag" />
    </>
  );
}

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
  onElsewhere: (connection: ElsewhereConnection | null) => void;
};
type ConnectionId = BrowserConnection["connection_id"];
type ElsewhereConnection = Pick<BrowserConnection, "connection_id" | "developer_mode">;

/** 出すもの。無ければ null。elsewhere はカードでなく帯に出す */
type Shown = { kind: "ask" | "waiting" | "elsewhere"; row: BrowserConnection };
/** `isOwn` は、開いている行が、このページで切れた接続か。`end` は、このページで最後に切れた接続 */
function shownOf(row: BrowserConnection | undefined, link: BrowserLink | null, isOwn: boolean, end: BrowserEnd | null): Shown | null {
  if (row === undefined) return null;
  if (link?.connection_id === row.connection_id) {
    return link.scope === null && !link.isAutomatic ? { kind: "waiting", row } : null;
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
function watchNext(before: Watched | null, row: BrowserConnection): Watched | null {
  const same = before?.challenge === row.challenge ? before : { challenge: row.challenge, opens: 0, losts: 0 };
  if (row.state === "open") return { ...same, opens: same.opens + 1, losts: 0 };
  return row.state === "closed" && !FINISHED_REASONS.has(row.end_reason) && same.opens >= SURE_READS ? { ...same, losts: same.losts + 1 } : null;
}

/** つなげなかった理由の文言と、API が断った理由のコード。ほかの失敗では、コードは null */
type ConnectFailure = { readonly key: MessageKey; readonly reason: string | null };

/** この Chrome とつなぐ。つなげなければ、その理由を返す */
async function connectTo<R extends ConnectionRoute>(client: RouteClient<R>, io: ScreenIo, place: ConnectionPlace, nameOf: (os: string) => string): Promise<ConnectFailure | null> {
  try {
    await connectBrowser(client, io, place, nameOf);
    return null;
  } catch (error) {
    const reason = error instanceof ConnectError ? error.reason : null;
    if (reason === null) return { key: "local.browser.failed", reason };
    // 拡張機能が答えないのは、API の理由ではない
    return reason === "no_answer" ? { key: "screens.me.browsers.noAnswer", reason: null } : { key: reasonKey(reason), reason };
  }
}

type EndToast = {
  title: MessageKey;
  /** つなぎ直しを API が断った理由。次の一手を添える */
  refused?: string | null;
  /** 開発者モードの接続だったか。取り出された token への備えも出し、読み終えて閉じるまで残す */
  wasDeveloper: boolean;
  /** 終わりにした接続なので、「再接続」を出さない */
  isFinished?: boolean;
};

/** 切れたことと、つなぎ直せなかったことを、トーストで出す関数と、つなぎ直せたら閉じる関数 */
function useEndToast(client: CardProps["client"], io: ScreenIo) {
  const { t } = useI18n();
  const store = useContext(SystemMessagesContext);
  const idOf = (sessionId: string) => ({ scope: `browser-connection:${sessionId}`, kind: "lost" });
  const close = (sessionId: string): void => store.close(messageId(idOf(sessionId)));
  const raise = (place: ConnectionPlace, { title, refused = null, wasDeveloper, isFinished = false }: EndToast): void => {
    const id = idOf(place.session_id);
    const reconnect = async () => {
      const failure = await connectTo(client, io, place, (os) => t("screens.me.browsers.defaultName", { os }));
      if (failure === null) close(place.session_id);
      else raise(place, { title: failure.key, refused: failure.reason, wasDeveloper });
    };
    // 印は毎回替える。同じ端末のほかのタブで見せ終えていても、このページで開いていた会話のことは出す
    store.sync(
      [id.scope],
      [
        {
          ...id,
          mark: newIdempotencyKey(io.clock),
          style: wasDeveloper ? "action" : "notice",
          title: t(title),
          ...(wasDeveloper ? { text: t(DEVELOPER_ENDED) } : {}),
          record: { title: { key: title }, lines: wasDeveloper ? [{ key: DEVELOPER_ENDED }] : [], targets: [{ machine_id: place.machine_id, session_id: place.session_id }] },
          ...(isFinished ? {} : {
                detail: (
                  <>
                    {refused === null ? null : <ReasonStep reason={refused} machineId={place.machine_id} />}
                    <Reconnect io={io} onPress={reconnect} />
                  </>
                ),
              }),
        },
      ],
    );
  };
  return { raise, close };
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

type Reconnecting = "trying" | "over" | null;

/**
 * 1 回許した Chrome なら、AI の頼みと途切れた接続に、押さずにつなぐ。`rows` は新しい順の接続で、読み直すたびに試す。
 * connecting は、つなごうとしているか、つなげるかを確かめている間。reconnecting は、このページで途切れた接続を自動で戻せそうか（over は、戻すまでもなく終わっていた）
 */
function useAutomatic<R extends ConnectionRoute>(client: RouteClient<R>, io: ScreenIo, rows: readonly BrowserConnection[] | null, link: BrowserLink | null, end: BrowserEnd | null): { allowed: boolean; connecting: boolean; reconnecting: Reconnecting } {
  // アプリの窓は接続を持てない
  const inApp = useMedia(APP_WINDOW_MEDIA);
  const canHold = useExtensionReady() && !inApp;
  /** 本人が「すべてのサイト」を許し済みか。拡張機能に聞く前は null */
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const isLinked = link !== null && link.scope !== null;
  // 変化の印を使う間は、頼みが増えないと一覧を読み直さないので、許し済みと分かるまで、読み直しの代わりの間隔で聞く
  const marks = useContext(ChangeMarksContext);
  const asks = useTicker(POLL_MS, canHold && allowed !== true && !marks.isInterval());
  useEffect(() => {
    // 許した後に開いた窓やほかのページで許すこともあるので、許し済みと分かるまで、読み直すたびに聞く
    if (canHold && allowed !== true) void askAllowed().then((answer) => setAllowed(answer === true));
  }, [canHold, allowed, isLinked, rows, asks]);
  /** 本人が押さないとつながらないと分かった接続 */
  const [manual, setManual] = useState<ConnectionId | null>(null);
  if (link !== null && link.connection_id === manual) setManual(null);

  const stops = useBrowserStops();
  // 読み直す前のページや、閉じたページが送り終えていない「切断」を送る
  useEffect(() => void sendStops(client), [client]);

  const latest = rows?.[0];
  const isMine = latest !== undefined && link?.connection_id === latest.connection_id;
  const wanted = !canHold || allowed === false || rows === null || isMine ? null : automaticOf(rows, end, stops);
  useEffect(() => {
    if (wanted === null || allowed !== true) return;
    void connectAutomatically(client, io, wanted).then((ok) => {
      if (!ok) setManual(wanted.connection_id);
    });
    // 読み直すたびに行の実体が替わるので、1 回の読み直しで 1 回だけ試す
  }, [wanted, allowed, client, io]);
  useEffect(() => {
    if (isMine) followRequest(latest);
  }, [isMine, isLinked, latest]);

  const reconnecting = (): Reconnecting => {
    if (end === null || !end.wasLinked || !RESUMABLE_REASONS.has(end.reason) || allowed !== true || !canHold || manual === end.connection_id) return null;
    if (latest === undefined || latest.connection_id !== end.connection_id || isMine) return "over";
    if (latest.state === "closed" && !RESUMABLE_REASONS.has(latest.end_reason)) return FINISHED_REASONS.has(latest.end_reason) ? "over" : null;
    return "trying";
  };
  return { allowed: canHold && allowed === true, connecting: wanted !== null && wanted.connection_id !== manual, reconnecting: reconnecting() };
}

/**
 * 読み直しを続ける接続か。つながっている接続が切れたことは、一覧を読んだときに中継との接続から分かり、変化の印の番号は先に進まない。
 * 切れた後は、途中で切れたとみなせる回数だけ続けて読む
 */
function useUnsettled(latest: BrowserConnection | undefined): () => boolean {
  const watched = useRef({ challenge: "", readsLeft: 0 });
  useEffect(() => {
    const { challenge, readsLeft } = watched.current;
    if (latest?.state === "open") watched.current = { challenge: latest.challenge, readsLeft: RESUME_READS };
    else watched.current = { challenge, readsLeft: latest?.state === "closed" && latest.challenge === challenge && !FINISHED_REASONS.has(latest.end_reason) ? readsLeft - 1 : 0 };
  }, [latest]);
  return () => watched.current.readsLeft > 0;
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
  const link = useBrowserLink();
  const end = useLastEnd();
  const rows = valueOf(read);
  const automatic = useAutomatic(client, io, rows, link, end);
  const isUnsettled = useUnsettled(rows?.[0]);
  const isTrying = automatic.connecting || automatic.reconnecting === "trying";
  const marks = useMarkedReload(read, { machineId, containerId: sessionId, number: "cards", isHiddenToo: true }, POLL_MS, io, () => isTrying || isUnsettled());
  // 裏でも頼みを待つ。変化の印を使う間は印だけを読み、頼みが増えたときに一覧を読む
  usePollHidden(() => (marks.isInterval(machineId, sessionId) || isTrying ? read.reload() : void marks.readHidden()), automatic.allowed && link === null, HIDDEN_POLL_MS, io);
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<ConnectFailure | null>(null);
  const nameOf = (os: string) => t("screens.me.browsers.defaultName", { os });
  // 失敗しても、「接続」を押したときに登録する
  useExtensionAdded(() => void ownBrowser(client, io, nameOf).catch(() => undefined));
  // 新しい順に返る。生きている頼みか接続は、1 つのセッションに 1 つだけ
  const latest = rows?.[0];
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
  const shown = shownOf(latest, link, isOwn, end);
  return { read, latest, link, end, isOwn, automatic, shown: shown?.kind === "ask" && automatic.connecting && !connecting ? null : shown, connecting, failure, connect };
}

type EndNoticeInput = {
  /** このセッションの、いちばん新しい接続の行 */
  latest: BrowserConnection | undefined;
  link: BrowserLink | null;
  end: BrowserEnd | null;
  isOwn: boolean;
  reconnecting: Reconnecting;
};

/** このページで切れた接続を知らせるトースト。知らせなければ null */
function endToastOf(end: BrowserEnd, link: BrowserLink | null, reconnecting: Reconnecting): EndToast | null {
  const { wasDeveloper } = end;
  if (reconnecting !== "over" && !FINISHED_REASONS.has(end.reason)) return { title: end.reason === "busy" ? "local.browser.ended.busy" : "local.browser.ended.lost", wasDeveloper };
  // 終わりにした接続でも、取り出された token への備えを知らせる。もうつなぎ直していれば、次に切れたときに知らせる
  return wasDeveloper && link?.connection_id !== end.connection_id ? { title: ENDED, wasDeveloper, isFinished: true } : null;
}

/** 見ていた別のページの接続が、開発者モードのまま終わりになったか */
const isDeveloperFinished = (before: Watched | null, row: BrowserConnection): boolean =>
  before !== null && before.opens > 0 && before.challenge === row.challenge && row.state === "closed" && row.developer_mode && row.end_reason !== "refused" && FINISHED_REASONS.has(row.end_reason);

/** 途中で切れたと決めてよいだけ、続けて読めたか */
const isSurelyLost = ({ losts }: Watched, { end_reason }: BrowserConnection): boolean => losts >= (RESUMABLE_REASONS.has(end_reason) ? RESUME_READS : SURE_READS);

/** 開いている間に切れた接続を、切れるたびに 1 回だけトーストで知らせる */
function useEndNotices(client: CardProps["client"], io: ScreenIo, sessionId: string, { latest, link, end, isOwn, reconnecting }: EndNoticeInput): void {
  const { raise, close } = useEndToast(client, io);
  const known = useRef(end);
  useEffect(() => {
    // 自動で戻せそうな間は、切れたと知らせない
    if (end === known.current || (end?.session_id === sessionId && reconnecting === "trying")) return;
    known.current = end;
    if (end === null || end.session_id !== sessionId) return;
    const toast = endToastOf(end, link, reconnecting);
    if (toast !== null) raise(end, toast);
    // raise は描くたびに作るが、出すのは切れたときの 1 回だけ
  }, [end, sessionId, reconnecting]);
  // 知らせた後に自動で戻ったら、「再接続」を残さない。開発者モードの案内は、本人がつないだときも閉じ、次に切れたときに出し直す
  const isBack = link?.session_id === sessionId && (link.isAutomatic || link.isDeveloper) && link.scope !== null;
  useEffect(() => {
    if (isBack) close(sessionId);
  }, [isBack, sessionId]);
  const watched = useRef<Watched | null>(null);
  useEffect(() => {
    const before = watched.current;
    watched.current = latest === undefined || isOwn ? null : watchNext(before, latest);
    if (latest === undefined || isOwn) return;
    if (isDeveloperFinished(before, latest)) raise(latest, { title: ENDED, wasDeveloper: true, isFinished: true });
    if (watched.current !== null && isSurelyLost(watched.current, latest)) {
      watched.current = null;
      raise(latest, { title: "local.browser.ended.lost", wasDeveloper: latest.developer_mode });
    }
    // 読み直すたびに行の実体が替わるので、1 回の読み直しで 1 回だけ数える
  }, [latest]);
}

/** 会話の末尾のカード。AI が頼んだ接続を、本人がつなぐ・断る。このページで開いている間に途中で切れたら、トーストを 1 回出す */
export function BrowserCard({ onShown, onElsewhere, ...target }: CardProps) {
  const { client, io, sessionId, returnTo } = target;
  const { latest, link, end, isOwn, automatic, shown, connecting, failure, connect } = useSessionConnection(target);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.failed" });
  // 開いた手順と一覧は、カードが次の頼みに替わっても開いたままにするので、頼みのカードの外に持つ
  const [guideOpen, setGuideOpen] = useState(false);
  const [choicesOpen, setChoicesOpen] = useState(false);
  const elsewhere = shown?.kind === "elsewhere" ? shown.row.connection_id : null;
  const isElsewhereDeveloper = elsewhere !== null && latest?.developer_mode === true;
  const key = shown === null || elsewhere !== null ? "" : `${shown.row.connection_id}/${shown.kind}`;
  useEffect(() => onShown(key), [key, onShown]);
  useEffect(() => onElsewhere(elsewhere === null ? null : { connection_id: elsewhere, developer_mode: isElsewhereDeveloper }), [elsewhere, isElsewhereDeveloper, onElsewhere]);
  useEndNotices(client, io, sessionId, { latest, link, end, isOwn, reconnecting: automatic.reconnecting });
  if (shown === null || shown.kind === "elsewhere") return null;
  return (
    <RequestCard
      target={target}
      row={shown.row}
      waiting={shown.kind === "waiting" ? { isDeveloper: link?.isDeveloper === true } : null}
      action={action}
      dialog={<AskDialog action={action} />}
      connecting={connecting}
      failure={failure}
      connect={connect}
      guide={{ isOpen: guideOpen, setOpen: setGuideOpen }}
      choices={{ isOpen: choicesOpen, setOpen: setChoicesOpen }}
    />
  );
}

/** 押すたびに開くか畳む所 */
type Fold = { isOpen: boolean; setOpen: (isOpen: boolean) => void };
type RequestCardProps = Pick<ReturnType<typeof useSessionConnection>, "connecting" | "failure" | "connect"> & {
  target: ConnectionTarget<"R17">;
  row: BrowserConnection;
  /** つないで、相手のサイトの範囲が決まるのを待つ間の接続。本人の答えを待つ間は null */
  waiting: { isDeveloper: boolean } | null;
  action: SettingsAction;
  /** action の確認のダイアログ。action を作る部品が置き、頼みのカードの中に出す */
  dialog: ReactNode;
  guide: Fold;
  choices: Fold;
};

/**
 * AI の頼みのカード。つなぐ・断るボタンと、拡張機能の手順、別の PC の Chrome の一覧を出す。
 * つないで待つ間のカードも、この部品が描く。別の部品に分けると、替わるときに、開いた「詳細」が閉じる
 */
function RequestCard({ target, row, waiting, action, dialog, connecting, failure, connect, guide, choices }: RequestCardProps) {
  const { t } = useI18n();
  const ready = useExtensionReady();
  const { io, machineId, sessionId } = target;
  if (waiting !== null) {
    return <Card title="local.browser.waiting" row={row} isDeveloper={waiting.isDeveloper} actions={<Button onClick={() => disconnectBrowser("refused")}>{t("local.browser.refuse")}</Button>} />;
  }
  const online = io.online();
  const refuse = () => action.run("browser_connections.close", { reason: "refused" }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: row.connection_id } }, "result.confirmed", () => action.setNote(null));
  const actions = (
    <>
      <ConnectActions path={browserPagePath(machineId, sessionId)} ready={ready} online={online} disabled={connecting || action.busy} onConnect={() => void connect(row)} guide={guide} />
      <button type="button" className="nd-link-button" aria-expanded={choices.isOpen} onClick={() => choices.setOpen(!choices.isOpen)}>
        {t("local.browser.choices.title")}
      </button>
      <Button needsConnection={!online} disabled={connecting || action.busy} onClick={refuse}>
        {t("local.browser.refuse")}
      </Button>
    </>
  );
  return (
    <Card title="local.browser.asked" row={row} isDeveloper={row.developer_mode} actions={actions}>
      {choices.isOpen ? <BrowserChoices {...target} connectionId={row.connection_id} /> : null}
      {guide.isOpen && !ready ? <BrowserInstallGuide titleKey="local.browser.guideTitle" lastKey="local.browser.guideLast" /> : null}
      {guide.isOpen ? <BrowserUpdateGuide io={io} /> : null}
      <ConnectFailed failure={failure} machineId={machineId} />
      <ActionNotes action={action} online={online} />
      {dialog}
    </Card>
  );
}

/** つなげなかった理由と、次の一手。できるようになったら、もう一度「接続」を押す */
export function ConnectFailed({ failure, machineId }: { failure: ConnectFailure | null; machineId: string }) {
  const { t } = useI18n();
  if (failure === null) return null;
  return (
    <>
      <p className="nd-error" role="alert">
        {t(failure.key)}
      </p>
      {failure.reason === null ? null : <ReasonStep reason={failure.reason} machineId={machineId} />}
    </>
  );
}

type ConnectActionsProps = { path: string; ready: boolean; online: boolean; disabled: boolean; onConnect: () => void; guide: Fold };

/** 「接続」と、拡張機能の準備か更新の手順を開くボタン。アプリの窓では、接続専用のページへのリンクだけを出す */
function ConnectActions({ path, ready, online, disabled, onConnect, guide }: ConnectActionsProps) {
  const { t } = useI18n();
  const outdated = useExtensionOutdated();
  const inApp = useMedia(APP_WINDOW_MEDIA);
  if (inApp) return <BrowserPageLinks path={path} />;
  return (
    <>
      {ready ? (
        <Button variant="primary" needsConnection={!online} disabled={disabled} onClick={onConnect}>
          {t("local.browser.connect")}
        </Button>
      ) : null}
      {ready && !outdated ? null : (
        <button type="button" className="nd-link-button" aria-expanded={guide.isOpen} onClick={() => guide.setOpen(!guide.isOpen)}>
          {t(ready ? "local.browser.update" : "local.browser.setup")}
        </button>
      )}
    </>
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

type CardParts = { title: MessageKey; row: BrowserConnection; isDeveloper: boolean; actions: ReactNode; children?: ReactNode };

/** 見出しとボタンの 1 行と、目的の 1 行。サイトと、許すと AI ができることは「詳細」に畳む */
function Card({ title, row, isDeveloper, actions, children }: CardParts) {
  const { t } = useI18n();
  return (
    <section className="nd-browser-card" data-part="browser-card" aria-labelledby="browser-card-title">
      <div className="nd-browser-card-head">
        <h2 id="browser-card-title">
          {t(title)}
          <DeveloperTag on={isDeveloper} />
        </h2>
        <div className="nd-browser-card-actions">{actions}</div>
      </div>
      <div className="nd-browser-card-about">
        <p>{t("local.browser.purpose", { purpose: row.purpose })}</p>
        <details>
          <summary>{t("local.browser.details")}</summary>
          {row.origins.length === 0 ? null : <p>{t("local.browser.sites", { origins: joined(row.origins) })}</p>}
          <RemainingNote remaining={row.origins_remaining} all={t("local.browser.sitesAll")} />
          <p className="nd-note">{t("local.browser.power")}</p>
        </details>
      </div>
      {children}
    </section>
  );
}

type BarProps = ConnectionTarget<"R17"> & { elsewhere: ElsewhereConnection | null };

/** 会話の上の帯。このセッションの AI が Chrome を操作できる間だけ出し、1 回で切る。別のページでつながっている間は、そのことだけを出す */
export function BrowserBar({ elsewhere, ...place }: BarProps) {
  const { t } = useI18n();
  const link = useBrowserLink();
  if (link === null || link.scope === null || link.session_id !== place.sessionId) return elsewhere === null ? null : <ElsewhereBar {...place} connection={elsewhere} />;
  const { origins, tabs } = link.scope;
  return (
    <div className="nd-browser-bar" role="status" data-part="browser-bar">
      <p>
        <strong>{t("local.browser.on")}</strong>
        <DeveloperTag on={link.isDeveloper} /> <span className="nd-note">{origins.length === 0 ? t("local.browser.tabs", { tabs }) : t("local.browser.scope", { origins: joined(origins), tabs })}</span>
      </p>
      <RemainingNote remaining={link.originsRemaining} all={t("local.browser.sitesAll")} />
      <Button variant="primary" onClick={() => disconnectBrowser("page")}>
        {t("local.browser.disconnect")}
      </Button>
    </div>
  );
}

/** 別のページでつながっている接続の帯。このページは接続を持たないので、API から切る */
export function ElsewhereBar<R extends ConnectionRoute>({ client, io, machineId, sessionId, returnTo, connection }: ConnectionTarget<R> & { connection: ElsewhereConnection }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.browser.disconnectFailed" });
  const online = io.online();
  const disconnect = () => action.run("browser_connections.close", { reason: "page" }, { ids: { machine_id: machineId, session_id: sessionId, connection_id: connection.connection_id } }, "result.confirmed", () => action.setNote(null));
  return (
    <div className="nd-browser-bar" role="status" data-part="browser-bar">
      <p>
        {t("local.browser.elsewhere")}
        <DeveloperTag on={connection.developer_mode} />
      </p>
      <Button needsConnection={!online} disabled={action.busy} onClick={disconnect}>
        {t("local.browser.disconnect")}
      </Button>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </div>
  );
}
