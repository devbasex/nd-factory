import { MergeView } from "@codemirror/merge";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { Loading } from "../../ui/loading.tsx";
import type { EditorPanelId } from "../../ui/panels.ts";
import { isRenameKey, isShortcut } from "../frame/shortcut.ts";
import { goToLine, languagePart, mergeSideExtensions, setLabel, setReadOnly } from "./editor-code.ts";
import { EditorBlockNotice } from "./editor-block.tsx";
import { useSessionFiles } from "./editor-connection.ts";
import { useSessionWorking } from "./editor-files.tsx";
import { EditorMenu, type EditorNotice } from "./editor-menu.tsx";
import { RenameFileDialog } from "./editor-rename.tsx";
import { type FileTab, isRead, openFileAt, type OpenFiles, openFilesOf } from "./editor-open-files.ts";
import { editorPathLabel, menuBlocksOf, takesRename } from "./editor-state.ts";

// ファイルのタブ 1 つの中身（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）。
// 開く操作で接続チケットを受け、フロントのオリジンから中継へ直につなぎ、ファイルの操作（読む・書く・見張る）で CodeMirror 6 の本文を描く。
// 開いているファイルと書きかけは、部品の外の置き場（editor-open-files.ts）が持ち、ここは渡された 1 つのファイルを描くだけにする。
// 保存は読んだときの中身の要約値が今の中身と合うときだけ書き、AI が先に変えていれば書かずに、差分を見る・AI の変更を読む・自分の変更で上書きを出す。
// ファイルの中身は端末の写しにも URL にもログにも残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

type EditorPanelProps = {
  client: LocalClient;
  machine: MachineRow | null;
  container: ContainerRow;
  // 描くファイル
  id: EditorPanelId;
  // そのセッションの名前。まだ分からなければ null
  name: string | null;
  // セッションの「再開」のボタン。止まっているときに出す
  resume: ReactNode;
  // リポジトリの検索の、名前の欄へ移る
  onFind: () => void;
  // スマートフォンの幅で、メニューを出す題の行の中の場所。まだ描かれていなければ null。渡さなければ、本文の上に 1 行で出す
  menuHost?: HTMLElement | null;
};

/** パネルの上の知らせ。会話が作業中で読むだけのこと・開く・保存するの結果・メニューの切り取りと貼り付けができなかったこと */
function EditorNotes({ working, note, notice }: { working: boolean; note: MessageKey | null; notice: EditorNotice | null }) {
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
      {notice === null ? null : (
        <p className="nd-note" role="status" data-part="editor-clipboard">
          {t(notice.message, notice.values)}
        </p>
      )}
    </>
  );
}

type EditorCodeProps = {
  /** 差分を見ている */
  diffing: boolean;
  /** 本文の EditorView と、差分の MergeView を付ける箱 */
  host: RefObject<HTMLDivElement | null>;
  diffHost: RefObject<HTMLDivElement | null>;
};

