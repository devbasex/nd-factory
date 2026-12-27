import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import type { AgentSender } from "@nd-factory/contracts/hook-notice";
import { CONTAINER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import { createLogger } from "@nd-factory/core/log";
import { type ComponentProps, lazy, memo, type ReactNode, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { FrameState, ListRow, OneItem, RouteClient, RouteScreenProps, ScreenIo } from "../../app/operations.ts";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { routePath } from "../../routes/route-table.ts";
import { OPEN_SUBAGENTS_MAX } from "../../transcript/engine.ts";
import { latestDraftOf } from "../../transcript/requirements-draft.ts";
import { readImagesOf, shownUnits } from "../../transcript/shown.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import { findSubagent } from "../../transcript/subagent.ts";
import { type TranscriptStream, useTranscript } from "../../transcript/use-transcript.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { type RefRepo, RefRepoContext } from "../../ui/github-ref.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { ConversationFlow } from "../conversation.tsx";
import { PollingShownContext, startForegroundPolling, useForegroundPolling } from "../shared/foreground-polling.ts";
import { DevContainerInputNote, isInputRefused } from "../shared/dev-container-input.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { AskDialog } from "../shared/settings-parts.tsx";
import { WatchMachine } from "../shared/machine-messages.tsx";
import { answerablesOf, ApprovalPanel, QueuePanel, useSessionApprovals } from "./approval-panel.tsx";
import { conversationWith, createChainReader, pageOf, type Place as TalkPlace, withEarlier } from "./session-chain.ts";
import { isExtending } from "./context-extension.tsx";
import { ContextLimitNotice, isContextFull } from "./context-limit.tsx";
import { isAsked, lastBranchOf, toChunk } from "./chunks.ts";
import { createSessionCache, type SessionRows } from "./session-cache.ts";
import { withGivenName } from "./group-sessions.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { containerOfRow, currentConversation, isBeforeResume, isContainerStopped, isHalted, listStateOf, SESSION_CONTAINER } from "./session-list.ts";
import { isSessionStopped, LocalSessionHead } from "./session-head.tsx";
import { goesToComposer, sessionPath } from "./session-nav.tsx";
import { ControlButtons, isProgressDocked, ProgressNotices, useSessionControl } from "./session-control.tsx";
import { DockLoading, type PanelKind, panelOf, panelTabs, PanelToggle, ProgressOpen, ProgressPin, SidePanel, withoutPanel, withPanel, withSeenPanel } from "./side-panel.tsx";
import { sessionFilesOf } from "./editor-connection.ts";
import { OpenFileTitle } from "./editor-files.tsx";
import { lastSeenFile, openFilesOf, raiseLastSeen, useOpenFiles } from "./editor-open-files.ts";
import { type EditorOpener, EditorOpenerContext } from "./editor-open.tsx";
import { openPlanOf } from "./editor-state.ts";
import { useAttachedElements } from "./attached-elements.ts";
import { conversationKey, keptDrafts } from "./kept-draft.ts";
import { imageFactsOf, uploadImages } from "./attached-images.ts";
import { keepFieldFocus, passFieldFocus } from "./composer-press.ts";
import { type ComposerPreset, MessageComposer } from "./message-composer.tsx";
import { isMessage, matchDelivered, sentTexts } from "./message-history.ts";
import { delayReasonOf } from "./message-delay.ts";
import { arrangeFlow, placeSent, type Sending, type SentMark, type SentRow } from "./sent-rows.ts";
import type { ImageLoader } from "./image-view.tsx";
import { SentState } from "./sent-state.tsx";
import { handedStopOf, responseStopOf } from "./response-stop.ts";
import { waitingPath } from "../frame/bell-items.ts";
import { openDocks, shownRun, talkDocks } from "../frame/dock-places.ts";
import { FileSearchContext } from "../frame/panel-dock.ts";
import { hasScenarioPanel, ScenarioPanel } from "../mission/mission-scenarios.tsx";
import { DockPanelsContext } from "../frame/panel-hosts.tsx";
import { SessionTabContext } from "../frame/session-tab.ts";
import { TalkRequestContext } from "../frame/talk-request.ts";
import { PlaceContext, usePlace } from "../shared/place.tsx";
import { DockLine } from "./dock-line.tsx";
import { GithubRequests } from "./github-requests.tsx";
import { SessionMessages } from "./session-messages.tsx";
import { SettingPlans } from "./setting-plans.tsx";
import { SessionPreparing, SessionStartPanel } from "./session-start.tsx";
import { useQueueAdds } from "./queue-adds.tsx";
import { orderBlock, useQueueOrder } from "./queue-order.tsx";
import { type KnownRepos, KnownReposContext, QueueBand } from "./queue-panel.tsx";
import { hasMoving, isQueueActive, queueCounts } from "./queue-view.ts";
import { AcceptanceDetail } from "./acceptance-detail.tsx";
import { RunContent } from "./run-detail.tsx";
import { SessionQueuePanel } from "./session-queue-panel.tsx";
import { useSessionQueue } from "./session-queue.ts";
import { activityOf } from "./session-activity.ts";
import { SessionActivity, SessionActivitySpoken } from "./session-activity-view.tsx";
import { useProgressPane } from "./progress-pane.ts";
import { SessionStatusBar, useStatusNow } from "./session-status-view.tsx";
import { type LocalInput, type QuestionAnswers, QuestionAnswersContext } from "./question-answer.tsx";
import { RequirementsAnswersContext } from "./requirements-card.tsx";
import { type SafetyChoices, SafetyChoicesContext } from "./safety-card.tsx";
import { mainRepoOf, type SessionRepo, SessionRepoContext, sessionRepoOf } from "./session-links.ts";
import { type SubagentSource } from "./tool-view.tsx";
import { ReadImagesContext, type SourceLoader, UnitView } from "./unit-view.tsx";
import { TranscriptDetailContext, useTranscriptDetail } from "./transcript-detail.ts";
import { TranscriptDetailToggle } from "./transcript-detail-toggle.tsx";

// エディターのパネル（CodeMirror 6）は、開いたときだけ読み込む。会話を開くまでに読む JS を増やさない（web-foundation.md の「性能の目標」）
const EditorPanel = lazy(async () => ({ default: (await import("./editor-panel.tsx")).EditorPanel }));
// 手元の Chrome への接続のカードと帯。フィーチャートグル local_browser が On の人だけが読み込む
const BrowserCard = lazy(async () => ({ default: (await import("./browser-connection.tsx")).BrowserCard }));
const BrowserBar = lazy(async () => ({ default: (await import("./browser-connection.tsx")).BrowserBar }));

// R17 手元の会話（docs/nd-factory/detail/local-conversation.md の「表示の流れ」「ページの置き方」）。末尾の 1 ページから開き、2 秒ごとに新しい方へ読んで末尾に足す。
// チャンクを解析して表示単位にまとめるのは Web Worker（useTranscript）で、このページは単位を受けて描くだけにする

/** 読み出しの間隔（local-conversation.md の決定 205） */
const POLL_MS = 2000;

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type MessageRow = ListRow<"local_messages.list">;
type LocalClient = RouteClient<"R17">;

const newestOf = (rows: readonly MessageRow[]): number | null => (rows.length === 0 ? null : Math.max(...rows.map((r) => r.seq)));

/** 送った文の行の送り手。出所のある文は nd-factory の仕組み（エージェント）が組んだ文で、人の印を付けない。押した人の呼び名は会話に載るまで分からない */
// 送った文の行の並びの異常を出す、フロントのログ
const sentLog = createLogger({ request_id: "-", fn: "web", endpoint: "web" });

const senderOf = ({ origin, fromSession }: SentRow): { fromScreen: true } | { agent: AgentSender } =>
  origin === undefined ? { fromScreen: true } : { agent: { origin, by: null, ...(fromSession === undefined ? {} : { session: fromSession }) } };

function unitLabelKey(unit: DisplayUnit): "human" | "agent" | "session" | "assistant" | "tool" | "system" | "other" {
  switch (unit.kind) {
    case "human":
      // nd-factory の仕組みが組んだ文と、別のセッションから届いた文は、人の発言と呼ばない
      if (unit.agent === undefined) return "human";
      return unit.agent.origin === "session_message" ? "session" : "agent";
    case "command":
      return "human";
    case "assistant":
      return "assistant";
    case "tool_group":
    case "tool_result":
      return "tool";
    case "system":
    case "task_notice":
    case "secrets_notice":
    case "gap":
    case "file_switch":
    case "relay_switch":
    case "relay_prompt":
      return "system";
    default:
      return "other";
  }
}

// 指紋に入れない項目。読み直すと変わる番号と、後から足される続き・結果
const CHANGING: ReadonlySet<string> = new Set(["key", "lastAt", "outputTokens", "source", "line", "count", "types", "units", "result", "resultAgentId", "output", "summary", "images"]);
const MARK_CHARS = 500;
/** 読み直しても変わらない、単位の指紋。変わる項目を除いた先頭の文から作る。テストが確かめるために書き出す @internal */
export function markOf(unit: DisplayUnit): string {
  const text = JSON.stringify(unit, (name, value: unknown) => (CHANGING.has(name) ? undefined : value)).slice(0, MARK_CHARS);
  // 32 ビットの FNV-1a。端末に残るのは数だけで、文は読み戻せない
  return [...text].reduce((hash, char) => Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0, 0x811c9dc5).toString(36);
}

// 末尾の単位が増えた・伸びたときに変わる値（末尾へ送る契機）
function followKeyOf(units: readonly DisplayUnit[]): string | null {
  const last = units.at(-1);
  if (last === undefined) return null;
  const blocks = last.kind === "assistant" ? last.blocks : last.kind === "tool_group" ? last.units.flatMap((unit) => unit.blocks) : [];
  const size = blocks.length + blocks.filter((b) => b.type === "tool_use" && b.result !== null).length;
  return `${units.length}:${last.key}:${size}`;
}

// ブランチを探す、新しい方のチャンクの数。Claude Code はほとんどの行にブランチを書くので、末尾だけで足りる
const BRANCH_CHUNKS = 5;

/** 送った文と答えを読む会話の数。切り替わる前の会話へ送ったものは、続きの会話へ渡るまでそのままの ID で残る */
const INPUT_CONVERSATIONS = 3;

/**
 * 古い方へ 1 回に読むチャンクの数（開いたときの最新のページと、上へ送ったときに読み足すページ）。サーバーの上限（50 チャンクか 4 MB）より小さく切り、
 * 開いたときに読んで描く量を減らす。画面の数スクロール分に足りなければ、流れの上端に近づいたときに続きを読み足す
 */
const OLDER_PAGE_CHUNKS = 20;

/** 操作が確定したことの文言。エラーと、確定していないことの文言は含めない */
const SETTLED_NOTES: ReadonlySet<MessageKey> = new Set<MessageKey>([
  "local.answer.sent",
  "local.answer.withdrawn",
  "local.message.sent",
  "local.message.stopping",
  "local.message.withdrawn",
  "local.message.returned",
  "local.message.removed",
  "result.confirmed",
]);

/** 取り消した後に欄へ戻す、送った文と画像の枚数 */
type SentText = { text: string; images: number };
/** 会話の文でなければ undefined。別のセッションから届いた文は人の文でないので、欄へ戻さない */
const sentTextOf = (input: LocalInput | undefined): SentText | undefined =>
  input === undefined || !isMessage(input) ? undefined : { text: input.origin === "session_message" ? "" : input.answers.join("\n"), images: input.images?.length ?? 0 };

/** 会話 1 つを指す要求の値 */
const requestOf = ({ machine_id, container_id, session_id }: TalkPlace) => ({ machine_id: machine_id as never, container_id, session_id });

/** 1 つ以上と分かっている要求の並び */
const itemsOf = <T,>(items: readonly T[]): readonly [T, ...T[]] => items as readonly [T, ...T[]];

const bySession = (agents: readonly SessionRow[]): ReadonlyMap<string, readonly SessionRow[]> =>
  new Map(agents.map((agent) => [conversationKey(agent), agents.filter((row) => conversationKey(row) === conversationKey(agent))]));

type ReadStatus = "loading" | "ready" | "notFound";

type UnitRowProps = { unit: DisplayUnit; images: ImageLoader; sources: SourceLoader | null; subagents: SubagentSource; sent: SentMark | null };

const sameMark = (a: SentMark | null, b: SentMark | null): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

// 会話の 1 単位の行。届くたびや読み直すたびに一覧を作り直しても、中身の変わらない単位は描き直さない。
// 数百の単位を毎回描き直すと、スクロールの間にフレームが落ちる（#1144）。
// 読み上げの名前（日時の書式）もここで作る。ページを描くたびに全部の単位で作ると、読み出しのたびに数百の書式を作り直し、遅い機械でフレームを落とす
const UnitRow = memo(
  function UnitRow({ unit, images, sources, subagents, sent }: UnitRowProps) {
    const { t, locale, timeZone } = useI18n();
    const label = t("local.session.unitAria", {
      kind: t(`local.session.unit.${unitLabelKey(unit)}`),
      at: "at" in unit && unit.at !== null ? formatDateTime(unit.at, { locale, timeZone }) : "",
    });
    return (
      <li>
        <article aria-label={label}>
          <UnitView unit={unit} images={images} {...(sources === null ? {} : { sources })} subagents={subagents} />
          {sent === null ? null : <SentState mark={sent} />}
        </article>
      </li>
    );
  },
  (a, b) => a.unit === b.unit && a.images === b.images && a.sources === b.sources && a.subagents === b.subagents && sameMark(a.sent, b.sent),
);

// rows は、枠の一覧で 1 本につながっている会話の行（古い順。無ければ空）。一覧をまだ読めていなければ null
// docked は、会話の横のパネルにこの会話の中身を出しているか。会話を 1 度も読めていないとパネルに何も出せないので、会話のタブが見えていなくても 1 回は読む（端末のキャッシュが後から開いたら、置くためにもう 1 回）。
function useLocalSession(client: LocalClient, io: ScreenIo, machineId: string, containerId: string, sessionId: string, rows: readonly SessionRow[] | null, docked: boolean) {
  const transcript = useTranscript(`${machineId}/${containerId}/${sessionId}`);
  const [machine, setMachine] = useState<MachineRow | null>(null);
  const [session, setSession] = useState<SessionRow | null>(null);
  // 会話ごとの、サブエージェントの会話の行。切り替わる前の会話の分は、その会話を読んだときに 1 度だけ読む
  const [agentsOf, setAgentsOf] = useState<ReadonlyMap<string, readonly SessionRow[]>>(new Map());
  const knownAgents = useRef(agentsOf);
  const addAgents = useCallback((found: ReadonlyMap<string, readonly SessionRow[]>) => setAgentsOf((knownAgents.current = new Map([...knownAgents.current, ...found]))), []);
  // コンテナの ID の形でない URL（PC のシェルの会話を扱っていたころの host など）は、読まずに「見つかりません」にする
  const exists = CONTAINER_ID_PATTERN.test(containerId);
  const [status, setStatus] = useState<ReadStatus>(exists ? "loading" : "notFound");
  const [branch, setBranch] = useState<string | null>(null);
  const [inputs, setInputs] = useState<readonly LocalInput[]>([]);
  // 渡している途中の答えか文があるか（問いが閉じた後も、結果が出るまで読み直す）。開いた直後は、前に送った分があるかもしれないので読む
  const delivering = useRef(true);
  const [olderMore, setOlderMore] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  // 端末のキャッシュを調べ終えたか（それまでは「つながると読めます」を出さない）と、キャッシュを受け取った時刻
  const [cacheChecked, setCacheChecked] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [cache] = useState(() => createSessionCache(`${machineId}/${containerId}/${sessionId}`));
  const latest = useRef(transcript);
  latest.current = transcript;
  const device = useRef(io.device);
  device.current = io.device;

  // 読んだ位置。epoch が変わったら（Worker を作り直したら）最新のページから読み直す
  // tip は、読んだ分の最後の会話の鍵。linked は、枠の一覧から会話のつながりを受けたこと。restorable は、サーバーの最新のページより先に、端末にある分を出してよいこと
  const position = useRef<{ epoch: number; loaded: boolean; restorable: boolean; newest: number | null; tip: string; gone: boolean; linked: boolean }>({
    epoch: -1,
    loaded: false,
    restorable: true,
    newest: null,
    tip: conversationKey({ machine_id: machineId, container_id: containerId, session_id: sessionId }),
    gone: !exists,
    linked: false,
  });
  // 読み出しと「古い分を読む」の入れ違いで連番の順を崩さない
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const serial = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = chain.current.then(task, task);
    chain.current = next.catch(() => {});
    return next;
  }, []);

  // 中継が切り替えた会話を 1 本にして読む。会話ごとの写しは、開いた URL の会話に 1 本の分を置く
  const reader = useMemo(
    () =>
      createChainReader(
        async (place, item) =>
          pageOf<MessageRow>(
            await client.call("local_messages.list", [{ ...requestOf(place), ...item, ...(item.direction === "older" ? { limit: OLDER_PAGE_CHUNKS } : {}) }]),
          ),
        { machine_id: machineId, container_id: containerId, session_id: sessionId },
      ),
    [client, machineId, containerId, sessionId],
  );
  const linkedRows = useRef(rows);
  linkedRows.current = rows;

  const markGone = useCallback(() => {
    position.current.gone = true;
    setStatus("notFound");
    cache.clear(device.current);
  }, [cache]);

  // Worker を作り直していたら、持っている分が消えているので、読んだ位置を初めに戻す
  const syncEpoch = useCallback(() => {
    const pos = position.current;
    if (pos.epoch === latest.current.epoch) return;
    Object.assign(pos, { epoch: latest.current.epoch, loaded: false, newest: null, restorable: true });
  }, []);

  // 端末にある分（落ちた Worker に渡していた分か、端末のキャッシュ）を先に出す。続きは、その最後の連番から読む
  const restore = useCallback(
    () =>
      serial(async () => {
        syncEpoch();
        const pos = position.current;
        if (pos.gone || pos.loaded || !pos.restorable) return;
        if (cache.tail().items.length === 0) {
          const found = device.current === null ? null : await cache.load(device.current).catch(() => null);
          setCacheChecked(true);
          if (found === null) return;
          setCachedAt(found.receivedAt);
          pos.tip = conversationKey(found.rows.session);
          // 先に読めたサーバーの行があれば、それを残す
          setSession((prev) => prev ?? found.rows.session);
          setMachine((prev) => prev ?? found.rows.machine);
          if (knownAgents.current.size === 0) addAgents(bySession(found.rows.agents));
        }
        const { items, older } = cache.tail();
        pos.restorable = false;
        if (items.length > 0) {
          const reload = await latest.current.append(items.map(toChunk), true);
          pos.newest = newestOf(items);
          pos.loaded = reload.length === 0;
          setOlderMore(older);
        }
        setStatus((prev) => (prev === "loading" ? "ready" : prev));
      }),
    [addAgents, cache, serial, syncEpoch],
  );

  const loadLatest = useCallback(async () => {
    const page = await reader.older(null);
    if (page.kind === "notFound") {
      markGone();
      return;
    }
    if (page.kind === "error") throw new Error("read");
    await latest.current.reset();
    position.current.restorable = false;
    cache.replace(page.items, page.next !== null);
    const reload = await latest.current.append(page.items.map(toChunk), true);
    position.current.loaded = true;
    position.current.newest = newestOf(page.items);
    setOlderMore(page.next !== null);
    if (reload.length > 0) position.current.loaded = false;
  }, [cache, markGone, reader]);

  const readNewer = useCallback(async () => {
    // 新しい方の行を落としている間は、新しい方へ読まない
    if (latest.current.trimmedAfter !== null) return;
    for (let guard = 0; guard < 20; guard += 1) {
      const cursor = position.current.newest;
      const page = cursor === null ? await reader.older(null) : await reader.newer(cursor);
      if (page.kind === "stale") return await loadLatest();
      if (page.kind === "notFound") {
        markGone();
        return;
      }
      if (page.kind === "error") throw new Error("read");
      // 前の読み出しより後に届いた古い応答は捨てる
      const fresh = page.items.filter((row) => cursor === null || row.seq > cursor);
      if (fresh.length > 0) {
        cache.newer(fresh);
        const reload = await latest.current.append(fresh.map(toChunk), page.next === null);
        position.current.newest = newestOf(fresh) ?? position.current.newest;
        if (reload.length > 0) {
          position.current.loaded = false;
          return;
        }
      }
      if (page.next === null) return;
    }
  }, [cache, loadLatest, markGone, reader]);

  // フロントから送った答えと文を読む。サーバーは、作ったばかりの渡す前のものがあれば、この読み出しで手元のマシンへ知らせる
  const readInputs = useCallback(async () => {
    // 読めなかったら、次の読み直しでもう一度読む
    delivering.current = true;
    const recent = reader.recentPlaces(INPUT_CONVERSATIONS);
    const reply = await client.call("local_inputs.list", itemsOf(recent.map(requestOf)));
    const pages = recent.map((_, i) => pageOf<LocalInput>(reply, i));
    // 前の会話の行は、保存の期限を過ぎて無いことがある
    if (pages.at(-1)?.kind !== "ok" || pages.some((page) => page.kind === "error")) return;
    const items = pages.flatMap((page) => (page.kind === "ok" ? page.items : []));
    delivering.current = items.some((input) => input.state === "pending" || input.state === "claimed");
    setInputs(items);
  }, [client, reader]);

  // 最後に読めたときの、端末のキャッシュ。まだ読めていなければ undefined
  const [readFor, setReadFor] = useState<ScreenIo["device"] | undefined>(undefined);
  const read = useCallback(async () => {
    const pos = position.current;
    if (pos.gone) return;
    await restore();
    const kept = device.current;
    await cache.prepare(kept);
    // 読む間に一覧が届いても、この回は同じつながりで読む
    const known = linkedRows.current;
    // 空は、まだつながりが分からないこと（止まった置き場の会話は、一覧に後から足される）
    if (known !== null && known.length > 0) {
      const moved = reader.update(known);
      // 巻き戻って並びが入れ替わったか、初めてつながりを受けたときに読んだ分が今の会話のものでなければ、今の会話の最新のページから読む
      if (moved || (!pos.linked && pos.tip !== conversationKey(reader.current()))) pos.loaded = false;
      pos.linked = true;
    }
    const [current, ...others] = reader.readPlaces();
    const places = [current!, ...others.filter((place) => !knownAgents.current.has(conversationKey(place)))].slice(0, MAX_ITEMS);
    const reply = await client.call("local_sessions.list", itemsOf(places.map(requestOf)));
    const pages = places.map((_, i) => pageOf<SessionRow>(reply, i));
    if (pages.some((page) => page.kind === "error")) throw new Error("read");
    const itemsAt = (i: number): readonly SessionRow[] => (pages[i]?.kind === "ok" ? pages[i].items : []);
    const body = itemsAt(0).find((row) => row.agent_id === null);
    if (body === undefined) {
      markGone();
      return;
    }
    // 枠の一覧より先に読んだ会話も、続きの会話なら区切りから出す
    if ((known ?? []).length === 0) reader.update([body]);
    setSession(body);
    if (delivering.current || (body.open_questions ?? []).length > 0) await readInputs();
    // マシンの状態（つながっていない）は添え書きのために読む。読めなくても会話は読む
    const machines = pageOf<MachineRow>(await client.call("machines.list", [{}]));
    const found = machines.kind === "ok" ? (machines.items.find((m) => m.machine_id === body.machine_id) ?? null) : null;
    setMachine(found);
    addAgents(new Map(places.map((place, i) => [conversationKey(place), itemsAt(i).filter((row) => row.agent_id !== null)])));
    await serial(async () => {
      syncEpoch();
      if (!pos.loaded) await loadLatest();
      else await readNewer();
    });
    if (pos.gone) return;
    setStatus("ready");
    if (!body.status?.workspace?.branch) setBranch((prev) => lastBranchOf(cache.tail().items.slice(-BRANCH_CHUNKS)) ?? prev);
    cache.commit({ machine: found, session: body, agents: [...knownAgents.current.values()].flat() } satisfies SessionRows);
    setReadFor(kept);
  }, [addAgents, cache, client, reader, serial, restore, markGone, syncEpoch, loadLatest, readNewer, readInputs]);

  const polling = useForegroundPolling(read, POLL_MS, docked && readFor !== io.device);

  // 端末のデータはフロントより後に開くことがある。開いたら、次の読み出しを待たずにキャッシュの分を出す
  useEffect(() => {
    if (io.device === null) return;
    if (exists) void restore().catch(() => {});
    else cache.clear(io.device);
  }, [io.device, restore, exists, cache]);

  // ページを離れるか隠すときに、まだ書いていない分を書く
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") cache.flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cache.flush();
    };
  }, [cache]);

  const loadOlder = useCallback(async () => {
    setOlderFailed(false);
    await serial(async () => {
      const { oldestSeq, trimmedBefore } = latest.current;
      // カーソルの連番のチャンクは返らない。上限で落とした境目のチャンクには落とした行が残るので、そのチャンクから読む
      const cursor = trimmedBefore === null ? oldestSeq : trimmedBefore + 1;
      if (cursor === null) return;
      try {
        const page = await reader.older(cursor);
        if (page.kind !== "ok") throw new Error("read");
        cache.older(page.items, cursor, page.next !== null);
        if (page.items.length > 0) await latest.current.prepend(page.items.map(toChunk));
        setOlderMore(page.next !== null && page.items.length > 0);
      } catch {
        setOlderFailed(true);
      }
    });
  }, [cache, reader, serial]);

  const loadNewer = useCallback(async () => {
    await serial(async () => {
      const from = latest.current.trimmedAfter;
      if (from === null) return;
      // 落とした境目のチャンクも含めて読む
      const page = await reader.newer(from - 1);
      if (page.kind !== "ok") return;
      cache.newer(page.items);
      await latest.current.append(page.items.map(toChunk), page.next === null);
      position.current.newest = newestOf(page.items) ?? position.current.newest;
    });
  }, [cache, reader, serial]);

  // 最新の 1 ページから読み直す
  const backToLatest = useCallback(async () => {
    await serial(loadLatest);
  }, [serial, loadLatest]);

  const agents = useMemo(() => [...agentsOf.values()].flat(), [agentsOf]);
  // 読んだ分より前に、切り替わる前の会話がある
  const olderConversation = reader.hasBefore(transcript.oldestSeq);
  // 端末の写しを先に出した間は、つながりを受けるまで古い分があると言わない。頼んでも空が返り、流れは同じ並びでもう一度は頼まない
  return { transcript, machine, session, branch, inputs, readInputs, agents, status, olderMore: reader.isLinked(transcript.oldestSeq) && (olderMore || olderConversation), olderFailed, cacheChecked, readAt: polling.lastReadAt ?? cachedAt, polling, loadOlder, loadNewer, backToLatest, retry: read };
}

