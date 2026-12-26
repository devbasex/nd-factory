import { MergeView } from "@codemirror/merge";
import { type EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { type EditorFileEvent, type EditorFileReply, splitEditorPath } from "@nd-factory/core/editor-files";
import { type KeyboardEvent, type ReactNode, type RefObject, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { isShortcut } from "../frame/shortcut.ts";
import { digestOf } from "../shared/digest.ts";
import { codeState, goToLine, languageOf, languagePart, mergeSideExtensions, readOnlyOf, readOnlyPart } from "./editor-code.ts";
import { EditorBlockNotice } from "./editor-block.tsx";
import { editorPathLabel, openPlanOf, placeNoteOf, shortRepository } from "./editor-state.ts";
import { type FileOpen, useSessionFiles } from "./editor-connection.ts";
import { KnownReposContext } from "./queue-panel.tsx";

// セッションのエディターのパネル（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）。
// 開く操作で接続チケットを受け、フロントのオリジンから中継へ直につなぎ、ファイルの操作（読む・書く・見張る）で CodeMirror 6 の本文を描く。
// 保存は読んだときの中身の要約値が今の中身と合うときだけ書き、AI が先に変えていれば書かずに、差分を見る・AI の変更を読む・自分の変更で上書きを出す。
// ファイルの中身は端末の写しにも URL にもログにも残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

/** 開いているファイル 1 つ。path は作業場所からの相対の path（実行の作業場所なら `.worktrees/run/<番号>/` から）で、サブリポジトリのファイルなら `/<owner>/<name>/` から始まる */
type FileTab = {
  readonly path: string;
  state: EditorState;
  /** 読んだか保存したときの中身の SHA-256 と中身。保存していない変更はこれと比べる */
  base: string | null;
  saved: Text;
  /** 書く要求を送って、書けたと確かめていない中身（要約値から引く）。答えが届かなくても書けていることがあり、AI の変更と見分ける */
  readonly unconfirmed: Map<string, Text>;
  dirty: boolean;
  /** 次にプレビューで開くファイルと入れ替わるタブ。編集するかダブルクリックすると、偽にして残す */
  preview: boolean;
  /** AI が先に変えた。sha は今の中身の要約値（消えたら null） */
  conflict: { readonly sha: string | null } | null;
  /** 差分を見ている間の、今のファイルの中身 */
  diff: { readonly theirs: string; readonly sha: string } | null;
};

/** 見張れるファイルの数の上限（EDITOR_FILE_LIMITS.maxWatched と同じ） */
const WATCH_MAX = 64;

type EditorPanelProps = {
  client: LocalClient;
  machine: MachineRow | null;
  container: ContainerRow;
  // 会話が作業中。エディターは読むだけになる
  working: boolean;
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
type EditorTabsProps = { main: string | null; tabs: readonly FileTab[]; current: string | null; onShow: (path: string) => void; onPin: (tab: FileTab) => void };

/** 開いているファイルのタブ。押すとそのファイルを本文に出し、プレビューのタブはダブルクリックで残す */
function EditorTabs({ main, tabs, current, onShow, onPin }: EditorTabsProps) {
  const { t } = useI18n();
  if (tabs.length === 0) return null;
  return (
    <div className="nd-editor-tabs" role="group" aria-label={t("local.editor.files")}>
      {tabs.map((tab) => {
        const repo = splitEditorPath(tab.path).repo ?? main;
        return (
          <button key={tab.path} type="button" className="nd-editor-tab" title={editorPathLabel(tab.path, main)} aria-current={tab.path === current ? "page" : undefined} data-preview={tab.preview} onClick={() => onShow(tab.path)} onDoubleClick={() => onPin(tab)}>
            {baseName(tab.path)}
            {tab.dirty ? " ●" : ""}
            {repo === null ? null : <span className="nd-editor-repo"> {shortRepository(repo)}</span>}
          </button>
        );
      })}
    </div>
  );
}

type EditorBannerProps = {
  tab: FileTab;
  working: boolean;
  onShowDiff: () => void;
  onTakeTheirs: () => void;
  onOverwrite: () => void;
  /** 差分の右（自分の方）を、差分を見たときの AI の版（sha）に重ねて書く */
  onSaveMine: (sha: string) => void;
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
        <Button variant="primary" onClick={() => onSaveMine(diff.sha)} disabled={working}>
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
function EditorStatus({ main, tab, cursor, working, onSave }: { main: string | null; tab: FileTab; cursor: { line: number; column: number }; working: boolean; onSave: () => void }) {
  const { t } = useI18n();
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

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
/** カーソルの行と桁 */
function cursorOf({ doc, selection }: EditorState): { line: number; column: number } {
  const line = doc.lineAt(selection.main.head);
  return { line: line.number, column: selection.main.head - line.from + 1 };
}
const readOk = (reply: EditorFileReply): reply is { ok: true; content: string; sha256: string } => reply.ok && "content" in reply;

/** 書けていた自分の中身を、読んだときの中身にする。今の中身がそれでなければ（AI が変えた）何もせず false を返す */
function adoptOwnWrite(tab: FileTab, sha: string | null): boolean {
  const own = sha === null ? undefined : tab.unconfirmed.get(sha);
  if (own === undefined) return false;
  tab.base = sha;
  tab.saved = own;
  tab.dirty = !tab.state.doc.eq(own);
  tab.conflict = null;
  return true;
}

const shaOf = (reply: EditorFileReply): string | null => (reply.ok && "sha256" in reply ? reply.sha256 : null);

export function EditorPanel({ client, machine, container, working, resume, onFind }: EditorPanelProps) {
  const { t } = useI18n();
  // 接続は、サイドバーの作業場所と検索と分け合う
  const { files, state: connection, block } = useSessionFiles(client, machine, container);
  const { opened, linked, waiting } = connection;
  const main = connection.others.length === 0 ? null : container.repository;
  // ファイルの名前から開くときの、そのファイルのリポジトリを探す先
  const { repositories } = useContext(KnownReposContext);
  const plan = useRef((target: FileOpen["target"]) => openPlanOf(target, container.repository, repositories));
  plan.current = (target) => openPlanOf(target, container.repository, repositories);
  const [note, setNote] = useState<MessageKey | null>(null);
  // 開いているファイルの並びと、今のファイル。中身は tabs に置き、描き直すときは version を進める
  const [order, setOrder] = useState<readonly string[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [, setVersion] = useState(0);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const tabs = useRef(new Map<string, FileTab>());
  const host = useRef<HTMLDivElement>(null);
  const diffHost = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const merge = useRef<MergeView | null>(null);
  // 最後に受けた、開く求め。読むのを待つ間に次の求めが来たプレビューは出さない
  const asked = useRef<FileOpen | null>(null);
  const workingRef = useRef(working);
  workingRef.current = working;
  const currentRef = useRef(current);
  currentRef.current = current;
  const redraw = () => setVersion((n) => n + 1);
  const ask = files.request;

  // 閉じたら、本文と、まだ開いていない求めを片付ける
  useEffect(
    () => () => {
      view.current?.destroy();
      merge.current?.destroy();
      files.taken();
    },
    [files],
  );

  /** 開いているファイルを見張らせる。AI が変えたら知らせが届く */
  const watch = useCallback(() => void ask({ op: "watch", paths: [...tabs.current.keys()].slice(-WATCH_MAX) }), [ask]);

  /** 本文の状態を作る。保存とカーソルの動きを、このパネルへ返す */
  const stateOf = useCallback(
    (path: string, doc: string): EditorState =>
      codeState(doc, {
        readOnly: workingRef.current,
        label: editorPathLabel(path),
        onSave: () => void saveRef.current(),
        onUpdate: (update) => {
          const tab = tabs.current.get(path);
          if (tab === undefined) return;
          tab.state = update.state;
          setCursor(cursorOf(update.state));
          const dirty = !update.state.doc.eq(tab.saved);
          if (dirty !== tab.dirty) {
            tab.dirty = dirty;
            // 編集したファイルは、次に開くファイルと入れ替えない
            tab.preview &&= !dirty;
            redraw();
          }
        },
      }),
    [],
  );

  /** 今のファイルを本文に出す。言語の色分けは遅れて読み、そのファイルを出している間だけ入れる */
  const show = useCallback((path: string, line: number | null) => {
    const tab = tabs.current.get(path);
    const parent = host.current;
    if (tab === undefined || parent === null) return;
    if (view.current === null) view.current = new EditorView({ state: tab.state, parent });
    else if (view.current.state !== tab.state) view.current.setState(tab.state);
    const shown = view.current;
    shown.dispatch({ effects: readOnlyPart.reconfigure(readOnlyOf(workingRef.current)) });
    if (line !== null) goToLine(shown, line);
    tab.state = shown.state;
    setCursor(cursorOf(shown.state));
    setCurrent(path);
    // AI の変えた中身を見た
    files.mark(path, false);
    void languageOf(path).then((support) => {
      if (support === null || currentRef.current !== path || view.current !== shown) return;
      shown.dispatch({ effects: languagePart.reconfigure(support) });
      tab.state = shown.state;
    });
  }, [files]);

  /** 読んだ中身でファイルを置き換える（AI の変更を読む）。保存していない変更は捨てる */
  const replace = useCallback(
    (tab: FileTab, content: string, sha: string) => {
      const line = tab.state.doc.lineAt(tab.state.selection.main.head).number;
      tab.state = stateOf(tab.path, content);
      tab.base = sha;
      tab.saved = tab.state.doc;
      tab.unconfirmed.clear();
      tab.dirty = false;
      tab.conflict = null;
      tab.diff = null;
      if (currentRef.current === tab.path) show(tab.path, line);
      redraw();
    },
    [show, stateOf],
  );

  /** 書く。読んだときの要約値が今の中身と合わなければ書かずに、AI が変えたことを出す。答えの届かなかった自分の保存だったときは、それに重ねて書き直す */
  const write = useCallback(
    async (tab: FileTab, content: string, base: string | null) => {
      const text = Text.of(content.split("\n"));
      const sha = await digestOf(content);
      // 送った順に並べる。書けたと分かったら、それより前に送ったものも片付ける（後から送って答えを待つものは残す）
      tab.unconfirmed.delete(sha);
      tab.unconfirmed.set(sha, text);
      let reply = await ask({ op: "write", path: tab.path, content, base });
      if (!reply.ok && reply.error === "conflict" && adoptOwnWrite(tab, reply.sha256 ?? null)) reply = await ask({ op: "write", path: tab.path, content, base: tab.base });
      if (reply.ok) {
        // 差分から自分の方を保存したときは、保存した中身を本文にする。保存を待つ間に打った文字は、保存していない変更として残す
        if (tab.diff !== null) {
          tab.state = stateOf(tab.path, content);
          tab.diff = null;
          if (currentRef.current === tab.path) show(tab.path, null);
        }
        tab.base = shaOf(reply);
        tab.saved = text;
        for (const sent of [...tab.unconfirmed.keys()]) {
          tab.unconfirmed.delete(sent);
          if (sent === sha) break;
        }
        tab.dirty = !tab.state.doc.eq(tab.saved);
        tab.conflict = null;
        setNote(null);
      } else if (reply.error === "conflict") {
        tab.conflict = { sha: reply.sha256 ?? null };
      } else setNote("local.editor.saveFailed");
      redraw();
    },
    [ask, show, stateOf],
  );

  const save = useCallback(async () => {
    const tab = currentRef.current === null ? undefined : tabs.current.get(currentRef.current);
    if (tab === undefined || workingRef.current || tab.conflict !== null || !tab.dirty) return;
    await write(tab, tab.state.doc.toString(), tab.base);
  }, [write]);
  const saveRef = useRef(save);
  saveRef.current = save;

  /** プレビューのタブを、次に開くファイルのために外す */
  const dropPreview = useCallback(() => {
    for (const { path, preview } of [...tabs.current.values()]) if (preview) tabs.current.delete(path);
    setOrder((last) => last.filter((path) => tabs.current.has(path)));
  }, []);

  /** ファイルのその行を開く。開いていれば読み直さずに移る。プレビューで開くと、前のプレビューのタブと入れ替える */
  const openTarget = useCallback(
    async (open: FileOpen) => {
      const { target, preview } = open;
      setNote(null);
      const { issue, candidates } = plan.current(target);
      for (const { path, place } of candidates) {
        const shown = tabs.current.get(path);
        if (shown !== undefined) {
          shown.preview &&= preview;
          show(path, target.line);
          setNote(placeNoteOf(issue, place));
          redraw();
          return;
        }
        const reply = await ask({ op: "read", path });
        if (preview && asked.current !== open) return;
        if (!readOk(reply)) continue;
        if (preview) dropPreview();
        const state = stateOf(path, reply.content);
        tabs.current.set(path, { path, state, base: reply.sha256, saved: state.doc, unconfirmed: new Map(), dirty: false, preview, conflict: null, diff: null });
        setOrder((last) => [...last.filter((one) => one !== path), path]);
        show(path, target.line);
        setNote(placeNoteOf(issue, place));
        watch();
        return;
      }
      setNote(placeNoteOf(issue, null));
    },
    [ask, dropPreview, show, stateOf, watch],
  );

  /** 見張っているファイルが変わった。保存していない変更が無ければ読み直し、あれば黙って上書きせずに知らせる */
  const changed = useCallback(
    async (event: EditorFileEvent) => {
      const tab = tabs.current.get(event.path);
      if (tab === undefined || event.sha256 === tab.base) return;
      if (adoptOwnWrite(tab, event.sha256)) {
        redraw();
        return;
      }
      files.mark(tab.path, true);
      if (tab.dirty || event.sha256 === null) {
        tab.conflict = { sha: event.sha256 };
        redraw();
        return;
      }
      const reply = await ask({ op: "read", path: tab.path });
      if (readOk(reply) && !tab.dirty) {
        replace(tab, reply.content, reply.sha256);
        // 本文を差し替えても、人が開き直すまでは印を残す
        files.mark(tab.path, true);
      }
      else if (readOk(reply)) {
        tab.conflict = { sha: reply.sha256 };
        redraw();
      }
    },
    [ask, files, replace],
  );
  useEffect(() => files.listen((event) => void changed(event)), [files, changed]);

  // つなぎ直したら、開いているファイルをもう一度見張らせる
  useEffect(() => {
    if (linked && tabs.current.size > 0) watch();
  }, [linked, watch]);

  // 会話のファイルの名前・作業場所のツリー・検索から開く求め。つながる前に受けていれば、つながったときに開く
  useEffect(() => {
    if (!linked || waiting === null) return;
    files.taken();
    asked.current = waiting;
    void openTarget(waiting);
  }, [files, linked, waiting, openTarget]);

  // 会話が作業中の間は読むだけにする
  useEffect(() => {
    view.current?.dispatch({ effects: readOnlyPart.reconfigure(readOnlyOf(working)) });
  }, [working]);

  const tab = current === null ? undefined : tabs.current.get(current);
  const diff = tab?.diff ?? null;

  // 差分は、左に今のファイル（AI の変更）、右に自分の保存していない変更を並べ、塊ごとに左から右へ採れる
  useEffect(() => {
    const parent = diffHost.current;
    if (tab === undefined || diff === null || parent === null) return;
    const shown = new MergeView({
      a: { doc: diff.theirs, extensions: mergeSideExtensions(t("local.editor.diffTheirs"), true) },
      b: { doc: tab.state.doc, extensions: mergeSideExtensions(t("local.editor.diffMine"), false) },
      parent,
      revertControls: "a-to-b",
      // 変わっていない所は畳み、変わった塊とその前後だけを出す。長いファイルでも、送らずに違いが見える
      collapseUnchanged: { margin: 3, minSize: 4 },
    });
    merge.current = shown;
    return () => {
      shown.destroy();
      if (merge.current === shown) merge.current = null;
    };
  }, [tab, diff, t]);

  const showDiff = async (one: FileTab) => {
    const reply = await ask({ op: "read", path: one.path });
    if (!readOk(reply)) return setNote("local.editor.saveFailed");
    one.diff = { theirs: reply.content, sha: reply.sha256 };
    redraw();
  };
  const takeTheirs = async (one: FileTab) => {
    const reply = await ask({ op: "read", path: one.path });
    if (readOk(reply)) replace(one, reply.content, reply.sha256);
    else setNote("local.editor.saveFailed");
  };
  const overwrite = (one: FileTab) => void write(one, one.state.doc.toString(), one.conflict?.sha ?? null);
  const saveMine = (one: FileTab, mine: string, base: string) => void write(one, mine, base);

  const pin = (one: FileTab) => {
    one.preview = false;
    redraw();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (onFind === null || !isShortcut(event.nativeEvent, "p")) return;
    event.preventDefault();
    onFind();
  };

  return (
    <div className="nd-editor" data-part="editor" onKeyDown={onKeyDown}>
      <EditorNotes working={working} note={note} />
      {block === null ? null : <EditorBlockNotice block={block} machine={machine} resume={resume} onForce={files.force} onRetry={files.retry} />}
      {/* 中継が切れて戻らない間も、開いているファイルと書きかけは残す（つなぎ直せば続きから使える） */}
      <div className="nd-editor-doc" hidden={!opened || (block !== null && block !== "dropped")}>
        <EditorTabs main={main} tabs={order.flatMap((path) => tabs.current.get(path) ?? [])} current={current} onShow={(path) => show(path, null)} onPin={pin} />
        {tab === undefined ? null : (
          <EditorBanner
            tab={tab}
            working={working}
            onShowDiff={() => void showDiff(tab)}
            onTakeTheirs={() => void takeTheirs(tab)}
            onOverwrite={() => overwrite(tab)}
            onSaveMine={(sha) => saveMine(tab, merge.current?.b.state.doc.toString() ?? tab.state.doc.toString(), sha)}
          />
        )}
        <EditorCode empty={order.length === 0} linked={linked} diffing={diff !== null} host={host} diffHost={diffHost} />
        {tab === undefined ? null : <EditorStatus main={main} tab={tab} cursor={cursor} working={working} onSave={() => void save()} />}
      </div>
    </div>
  );
}
