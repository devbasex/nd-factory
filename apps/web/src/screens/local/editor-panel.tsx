import { MergeView } from "@codemirror/merge";
import { type EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorFileEvent, EditorFileReply } from "@nd-factory/core/editor-files";
import type { EditorFilePlace, EditorFileTarget } from "@nd-factory/core/editor-relay";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { digestOf } from "../shared/digest.ts";
import { useEvery } from "../shared/poll.ts";
import { classifyDirect } from "../shared/write.ts";
import { codeState, goToLine, languageOf, languagePart, mergeSideExtensions, readOnlyOf, readOnlyPart } from "./editor-code.ts";
import { connectFilesLink, type FilesLink } from "./editor-files-link.ts";
import { blockOfRefusal, EDITOR_BLOCKS, EDITOR_DROP_WAIT_MS, EDITOR_EXTEND_INTERVAL_MS, type EditorBlock, editorBlockOf, placeNoteOf } from "./editor-state.ts";

// セッションのエディターのパネル（docs/nd-factory/detail/web-screens.md の「エディターのパネル」）。
// 開く操作で接続チケットを受け、フロントのオリジンから中継へ直につなぎ、ファイルの操作（読む・書く・見張る）で CodeMirror 6 の本文を描く。
// 保存は読んだときの中身の要約値が今の中身と合うときだけ書き、AI が先に変えていれば書かずに、差分を見る・AI の変更を読む・自分の変更で上書きを出す。
// ファイルの中身は端末の写しにも URL にもログにも残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

/** 開いたエディター。ticket は 60 秒で切れ、1 回だけ使える */
type Opened = { readonly editor_id: string; readonly relay_url: string; readonly ticket: string };

/** フロントのファイルの名前から開く求め。seq は押した回数で、同じファイルを続けて押しても届くようにする */
export type EditorRequest = { readonly target: EditorFileTarget; readonly seq: number };

/** 開いているファイル 1 つ。path は作業場所からの相対の path（実行の作業場所なら `.worktrees/run/<番号>/` から） */
type FileTab = {
  readonly path: string;
  state: EditorState;
  /** 読んだか保存したときの中身の SHA-256 と中身。保存していない変更はこれと比べる */
  base: string | null;
  saved: Text;
  /** 書く要求を送って、書けたと確かめていない中身（要約値から引く）。答えが届かなくても書けていることがあり、AI の変更と見分ける */
  readonly unconfirmed: Map<string, Text>;
  dirty: boolean;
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
  request: EditorRequest | null;
  // セッションの「再開」のボタン。止まっているときに出す
  resume: ReactNode;
};

/** 開く操作を呼び、開いたエディターか、断った理由を返す */
async function openEditor(client: LocalClient, place: Pick<ContainerRow, "machine_id" | "session_id">): Promise<Opened | EditorBlock> {
  const reply = await client.call("session_editors.open", [place]);
  if (reply.kind === "aborted") return "failed";
  const verdict = classifyDirect(reply, false);
  // 確定したアイテムの結果は `{ ok, item }` の形
  if (verdict.kind === "confirmed") return verdict.item["item"] as Opened;
  return blockOfRefusal(verdict.kind === "rejected" ? verdict.reason : undefined);
}

/** 開けない理由と次の操作 */
function EditorBlockNotice({ block, machine, resume, onForce, onRetry }: { block: EditorBlock; machine: MachineRow | null; resume: ReactNode; onForce: () => void; onRetry: () => void }) {
  const { t } = useI18n();
  const { message, next } = EDITOR_BLOCKS[block];
  const settings = machineSettingsPath(machine?.machine_id);
  return (
    <div className="nd-editor-block" role="status" data-editor-block={block}>
      <p>{t(message)}</p>
      {next === "resume" ? resume : null}
      {next === "machine" ? <Link to={settings}>{t("local.editor.machineSettings")}</Link> : null}
      {next === "steps" ? <Link to={settings}>{t("local.notices.updateSteps")}</Link> : null}
      {next === "force" ? <Button onClick={onForce}>{t("local.editor.openAnyway")}</Button> : null}
      {next === "reconnect" ? <Button onClick={onRetry}>{t("local.editor.reconnect")}</Button> : null}
      {next === "retry" ? <Button onClick={onRetry}>{t("common.retry")}</Button> : null}
    </div>
  );
}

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

