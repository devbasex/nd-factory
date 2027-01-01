import { isPausedContainer } from "@nd-factory/contracts/rows/local";
import { type ComponentProps, useContext, useEffect, useMemo, useState } from "react";
import type { ScreenDevice } from "../../app/device-view.ts";
import type { FrameState, ScreenIo } from "../../app/operations.ts";
import { readImagesOf, shownUnits } from "../../transcript/shown.ts";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { isInputRefused } from "../shared/dev-container-input.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { useSessionApprovals } from "./approval-panel.tsx";
import { useAttachedElements } from "./attached-elements.ts";
import type { BrowserBar } from "./browser-connection.tsx";
import { conversationKey, keptDrafts } from "./kept-draft.ts";
import { useRequirementsAnswers, useTalkAnswers } from "./local-session-answers.ts";
import { useComposerVisit, useDrafts, useTalkInputs } from "./local-session-inputs.ts";
import { useReceivedRequest, useTalkPanels } from "./local-session-panels.ts";
import type { TalkPlace } from "./local-session-place.ts";
import { useTalkRepos } from "./local-session-repos.ts";
import { useLanded, useSending, useSentFlow } from "./local-session-sending.ts";
import type { ContainerRow, LocalClient, MachineRow, SessionRow, TalkIds, TalkRead } from "./local-session-types.ts";
import { useFirstGuide } from "./first-guide-state.tsx";
import { useProgressPane } from "./progress-pane.ts";
import { useQueueAdds } from "./queue-adds.tsx";
import { orderBlock, useQueueOrder } from "./queue-order.tsx";
import { isQueueActive, type QueueRow } from "./queue-view.ts";
import { useLearnTalk } from "./learn-talk.ts";
import { blockReasonOf, isClaudeEnded, refusalOf } from "./message-delay.ts";
import { useSafetyCards } from "./safety-card.tsx";
import { withEarlier } from "./session-chain.ts";
import { isProgressDocked, useSessionControl } from "./session-control.tsx";
import { isSessionStopped } from "./session-head.tsx";
import { containerOfRow, frozenAtOf, isBeforeResume, isHalted, SESSION_CONTAINER } from "./session-list.ts";
import { sessionPath } from "./session-nav.tsx";
import { useSessionQueue } from "./session-queue.ts";
import type { SubagentSource } from "./tool-view.tsx";
import { useTranscriptDetail } from "./transcript-detail.ts";

type TalkSource = { client: LocalClient; io: ScreenIo; frame: FrameState; self: string | null; place: TalkPlace; read: TalkRead; subagents: SubagentSource };

/** 今の会話。送る文・状態・見出しは、どれもこの会話のもの */
function currentSession(session: SessionRow | null, rows: readonly SessionRow[]): SessionRow | null {
  if (session === null) return null;
  const at = rows.findIndex((row) => conversationKey(row) === conversationKey(session));
  return withEarlier(session, rows.slice(0, Math.max(at, 0)));
}

/** 開けた会話を端末に残し、次に最初のページ（R2）を開いたときにこの会話を出す（web-routes.md の「ルートマップ」） */
function useRememberedTalk(device: ScreenDevice | null, opened: TalkIds, remembers: boolean): void {
  useEffect(() => {
    if (!remembers || device === null) return;
    void device.remember("last-conversation", opened);
  }, [device, remembers, opened]);
}

/** 開いた会話の行と、その会話の承認・質問とキュー */
function useOpenedTalk({ client, io, frame, place, read }: TalkSource) {
  const { opened, rows, feed, progressKind, progressSearch, progressPlace } = place;
  const { machine_id, container_id } = opened;
  const session = useMemo(() => currentSession(read.session, rows), [read.session, rows]);
  const currentId = session?.session_id ?? opened.session_id;
  const ids = useMemo<TalkIds>(() => ({ machine_id, container_id, session_id: currentId }), [machine_id, container_id, currentId]);
  const refused = isInputRefused(read.machine, container_id);
  // 承認と `ndf ask` の質問の依頼は、セッションのコンテナにしか作られない。フロントから答えられない会話では読まない
  const approvals = useSessionApprovals({ client, io, frame, session: refused ? null : session, hiddenToo: true });
  const runSearch = progressKind === "run" || progressKind === "talk" ? progressSearch : "";
  const queueRow = useSessionQueue(client, machine_id, container_id, runSearch, progressPlace !== null) ?? null;
  // チャットのタブを並べているときは、URL が指す会話（フォーカスのある会話）だけを残す
  useRememberedTalk(io.device, opened, session !== null && place.owner);
  const container = session === null ? null : containerOfRow(session, feed.containers);
  const stopped = session !== null && isSessionStopped(read.machine, session, container);
  // 一時停止の間（凍らせる途中と再開の途中を含む）は、API が文と答えを再開まで待たせる
  const held = container !== null && isPausedContainer(container);
  // つながっていない間は送れない。端末に貯めて後から送ると、進んだ会話に古い指示が渡る
  return { session, ids, refused, approvals, queueRow, container, stopped, held, isSession: SESSION_CONTAINER.test(container_id), online: io.online() };
}

