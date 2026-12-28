import { type RefObject, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { type NavigateFunction, useNavigate } from "react-router";
import type { ScreenDevice } from "../../app/device-view.ts";
import type { ScreenIo } from "../../app/operations.ts";
import { routePath } from "../../routes/route-table.ts";
import { shownRun } from "../frame/dock-places.ts";
import { FileSearchContext } from "../frame/file-search.ts";
import { type TalkRequest, TalkRequestContext } from "../frame/talk-request.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { sessionFilesOf } from "./editor-connection.ts";
import { lastSeenFile, openFilesOf, raiseLastSeen, useOpenFiles } from "./editor-open-files.ts";
import type { EditorOpener } from "./editor-open.tsx";
import { openPlanOf } from "./editor-state.ts";
import type { TalkPlace } from "./local-session-place.ts";
import type { TalkIds } from "./local-session-types.ts";
import type { useProgressPane } from "./progress-pane.ts";
import type { KnownRepos } from "./queue-panel.tsx";
import { useStatusNow } from "./session-status-view.tsx";
import { type PanelKind, panelOf, withoutPanel, withPanel, withSeenPanel } from "./side-panel.tsx";
import { terminalsOfSession, useTerminalPanels } from "./terminal-panels.ts";

// 会話の横のパネル（進捗・資料・エディターなど）のどれを描くかと、開く・閉じる・移る操作

type ProgressPane = ReturnType<typeof useProgressPane>;

/** URL の後ろの値と一緒に持ち回る、移ったときの事情 */
type PlaceState = { stay?: unknown; tab?: unknown; fromFiles?: unknown } | null;
export const placeFlags = (state: unknown): { stay: boolean; tabFocus: boolean; isFromFiles: boolean } => {
  const held = state as PlaceState;
  return { stay: held?.stay === true, tabFocus: held?.tab === true, isFromFiles: held?.fromFiles === true };
};

/** 進捗のほかの中身（実行の詳細・承認資料・判断資料）か */
const isContentKind = (kind: PanelKind | null): boolean => kind !== null && kind !== "queue" && kind !== "scenarios" && kind !== "terminal";

type ShownPanelSource = { place: TalkPlace; editorAllowed: boolean; pane: ProgressPane; gone: boolean };

/** 会話の中に描くパネルと、見出しから戻るために覚える後ろの値 */
function useShownPanel({ place: { location, dock, owner, opened, requested, progressKind, progressSearch }, editorAllowed, pane, gone }: ShownPanelSource) {
  // 会話の中に描くパネル。描いている間は、会話を覆う。開いているファイルが無いエディターは描かない
  const openFile = lastSeenFile(useOpenFiles().rows, opened.container_id);
  // 開いているターミナルが無い（読み込み直した・最後の 1 つを閉じた）なら、会話を出す
  const lacksTerminal = terminalsOfSession(useTerminalPanels(), opened.container_id).front === undefined && requested === "terminal";
  const panel = lacksTerminal || (requested === "editor" && (!editorAllowed || openFile === undefined)) ? null : requested;
  // パネルの配置では、フォーカスのある会話の実行が動いていれば、進捗のパネルを開く
  const offered = owner && pane.open;
  const offer = dock?.offer;
  useEffect(() => {
    if (offered) offer?.(location.pathname);
  }, [offered, offer, location.pathname]);
  // 見つからない会話の中身を出すパネルを、開いたままにしない
  const leave = dock?.leave;
  useEffect(() => {
    if (gone) leave?.(location.pathname, null);
  }, [gone, leave, location.pathname]);
  // この会話で最後に見ていたパネル（シナリオとターミナルのほか）の、URL の後ろの値。見出しのボタンで、もう一度開く
  const seenPanel = useRef("");
  useEffect(() => {
    if (panel !== null && panel !== "scenarios" && panel !== "terminal") seenPanel.current = location.search;
  }, [panel, location.search]);
  // 進捗のほかに最後に開いた中身（実行の詳細・承認資料・判断資料）の、URL の後ろの値。見出しのタブで、進捗から戻る。
  // パネルの配置では、最後に見た実行の詳細のパネルが指す実行で、進捗の行の印に使う
  const contentPanel = useRef("");
  const inTalk = isContentKind(progressKind) ? progressSearch : contentPanel.current;
  const content = dock === null ? inTalk : shownRun(dock.places, opened.container_id);
  useEffect(() => {
    contentPanel.current = content;
  }, [content]);
  // スマートフォンの幅で、開いているファイルが無いエディターは出さず、リポジトリのページへ移る。そのページは最後に開いた会話のセッションに合わせるので、先に残す
  const needsTree = dock === null && requested === "editor" && editorAllowed && openFile === undefined;
  return { openFile, panel, seenPanel, content, needsTree, lacksTerminal };
}

/** リポジトリのページへ移る。needsTree の間は、開くファイルの無いエディターの代わりに移る。返すのは、エディターのメニューの「リポジトリの検索」 */
function useWorkspaceMoves(navigate: NavigateFunction, isFromFiles: boolean, needsTree: boolean, device: ScreenDevice | null, opened: TalkIds) {
  const fileSearch = useContext(FileSearchContext);
  const rememberTalk = () => Promise.resolve(device?.remember("last-conversation", opened)).catch(() => undefined);
  useEffect(() => {
    if (!needsTree) return;
    if (isFromFiles) return void navigate(-1);
    return untilCleanup(
      rememberTalk(),
      () => void navigate(routePath("R2"), { replace: true, state: { showList: true, side: "workspace" } }),
    );
  }, [needsTree]);
  // スマートフォンの幅ではサイドバーが無いので、検索のページへ移る。「戻る」でファイルへ戻れるよう、履歴に積む
  return () => {
    if (fileSearch !== null) return fileSearch.open();
    void rememberTalk().then(() => navigate(routePath("R2"), { state: { showList: true, side: "workspace", search: true, focusName: true } }));
  };
}

type MovesSource = { place: TalkPlace; pane: ProgressPane; navigate: NavigateFunction; isFromFiles: boolean; seenPanel: RefObject<string> };

/** 横のパネルを開く・閉じる・移る操作。どれも会話のパスのまま、URL の後ろの値を替える */
function usePanelMoves({ place: { location, dock, opened, progressPlace }, pane, navigate, isFromFiles, seenPanel }: MovesSource) {
  const { pathname, search } = location;
  // 進捗を閉じたことを覚えるのも忘れるのも、パネルの配置のときだけ（覚えるのは dock-places.ts）。会話を覆うパネルは、会話へ戻るのに必ず閉じる
  const isDocked = dock !== null;
  const { setClosed } = pane;
  const forgetClosed = useCallback(() => {
    if (isDocked) setClosed(false);
  }, [isDocked, setClosed]);
  // そのセッションで最後に見たファイルのタブへ移る。開いているファイルが無ければ、同じ URL から枠がリポジトリのツリーを出す
  const openEditorPanel = useCallback((replace: boolean) => {
    const isOpen = raiseLastSeen(opened.container_id);
    if (panelOf(search) === "editor") return;
    forgetClosed();
    void navigate({ pathname, search: withPanel("", { panel: "editor" }) }, { replace: replace || !isOpen, state: { stay: true } });
  }, [opened, pathname, search, navigate, forgetClosed]);
  const backToTalk = () => void navigate({ pathname, search: withoutPanel(search) }, { replace: true });
  return {
    forgetClosed,
    openEditorPanel,
    // パネルを閉じて、会話だけを見せる
    backToTalk,
    // リポジトリのページから開いたエディター（スマートフォンの幅）は、閉じるとリポジトリへ戻る
    closePanel: () => (isFromFiles ? void navigate(-1) : backToTalk()),
    openPanel: () => void navigate({ pathname, search: withSeenPanel(search, seenPanel.current) }),
    // パネルの配置では、進捗のパネルを開くか、開いていれば中身を替えずにフォーカスを移す
    openProgress: () => void navigate({ pathname, search: progressPlace?.search ?? withPanel("", { panel: "queue" }) }, { state: { focus: true } }),
    openScenarios: () => void navigate({ pathname, search: withPanel("", { panel: "scenarios" }) }, { state: { focus: true } }),
    // 見出しのタブは URL の値だけを変える。ブラウザーの「戻る」で前のタブへ戻れるよう、履歴に積む
    openTab: (next: string) => void navigate({ pathname, search: next }, { state: { stay: true, tab: true } }),
  };
}

type EditorSource = { opened: TalkIds; pathname: string; repository: string | null; knownRepos: KnownRepos; allowed: boolean; openEditorPanel: (replace: boolean) => void };

/** 会話・判断資料の根拠・承認資料の差分のファイルの名前から、ファイルのタブでその行を開く。開いていれば、2 つ目を出さずにそのタブへ移る */
function useEditorOpener({ opened, pathname, repository, knownRepos, allowed, openEditorPanel }: EditorSource) {
  const openInEditor = useCallback<EditorOpener>(
    (target) => void openFilesOf(sessionFilesOf({ machine_id: opened.machine_id, session_id: opened.container_id })).open({ target, preview: false, talk: pathname }, openPlanOf(target, repository ?? "", knownRepos.repositories)),
    [opened, pathname, repository, knownRepos],
  );
  const editorOpener = useMemo<EditorOpener | null>(
    () =>
      allowed
        ? (target) => {
            openInEditor(target);
            openEditorPanel(false);
          }
        : null,
    [allowed, openInEditor, openEditorPanel],
  );
  return { openInEditor, editorOpener };
}

type PanelsSource = ShownPanelSource & { io: ScreenIo; repository: string | null; knownRepos: KnownRepos };

/** 横のパネルと、そこへ移る操作 */
export function useTalkPanels({ io, place, editorAllowed, pane, gone, repository, knownRepos }: PanelsSource) {
  const { location, opened } = place;
  const navigate = useNavigate();
  const { needsTree, lacksTerminal, seenPanel, ...shown } = useShownPanel({ place, editorAllowed, pane, gone });
  const now = useStatusNow(io.clock);
  const { isFromFiles, ...flags } = placeFlags(location.state);
  const openFileSearch = useWorkspaceMoves(navigate, isFromFiles, needsTree, io.device, opened);
  const moves = usePanelMoves({ place, pane, navigate, isFromFiles, seenPanel });
  // URL に ?panel=terminal を残すと、広い幅で開いたターミナルが、狭めたときに会話を覆う
  useEffect(() => {
    if (lacksTerminal) moves.backToTalk();
  }, [lacksTerminal]);
  const editor = useEditorOpener({ opened, pathname: location.pathname, repository, knownRepos, allowed: editorAllowed, openEditorPanel: moves.openEditorPanel });
  return { ...shown, ...flags, isFromFiles, now, openFileSearch, ...moves, ...editor };
}

type RequestSource = { ownPaths: ReadonlySet<string>; ready: boolean; editorAllowed: boolean; appendDraft: (text: string) => void; panels: Pick<ReturnType<typeof useTalkPanels>, "openInEditor" | "openEditorPanel"> };

/** 会話のタブから離して描く承認待ちの詳細から頼まれたこと。会話を読み終えてから、ファイルはセッションのファイルを開けると分かってから受け取る */
export function useReceivedRequest({ ownPaths, ready, editorAllowed, appendDraft, panels: { openInEditor, openEditorPanel } }: RequestSource): void {
  const [talkRequest, setTalkRequest] = useContext(TalkRequestContext) ?? [null, null];
  const isMine = (request: TalkRequest) => ownPaths.has(request.path) && ("draft" in request || editorAllowed);
  const received = ready && talkRequest !== null && isMine(talkRequest) ? talkRequest : null;
  useEffect(() => {
    if (received === null) return;
    setTalkRequest?.(null);
    if ("draft" in received) appendDraft(received.draft);
    else {
      openInEditor(received.file);
      openEditorPanel(true);
    }
  }, [received, setTalkRequest, appendDraft, openInEditor, openEditorPanel]);
}