type OpenThread = { agentId: string; evict: () => void };
type OpenThreads = { makeRoom(agentId: string): void; add(thread: OpenThread): void; remove(thread: OpenThread): void };

// 開いているサブエージェントの会話。同時に開けるのは OPEN_SUBAGENTS_MAX までで、次を開く前に、最も前に開いた会話を
// 読み出しごと止めてカードを畳む。同じ会話を別のカードで開くときも、Worker の流れを取り合わないよう前のカードを畳む
function createOpenThreads(): OpenThreads {
  let threads: readonly OpenThread[] = [];
  return {
    makeRoom(agentId) {
      threads.find((thread) => thread.agentId === agentId)?.evict();
      while (threads.length >= OPEN_SUBAGENTS_MAX) threads[0]?.evict();
    },
    add(thread) {
      threads = [...threads, thread];
    },
    remove(thread) {
      threads = threads.filter((held) => held !== thread);
    },
  };
}

// 開いたサブエージェントの会話。本体と同じく末尾の 1 ページから読み、開いている間は 2 秒ごとに新しい方へ読む
function openSubagent(
  client: LocalClient,
  row: TalkPlace & { agent_id: string | null },
  transcript: () => { epoch: number; openStream(agentId: string): TranscriptStream },
  opened: OpenThreads,
): ReturnType<SubagentSource["open"]> {
  const agentId = row.agent_id ?? "";
  return {
    subscribe(onUnits, onClose) {
      opened.makeRoom(agentId);
      const stream = transcript().openStream(agentId);
      const off = stream.subscribe(onUnits);
      let newest: number | null = null;
      let epoch = transcript().epoch;
      let closed = false;
      const call = async (item: { direction: "older" | "newer"; cursor?: string }) =>
        pageOf<MessageRow>(
          await client.call("local_messages.list", [{ ...requestOf(row), agent_id: agentId, ...item }]),
        );
      const read = async () => {
        // Worker を作り直していたら、この流れの行も消えているので、末尾のページから読み直す
        if (epoch !== transcript().epoch) {
          epoch = transcript().epoch;
          newest = null;
        }
        for (let guard = 0; guard < 20; guard += 1) {
          const page = await call(newest === null ? { direction: "older" } : { direction: "newer", cursor: String(newest) });
          // 読んでいる間に閉じたら足さない（足すと、閉じた流れを Worker が作り直す）
          if (closed) return;
          if (page.kind !== "ok") throw new Error("read");
          const fresh = page.items.filter((m) => newest === null || m.seq > newest);
          if (fresh.length > 0) {
            const reload = await stream.append(fresh.map(toChunk), page.next === null);
            if (closed) return;
            newest = newestOf(fresh) ?? newest;
            if (reload.length > 0) {
              // バイト列が続かない。次の読み出しで末尾のページから読み直す
              await stream.reset();
              newest = null;
              return;
            }
          }
          if (page.next === null || newest === null) return;
        }
      };
      const stop = startForegroundPolling(read, POLL_MS);
      const close = () => {
        if (closed) return;
        closed = true;
        opened.remove(thread);
        stop();
        off();
        stream.close();
      };
      const thread: OpenThread = {
        agentId,
        evict: () => {
          close();
          onClose();
        },
      };
      opened.add(thread);
      return close;
    },
  };
}