type OpenedTalk = ReturnType<typeof useOpenedTalk>;

/** 会話への入力（下書き・送信・取り下げ・カードの答え）と、会話の流れ */
function useTalkWriting({ client, io, self, place, read }: TalkSource, talk: OpenedTalk) {
  const { opened, location, movedFrom } = place;
  const { transcript, machine } = read;
  const { units } = transcript;
  const { session, ids, stopped, held, refused, online } = talk;
  const { preset, onFill, appendDraft } = useDrafts();
  // 渡し始めた後の文も取り消せるか。端末を動かしている会話で、受け取れる版の nd ランタイムだけ
  const cancelsHanded = talk.isSession && machine?.input_cancel === true;
  const written = useTalkInputs({ client, io, read, ids, returnTo: location.pathname, cancelsHanded, appendDraft });
  const { action, inputs, flight, withdraw } = written;
  useComposerVisit(location, appendDraft);
  const attached = useAttachedElements(self, opened.container_id);
  // 書きかけは、開いた URL の会話ごとに、このタブに残す（#1040）
  const kept = useMemo(() => keptDrafts(window.sessionStorage, self, conversationKey(opened)), [self, opened]);
  const cards = useTalkAnswers({ session, ids, refused, stopped, held, online, inputs, action, withdraw, appendDraft, kept });
  const hasOlder = transcript.hasOlder || read.olderMore;
  // 移した先の会話ログはコピーの続きから始まるので、いつも前がある。元の PC の会話とつながる前に頼んでも何も返らず、自動の読み足しが同じ並びではもう頼まないので、読める分があると分かってから頼む
  const loadsOlder = movedFrom === undefined ? hasOlder : read.olderMore || transcript.trimmedBefore !== null;
  const landing = useLanded(units, inputs, hasOlder);
  const sending = useSending({ io, ids, action, inputs, flight, withdraw });
  const readImages = useMemo(() => readImagesOf(units), [units]);
  // 流れに描く単位。内部の行と思考は、切り替えを入れたときだけ出す。ほかの判定は元の並び（transcript.units）を読む
  const { detail, setDetail } = useTranscriptDetail();
  const safetyCards = useSafetyCards();
  const { learn, setExplained } = useLearnTalk({ client, io, returnTo: location.pathname, online, units, self, opened });
  const learnCards = learn?.cards;
  const shown = useMemo(() => shownUnits(units, detail, safetyCards, learnCards), [units, detail, safetyCards, learnCards]);
  const requirementsAnswers = useRequirementsAnswers({ units, inputs, online, sending, kept, answerable: cards.answers !== null && !stopped });
  return { ...written, ...landing, ...cards, preset, onFill, appendDraft, cancelsHanded, attached, kept, hasOlder, loadsOlder, sending, readImages, detail, setDetail, shown, requirementsAnswers, learn, setExplained };
}

/** キューの並び順と、計画に無い自分の Issue / チケット。どちらも動かせるのは持ち主だけ */
function useTalkQueue({ client, io }: Pick<TalkSource, "client" | "io">, machineId: string, machine: MachineRow | null, container: ContainerRow | null, queueRow: QueueRow | null, isSession: boolean) {
  const queue = queueRow?.queue ?? null;
  const receivedAt = queueRow?.received_at ?? null;
  // 再開した後の値がまだ届いていない間は、キューを止まったときのまま（中断）出す
  const beforeResume = container !== null && isBeforeResume(container, receivedAt);
  // 順番待ちの並び順（#1580）。持ち主の、動いているセッションで、つながっていて、NDF が受けるときだけ動かせる
  const halted = container === null || isHalted(container) || beforeResume;
  const block = isSession ? orderBlock({ online: io.online(), machine, container, halted, queue }) : "not_owner";
  const ordering = useQueueOrder(client, io, { machineId, container, queue, receivedAt, block });
  // 計画に無い自分の Issue / チケット（#2616）
  const own = useQueueAdds(client, io, { container, queue, block });
  return { queue, receivedAt, beforeResume, halted, frozenAt: frozenAtOf(container, receivedAt), ordering, own };
}