/** 開いているファイルのタブ。押すとそのファイルを本文に出す */
function EditorTabs({ order, current, dirtyOf, onShow }: { order: readonly string[]; current: string | null; dirtyOf: (path: string) => boolean; onShow: (path: string) => void }) {
  const { t } = useI18n();
  if (order.length === 0) return null;
  return (
    <div className="nd-editor-tabs" role="group" aria-label={t("local.editor.files")}>
      {order.map((path) => (
        <button key={path} type="button" className="nd-editor-tab" title={path} aria-current={path === current ? "page" : undefined} onClick={() => onShow(path)}>
          {baseName(path)}
          {dirtyOf(path) ? " ●" : ""}
        </button>
      ))}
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
function EditorStatus({ tab, cursor, working, onSave }: { tab: FileTab; cursor: { line: number; column: number }; working: boolean; onSave: () => void }) {
  const { t } = useI18n();
  const status = working ? "local.editor.readOnlyState" : tab.dirty ? "local.editor.unsaved" : "local.editor.saved";
  return (
    <div className="nd-editor-status" data-part="editor-status">
      <span className="nd-editor-path">{tab.path}</span>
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

/** 開くファイルの候補。実行の Issue があれば、その作業場所を先に探す */
const candidatesOf = (target: EditorFileTarget): readonly { readonly path: string; readonly place: EditorFilePlace }[] => [
  ...(target.issue === null ? [] : [{ path: `.worktrees/run/${target.issue}/${target.path}`, place: "worktree" as const }]),
  { path: target.path, place: "main" },
];

export function EditorPanel({ client, machine, container, working, request, resume }: EditorPanelProps) {
  const { t } = useI18n();
  const [memoryConfirmed, setMemoryConfirmed] = useState(false);
  const [refused, setRefused] = useState<EditorBlock | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  // 開き直した回数。「接続し直す」で、新しいチケットを受ける
  const [round, setRound] = useState(0);
  const [linked, setLinked] = useState(false);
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
  const link = useRef<FilesLink | null>(null);
  const opening = useRef(false);
  const waiting = useRef<EditorRequest | null>(null);
  const sentSeq = useRef(0);
  const dropTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const editorId = useRef<string | null>(null);
  const workingRef = useRef(working);
  workingRef.current = working;
  const currentRef = useRef(current);
  currentRef.current = current;
  // 空きのメモリは開く前だけ見る。開いた後に減っても閉じない
  const before = editorBlockOf(container, machine, memoryConfirmed || opened !== null);
  const block = before ?? refused;
  const redraw = () => setVersion((n) => n + 1);

  // 一覧を読み直すたびに container は別のオブジェクトになる。接続を切らないよう、開く・閉じる・延ばすは ID の値だけに依存させる
  const { machine_id, session_id } = container;
  const close = useCallback(() => {
    const id = editorId.current;
    editorId.current = null;
    if (id !== null) void client.call("session_editors.close", [{ machine_id, session_id, editor_id: id as never }]).catch(() => undefined);
  }, [client, machine_id, session_id]);

  const open = useCallback(async () => {
    if (opening.current) return;
    opening.current = true;
    try {
      const result = await openEditor(client, { machine_id, session_id });
      if (typeof result === "string") {
        setRefused(result);
        return;
      }
      close();
      editorId.current = result.editor_id;
      setRefused(null);
      setOpened(result);
    } catch {
      setRefused("failed");
    } finally {
      opening.current = false;
    }
  }, [client, machine_id, session_id, close]);

  // 開く前に分かる理由が無ければ開く。再開した後と「それでも開く」の後も、そのまま開く
  const shouldOpen = before === null && refused === null && opened === null;
  useEffect(() => {
    if (shouldOpen) void open();
  }, [shouldOpen, open, round]);

  // 開いた後にセッションが止まったかマシンが離れたら、そのエディターは API が閉じる。動き出したら新しく開く
  useEffect(() => {
    if (before === null || opened === null) return;
    clearTimeout(dropTimer.current);
    close();
    setOpened(null);
  }, [before, opened, close]);

  // 開いている間は、10 分ごとに結んだ接続の期限を延ばす（裏のタブでも）。延ばせなかった（もう閉じた）ときは、中継が切った知らせで開き直す
  const extend = useCallback(() => {
    const id = editorId.current;
    if (id !== null) void client.call("session_editors.extend", [{ machine_id, session_id, editor_id: id as never }]).catch(() => undefined);
  }, [client, machine_id, session_id]);
  useEvery(extend, opened !== null, EDITOR_EXTEND_INTERVAL_MS);

  // 閉じたら、エディターを閉じて中継の両方の接続を切る
  useEffect(
    () => () => {
      clearTimeout(dropTimer.current);
      link.current?.close();
      view.current?.destroy();
      merge.current?.destroy();
      close();
    },
    [close],
  );

  const ask = useCallback((one: Parameters<FilesLink["request"]>[0]): Promise<EditorFileReply> => link.current?.request(one) ?? Promise.resolve({ ok: false, error: "failed" }), []);

  /** 開いているファイルを見張らせる。AI が変えたら知らせが届く */
  const watch = useCallback(() => void ask({ op: "watch", paths: [...tabs.current.keys()].slice(-WATCH_MAX) }), [ask]);

  /** 本文の状態を作る。保存とカーソルの動きを、このパネルへ返す */
  const stateOf = useCallback(
    (path: string, doc: string): EditorState =>
      codeState(doc, {
        readOnly: workingRef.current,
        label: path,
        onSave: () => void saveRef.current(),
        onUpdate: (update) => {
          const tab = tabs.current.get(path);
          if (tab === undefined) return;
          tab.state = update.state;
          const head = update.state.doc.lineAt(update.state.selection.main.head);
          setCursor({ line: head.number, column: update.state.selection.main.head - head.from + 1 });
          const dirty = !update.state.doc.eq(tab.saved);
          if (dirty !== tab.dirty) {
            tab.dirty = dirty;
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
    setCurrent(path);
    void languageOf(path).then((support) => {
      if (support === null || currentRef.current !== path || view.current !== shown) return;
      shown.dispatch({ effects: languagePart.reconfigure(support) });
      tab.state = shown.state;
    });
  }, []);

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

  /** ファイルのその行を開く。開いていれば読み直さずに移る */
  const openTarget = useCallback(
    async (target: EditorFileTarget) => {
      setNote(null);
      for (const { path, place } of candidatesOf(target)) {
        if (tabs.current.has(path)) {
          show(path, target.line);
          setNote(placeNoteOf(target.issue, place));
          return;
        }
        const reply = await ask({ op: "read", path });
        if (!readOk(reply)) continue;
        const state = stateOf(path, reply.content);
        tabs.current.set(path, { path, state, base: reply.sha256, saved: state.doc, unconfirmed: new Map(), dirty: false, conflict: null, diff: null });
        setOrder((last) => [...last.filter((one) => one !== path), path]);
        show(path, target.line);
        setNote(placeNoteOf(target.issue, place));
        watch();
        return;
      }
      setNote(placeNoteOf(target.issue, null));
    },
    [ask, show, stateOf, watch],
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
      if (tab.dirty || event.sha256 === null) {
        tab.conflict = { sha: event.sha256 };
        redraw();
        return;
      }
      const reply = await ask({ op: "read", path: tab.path });
      if (readOk(reply) && !tab.dirty) replace(tab, reply.content, reply.sha256);
      else if (readOk(reply)) {
        tab.conflict = { sha: reply.sha256 };
        redraw();
      }
    },
    [ask, replace],
  );
  const changedRef = useRef(changed);
  changedRef.current = changed;

  // 開いたら中継へつなぐ。切れたら新しいチケットを受けてつなぎ直し、30 秒戻らなければ、つながらないことを出す。開いているファイルと書きかけは残す
  useEffect(() => {
    if (opened === null) return;
    const one = connectFilesLink({
      relayUrl: opened.relay_url,
      ticket: opened.ticket,
      connect: (url, protocols) => new WebSocket(url, protocols),
      onLinked: () => {
        clearTimeout(dropTimer.current);
        setRefused((last) => (last === "dropped" ? null : last));
        setLinked(true);
      },
      onClosed: () => {
        setLinked(false);
        clearTimeout(dropTimer.current);
        dropTimer.current = setTimeout(() => setRefused("dropped"), EDITOR_DROP_WAIT_MS);
        void open();
      },
      onEvent: (event) => void changedRef.current(event),
    });
    link.current = one;
    return () => {
      if (link.current === one) link.current = null;
      setLinked(false);
      one.close();
    };
  }, [opened, open]);

  // つなぎ直したら、開いているファイルをもう一度見張らせる
  useEffect(() => {
    if (linked && tabs.current.size > 0) watch();
  }, [linked, watch]);

  // ファイルの名前から開く求め。つながっていれば開き、つながる前なら、つながったときに開く
  useEffect(() => {
    if (request === null || request.seq === sentSeq.current) return;
    sentSeq.current = request.seq;
    waiting.current = request;
  }, [request]);
  useEffect(() => {
    const next = waiting.current;
    if (!linked || next === null || request === null) return;
    waiting.current = null;
    void openTarget(next.target);
  }, [linked, request, openTarget]);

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

  const retry = () => {
    clearTimeout(dropTimer.current);
    close();
    setRefused(null);
    setOpened(null);
    setRound((n) => n + 1);
  };

  return (
    <div className="nd-editor" data-part="editor">
      <EditorNotes working={working} note={note} />
      {block === null ? null : <EditorBlockNotice block={block} machine={machine} resume={resume} onForce={() => setMemoryConfirmed(true)} onRetry={retry} />}
      {/* 中継が切れて戻らない間も、開いているファイルと書きかけは残す（つなぎ直せば続きから使える） */}
      <div className="nd-editor-doc" hidden={opened === null || (block !== null && block !== "dropped")}>
        <EditorTabs order={order} current={current} dirtyOf={(path) => tabs.current.get(path)?.dirty === true} onShow={(path) => show(path, null)} />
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
        {tab === undefined ? null : <EditorStatus tab={tab} cursor={cursor} working={working} onSave={() => void save()} />}
      </div>
    </div>
  );
}