type LocalSessionProps = { client: LocalClient; io: ScreenIo; frame: FrameState; machineId: string; containerId: string; sessionId: string; self?: string | null; onDeleted?: (() => void) | undefined };

/** R17。見出し・流れ（ConversationFlow と UnitView）・問いの帯と入力欄の置き場所を並べる @internal */
export function LocalSession({ client, io, frame, machineId, containerId, sessionId, self = null, onDeleted }: LocalSessionProps) {
  const { t } = useI18n();
  // パネルの配置のチャットのタブでは、URL が指していない会話は、自分のパスと空の後ろの値を読む（screens/frame/panel-layout.tsx の ChatSlot）
  const tab = useContext(SessionTabContext);
  const owner = tab?.owner ?? true;
  const location = usePlace();
  const navigate = useNavigate();
  // パネルの配置で描く幅では、進捗のパネルがこの会話を指していれば、その中身を描く。実行の詳細とファイルのタブは会話から離して枠が描く（run-detail.tsx・editor-file-view.tsx）。ほかの幅では null で、URL が指すパネルを 1 つ、会話の中に描く
  const dock = useContext(DockPanelsContext);
  const feed = useContext(SessionFeedContext);
  // 中継が会話を切り替えても、URL は開いたときのまま、1 本の会話の続きを読む
  const linked = useMemo(() => conversationWith([...feed.rows, ...feed.movedAway], { machine_id: machineId, container_id: containerId, session_id: sessionId }), [feed.rows, feed.movedAway, machineId, containerId, sessionId]);
  const rows = useMemo(() => (linked === undefined ? [] : [...linked.earlier, linked.row]), [linked]);
  // 横のパネルは、切り替わる前の会話の URL で開いたままのことがあるので、つながるどの会話を指していても、この会話のものとして描く
  const ownPaths = new Set([location.pathname, sessionPath({ machine_id: machineId, container_id: containerId, session_id: sessionId }), ...rows.map(sessionPath)]);
  const ownDocks = dock === null ? [] : talkDocks(dock.places).filter(({ place }) => ownPaths.has(place.pathname));
  const progressPlace = ownDocks.find(({ id }) => id === "progress")?.place ?? null;
  // 受け入れテストの詳細は、フィーチャートグルが Off の間は出さない
  const flags = useContext(FeatureFlagsContext);
  const testsOn = flags.get("acceptance_tests") === true;
  const scenariosOn = hasScenarioPanel(
    feed.containers.find((c) => c.machine_id === machineId && c.session_id === containerId),
    flags,
  );
  const kindOf = (search: string): PanelKind | null => {
    const kind = panelOf(search);
    return (kind === "test" && !testsOn) || (kind === "scenarios" && !scenariosOn) ? null : kind;
  };
  const requested = dock === null ? kindOf(location.search) : null;
  // 進捗の、URL の後ろの値。パネルの配置で描かない幅では、実行の詳細も同じ欄に描く
  const progressSearch = dock === null ? location.search : (progressPlace?.search ?? "");
  const progressKind = kindOf(progressSearch);
  // 一覧に無い会話（止まった置き場の会話）を開いている間は、前の会話とのつながりを出せるよう止まった置き場の会話も読む（#1267）
  const { watchPast } = feed;
  const unlisted = feed.kind === "ready" && linked === undefined;
  // 別の PC から移ってきた会話も、元の PC の会話（止まった置き場にある）とつながるまで読む
  const movedFrom = feed.followsMoves ? feed.containers.find((c) => c.machine_id === machineId && c.session_id === containerId)?.moved_from : undefined;
  const unjoined = movedFrom !== undefined && linked !== undefined && !rows.some((row) => row.machine_id === movedFrom);
  const needsPast = unlisted || unjoined;
  useEffect(() => (needsPast ? watchPast() : undefined), [needsPast, watchPast]);
  const s = useLocalSession(client, io, machineId, containerId, sessionId, feed.kind === "loading" ? null : rows, ownDocks.length > 0);
  const { transcript, machine } = s;
  // 今の会話。送る文・状態・見出しは、どれもこの会話のもの
  const session = useMemo(() => {
    if (s.session === null) return null;
    const at = rows.findIndex((row) => s.session !== null && conversationKey(row) === conversationKey(s.session));
    return withEarlier(s.session, rows.slice(0, Math.max(at, 0)));
  }, [s.session, rows]);
  const currentId = session?.session_id ?? sessionId;
  const refused = isInputRefused(machine, containerId);
  // 承認と `ndf ask` の質問の依頼は、セッションのコンテナにしか作られない。フロントから答えられない会話では読まない
  const approvals = useSessionApprovals({ client, io, frame, session: refused ? null : session, hiddenToo: true });
  const queueRow = useSessionQueue(client, machineId, containerId, progressKind === "run" || progressKind === "talk" ? progressSearch : "", progressPlace !== null) ?? null;
  const isSession = SESSION_CONTAINER.test(containerId);

  // 開けた会話を端末に残し、次に最初のページ（R2）を開いたときにこの会話を出す（web-routes.md の「ルートマップ」）
  const device = io.device;
  const opened = session !== null;
  // チャットのタブを並べているときは、URL が指す会話（フォーカスのある会話）だけを残す
  useEffect(() => {
    if (!opened || device === null || !owner) return;
    void device.remember("last-conversation", { machine_id: machineId, container_id: containerId, session_id: sessionId });
  }, [device, opened, owner, machineId, containerId, sessionId]);

  // サブエージェントの会話の行を引く表と、開く入口。フロントの再描画で作り直さない（開いた会話の購読を切らさない）
  const agentsRef = useRef(s.agents);
  agentsRef.current = s.agents;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const subagents = useMemo<SubagentSource>(() => {
    const opened = createOpenThreads();
    return {
      find: (call) => {
        const sessionIds = [...new Set(agentsRef.current.map((row) => row.session_id))];
        return sessionIds.map((id) => findSubagent({ id: call.id, resultAgentId: call.resultAgentId, containerId, sessionId: id }, agentsRef.current)).find((row) => row !== null) ?? null;
      },
      open: (row) => openSubagent(client, row, () => transcriptRef.current, opened),
      images: (row) => transcriptRef.current.imagesOf(row.agent_id ?? ""),
    };
  }, [client, containerId]);

  // 問いへの答えと会話の文。どのカードと欄からの操作も、フロントに 1 つの書き込みの入口を通す
  const action = useSettingsAction(client, io, { returnTo: location.pathname, failed: "local.answer.actionFailed", reload: () => void s.readInputs().catch(() => {}) });
  // 取り下げが確定した入力。一覧を読み直すまでの間に、送信中の行へ戻したり、もう一度取り下げたりしない
  const [withdrawnIds, setWithdrawnIds] = useState<ReadonlySet<string>>(new Set());
  const inputs = useMemo(() => s.inputs.map((input) => (withdrawnIds.has(input.input_id) ? { ...input, state: "withdrawn" as const } : input)), [s.inputs, withdrawnIds]);
  const withdrawInput = (inputId: string, done: MessageKey, onWithdrawn?: () => void, sent?: SentText) =>
    action.run(
      "local_inputs.withdraw",
      {},
      { ids: { machine_id: machineId, input_id: inputId } },
      done,
      () => {
        setWithdrawnIds((last) => new Set([...last, inputId]));
        onWithdrawn?.();
      },
      (reason) => {
        // 取り下げる前に PC が渡し始めていた。続けて、PC の側で取り消す
        if (reason !== "already_delivered" || sent === undefined || !cancelsHanded) return false;
        cancelHanded(inputId, sent);
        return true;
      },
    );
  const withdrawMessage = (inputId: string, done: MessageKey, onWithdrawn?: () => void) => withdrawInput(inputId, done, onWithdrawn, sentTextOf(inputs.find((input) => input.input_id === inputId)));
  const online = io.online();
  // つながっていない間は送れない。端末に貯めて後から送ると、進んだ会話に古い指示が渡る
  const container = session === null ? null : containerOfRow(session, feed.containers);
  const stopped = session !== null && isSessionStopped(machine, session, container);
  // 質問のカードと開始のページから会話の入力欄へ入れる下書き。同じ文を続けて入れても届くよう、入れた回数を添える
  const [preset, setPreset] = useState<ComposerPreset | null>(null);
  // 最後に送った応答の停止。一覧に出るまでの間も、止めている途中とする
  const [stopId, setStopId] = useState<string | null>(null);
  const stopListed = stopId !== null && inputs.some((input) => input.input_id === stopId);
  // 一覧に出たら忘れる。中継の切り替えが続いて一覧の範囲から外れた停止を、止めている途中へ戻さない
  useEffect(() => {
    if (stopListed) setStopId(null);
  }, [stopListed]);
  // 渡し始めた後の文も取り消せるか。端末を動かしている会話で、受け取れる版の nd ランタイムだけ
  const cancelsHanded = isSession && machine?.input_cancel === true;
  // 取り消しを頼んだ、渡し始めた後の文と、その停止の入力の ID
  const [cancelling, setCancelling] = useState<(SentText & { messageId: string; stopId: string }) | null>(null);
  const cancelHanded = (messageId: string, sent: SentText) => {
    // 欄へ戻すのは、PC の結果が届いてから 1 回だけにする
    if (flight.current !== null) flight.current.putBack = () => {};
    action.run("local_inputs.interrupt", {}, { ids: { machine_id: machineId, container_id: containerId, session_id: currentId, message_id: messageId } }, "local.message.stopping", (item) => {
      const inputId = String(item["input_id"]);
      setStopId(inputId);
      setCancelling({ ...sent, messageId, stopId: inputId });
      action.setNote(null);
    });
  };
  // 開始のページで選び直したら、前に選んだ指示の文と入れ替える
  const onFill = useCallback((text: string) => setPreset((last) => ({ text, count: (last?.count ?? 0) + 1, mode: "replace" })), []);
  // 質問のカードと承認資料の「質問する」の下書きは、書きかけの後ろへ足す
  const appendDraft = useCallback((text: string) => setPreset((last) => ({ text, count: (last?.count ?? 0) + 1, mode: "append" })), []);
  // 取り消せたか、応答を止めたら、直して送れるよう、文を書きかけの後ろへ足す。止めるものが無かったときは足さない
  useEffect(() => {
    if (cancelling === null) return;
    const stateOf = (id: string) => inputs.find((input) => input.input_id === id)?.state;
    const [message, stop] = [stateOf(cancelling.messageId), stateOf(cancelling.stopId)];
    if (message !== "withdrawn" && (stop === undefined || stop === "pending")) return;
    setCancelling(null);
    if (message !== "withdrawn" && stop !== "delivered") return;
    if (cancelling.text.trim() !== "") appendDraft(cancelling.text);
    if (cancelling.images > 0) action.setNote({ key: "local.message.image.notReturned", alert: false });
  }, [cancelling, inputs, appendDraft, action]);
  // 共有文書で要素を添えて来たら、書きかけを変えずに入力欄へ移る
  const composerVisit = goesToComposer(location.state) ? location.key : null;
  useEffect(() => {
    if (composerVisit !== null) appendDraft("");
  }, [composerVisit, appendDraft]);
  const attached = useAttachedElements(self, containerId);
  // 書きかけは、開いた URL の会話ごとに、このタブに残す（#1040）
  const kept = useMemo(() => keptDrafts(window.sessionStorage, self, conversationKey({ machine_id: machineId, container_id: containerId, session_id: sessionId })), [self, machineId, containerId, sessionId]);
  const answers = useMemo<QuestionAnswers | null>(() => {
    if (session?.role !== "organizer" || refused) return null;
    const ids = { machine_id: machineId, container_id: containerId, session_id: currentId };
    return {
      // 端末のキャッシュの古い行には項目が無い
      openQuestions: session.open_questions ?? [],
      inputs,
      online,
      busy: action.busy,
      send: (questionId, values, onSent) => action.run("local_inputs.create", { question_id: questionId, answers: values }, { ids }, "local.answer.sent", onSent),
      withdraw: (inputId) => withdrawInput(inputId, "local.answer.withdrawn"),
      draft: stopped ? null : appendDraft,
      kept,
    };
  }, [session, inputs, online, action, machineId, containerId, currentId, stopped, refused, kept, appendDraft]);
  // 守りの検査で止まった作り方の、別の道を選ぶ入口。問いに答えられる会話でだけ選べる
  const safetyChoices = useMemo<SafetyChoices | null>(() => {
    if (answers === null || stopped) return null;
    const ids = { machine_id: machineId, container_id: containerId, session_id: currentId };
    return {
      inputs,
      online,
      busy: action.busy,
      choose: (text) => action.run("local_inputs.create", { question_id: null, answers: [text] }, { ids }, "local.safety.sent"),
    };
  }, [answers, stopped, inputs, online, action, machineId, containerId, currentId]);
  // 会話の末尾に出している設定の案。変わったら、末尾を見ている人には末尾へ送る
  const [planKey, setPlanKey] = useState("");
  const [browserKey, setBrowserKey] = useState("");
  // 別のページでつながっている、手元の Chrome への接続。カードが読み、帯が出す
  const [browserElsewhere, setBrowserElsewhere] = useState<ComponentProps<typeof BrowserBar>["elsewhere"]>(null);
  const hasOlder = transcript.hasOlder || s.olderMore;
  // 移した先の会話ログはコピーの続きから始まるので、いつも前がある。元の PC の会話とつながる前に頼んでも何も返らず、自動の読み足しが同じ並びではもう頼まないので、読める分があると分かってから頼む
  const loadsOlder = movedFrom === undefined ? hasOlder : s.olderMore || transcript.trimmedBefore !== null;
  const { landed, landedAt } = useMemo(() => {
    const { landed, byUnit } = matchDelivered(transcript.units, inputs, hasOlder);
    const landedAt = new Map(transcript.units.flatMap((unit) => {
      const input = byUnit.get(unit.key);
      return input === undefined ? [] : [[input.input_id, "at" in unit ? unit.at : null] as const];
    }));
    return { landed, landedAt };
  }, [transcript.units, inputs, hasOlder]);
  // 押してから一覧に出るまでの、送った文。確定しなかったら、putBack で欄へ戻す。確定する前に取り消すと canceller を止め、分かり次第取り下げる
  const [sending, setSending] = useState<Sending | null>(null);
  const flight = useRef<{ text: string; images: readonly File[]; putBack: () => void; canceller: AbortController } | null>(null);
  // 送った文の ID から、押した時点で決めた行の鍵を引く表と、鍵の通し番号
  const [sentKeys, setSentKeys] = useState<ReadonlyMap<string, string>>(new Map());
  const sentCount = useRef(0);
  // 画像の要約値を作っているか、一時置き場へ送っている途中。操作の送信の合間なので、action.busy と合わせて見る
  const [uploading, setUploading] = useState(false);
  const busy = action.busy || uploading;
  const listedSending = sending === null ? undefined : inputs.find((input) => input.input_id === sending.inputId);
  useEffect(() => {
    if (sending === null || busy) return;
    if (sending.inputId === null) {
      flight.current?.putBack();
      setSending(null);
    } else if (listedSending !== undefined) {
      // 取り下げの返事を受け取れなくても、一覧で取り下げたと分かれば、文を欄へ戻す
      if (listedSending.state === "withdrawn" && flight.current?.canceller.signal.aborted === true) flight.current.putBack();
      setSending(null);
    }
  }, [sending, listedSending, busy]);
  const sendMessage = (text: string, images: readonly File[], onFailed: () => void, feature?: MessageFeature) => {
    const canceller = new AbortController();
    const current = { text, images, putBack: onFailed, canceller };
    flight.current = current;
    sentCount.current += 1;
    const key = `sent:new-${sentCount.current}`;
    setSending({ key, text, images: images.length, at: new Date(io.clock.epochMs()).toISOString(), inputId: null });
    const ids = { machine_id: machineId, container_id: containerId, session_id: currentId };
    const create = (imageIds: readonly string[]) =>
      action.run("local_inputs.create", { question_id: null, answers: text.trim() === "" ? [] : [text], ...(imageIds.length === 0 ? {} : { images: imageIds }), ...(feature === undefined ? {} : { feature }) }, { ids }, "local.message.sent", (item) => {
        // 送ったことは行の状態で分かるので、知らせない
        action.setNote(null);
        const inputId = String(item["input_id"]);
        setSentKeys((last) => new Map([...last, [inputId, key]]));
        setSending((last) => (last === null ? null : { ...last, inputId }));
        if (!canceller.signal.aborted) return;
        withdrawInput(inputId, "local.message.withdrawn", () => {
          current.putBack();
          setSending(null);
        }, { text, images: images.length });
      });
    if (images.length === 0) return create([]);
    // 画像の要約値 → 送り先 → 直の送信 → 文の作成と続ける。どこかで止まるか取り消せば、文を作らずに、文と画像を欄へ戻す
    const cancelled = new Promise<never>((_resolve, reject) => canceller.signal.addEventListener("abort", () => reject(canceller.signal.reason)));
    cancelled.catch(() => {});
    const during = async (step: () => Promise<void>) => {
      setUploading(true);
      try {
        await step();
      } catch {
        action.setNote(canceller.signal.aborted ? { key: "local.message.withdrawn", alert: false } : { key: "local.message.image.notSent", alert: true });
      } finally {
        setUploading(false);
      }
    };
    void during(async () => {
      const facts = await Promise.race([imageFactsOf(images), cancelled]);
      action.run("local_input_images.create", { images: facts }, { ids }, "local.message.sent", (item) => {
        action.setNote(null);
        const targets = (item as OneItem<"local_input_images.create">).images;
        void during(async () => {
          canceller.signal.throwIfAborted();
          await Promise.race([uploadImages(io.postForm, targets, images), cancelled]);
          create(targets.map(({ image_id }) => image_id));
        });
      });
    });
  };
  // 送った文が一覧に出るまでの取り消し。作成の返事の前なら覚えておき、返事が来たら取り下げる
  const cancelSending = (putBack: (text: string, images: readonly File[]) => void) => {
    const current = flight.current;
    if (sending === null || current === null) return;
    if (sending.inputId === null) {
      current.putBack = () => putBack(current.text, current.images);
      current.canceller.abort();
      return;
    }
    withdrawInput(sending.inputId, sending.images === 0 ? "local.message.withdrawn" : "local.message.image.notReturned", () => {
      putBack(current.text, []);
      setSending(null);
    }, { text: current.text, images: sending.images });
  };
  const readImages = useMemo(() => readImagesOf(transcript.units), [transcript.units]);
  const repo = useMemo(() => sessionRepoOf(session?.status), [session?.status]);
  // 進捗と実行の詳細で、行のリポジトリの GitHub の owner/name を引くのに使う（#1153）。nd ランタイムが送らない前の行のため
  const sessionRepository = container?.repository ?? repo?.repository ?? null;
  const projectId = container?.project_id ?? null;
  const project = feed.projects.find((one) => one.project_id === projectId) ?? null;
  const knownRepos = useMemo<KnownRepos>(
    () => ({ session: sessionRepository, repositories: feed.repositories.filter((row) => row.project_id === projectId).map((row) => row.github_repo) }),
    [sessionRepository, projectId, feed.repositories],
  );
  // 会話の番号の行き先。状態と一覧は届くたびに作り直されるので、中身が同じなら同じ値を渡し、すべての発言を描き直さない
  const mainRepo = useRef<SessionRepo | null>(null);
  mainRepo.current = mainRepoOf(session?.status, container?.repository ?? null, mainRepo.current);
  const refsKey = JSON.stringify({ repo: mainRepo.current?.repository ?? null, redmine: mainRepo.current?.redmine ?? null, repositories: knownRepos.repositories } satisfies RefRepo);
  const refs = useMemo(() => JSON.parse(refsKey) as RefRepo, [refsKey]);
  // 流れに描く単位。内部の行と思考は、切り替えを入れたときだけ出す。ほかの判定は元の並び（transcript.units）を読む
  const { detail, setDetail } = useTranscriptDetail();
  const shown = useMemo(() => shownUnits(transcript.units, detail), [transcript.units, detail]);
  // 会話のタブが見えているか。資料のタブの後ろに隠れている間は、下書きを入れた入力欄へのフォーカスを、見えるまで待つ
  // 要件の案に答える入口。直せるのは最後の案だけで、カードから送った文が会話に載るまでは、送っている途中とする
  const draftLeads = useMemo(() => [t("local.requirements.beginText"), t("local.requirements.talkText")], [t]);
  const latestDraft = useMemo(() => latestDraftOf(transcript.units, draftLeads), [transcript.units, draftLeads]);
  const requirementsAnswers =
    answers === null || stopped
      ? null
      : {
          latest: latestDraft,
          sending: [sending?.text, ...inputs.filter(({ state, question_id }) => question_id === null && (state === "pending" || state === "claimed")).map((input) => input.answers[0])].some((text) => draftLeads.some((lead) => text?.startsWith(lead) === true)),
          online,
          busy: busy || sending !== null,
          send: (text: string) => sendMessage(text, [], () => {}),
          kept,
        };
  const shownTab = useContext(PollingShownContext);
  // セッションのファイルを開けるか。持ち主のマシン（machines.list は自分のマシンだけを返す）の、フロントから始めたセッションのコンテナのとき。
  // スマートフォンの幅でも、ファイルの名前と URL から本文だけを開く。見出しの 1 行を保つため、見出しのボタンは 640 px 以上だけに出す（web-panels.md の「エディターのパネル」）。
  // 幅は描くたびに読まず、変わったら描き直す。描いたときの幅のままだと、幅を変えてもほかの理由で描き直すまでボタンが残る
  const phoneWidth = useMedia(NARROW_MEDIA);
  const editorAllowed = isSession && container !== null && machine !== null;
  // 手元の Chrome への接続のカードと帯を出すか。頼めるのは動いているセッションで、つなげるのは持ち主だけ
  const browserOn = useContext(FeatureFlagsContext).get("local_browser") === true && editorAllowed && container.state === "running";
  // サイドバーのリポジトリと同じ値から決め、分け合う接続を、読む時刻の違いで切らない
  const editorMachine = feed.machines.find((one) => one.machine_id === machineId) ?? machine;
  const fileSearch = useContext(FileSearchContext);
  // 再開した後の値がまだ届いていない間は、キューを止まったときのまま（中断）出す
  const beforeResume = container !== null && isBeforeResume(container, queueRow?.received_at ?? null);
  // 順番待ちの並び順（#1580）。持ち主の、動いているセッションで、つながっていて、NDF が受けるときだけ動かせる
  const queue = queueRow?.queue ?? null;
  const block = isSession ? orderBlock({ online: io.online(), machine, container, halted: container === null || isHalted(container) || beforeResume, queue }) : "not_owner";
  const ordering = useQueueOrder(client, io, { machineId, container, queue, receivedAt: queueRow?.received_at ?? null, block });
  // 計画に無い自分の Issue / チケット（#2616）。できるのは、並び順と同じく持ち主だけ
  const own = useQueueAdds(client, io, { container, queue, block });
  // 実行が動いている間は、進捗のパネルを初めから開く。開くのはパネルの配置だけ
  const pane = useProgressPane(!stopped && isQueueActive(queueRow?.queue ?? null, beforeResume));
  // 会話の中に描くパネル。描いている間は、会話を覆う。開いているファイルが無いエディターは描かない
  const openFile = lastSeenFile(useOpenFiles().rows, containerId);
  const panel = requested === "editor" && (!editorAllowed || openFile === undefined) ? null : requested;
  // パネルの配置では、フォーカスのある会話の実行が動いていれば、進捗のパネルを開く
  const offered = owner && pane.open;
  const offer = dock?.offer;
  useEffect(() => {
    if (offered) offer?.(location.pathname);
  }, [offered, offer, location.pathname]);
  // 見つからない会話の中身を出すパネルを、開いたままにしない
  const gone = s.status === "notFound";
  const leave = dock?.leave;
  useEffect(() => {
    if (gone) leave?.(location.pathname, null);
  }, [gone, leave, location.pathname]);
  // この会話で最後に見ていたパネル（シナリオのほか）の、URL の後ろの値。見出しのボタンで、もう一度開く
  const seenPanel = useRef("");
  useEffect(() => {
    if (panel !== null && panel !== "scenarios") seenPanel.current = location.search;
  }, [panel, location.search]);
  // 進捗のほかに最後に開いた中身（実行の詳細・承認資料・判断資料）の、URL の後ろの値。見出しのタブで、進捗から戻る。
  // パネルの配置では、最後に見た実行の詳細のパネルが指す実行で、進捗の行の印に使う
  const contentPanel = useRef("");
  const content = dock !== null ? shownRun(dock.places, containerId) : progressKind !== null && progressKind !== "queue" && progressKind !== "scenarios" ? progressSearch : contentPanel.current;
  useEffect(() => {
    contentPanel.current = content;
  }, [content]);
  const now = useStatusNow(io.clock);
  // 進捗を閉じたことを覚えるのも忘れるのも、パネルの配置のときだけ（覚えるのは dock-places.ts）。会話を覆うパネルは、会話へ戻るのに必ず閉じる
  const isDocked = dock !== null;
  const { setClosed } = pane;
  const forgetClosed = useCallback(() => {
    if (isDocked) setClosed(false);
  }, [isDocked, setClosed]);
  // リポジトリのページから開いたエディター（スマートフォンの幅）は、閉じるとリポジトリへ戻る
  const isFromFiles = (location.state as { fromFiles?: unknown } | null)?.fromFiles === true;
  // スマートフォンの幅で、開いているファイルが無いエディターは出さず、リポジトリのページへ移る。そのページは最後に開いた会話のセッションに合わせるので、先に残す
  const needsTree = dock === null && requested === "editor" && editorAllowed && openFile === undefined;
  const rememberTalk = () => Promise.resolve(device?.remember("last-conversation", { machine_id: machineId, container_id: containerId, session_id: sessionId })).catch(() => undefined);
  useEffect(() => {
    if (!needsTree) return;
    if (isFromFiles) return void navigate(-1);
    return untilCleanup(
      rememberTalk(),
      () => void navigate(routePath("R2"), { replace: true, state: { showList: true, side: "workspace" } }),
    );
  }, [needsTree]);
  // エディターのメニューの「リポジトリの検索」。スマートフォンの幅ではサイドバーが無いので、検索のページへ移る。「戻る」でファイルへ戻れるよう、履歴に積む
  const openFileSearch = () => {
    if (fileSearch !== null) return fileSearch.open();
    void rememberTalk().then(() => navigate(routePath("R2"), { state: { showList: true, side: "workspace", search: true, focusName: true } }));
  };
  const [editorMenuHost, setEditorMenuHost] = useState<HTMLElement | null>(null);
  const closePanel = () => {
    if (isFromFiles) return void navigate(-1);
    void navigate({ pathname: location.pathname, search: withoutPanel(location.search) }, { replace: true });
  };
  const openPanel = () => void navigate({ pathname: location.pathname, search: withSeenPanel(location.search, seenPanel.current) });
  // パネルの配置では、進捗のパネルを開くか、開いていれば中身を替えずにフォーカスを移す
  const openProgress = () => void navigate({ pathname: location.pathname, search: progressPlace?.search ?? withPanel("", { panel: "queue" }) }, { state: { focus: true } });
  const openScenarios = () => void navigate({ pathname: location.pathname, search: withPanel("", { panel: "scenarios" }) }, { state: { focus: true } });
  const stay = (location.state as { stay?: unknown } | null)?.stay === true;
  // 見出しのタブは URL の値だけを変える。ブラウザーの「戻る」で前のタブへ戻れるよう、履歴に積む
  const tabFocus = (location.state as { tab?: unknown } | null)?.tab === true;
  const openTab = (search: string) => {
    void navigate({ pathname: location.pathname, search }, { state: { stay: true, tab: true } });
  };
  // そのセッションで最後に見たファイルのタブへ移る。開いているファイルが無ければ、同じ URL から枠がリポジトリのツリーを出す
  const openEditorPanel = useCallback((replace: boolean) => {
    const isOpen = raiseLastSeen(containerId);
    if (panelOf(location.search) === "editor") return;
    forgetClosed();
    void navigate({ pathname: location.pathname, search: withPanel("", { panel: "editor" }) }, { replace: replace || !isOpen, state: { stay: true } });
  }, [containerId, location.pathname, location.search, navigate, forgetClosed]);
  // 会話・判断資料の根拠・承認資料の差分のファイルの名前から、ファイルのタブでその行を開く。開いていれば、2 つ目を出さずにそのタブへ移る
  const openInEditor = useCallback<EditorOpener>(
    (target) => void openFilesOf(sessionFilesOf({ machine_id: machineId, session_id: containerId })).open({ target, preview: false, talk: location.pathname }, openPlanOf(target, sessionRepository ?? "", knownRepos.repositories)),
    [machineId, containerId, location.pathname, sessionRepository, knownRepos],
  );
  const editorOpener = useMemo<EditorOpener | null>(
    () =>
      editorAllowed
        ? (target) => {
            openInEditor(target);
            openEditorPanel(false);
          }
        : null,
    [editorAllowed, openInEditor, openEditorPanel],
  );
  // 承認資料の「質問する」は、質問のカードと同じ下書きの入口で入力欄へ入れる
  const ask = (title: string) => {
    appendDraft(t("local.approval.askDraft", { title }));
    // パネルが会話を覆っていれば、閉じて入力欄を見せる
    if (panel !== null) closePanel();
  };
  // 会話のタブから離して描く承認待ちの詳細から頼まれたこと。会話を読み終えてから、ファイルはセッションのファイルを開けると分かってから受け取る
  const [talkRequest, setTalkRequest] = useContext(TalkRequestContext) ?? [null, null];
  const received = session !== null && talkRequest !== null && ownPaths.has(talkRequest.path) && ("draft" in talkRequest || editorAllowed) ? talkRequest : null;
  useEffect(() => {
    if (received === null) return;
    setTalkRequest?.(null);
    if ("draft" in received) appendDraft(received.draft);
    else {
      openInEditor(received.file);
      openEditorPanel(true);
    }
  }, [received, setTalkRequest, appendDraft, openInEditor, openEditorPanel]);
  const statusLine = <SessionStatusBar status={session?.status ?? null} now={now} ndf={session?.ndf_version ?? null} />;
  // 停止・再開・削除の口。見出しと入力欄の場所の「再開」で 1 つを使い、押した後の確かめと準備を同じにする
  const control = useSessionControl({
    client,
    io,
    container,
    machine,
    teamId: project?.team_id ?? null,
    returnTo: session === null ? location.pathname : sessionPath(session),
    reload: feed.reload,
    feed,
  });
  // スマートフォンの幅では見出しの知らせが本文と流れるので、再起動と別の PC での再開の進みと理由は、いつも見える入力欄の上に出す
  const dockedControl = phoneWidth && control !== null && isProgressDocked(control) ? control : null;

  // 送った文は、押した時点で末尾に出し、会話に載った後もその発言に同じ鍵で添えて、行を出し直さない
  const placed = placeSent(transcript.units, inputs, hasOlder, sending, { now: io.clock.epochMs(), working: session?.state?.kind === "working" || session?.state?.kind === "asking", stopped, delayReason: delayReasonOf(machine, session), keys: sentKeys });
  const flow = arrangeFlow(shown, placed.tail);
  const misplacedIds = flow.misplaced.flatMap((row) => (row.inputId === null ? [] : [row.inputId])).join(" ");
  // Claude が読んだのに会話ログの発言に当てられない文は、1 つにつき 1 回だけ、ID と画像の枚数をログに残す。文の中身は出さない
  const reportedMisplaced = useRef(new Set<string>());
  useEffect(() => {
    const fresh = misplacedIds.split(" ").filter((id) => id !== "" && !reportedMisplaced.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) reportedMisplaced.current.add(id);
    sentLog.warn("フロントから送った文を会話ログの発言に当てられず、送った時刻の位置に並べた", { input_ids: fresh });
  }, [misplacedIds]);

  const head = <TopBar title={t("routes.localSession.title")} />;
  if (s.status === "notFound") {
    return (
      <>
        {head}
        <EmptyState kind="notFound" nextTo={routePath("R2")} />
      </>
    );
  }
  if (s.status === "loading" || session === null) {
    // 読めたことが無いとき。つながっていなければ読めないことを、読み出しが失敗したなら失敗を言う
    let body = <Loading />;
    if (!io.online() && (io.device === null || s.cacheChecked)) body = <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />;
    else if (io.online() && !s.polling.online) body = <ErrorNotice code="unavailable" onRetry={() => void s.retry().catch(() => {})} />;
    return (
      <>
        {head}
        {body}
        <DockLoading />
      </>
    );
  }

  // 枠の一覧と同じ決め方で、見出しの状態を出す。同じコンテナの前の会話には、コンテナとキューの動きを当てない
  const current = currentConversation(feed.rows.map(({ row }) => row), session);
  const isCurrent = current === null || current.session_id === currentId;
  const containerStopped = isContainerStopped({ places: machine?.places ?? [] }, session, container);
  // 会話が終わっていても、コンテナが動いていれば、中の実行は進んでいる
  const halted = container === null ? containerStopped : isHalted(container);
  const listed = listStateOf(session, {
    containerStopped,
    container: isCurrent ? container : null,
    queueRunning: hasMoving(queueCounts(queueRow?.queue ?? null, halted || beforeResume)),
    refused,
  });
  // つながりを見分けられなかった切り替えの、前の会話。同じセッションで別の会話が動いているので、止まったものとして再開を勧めない
  const running = isSession && stopped && session.role === "organizer" && current !== null && !isCurrent && !isSessionStopped(machine, current, container) ? current : null;
  // この会話で人を待っているもの。承認はこのページが読んだもの、ほかの種類は枠の一覧と同じ値を使う
  const waitingItems = (feed.bell ?? []).filter(({ place, about }) => about.type !== "approval" && place !== null && place.machine_id === machineId && place.container_id === containerId && place.session_id === currentId);
  const state = waitingItems.length > 0 ? "attention" : listed;
  const units = transcript.units;
  const behind = transcript.trimmedAfter !== null;
  const activitySource = {
    online,
    machine,
    session,
    stopped: halted,
    queue: isCurrent && !beforeResume ? (queueRow?.queue ?? null) : null,
    approvalsWaiting: approvals.waiting.length > 0,
    units: behind ? [] : units,
  };
  const activity = activityOf(activitySource, io.clock.epochMs());
  // フロントから送信も回答もできない会話では、ここへ進んでも答えられないので出さない
  const listedAnswers = refused ? [] : answerablesOf(approvals.waiting, waitingItems);
  // 枠の一覧をまだ読めていなくても、会話の状態で待っていると分かれば、一覧を開けるようにする
  const answerables = !refused && listedAnswers.length === 0 && activity?.kind === "asking" ? [{ path: waitingPath(), approval: session.state?.terminal_waiting === true }] : listedAnswers;
  const [answerable] = answerables;
  // 応答を止められるのは、nd ランタイムが端末を動かしている会話だけ
  const canStop = isSession && (activity?.kind === "thinking" || activity?.kind === "tool");
  const stopRequested = stopId !== null && !stopListed;
  // 渡し始めた後の文があれば、その文の止め方を先にする。回答を待っている間と、つながっていない間は、応答を止めない
  const handed = cancelsHanded ? handedStopOf(inputs, landedAt, session.state, io.clock.epochMs()) : null;
  const cancelLast = handed === null ? null : () => cancelHanded(handed.input.input_id, sentTextOf(handed.input) ?? { text: "", images: 0 });
  const stopsHanded = handed?.kind === "stop" && activity?.kind !== "asking" && activity?.kind !== "disconnected";
  const stopResponse = () =>
    action.run("local_inputs.interrupt", {}, { ids: { machine_id: machineId, container_id: containerId, session_id: currentId } }, "local.message.stopping", (item) => {
      setStopId(String(item["input_id"]));
      // 途中と結果は、入力欄が読み直した値から出す
      action.setNote(null);
    });
  // 確定したことはフロントの変わりで分かるので、読み上げだけで伝える
  const settled = action.note !== null && SETTLED_NOTES.has(action.note.key);
  const alert =
    action.left === null && (action.note === null || settled) ? null : (
      <DockLine
        part="note"
        role={action.note?.alert === true ? "alert" : "status"}
        actions={
          action.left === null ? null : (
            <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={action.recheck}>
              {t("write.resume.recheck")}
            </Button>
          )
        }
      >
        {action.note === null ? null : t(action.note.key)}
      </DockLine>
    );
  // 延長の答えを待つ間は、引継ぎのほかの操作は止まっていない
  const extending = isSession && container !== null && isExtending(container, io.clock.epochMs());
  const full = !stopped && !extending && isCurrent && session.state?.kind !== "ended" && isContextFull(session);
  // PC がオフラインになれば、入力欄の上の 1 行がそう言うか。言うなら、同じことをトーストにしない
  const saysOffline = !full && machine !== null && activityOf({ ...activitySource, machine: { ...machine, state: "offline" } }, io.clock.epochMs())?.kind === "disconnected";
  const activityLine = full ? (
    <ContextLimitNotice session={session} queue={beforeResume ? null : (queueRow?.queue ?? null)} relayed={isSession} />
  ) : (
    <SessionActivity source={activitySource} clock={io.clock} queueSearch={withPanel(location.search, { panel: "queue" })} onOpenQueue={forgetClosed} />
  );
  const composer = (
    <MessageComposer
      working={session?.state?.kind === "working" || session?.state?.kind === "asking"}
      stopped={stopped}
      resumable={isSession}
      movedAway={control?.move?.phase?.kind === "moving" || control?.move?.phase?.kind === "moved"}
      runningPath={running === null ? null : sessionPath(running)}
      now={io.clock.epochMs()}
      delayReason={delayReasonOf(machine, session)}
      preset={preset}
      inputs={inputs}
      landed={landed}
      history={() => sentTexts(transcript.units, inputs, hasOlder)}
      online={online}
      busy={busy}
      takesImages={machine?.input_images === true}
      send={sendMessage}
      sending={sending === null || listedSending !== undefined ? null : { created: sending.inputId !== null, cancel: cancelSending }}
      withdraw={withdrawMessage}
      cancelHanded={handed?.kind === "cancel" ? cancelLast : null}
      approvalPath={answerables.find(({ approval }) => approval)?.path ?? null}
      stop={stopsHanded ? cancelLast : canStop ? stopResponse : null}
      stopState={stopRequested ? "stopping" : responseStopOf(inputs, io.clock.epochMs())}
      covered={panel !== null || !shownTab}
      statusLine={statusLine}
      resume={control === null ? null : <ControlButtons control={control} only={["resume"]} />}
      alert={alert}
      activity={activityLine}
      kept={kept}
      attached={attached}
      commands={session.commands ?? null}
    />
  );
  const rowOf = (unit: DisplayUnit, sent: SentMark | null, listed: boolean) => (
    <UnitRow
      unit={unit}
      images={transcript.images}
      sources={listed ? transcript.sources : null}
      subagents={subagents}
      sent={sent}
    />
  );
  const items = flow.items.map((item) => {
    if ("unit" in item) {
      const { unit } = item;
      const sent = placed.byUnit.get(unit.key);
      // 会話ログの文が書き換わっていても、打ったとおりの文を出す（#1418）
      const typed = sent?.text === undefined || unit.kind !== "human" ? unit : { ...unit, text: sent.text };
      return { key: sent?.key ?? unit.key, mark: () => markOf(unit), node: rowOf(typed, unit.kind === "secrets_notice" ? null : (sent?.mark ?? null), true) };
    }
    const { row } = item;
    // シークレットを渡した知らせは 1 行だけにし、送った状態を添えない
    if (row.notice !== undefined) {
      const unit: DisplayUnit = { kind: "secrets_notice", key: row.key, at: row.at, text: row.text, ...row.notice, source: { lines: [] } };
      return { key: row.key, mark: () => row.key, node: rowOf(unit, null, false) };
    }
    return {
      key: row.key,
      mark: () => row.key,
      node: rowOf({ kind: "human", key: row.key, at: row.at, text: row.text, images: [], ...senderOf(row), attached: row.images, source: { lines: [] } }, row.mark, false),
    };
  });
  const tailKeys = placed.tail.map((row) => row.key).join(" ");
  const expiredNote = { key: "older-expired", mark: () => "older-expired", node: <li className="nd-note">{t("local.session.olderExpired")}</li> };
  // 読み込んだ範囲より前に、まだ読んでいないか期限で消えた部分があるか。1 行も受け取っていない会話の transcript.hasOlder は、頭から読めていないだけなので数えない
  const hidesEarlier = s.olderMore || (transcript.oldestSeq !== null && transcript.hasOlder) || linked?.expired === true;
  // 人がまだ何も頼んでいない会話には、開始のページを出す。前の部分があれば、そこに人の発言があるので出さない
  const fresh = session.role === "organizer" && !refused && !stopped && !transcript.failed && !hidesEarlier && !isAsked(units);
  const scenariosBlocked: MessageKey | null =
    stopped || refused ? "screens.mission.blocked.stopped" : !online ? "screens.mission.blocked.offline" : session.state?.kind === "working" || session.state?.kind === "asking" ? "screens.mission.blocked.working" : null;
  // 始めたら会話を見せる。送れなくても入力欄へは戻さない。書きかけの文を消さず、もう一度選べば送れる
  const startScenario = (text: string, feature: MessageFeature) => {
    sendMessage(text, [], () => {}, feature);
    void navigate({ pathname: location.pathname, search: withoutPanel(location.search) }, { replace: true });
  };

  const material = () => (
    <ApprovalPanel client={client} io={io} frame={frame} onAsk={session.role === "conductor" || refused || stopped || action.busy ? null : ask} onSettled={approvals.reload} />
  );
  const runContent = (kind: "run" | "talk", search: string) => (
    <RunContent client={client} kind={kind} search={search} machineId={machineId} containerId={containerId} queueRow={queueRow} approvals={approvals} halted={halted || beforeResume} known={knownRepos} now={now} back />
  );
  // パネルの種類ごとの中身。search は、そのパネルが指す中身の URL の後ろの値
  const panelBodies: Readonly<Record<PanelKind, (search: string) => ReactNode>> = {
    approval: material,
    question: material,
    verification: material,
    queue: (search) => (
      <QueuePanel
        waiting={approvals.waiting}
        queue={isSession ? <SessionQueuePanel client={client} device={device} machineId={machineId} containerId={containerId} waiting={approvals.asks} queue={queueRow?.queue ?? null} place={queueRow === null ? null : { machine_id: queueRow.machine_id, session_id: queueRow.session_id }} triage={queueRow ?? {}} receivedAt={queueRow?.received_at ?? null} halted={halted} beforeResume={beforeResume} search={search} opened={content} now={now} ordering={ordering} own={own} /> : null}
      />
    ),
    scenarios: () => <ScenarioPanel blocked={scenariosBlocked} sending={busy || sending !== null} onSend={startScenario} />,
    editor: () =>
      container === null || openFile === undefined ? null : (
        <Suspense fallback={null}>
          <EditorPanel key={openFile.id} client={client} machine={editorMachine} container={container} id={openFile.id} name={null} menuHost={editorMenuHost} onFind={openFileSearch} resume={control === null ? null : <ControlButtons control={control} only={["resume"]} />} />
        </Suspense>
      ),
    talk: (search) => runContent("talk", search),
    run: (search) => runContent("run", search),
    test: (search) => <AcceptanceDetail key={search} client={client} io={io} machineId={machineId} containerId={containerId} search={search} back />,
  };
  const panelBody = (kind: PanelKind, search: string) => <KnownReposContext value={knownRepos}>{panelBodies[kind](search)}</KnownReposContext>;

  return (
    <EditorOpenerContext value={editorOpener}>
    <div className="nd-local-session" data-state="rows" data-paneled={panel !== null}>
      <div className="nd-local-main">
        <div className="nd-local-top">
          <LocalSessionHead
            project={project}
            client={client}
            io={io}
            machine={machine}
            session={withGivenName(session, feed.containers)}
            branch={s.branch}
            state={state}
            ended={running !== null}
            container={container}
            control={control}
            noticesDocked={dockedControl !== null}
            reload={feed.reload}
            panelToggle={dock === null ? <PanelToggle open={openPanel} /> : <ProgressOpen open={openProgress} />}
            editorButton={
              editorAllowed && !phoneWidth ? (
                <Button onClick={() => openEditorPanel(false)} data-part="editor-open">
                  {t("local.panel.editor")}
                </Button>
              ) : null
            }
            detailToggle={<TranscriptDetailToggle detail={detail} onChange={setDetail} />}
            onScenarios={scenariosOn ? openScenarios : null}
          />
          <QueueBand
            queue={queueRow?.queue ?? null}
            halted={halted || beforeResume}
            search={location.search}
            session={isSession}
            onOpen={forgetClosed}
            answers={answerable === undefined ? null : { count: answerables.length, path: answerable.path }}
            standbyAt={container?.state === "running" ? (container.standby_at ?? null) : null}
          />
          {browserOn ? (
            <Suspense fallback={null}>
              <BrowserBar client={client} io={io} machineId={machineId} sessionId={containerId} returnTo={location.pathname} elsewhere={browserElsewhere} />
            </Suspense>
          ) : null}
        </div>
        {machine === null || !owner ? null : <WatchMachine machineId={machine.machine_id} saysOffline={saysOffline} />}
        {s.readAt !== null && (!io.online() || !s.polling.online) ? (
          <p className="nd-note">
            {t("local.session.lastRead")} <TimeText iso={new Date(s.readAt).toISOString()} mode="relative" />
          </p>
        ) : null}
        {!io.online() ? <p className="nd-note">{t("local.session.olderOffline")}</p> : null}
        <section className="nd-chat" aria-label={t("local.session.flow")} onMouseDown={keepFieldFocus} onClickCapture={passFieldFocus}>
          {transcript.failed ? <Loading /> : null}
          {units.length === 0 && !transcript.failed ? <p className="nd-note">{t("local.session.empty")}</p> : null}
          {fresh ? <SessionStartPanel client={client} io={io} machineId={machineId} containerId={containerId} onFill={onFill} /> : null}
          <TranscriptDetailContext value={detail}>
          <QuestionAnswersContext value={answers}>
          <SafetyChoicesContext value={safetyChoices}>
          <RequirementsAnswersContext value={requirementsAnswers}>
            <RefRepoContext value={refs}>
            <SessionRepoContext value={repo}>
            <ReadImagesContext value={readImages}>
              <ConversationFlow
                label={t("local.session.flow")}
                olderLabel={t("local.session.older")}
                dataState="messages"
                followKey={tailKeys === "" && planKey === "" && browserKey === "" ? followKeyOf(shown) : `${followKeyOf(shown) ?? ""} ${tailKeys} ${planKey} ${browserKey}`}
                onLoadOlder={loadsOlder ? () => void s.loadOlder() : null}
                unseenLabel={(count) => t("local.session.unseen", { count })}
                toEndLabel={t("local.session.toEnd")}
                layoutKey={dock === null ? panel : openDocks(dock.places).map(({ id }) => id).join(" ")}
                items={!hasOlder && linked?.expired === true && !(unjoined && feed.past !== "ready") && units.length > 0 ? [expiredNote, ...items] : items}
                dock={
                  <>
                    <p className="nd-visually-hidden" role="status">
                      {settled && action.note !== null ? t(action.note.key) : null}
                    </p>
                    <SessionActivitySpoken source={activitySource} clock={io.clock} />
                    {dockedControl === null ? null : (
                      <div className="nd-dock-restart" data-part="dock-restart">
                        <ProgressNotices control={dockedControl} />
                      </div>
                    )}
                    {session.role === "conductor" ? (
                      <>
                        {alert ?? activityLine}
                        <p className="nd-note">{t("local.session.readOnly")}</p>
                        {statusLine}
                      </>
                    ) : refused ? (
                      <>
                        {alert ?? activityLine}
                        {statusLine}
                      </>
                    ) : (
                      composer
                    )}
                  </>
                }
              >
                {s.olderFailed ? <p className="nd-note" role="status">{t("local.session.olderFailed")}</p> : null}
                {behind ? (
                  <p className="nd-chat-newer">
                    <Button onClick={() => void s.loadNewer()}>{t("local.session.newer")}</Button>
                    <Button onClick={() => void s.backToLatest()}>{t("local.session.latest")}</Button>
                  </p>
                ) : null}
                {refused && !stopped && (session.open_questions ?? []).length > 0 ? (
                  <p className="nd-note" data-part="answer-place">
                    {t("local.answer.onTerminal")}
                  </p>
                ) : null}
                {/* コマンドの案内は背が高いので、下端に固定せずに会話の末尾へ置く。固定すると、狭い画面で会話を隠す */}
                {refused && machine !== null && session.role !== "conductor" ? <DevContainerInputNote machine={machine} /> : null}
                {container?.consultation?.mission === true ? <SettingPlans client={client} io={io} frame={frame} machineId={machineId} sessionId={containerId} ready={frame.deviceOpening !== true} kept={kept} onShown={setPlanKey} onDeleted={onDeleted} /> : null}
                {/* 書き込み先の許可と公開へ出す文のカード。ミッションのセッションだけにある（#1597） */}
                {container?.consultation?.mission === true ? <GithubRequests client={client} io={io} machineId={machineId} sessionId={containerId} returnTo={location.pathname} /> : null}
                {/* 別のセッションへ送った指示。開発のセッションからも、ミッションのセッションへ送れる（#2426） */}
                {container !== null ? <SessionMessages client={client} io={io} machineId={machineId} sessionId={containerId} returnTo={location.pathname} /> : null}
                {browserOn ? (
                  <Suspense fallback={null}>
                    <BrowserCard client={client} io={io} machineId={machineId} sessionId={containerId} returnTo={location.pathname} onShown={setBrowserKey} onElsewhere={setBrowserElsewhere} />
                  </Suspense>
                ) : null}
              </ConversationFlow>
            </ReadImagesContext>
            </SessionRepoContext>
            </RefRepoContext>
          </RequirementsAnswersContext>
          </SafetyChoicesContext>
          </QuestionAnswersContext>
          </TranscriptDetailContext>
          <AskDialog action={action} />
        </section>
      </div>
      {panel === null ? null : (
        <SidePanel
          key={panel}
          kind={panel}
          stay={stay}
          tabFocus={tabFocus}
          tabs={panelTabs(location.search, content, scenariosOn)}
          onTab={openTab}
          onClose={closePanel}
          goesBack={isFromFiles}
          title={panel === "editor" ? <OpenFileTitle containerId={containerId} menuHost={setEditorMenuHost} /> : null}
        >
          {panelBody(panel, location.search)}
        </SidePanel>
      )}
      {dock === null ? null : ownDocks.map(({ id, place }) => {
        const kind = panelOf(place.search);
        if (kind === null) return null;
        const state = place.state as { stay?: unknown; tab?: unknown } | null;
        return (
          <PlaceContext key={id} value={place}>
            {/* 会話のタブが見えない間も、パネルの中身は見えている */}
            <PollingShownContext value>
              <SidePanel
                key={kind}
                dock={id}
                kind={kind}
                stay={state?.stay === true}
                tabFocus={state?.tab === true}
                tabs={[]}
                onTab={openTab}
                onClose={() => dock.close(id)}
                heading={id === "progress" ? <ProgressPin name={tab?.name ?? t("local.session.flow")} /> : null}
              >
                {panelBody(kind, place.search)}
              </SidePanel>
            </PollingShownContext>
          </PlaceContext>
        );
      })}
    </div>
    </EditorOpenerContext>
  );
}