/** 会話の末尾に出しているカードのうち、出したことをページが知るもの。鍵が変わったら、末尾を見ている人には末尾へ送る */
function useTailCards() {
  const [planKey, setPlanKey] = useState("");
  const [changesKey, setChangesKey] = useState("");
  const [browserKey, setBrowserKey] = useState("");
  // 別のページでつながっている、手元の Chrome への接続。カードが読み、帯が出す
  const [browserElsewhere, setBrowserElsewhere] = useState<ComponentProps<typeof BrowserBar>["elsewhere"]>(null);
  return { planKey, setPlanKey, changesKey, setChangesKey, browserKey, setBrowserKey, browserElsewhere, setBrowserElsewhere };
}

/** 停止・再開・削除の口。見出しと入力欄の場所の「再開」で 1 つを使い、押した後の確かめと準備を同じにする */
function useTalkControl({ client, io, place: { feed, location }, read: { machine } }: TalkSource, { session, container }: OpenedTalk, teamId: string | null, phoneWidth: boolean, claudeEnded: boolean) {
  const control = useSessionControl({ client, io, container, machine, teamId, claudeEnded, returnTo: session === null ? location.pathname : sessionPath(session), reload: feed.reload, feed });
  // スマートフォンの幅では見出しの知らせが本文と流れるので、再起動と別の PC での再開の進みと理由は、いつも見える入力欄の上に出す
  const dockedControl = phoneWidth && control !== null && isProgressDocked(control) ? control : null;
  return { control, dockedControl };
}

export type Talk = ReturnType<typeof useTalk>;

/** 会話のページが描く値と操作。会話を読み終える前から呼ぶ */
export function useTalk(source: TalkSource) {
  const { io, place, read } = source;
  const { feed, opened, location, flags, ownPaths } = place;
  const { machine, transcript } = read;
  const talk = useOpenedTalk(source);
  const { session, container, stopped, held, isSession, queueRow } = talk;
  const cards = useTailCards();
  const writing = useTalkWriting(source, talk);
  const { appendDraft, inputs, shown, hasOlder } = writing;
  const { sending, sentKeys } = writing.sending;
  const repos = useTalkRepos(feed, container, session);
  // 会話のタブが見えているか。資料のタブの後ろに隠れている間は、下書きを入れた入力欄へのフォーカスを、見えるまで待つ
  const shownTab = useContext(PollingShownContext);
  // 幅は描くたびに読まず、変わったら描き直す。描いたときの幅のままだと、幅を変えてもほかの理由で描き直すまで前の幅の出し方が残る
  const phoneWidth = useMedia(NARROW_MEDIA);
  // セッションのファイルを開けるか。持ち主のマシン（machines.list は自分のマシンだけを返す）の、フロントから始めたセッションのコンテナのとき。
  // スマートフォンの幅でも、ファイルの名前と URL から本文だけを開く（web-panels.md の「エディターのパネル」）
  const editorAllowed = isSession && container !== null && machine !== null;
  // 手元の Chrome への接続のカードと帯を出すか。頼めるのは動いているセッションで、つなげるのは持ち主だけ
  const browserOn = flags.get("local_browser") === true && editorAllowed && container.state === "running";
  // サイドバーのリポジトリと同じ値から決め、分け合う接続を、読む時刻の違いで切らない
  const editorMachine = feed.machines.find((one) => one.machine_id === opened.machine_id) ?? machine;
  const queue = useTalkQueue(source, opened.machine_id, machine, container, queueRow, isSession);
  const guide = useFirstGuide({
    client: source.client,
    io,
    on: flags.get("first_guide") === true && isSession,
    container,
    queue: queue.queue,
    halted: queue.halted,
    known: repos.knownRepos,
    returnTo: location.pathname,
    reloadFeed: feed.reload,
  });
  // 実行が動いている間は、進捗のパネルを初めから開く。開くのはパネルの配置だけ
  const pane = useProgressPane(!stopped && isQueueActive(queue.queue, queue.beforeResume));
  const panels = useTalkPanels({ io, place, editorAllowed, pane, gone: read.status === "notFound", repository: repos.sessionRepository, knownRepos: repos.knownRepos });
  const [editorMenuHost, setEditorMenuHost] = useState<HTMLElement | null>(null);
  useReceivedRequest({ ownPaths, ready: session !== null, editorAllowed, appendDraft, panels });
  const controls = useTalkControl(source, talk, repos.project?.team_id ?? null, phoneWidth, isClaudeEnded(container, inputs));
  const wait = { block: blockReasonOf({ machine, held }), refusal: refusalOf(container) };
  const flow = useSentFlow({ units: transcript.units, shown, inputs, hasOlder, sending, sentKeys, machine, session, stopped, held, wait, now: io.clock.epochMs() });
  return { ...source, ...talk, returnTo: location.pathname, cards, writing, repos, shownTab, editorAllowed, browserOn, editorMachine, queue, guide, panels, editorMenuHost, setEditorMenuHost, ...controls, wait, flow };
}