/** 本文を描く場所。差分を見ている間は、本文の代わりに差分を出す */
function EditorCode({ diffing, host, diffHost }: EditorCodeProps) {
  const { t } = useI18n();
  return (
    <>
      <div className="nd-editor-code" ref={host} hidden={diffing} data-part="editor-code" />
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

/** 下の帯。セッションの名前・ファイルの場所・カーソルの位置・保存の状態と「保存」 */
function EditorStatus({ name, main, tab, working, canSave, onSave }: { name: string | null; main: string | null; tab: FileTab; working: boolean; canSave: boolean; onSave: () => void }) {
  const { t } = useI18n();
  const cursor = cursorOf(tab.state);
  const status = working ? "local.editor.readOnlyState" : tab.dirty ? "local.editor.unsaved" : "local.editor.saved";
  return (
    <div className="nd-editor-status" data-part="editor-status">
      {name === null ? null : <span className="nd-editor-session">{name}</span>}
      <span className="nd-editor-path">{editorPathLabel(tab.path, main)}</span>
      <span className="nd-editor-cursor">
        {cursor.line}:{cursor.column}
      </span>
      <span data-part="editor-state">{t(status)}</span>
      <span className="nd-editor-save">
        <Button variant="primary" onClick={onSave} disabled={!canSave}>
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

type EditorDocProps = { tab: FileTab; open: OpenFiles; name: string | null; main: string | null; working: boolean; canSave: boolean; view: RefObject<EditorView | null> };

/** 読めたファイルの本文と、知らせ・差分・下の帯。見えている間だけ描き、隠れて戻ったときは、読んでいた位置とカーソルを戻す */
function EditorDoc({ tab, open, name, main, working, canSave, view }: EditorDocProps) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const diffHost = useRef<HTMLDivElement>(null);

  // 本文の欄を片付ける。開いているファイルは置き場に残る
  useEffect(
    () => () => {
      if (view.current === null) return;
      tab.scroll = view.current.scrollSnapshot();
      view.current.destroy();
      view.current = null;
    },
    [tab, view],
  );

  // 置き場の状態が替わったとき（AI の変更を読んだ）だけ、本文の欄の状態を差し替える
  useEffect(() => {
    const parent = host.current!;
    const shown = (view.current ??= new EditorView({ state: tab.state, parent, ...(tab.scroll === null ? {} : { scrollTo: tab.scroll as ReturnType<EditorView["scrollSnapshot"]> }) }));
    if (shown.state !== tab.state) shown.setState(tab.state);
    if (shown.state.readOnly !== working) setReadOnly(shown, working);
    setLabel(shown, editorPathLabel(tab.path));
    if (languagePart.get(shown.state) !== tab.language) shown.dispatch({ effects: languagePart.reconfigure(tab.language) });
    tab.state = shown.state;
    if (tab.line === null) return;
    const { line } = tab;
    tab.line = null;
    goToLine(shown, line);
  });

  // 差分は、左に今のファイル（AI の変更）、右に自分の保存していない変更を並べ、塊ごとに左から右へ採れる
  const { diff } = tab;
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

  return (
    <>
      <EditorBanner
        tab={tab}
        working={working}
        onShowDiff={() => void open.showDiff(tab)}
        onTakeTheirs={() => void open.takeTheirs(tab)}
        onOverwrite={() => void open.overwrite(tab)}
        onSaveMine={(mine) => void open.saveMine(tab, mine)}
      />
      <EditorCode diffing={diff !== null} host={host} diffHost={diffHost} />
      <EditorStatus name={name} main={main} tab={tab} working={working} canSave={canSave} onSave={() => void open.save(tab.path)} />
    </>
  );
}

export function EditorPanel({ client, machine, container, id, name, resume, onFind, menuHost }: EditorPanelProps) {
  const { t } = useI18n();
  // 接続は、サイドバーのリポジトリと検索と、ほかのファイルのタブと分け合う
  const { files, state: connection, block } = useSessionFiles(client, machine, container);
  const open = openFilesOf(files);
  useSyncExternalStore(open.subscribe, open.getVersion);
  const working = useSessionWorking(container);
  const view = useRef<EditorView | null>(null);
  const [notice, setNotice] = useState<EditorNotice | null>(null);
  const [isRenaming, setRenaming] = useState(false);
  const file = openFileAt(id)?.file;
  if (file === undefined) return null;
  const onKeyDown = (event: KeyboardEvent) => {
    if (isRenameKey(event)) {
      event.preventDefault();
      if (blocks.rename === null) setRenaming(true);
      return;
    }
    if (!isShortcut(event.nativeEvent, "p")) return;
    event.preventDefault();
    onFind();
  };
  const read = isRead(file) ? file : null;
  const blocks = menuBlocksOf({ isRead: read !== null, takes: takesRename(machine), working, linked: connection.linked, conflicted: read !== null && read.conflict !== null, dirty: read?.dirty === true, diffing: read !== null && read.diff !== null });
  const menu = <EditorMenu file={file} open={open} blocks={blocks} view={view} isPhone={menuHost !== undefined} onFind={onFind} onRename={() => setRenaming(true)} onNotice={setNotice} />;
  const isWaiting = !isRead(file) && file.note === null && (block === null || block === "dropped");
  return (
    <>
      <div className="nd-editor" data-part="editor" onKeyDown={onKeyDown}>
        {menuHost === undefined ? menu : menuHost === null ? null : createPortal(menu, menuHost)}
        {/* 切り取りと貼り付けの知らせは、本文が変わったら（Ctrl V で貼り付けたら）消す */}
        <EditorNotes working={working} note={file.note} notice={notice !== null && notice.doc === read?.state.doc ? notice : null} />
        {block === null ? null : <EditorBlockNotice block={block} machine={machine} projectId={container.project_id} resume={resume} onRetry={files.retry} />}
        {isWaiting && !connection.linked ? (
          <p className="nd-editor-empty" data-part="editor-connecting">
            {t("local.editor.connecting")}
          </p>
        ) : null}
        {isWaiting && connection.linked ? <Loading /> : null}
        {/* セッションが止まっている間も、中継が切れて戻らない間も、開いているファイルと書きかけは残す（つなぎ直せば続きから使える） */}
        {read !== null ? (
          <div className="nd-editor-doc">
            {/* 名前を変えても描き直さず、読んでいた位置とカーソルを残すよう、key を付けない。プレビューのファイルが入れ替わると tab が別のものになり、本文の欄を作り直す */}
            <EditorDoc tab={read} open={open} name={name} main={connection.others.length === 0 ? null : container.repository} working={working} canSave={blocks.save === null} view={view} />
          </div>
        ) : null}
      </div>
      {isRenaming ? <RenameFileDialog open={open} path={file.path} block={blocks.rename} onClose={() => setRenaming(false)} /> : null}
    </>
  );
}