/** ルートの値から R17 のページを組む */
export function LocalSessionScreen({ client, io, frame, self, params, onDeleted }: RouteScreenProps<"R17"> & Pick<LocalSessionProps, "onDeleted">) {
  const opened = { machine_id: params["machineId"] ?? "", container_id: params["containerId"] ?? "", session_id: params["sessionId"] ?? "" };
  const current = currentPlaceIn(useContext(SessionFeedContext), opened);
  // 別の PC へ移したセッションは、元の PC の URL でも移した先の会話を描く（URL は App.tsx が移す）。中継が切り替えた会話は、開いた URL のまま描く
  const { machine_id: machineId, container_id: containerId, session_id: sessionId } = current.machine_id === opened.machine_id ? opened : current;
  // 始めたばかりで会話がまだ無いセッションは、置き場と会話の両方がセッションのコンテナの ID になる
  if (containerId === sessionId && containerId.startsWith("ses_")) {
    return (
      <>
        <SessionPreparing key={`${machineId}/${sessionId}`} client={client} io={io} machineId={machineId} sessionId={sessionId} />
        <DockLoading />
      </>
    );
  }
  return <LocalSession key={`${machineId}/${containerId}/${sessionId}`} client={client} io={io} frame={frame} machineId={machineId} containerId={containerId} sessionId={sessionId} self={self} onDeleted={onDeleted} />;
}
