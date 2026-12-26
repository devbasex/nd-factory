import { MergeView } from "@codemirror/merge";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { splitEditorPath } from "@nd-factory/core/editor-files";
import { type KeyboardEvent, type ReactNode, type RefObject, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { isShortcut } from "../frame/shortcut.ts";
import { goToLine, languagePart, mergeSideExtensions, readOnlyOf, readOnlyPart } from "./editor-code.ts";
import { EditorBlockNotice } from "./editor-block.tsx";
import { type FileOpen, useSessionFiles } from "./editor-connection.ts";
import { editorPathLabel, fileNameOf, fileTabHints, openPlanOf, saveBlockOf, shortRepository } from "./editor-state.ts";
import { type FileTab, openFilesOf } from "./editor-open-files.ts";
import { KnownReposContext } from "./queue-panel.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { currentConversation } from "./session-list.ts";

// セッションのエディターのパネル（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）。
// 開く操作で接続チケットを受け、フロントのオリジンから中継へ直につなぎ、ファイルの操作（読む・書く・見張る）で CodeMirror 6 の本文を描く。
// 開いているファイルと書きかけは、部品の外の置き場（editor-open-files.ts）が持ち、ここは今のファイルを描くだけにする。
// 保存は読んだときの中身の要約値が今の中身と合うときだけ書き、AI が先に変えていれば書かずに、差分を見る・AI の変更を読む・自分の変更で上書きを出す。
// ファイルの中身は端末の写しにも URL にもログにも残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

type EditorPanelProps = {
  client: LocalClient;
  machine: MachineRow | null;
  container: ContainerRow;
  // セッションの「再開」のボタン。止まっているときに出す
  resume: ReactNode;
  // サイドバーの検索の、名前の欄へ移る。サイドバーを出さない幅では null
  onFind: (() => void) | null;
};

/** パネルの上の知らせ。会話が作業中で読むだけのことと、開く・保存するの結果 */
function EditorNotes({ working, note }: { working: boolean; note: MessageKey | null }) {
  const { t } = useI18n();
  return (
    <>
      {working ? (
        <p className="nd-note nd-editor-banner" role="status" data-part="editor-readonly">
          {t("local.editor.readonly")}
        </p>
      ) : null}
      {note === null ? null : (
        <p className="nd-note" role="status" data-part="editor-note">
          {t(note)}
        </p>
      )}
    </>
  );
}

type EditorCodeProps = {
  /** 開いているファイルが無い */
  empty: boolean;
  linked: boolean;
  /** 差分を見ている */
  diffing: boolean;
  /** 本文の EditorView と、差分の MergeView を付ける箱 */
  host: RefObject<HTMLDivElement | null>;
  diffHost: RefObject<HTMLDivElement | null>;
};

/** 本文を描く場所。開いているファイルが無ければ案内を、差分を見ている間は本文の代わりに差分を出す */
function EditorCode({ empty, linked, diffing, host, diffHost }: EditorCodeProps) {
  const { t } = useI18n();
  return (
    <>
      {empty ? (
        <p className="nd-editor-empty" data-part="editor-empty">
          {t(linked ? "local.editor.empty" : "local.editor.connecting")}
        </p>
      ) : null}
      <div className="nd-editor-code" ref={host} hidden={empty || diffing} data-part="editor-code" />
      {diffing ? (
        <div className="nd-editor-merge" data-part="editor-merge">
          <div className="nd-editor-merge-heads" aria-hidden="true">
            <span>{t("local.editor.diffTheirs")}</span>
            <span>{t("local.editor.diffMine")}</span>
          </div>
          <div className="nd-editor-merge-body" ref={diffHost} />
        </div>
      ) : null}
    </>
  );
}

/** main は、リポジトリが 2 つ以上あるときの主リポジトリの名前。1 つだけなら null で、どのリポジトリのファイルかを出さない */
type EditorTabsProps = { main: string | null; tabs: readonly FileTab[]; current: FileTab | null; onShow: (path: string) => void; onPin: (tab: FileTab) => void; onClose: (tab: FileTab) => void };

/** 開いているファイルのタブ。押すとそのファイルを本文に出し、プレビューのタブはダブルクリックで残す。同じ名前が並んだときだけ、見分けを添える */
function EditorTabs({ main, tabs, current, onShow, onPin, onClose }: EditorTabsProps) {
  const { t } = useI18n();
  const band = useRef<HTMLDivElement>(null);
  // 閉じるボタンで閉じたら、ボタンごと消えたフォーカスを、移った先のタブへ置く
  const closed = useRef(false);
  useEffect(() => {
    if (!closed.current) return;
    closed.current = false;
    if (document.activeElement === document.body) band.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
  });
  if (tabs.length === 0) return null;
  const hints = fileTabHints(tabs.map(({ path }) => path), t("local.editor.mainFolder"));
  return (
    <div ref={band} className="nd-editor-tabs" role="group" aria-label={t("local.editor.files")}>
      {tabs.map((tab) => {
        const repo = splitEditorPath(tab.path).repo ?? main;
        const hint = hints.get(tab.path);
        const name = fileNameOf(tab.path);
        return (
          <span key={tab.path} className="nd-editor-tab" data-current={tab === current} data-preview={tab.preview}>
            <button type="button" className="nd-editor-tab-name" title={editorPathLabel(tab.path, main)} aria-current={tab === current ? "page" : undefined} onClick={() => onShow(tab.path)} onDoubleClick={() => onPin(tab)}>
              {name}
              {hint === undefined ? null : <span className="nd-editor-hint"> {hint}</span>}
              {repo === null ? null : <span className="nd-editor-hint"> {shortRepository(repo)}</span>}
              {tab.dirty ? (
                <>
                  <span aria-hidden="true"> ●</span>
                  <span className="nd-visually-hidden"> {t("local.editor.unsaved")}</span>
                </>
              ) : null}
            </button>
            <button
              type="button"
              className="nd-editor-tab-close"
              aria-label={t("local.editor.close.tab", { name: hint === undefined ? name : `${name} ${hint}` })}
              onClick={() => {
                closed.current = true;
                onClose(tab);
              }}
            >
              <span aria-hidden="true">×</span>
            </button>
          </span>
        );
      })}
    </div>
  );
}

type CloseDialogProps = { tab: FileTab; working: boolean; linked: boolean; onDiscard: () => void; onSave: () => void; onCancel: () => void };

/** 保存していない変更のあるファイルを閉じるときの確認。今は保存できなければ、保存して閉じるを押せない形にし、理由を出す */
function CloseDialog({ tab, working, linked, onDiscard, onSave, onCancel }: CloseDialogProps) {
  const { t } = useI18n();
  const blocked = saveBlockOf({ working, linked, conflicted: tab.conflict !== null });
  return (
    <ConfirmDialog
      reason="lost"
      open
      title={t("local.editor.close.title", { name: fileNameOf(tab.path) })}
      body={t("local.editor.close.body")}
      closeLabel={t("local.editor.close.cancel")}
      riskyAction={
        <Button variant="danger" onClick={onDiscard}>
          {t("local.editor.close.discard")}
        </Button>
      }
      confirmLabel={t("local.editor.close.save")}
      confirmDisabled={blocked !== null}
      onConfirm={onSave}
      onClose={onCancel}
    >
      {blocked === null ? null : (
        <p role="status" data-part="editor-close-blocked">
          {t(blocked)}
        </p>
      )}
    </ConfirmDialog>
  );
}

type EditorBannerProps = {
  tab: FileTab;
  working: boolean;
  onShowDiff: () => void;
  onTakeTheirs: () => void;
  onOverwrite: () => void;
  onSaveMine: (diff: NonNullable<FileTab["diff"]>) => void;
};

/** AI が先に変えたときの知らせ（差分を見る前）と、差分を見ている間の操作 */
function EditorBanner({ tab, working, onShowDiff, onTakeTheirs, onOverwrite, onSaveMine }: EditorBannerProps) {
  const { t } = useI18n();
  const { diff } = tab;
  if (diff !== null) {
    return (
      <div className="nd-editor-banner" role="status" data-part="editor-diff">
        <p>{t("local.editor.diffNote")}</p>
        <Button onClick={onTakeTheirs}>{t("local.editor.takeTheirsDiff")}</Button>
        <Button variant="primary" onClick={() => onSaveMine(diff)} disabled={working}>
          {t("local.editor.saveMine")}
        </Button>
      </div>
    );
  }
  if (tab.conflict === null) return null;
  return (
    <div className="nd-editor-banner" role="alert" data-part="editor-conflict">
      <p>{t("local.editor.conflict")}</p>
      <Button onClick={onShowDiff}>{t("local.editor.showDiff")}</Button>
      <Button onClick={onTakeTheirs}>{t("local.editor.takeTheirs")}</Button>
      <Button onClick={onOverwrite} disabled={working}>
        {t("local.editor.overwrite")}
      </Button>
    </div>
  );
}

/** 下の帯。今のファイルの場所・カーソルの位置・保存の状態と「保存」 */
function EditorStatus({ main, tab, working, onSave }: { main: string | null; tab: FileTab; working: boolean; onSave: () => void }) {
  const { t } = useI18n();
  const cursor = cursorOf(tab.state);
  const status = working ? "local.editor.readOnlyState" : tab.dirty ? "local.editor.unsaved" : "local.editor.saved";
  return (
    <div className="nd-editor-status" data-part="editor-status">
      <span className="nd-editor-path">{editorPathLabel(tab.path, main)}</span>
      <span className="nd-editor-cursor">
        {cursor.line}:{cursor.column}
      </span>
      <span data-part="editor-state">{t(status)}</span>
      <span className="nd-editor-save">
        <Button variant="primary" onClick={onSave} disabled={working || !tab.dirty || tab.conflict !== null}>
          {t("local.editor.save")}
        </Button>
      </span>
    </div>
  );
}

/** カーソルの行と桁 */
function cursorOf({ doc, selection }: EditorState): { line: number; column: number } {
  const line = doc.lineAt(selection.main.head);
  return { line: line.number, column: selection.main.head - line.from + 1 };
}
export function EditorPanel({ client, machine, container, resume, onFind }: EditorPanelProps) {
  const { t } = useI18n();
  // 接続は、サイドバーの作業場所と検索と分け合う
  const { files, state: connection, block } = useSessionFiles(client, machine, container);
  const { opened, linked, waiting } = connection;
  const open = openFilesOf(files);
  useSyncExternalStore(open.subscribe, open.getVersion);
  const tabs = open.list();
  const tab = open.current();
  const main = connection.others.length === 0 ? null : container.repository;
  // 会話が作業中の間は読むだけにする。会話のタブを閉じていても分かるよう、セッションの一覧の今の会話の状態から引く
  const { rows } = useContext(SessionFeedContext);
  const { machine_id, session_id } = container;
  const working = useMemo(() => currentConversation(rows.map(({ row }) => row), { machine_id, container_id: session_id })?.state?.kind === "working", [rows, machine_id, session_id]);
  useEffect(() => open.setWorking(working), [open, working]);
  // ファイルの名前から開くときの、そのファイルのリポジトリを探す先
  const { repositories } = useContext(KnownReposContext);
  const planOf = (target: FileOpen["target"]) => openPlanOf(target, container.repository, repositories);
  const plan = useRef(planOf);
  plan.current = planOf;
  const host = useRef<HTMLDivElement>(null);
  const diffHost = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // 閉じてよいかを聞いているファイル
  const [asking, setAsking] = useState<FileTab | null>(null);

  // 閉じたら、本文の欄と、まだ開いていない求めを片付ける。開いているファイルは置き場に残る
  useEffect(
    () => () => {
      view.current?.destroy();
      view.current = null;
      files.taken();
    },
    [files],
  );

  // 今のファイルを本文に出す。置き場の状態が替わったとき（ほかのファイルへ移った・AI の変更を読んだ）だけ、本文の欄の状態を差し替える
  useEffect(() => {
    const parent = host.current;
    if (tab === null || parent === null) return;
    const shown = (view.current ??= new EditorView({ state: tab.state, parent }));
    if (shown.state !== tab.state) shown.setState(tab.state);
    if (shown.state.readOnly !== working) shown.dispatch({ effects: readOnlyPart.reconfigure(readOnlyOf(working)) });
    if (languagePart.get(shown.state) !== tab.language) shown.dispatch({ effects: languagePart.reconfigure(tab.language) });
    tab.state = shown.state;
    if (tab.line === null) return;
    const { line } = tab;
    tab.line = null;
    goToLine(shown, line);
  });

  // 会話のファイルの名前・作業場所のツリー・検索から開く求め。つながる前に受けていれば、つながったときに開く
  useEffect(() => {
    if (!linked || waiting === null) return;
    files.taken();
    void open.open(waiting, plan.current(waiting.target));
  }, [files, open, linked, waiting]);

  // 差分は、左に今のファイル（AI の変更）、右に自分の保存していない変更を並べ、塊ごとに左から右へ採れる
  const diff = tab?.diff ?? null;
  useEffect(() => {
    const parent = diffHost.current;
    if (diff === null || parent === null) return;
    const shown = new MergeView({
      a: { doc: diff.theirs, extensions: mergeSideExtensions(t("local.editor.diffTheirs"), null) },
      b: { doc: diff.mine, extensions: mergeSideExtensions(t("local.editor.diffMine"), (doc) => void (diff.mine = doc)) },
      parent,
      revertControls: "a-to-b",
      // 変わっていない所は畳み、変わった塊とその前後だけを出す。長いファイルでも、送らずに違いが見える
      collapseUnchanged: { margin: 3, minSize: 4 },
    });
    return () => shown.destroy();
  }, [diff, t]);

  const close = (one: FileTab) => {
    if (!one.dirty) return open.close(one.path);
    // 何を閉じるのかが見えるよう、そのファイルを本文に出してから聞く
    open.show(one.path);
    setAsking(one);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (onFind === null || !isShortcut(event.nativeEvent, "p")) return;
    event.preventDefault();
    onFind();
  };

  return (
    <div className="nd-editor" data-part="editor" onKeyDown={onKeyDown}>
      <EditorNotes working={working} note={open.note()} />
      {block === null ? null : <EditorBlockNotice block={block} machine={machine} resume={resume} onRetry={files.retry} />}
      {/* セッションが止まっている間も、中継が切れて戻らない間も、開いているファイルと書きかけは残す（つなぎ直せば続きから使える） */}
      <div className="nd-editor-doc" hidden={tabs.length === 0 && (!opened || (block !== null && block !== "dropped"))}>
        <EditorTabs main={main} tabs={tabs} current={tab} onShow={open.show} onPin={open.pin} onClose={close} />
        {tab === null ? null : (
          <EditorBanner
            tab={tab}
            working={working}
            onShowDiff={() => void open.showDiff(tab)}
            onTakeTheirs={() => void open.takeTheirs(tab)}
            onOverwrite={() => void open.overwrite(tab)}
            onSaveMine={(mine) => void open.saveMine(tab, mine)}
          />
        )}
        <EditorCode empty={tab === null} linked={linked} diffing={diff !== null} host={host} diffHost={diffHost} />
        {tab === null ? null : <EditorStatus main={main} tab={tab} working={working} onSave={() => void open.save(tab.path)} />}
      </div>
      {asking === null || !tabs.includes(asking) ? null : (
        <CloseDialog
          tab={asking}
          working={working}
          linked={linked}
          onDiscard={() => {
            setAsking(null);
            open.close(asking.path);
          }}
          onSave={() => {
            setAsking(null);
            void open.saveAndClose(asking.path);
          }}
          onCancel={() => setAsking(null)}
        />
      )}
    </div>
  );
}
