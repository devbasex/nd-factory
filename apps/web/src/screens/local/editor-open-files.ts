import type { EditorState, Extension, StateEffect, Text } from "@codemirror/state";
import { EDITOR_FILE_LIMITS, type EditorFileError, type EditorFileEvent, type EditorFileReply, renamedEditorPath, splitEditorPath } from "@nd-factory/core/editor-files";
import type { EditorFileTarget } from "@nd-factory/core/editor-relay";
import { useSyncExternalStore } from "react";
import type { MessageKey } from "../../i18n/translate.ts";
import { holdSwitch } from "../../ui/draft.ts";
import type { EditorPanelId } from "../../ui/panels.ts";
import type * as EditorCode from "./editor-code.ts";
import { digestOf } from "../shared/digest.ts";
import type { SessionFiles } from "./editor-connection.ts";
import { editorPathLabel, fileNameOf, type OpenPlan, placeNoteOf } from "./editor-state.ts";

// 開いているファイルの置き場（docs/nd-factory/detail/panel-layout.md の「ファイルのタブ」）。セッションごとに 1 つで、本文の状態・要約値・書きかけ・AI の変更とのぶつかりを持つ。
// 描く部品の外に置くので、タブを隠しても、動かしても、会話のタブを閉じても、幅を跨いで作り直しても残る。このページのメモリの外へは残さない。
// 本文の組み立て（editor-code.ts の CodeMirror）は大きいので、初めてファイルを開くときに読む

/** ファイルのタブで開く求め。line が null なら、開いているファイルの今の行のまま出す。preview は、次に開くファイルと入れ替わるプレビューのタブで開くか。talk は、開いた会話のパス */
type FileOpen = { readonly target: Omit<EditorFileTarget, "line"> & { readonly line: number | null }; readonly preview: boolean; readonly talk: string };

/** 中身を読むのを待つか、読めなかったファイル 1 つ。読めたら、同じ id の FileTab に替わる。path は、読めるまでは初めに探す場所 */
type OpeningFile = {
  readonly id: EditorPanelId;
  readonly path: string;
  readonly plan: OpenPlan;
  line: number | null;
  preview: boolean;
  /** 読めなかった理由。読むのを待つ間は null */
  note: MessageKey | null;
};

/** 開いているファイル 1 つ。path は、名前を変えると替わる。作業場所からの相対の path（実行の作業場所なら `.worktrees/run/<番号>/` から）で、サブリポジトリのファイルなら `/<owner>/<name>/` から始まる */
export type FileTab = {
  readonly id: EditorPanelId;
  path: string;
  state: EditorState;
  /** 次に本文を出すときに移る行。移ったら null に戻す */
  line: number | null;
  /** 本文を最後に描いたときの、縦の位置。次に描くときに戻す */
  scroll: StateEffect<unknown> | null;
  /** 開いた作業場所か、保存に失敗したことの知らせ */
  note: MessageKey | null;
  /** 言語の色分け。読み終えるまでは空 */
  language: Extension;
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
  /** 差分を見ている間の、今のファイルの中身と、自分の方（差分の右）の今の中身 */
  diff: { readonly theirs: string; readonly sha: string; mine: Text } | null;
};

export type OpenFile = FileTab | OpeningFile;

/** 中身を読めたファイルか */
export const isRead = (file: OpenFile): file is FileTab => "state" in file;

const readOk = (reply: EditorFileReply): reply is { ok: true; content: string; sha256: string } => reply.ok && "content" in reply;
const shaOf = (reply: EditorFileReply): string | null => (reply.ok && "sha256" in reply ? reply.sha256 : null);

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

/** その要約値の中身を、このタブで読んだか書いたことがあるか */
const isKnown = (tab: FileTab, sha: string): boolean => sha === tab.base || sha === tab.conflict?.sha || tab.unconfirmed.has(sha);

/** ブラウザーのタブを閉じる・読み直すときに、ブラウザーの標準の確認を出す */
const warnUnload = (event: BeforeUnloadEvent): void => event.preventDefault();

/** 名前の変更を断った理由ごとの文。前の版のコンテナの中のプログラムは、知らない操作に invalid を返す（名前は送る前に確かめている） */
const RENAME_REFUSED: Partial<Record<EditorFileError, MessageKey>> = { exists: "local.editor.rename.exists", invalid: "local.editor.rename.oldContainer" };

// 本文の組み立て。初めてファイルを開くときに読み、FileTab があれば読み終えている
let code: typeof EditorCode | null = null;
let lastId = 0;

/** 開いているファイルの置き場。すべてのセッションの分で、プレビューのタブはこの中で 1 つだけにする */
const stores = new Set<OpenFiles>();

/** 開いているファイル 1 つの、タブに出す値。session_id はセッションのコンテナの ID、talk は開いた会話のパス。repo は、サブリポジトリのファイルならその名前。hasRepos は、リポジトリが 2 つ以上あるか */
export type OpenFileRow = Pick<SessionFiles["place"], "machine_id" | "session_id"> & {
  readonly id: EditorPanelId;
  readonly path: string;
  readonly talk: string;
  readonly preview: boolean;
  readonly dirty: boolean;
  /** そのセッションで最後に見たファイルか */
  readonly current: boolean;
  readonly repo: string | null;
  readonly hasRepos: boolean;
};
/** raised は、最後に開くか選んで前に出したファイルと、その回数。asking は、保存していない変更を捨ててよいかを聞いているファイル */
type OpenFileList = { readonly rows: readonly OpenFileRow[]; readonly raised: { readonly id: EditorPanelId; readonly count: number } | null; readonly asking: EditorPanelId | null };

let list: OpenFileList = { rows: [], raised: null, asking: null };
const listWatchers = new Set<() => void>();
const setList = (part: Partial<OpenFileList>): void => {
  list = { ...list, ...part };
  for (const one of listWatchers) one();
};

const isSameRow = (a: OpenFileRow, b: OpenFileRow | undefined): boolean => b !== undefined && (Object.keys(a) as (keyof OpenFileRow)[]).every((key) => a[key] === b[key]);

/** タブに出す値が変わったときだけ知らせる。打つたびには知らせない */
function publish(): void {
  const rows = [...stores].flatMap((store) => store.rows());
  if (rows.length !== list.rows.length || !rows.every((row, i) => isSameRow(row, list.rows[i]))) setList({ rows });
}

const raise = (id: EditorPanelId): void => setList({ raised: { id, count: (list.raised?.count ?? 0) + 1 } });

const subscribeList = (one: () => void): (() => void) => {
  listWatchers.add(one);
  return () => void listWatchers.delete(one);
};

/** すべてのセッションの、開いているファイル */
export const useOpenFiles = (): OpenFileList => useSyncExternalStore(subscribeList, () => list);

/** そのセッションで最後に見たファイル。開いているファイルが無ければ undefined */
export const lastSeenFile = (rows: readonly OpenFileRow[], containerId: string): OpenFileRow | undefined => rows.find(({ session_id, current }) => session_id === containerId && current);

/** そのタブのファイルと、置き場と、接続。閉じていれば null */
export function openFileAt(id: EditorPanelId): { readonly file: OpenFile; readonly open: OpenFiles; readonly files: SessionFiles } | null {
  for (const open of stores) {
    const file = open.list().find((one) => one.id === id);
    if (file !== undefined) return { file, open, files: open.files };
  }
  return null;
}

/** プレビューのタブを固定する */
export function pinOpenFile(id: EditorPanelId): void {
  const at = openFileAt(id);
  at?.open.pin(at.file);
}

/** ファイルのタブを閉じる。保存していない変更があれば、閉じずに聞く。閉じる操作は、どれもこれを通す */
export function closeOpenFile(id: EditorPanelId): void {
  const at = openFileAt(id);
  if (at === null) return;
  if (isRead(at.file) && at.file.dirty) setList({ asking: id });
  else at.open.close(at.file.path);
}

/** 聞くのをやめる。タブと書きかけは残る */
export const stopAsking = (): void => setList({ asking: null });

/** そのセッションで最後に見たファイルを前に出す。開いているファイルが無ければ偽 */
export function raiseLastSeen(containerId: string): boolean {
  const row = lastSeenFile(list.rows, containerId);
  if (row !== undefined) raise(row.id);
  return row !== undefined;
}

/** 次のプレビューのために、今のプレビューのタブを外し、その id を渡す。同じ id で開くと、タブは同じ場所で入れ替わる */
function takePreview(): EditorPanelId | null {
  for (const store of stores) {
    const id = store.dropPreview();
    if (id !== null) return id;
  }
  return null;
}

function createOpenFiles(files: SessionFiles) {
  const tabs = new Map<string, OpenFile>();
  /** タブの並び */
  let order: readonly string[] = [];
  let current: string | null = null;
  /** 最後にファイルを開いた会話のパス */
  let talk = "";
  /** 会話が作業中。読むだけにして、保存もしない */
  let working = false;
  /** 最後に見た順の path と、今見張らせている path */
  let seen: readonly string[] = [];
  let watched: ReadonlySet<string> = new Set();
  /** 接続が切れたままの間があり、その間の変更の知らせを受けていないか */
  let missed = !files.getState().opened;
  let wasLinked = files.getState().linked;
  /** 中身を読んでいるファイル */
  const reading = new Set<OpeningFile>();
  /** 書けたかの答えを待つ保存 */
  const writing = new Set<Promise<void>>();
  /** 答えを待つ名前の変更と、その元の path */
  let renaming: { readonly from: string; readonly done: Promise<unknown> } | null = null;
  /** 名前を変えた後に、元の path と新しい path を受ける */
  const renameListeners = new Set<(from: string, to: string) => void>();
  let version = 0;
  const watchers = new Set<() => void>();
  let release: (() => void) | null = null;

  /** 中身を読めたファイル。まだ読めていないか、閉じていれば undefined */
  const readAt = (path: string): FileTab | undefined => {
    const file = tabs.get(path);
    return file !== undefined && isRead(file) ? file : undefined;
  };

  /** 保存していない変更がある間だけ、版の切り替えを待たせ、ブラウザーの標準の確認を出す */
  const guard = (): void => {
    const unsaved = [...tabs.values()].some((file) => isRead(file) && file.dirty);
    if (unsaved === (release !== null)) return;
    release?.();
    release = null;
    if (!unsaved) return;
    const releaseSwitch = holdSwitch();
    window.addEventListener("beforeunload", warnUnload);
    release = () => {
      releaseSwitch();
      window.removeEventListener("beforeunload", warnUnload);
    };
  };
  const notify = (): void => {
    version += 1;
    guard();
    for (const one of watchers) one();
    publish();
  };
  const setNote = (file: OpenFile, next: MessageKey | null): void => {
    file.note = next;
    notify();
  };

  /** 開いているファイルを見張らせる。上限を超えたら、最後に見たものを残す */
  const watch = (): void => {
    const paths = seen.slice(-EDITOR_FILE_LIMITS.maxWatched);
    watched = new Set(paths);
    void files.request({ op: "watch", paths });
  };

  /** 本文の状態を作る。保存とカーソルの動きを、この置き場へ返す。名前が変わっても同じファイルへ返せるよう、path でなくファイルを引く */
  const stateOf = (path: string, doc: string, tabOf: () => FileTab): EditorState =>
    code!.codeState(doc, {
      readOnly: working,
      label: editorPathLabel(path),
      onSave: () => void save(tabOf().path),
      onUpdate: (update) => {
        const tab = tabOf();
        if (tabs.get(tab.path) !== tab) return;
        tab.state = update.state;
        if (!update.docChanged && !update.selectionSet) return;
        tab.dirty = !update.state.doc.eq(tab.saved);
        // 編集したファイルは、次に開くファイルと入れ替えない
        tab.preview &&= !tab.dirty;
        notify();
      },
    });

  /** 今のファイルにする。AI の変えた中身を見たことにする */
  const show = (path: string, line: number | null = null): void => {
    const tab = tabs.get(path);
    if (tab === undefined) return;
    if (line !== null) tab.line = line;
    current = path;
    if (!isRead(tab)) return notify();
    seen = [...seen.filter((one) => one !== path), path];
    files.mark(path, false);
    if (!watched.has(path)) {
      watch();
      void recheck(tab);
    }
    notify();
  };

  /** ファイルをタブから外す。今のファイルなら、隣（右、無ければ左）のファイルへ移る */
  const remove = (path: string): void => {
    const at = order.indexOf(path);
    if (at < 0) return;
    tabs.delete(path);
    order = order.filter((one) => one !== path);
    seen = seen.filter((one) => one !== path);
    files.mark(path, false);
    guard();
    if (current !== path) return;
    current = null;
    const next = order[at] ?? order[at - 1];
    if (next !== undefined) show(next);
  };

  /** 聞かずに閉じる。保存していない変更は捨てる */
  const close = (path: string): void => {
    remove(path);
    watch();
    notify();
  };

  /** プレビューのタブを、次に開くファイルのために外し、その id を返す。無ければ null */
  const dropPreview = (): EditorPanelId | null => {
    const preview = [...tabs.values()].find((file) => file.preview);
    if (preview === undefined) return null;
    const wasCurrent = current === preview.path;
    if (wasCurrent) current = null;
    remove(preview.path);
    // 残ったファイルは開き直したのではないので、AI の変えた印は消さない
    if (wasCurrent) current = seen.at(-1) ?? order.at(-1) ?? null;
    notify();
    return preview.id;
  };

  /** 読んだ中身でファイルを置き換える（AI の変更を読む）。保存していない変更は捨てる */
  const replace = (tab: FileTab, content: string, sha: string): void => {
    tab.line = tab.state.doc.lineAt(tab.state.selection.main.head).number;
    tab.state = stateOf(tab.path, content, () => tab);
    tab.base = sha;
    tab.saved = tab.state.doc;
    tab.unconfirmed.clear();
    tab.dirty = false;
    tab.conflict = null;
    tab.diff = null;
    notify();
  };

  /** 名前の変更の答えを待ってから書く。元の名前へ書くと、ファイルが 2 つになる */
  const write = async (tab: FileTab, text: Text, base: string | null): Promise<void> => {
    while (renaming !== null) await renaming.done;
    const done = writeNow(tab, text, base);
    writing.add(done);
    try {
      await done;
    } finally {
      writing.delete(done);
    }
  };

  /** 書く。読んだときの要約値が今の中身と合わなければ書かずに、AI が変えたことを出す。答えの届かなかった自分の保存だったときは、それに重ねて書き直す */
  const writeNow = async (tab: FileTab, text: Text, base: string | null): Promise<void> => {
    const content = text.toString();
    const sha = await digestOf(content);
    // 送った順に並べる。書けたと分かったら、それより前に送ったものも片付ける（後から送って答えを待つものは残す）
    tab.unconfirmed.delete(sha);
    tab.unconfirmed.set(sha, text);
    let reply = await files.request({ op: "write", path: tab.path, content, base });
    if (!reply.ok && reply.error === "conflict" && adoptOwnWrite(tab, reply.sha256 ?? null)) reply = await files.request({ op: "write", path: tab.path, content, base: tab.base });
    if (reply.ok) {
      // 差分から自分の方を保存したときは、保存した中身を本文にする。保存を待つ間に打った文字は、保存していない変更として残す
      if (tab.diff !== null) {
        tab.state = stateOf(tab.path, content, () => tab);
        tab.diff = null;
      }
      tab.base = shaOf(reply);
      tab.saved = text;
      for (const sent of [...tab.unconfirmed.keys()]) {
        tab.unconfirmed.delete(sent);
        if (sent === sha) break;
      }
      tab.dirty = !tab.state.doc.eq(tab.saved);
      tab.conflict = null;
      tab.note = null;
    } else if (reply.error === "conflict") {
      tab.conflict = { sha: reply.sha256 ?? null };
    } else tab.note = "local.editor.saveFailed";
    notify();
  };

  const save = async (path: string): Promise<void> => {
    const tab = readAt(path);
    if (tab === undefined || working || tab.conflict !== null || !tab.dirty) return;
    await write(tab, tab.state.doc, tab.base);
  };

  /** 開いているファイルが変わった。保存していない変更が無ければ読み直し、あれば黙って上書きせずに知らせる */
  const changed = async ({ path, sha256 }: Pick<EditorFileEvent, "path" | "sha256">): Promise<void> => {
    const tab = readAt(path);
    // 名前を変えている間は、元の名前が消えたことを AI の変更と取り違えない。変え終えてから照らし直す
    if (tab === undefined || sha256 === tab.base || path === renaming?.from) return;
    if (adoptOwnWrite(tab, sha256)) return notify();
    // 本文を差し替えても、人が開き直すまでは印を残す
    files.mark(path, true);
    if (tab.dirty || sha256 === null) {
      tab.conflict = { sha: sha256 };
      return notify();
    }
    const reply = await files.request({ op: "read", path });
    if (!readOk(reply)) return;
    if (!tab.dirty) return replace(tab, reply.content, reply.sha256);
    tab.conflict = { sha: reply.sha256 };
    notify();
  };

  /** 見張っていなかった間に変わっていないかを、今の中身と照らす */
  const recheck = async ({ path }: Pick<FileTab, "path">): Promise<void> => {
    const reply = await files.request({ op: "read", path });
    if (readOk(reply)) await changed({ path, sha256: reply.sha256 });
    else if (!reply.ok && reply.error === "not_found") await changed({ path, sha256: null });
  };

  /** 接続がつながるまで待つ */
  const untilLinked = (): Promise<void> =>
    new Promise((resolve) => {
      if (files.getState().linked) return resolve();
      const stop = files.subscribe(() => {
        if (!files.getState().linked) return;
        stop();
        resolve();
      });
    });

  /** 名前の変更の答えが届かなかったときに、変わっていたかを、つながった後の実際のファイルで確かめる。確かめる間にまた切れたら、やり直す */
  const wasRenamed = async (from: string, to: string, tab: FileTab | undefined): Promise<boolean> => {
    for (;;) {
      await untilLinked();
      const now = await files.request({ op: "read", path: to });
      const old = await files.request({ op: "read", path: from });
      if (!files.getState().linked) continue;
      if (old.ok || old.error !== "not_found") return false;
      if (tab !== undefined) return readOk(now) && isKnown(tab, now.sha256);
      // 開いていないファイルは比べる中身が無い。大きすぎるか文字でなくても、新しい名前のファイルがある
      return now.ok || now.error === "too_large" || now.error === "binary";
    }
  };

  /** 言語の色分けを、ファイルの名前から読む。読む間にまた名前が変わったら、何もしない */
  const colour = async (tab: FileTab): Promise<void> => {
    const { path } = tab;
    const language = await code!.languageOf(path);
    if (tab.path !== path) return;
    tab.language = language ?? [];
    notify();
  };

  /** 開いているファイルを新しい名前に替える。本文・書きかけ・元に戻す履歴・カーソルは残す。まだ読めていないファイルは、新しい名前で読む */
  const move = (from: string, to: string): void => {
    const file = tabs.get(from);
    if (file === undefined) return;
    const isMarked = files.getState().changed.has(from);
    const moved: OpenFile = isRead(file) ? file : { ...file, path: to, plan: { issue: null, candidates: [{ path: to, place: "main" }] }, note: null };
    if (isRead(moved)) moved.path = to;
    moved.preview = false;
    const renamed = (path: string): string => (path === from ? to : path);
    tabs.delete(from);
    tabs.set(to, moved);
    order = order.map(renamed);
    seen = seen.map(renamed);
    if (current === from) current = to;
    files.mark(from, false);
    files.mark(to, isMarked);
    watch();
    notify();
    void (isRead(moved) ? colour(moved) : read(moved));
  };

  /** 名前を変える要求を送り、変わっていれば true、断られたら理由を返す */
  const sendRename = async (path: string, to: string, tab: FileTab | undefined): Promise<true | MessageKey> => {
    const reply = await files.request({ op: "rename", path, name: fileNameOf(to) });
    if (reply.ok || (reply.error === "failed" && (await wasRenamed(path, to, tab)))) return true;
    return RENAME_REFUSED[reply.error] ?? "local.editor.rename.failed";
  };

  /** ファイルの名前を変える。開いていないファイルも変えられる。変えられなければ、その理由を返す。保存の答えを待ってから送る */
  const rename = async (path: string, name: string): Promise<MessageKey | null> => {
    const to = renamedEditorPath(path, name);
    if (to === null) return "local.editor.rename.invalid";
    if (tabs.has(to)) return "local.editor.rename.opened";
    while (renaming !== null || writing.size > 0) await Promise.all([renaming?.done, ...writing]);
    const tab = readAt(path);
    const done = sendRename(path, to, tab);
    renaming = { from: path, done };
    let result: true | MessageKey;
    try {
      result = await done;
      if (result === true) move(path, to);
    } finally {
      renaming = null;
    }
    // 名前を変えている間の、変わった知らせの分
    if (tab !== undefined) void recheck(tab);
    if (result !== true) return result;
    for (const one of renameListeners) one(path, to);
    return null;
  };

  /** 開いているファイル（opening が探していたもの）へ移り、opening のタブを外す */
  const joinOpen = (opening: OpeningFile, file: OpenFile, line: number | null, note: MessageKey | null): void => {
    const isCurrent = current === opening.path;
    if (isCurrent) current = null;
    remove(opening.path);
    file.preview &&= opening.preview;
    file.note = note;
    if (!isCurrent) return notify();
    show(file.path, line);
    raise(file.id);
  };

  /** 中身を読み、同じ id のまま、書けるファイルに替える。つながっていなければ何もせず、つながったときに読む */
  const read = async (opening: OpeningFile): Promise<void> => {
    if (!files.getState().linked || reading.has(opening)) return;
    const { issue, candidates } = opening.plan;
    // 読む間に、閉じたか、次のプレビューと入れ替わったか
    const isGone = (): boolean => tabs.get(opening.path) !== opening;
    reading.add(opening);
    try {
      for (const { path, place } of candidates) {
        const found = tabs.get(path);
        if (found !== undefined && found !== opening) return joinOpen(opening, found, opening.line, placeNoteOf(issue, place));
        const reply = await files.request({ op: "read", path });
        if (isGone()) return;
        if (!readOk(reply)) {
          if (!files.getState().linked) return;
          continue;
        }
        code ??= await import("./editor-code.ts");
        if (isGone()) return;
        const { id, preview, line } = opening;
        const state = stateOf(path, reply.content, () => opened);
        const opened: FileTab = { id, path, state, line, scroll: null, note: placeNoteOf(issue, place), language: [], base: reply.sha256, saved: state.doc, unconfirmed: new Map(), dirty: false, preview, conflict: null, diff: null };
        tabs.delete(opening.path);
        tabs.set(path, opened);
        order = order.map((one) => (one === opening.path ? path : one));
        if (current === opening.path) current = path;
        // 今読んだばかりなので、見張りの前の中身は照らさない
        seen = [...seen, path];
        files.mark(path, false);
        watch();
        notify();
        void colour(opened);
        return;
      }
      setNote(opening, placeNoteOf(issue, null));
    } catch {
      // 本文の組み立てを読み込めなかった
      if (!isGone()) setNote(opening, "local.editor.openFailed");
    } finally {
      reading.delete(opening);
    }
  };

  files.listen((event) => void changed(event));
  // つなぎ直したら、開いているファイルをまとめて見張らせる。パネルを閉じていたか、セッションが止まっていたなら、その間の変更も確かめる
  files.subscribe(() => {
    const { opened, linked } = files.getState();
    missed ||= !opened;
    const isRelinked = linked && !wasLinked;
    const wasMissed = missed;
    if (linked) missed = false;
    wasLinked = linked;
    // リポジトリの数が分かると、タブに出す値が変わる
    publish();
    if (!isRelinked) return;
    if (seen.length > 0) {
      watch();
      if (wasMissed) for (const path of watched) void recheck({ path });
    }
    // つながる前に受けた開く求めと、読む間に切れたファイルを読む
    for (const file of tabs.values()) if (!isRead(file) && file.note === null) void read(file);
  });
  files.onForget = () => {
    tabs.clear();
    order = [];
    seen = [];
    current = null;
    stores.delete(store);
    notify();
  };

  const store = {
    files,
    getVersion: () => version,
    subscribe(one: () => void) {
      watchers.add(one);
      return () => void watchers.delete(one);
    },
    /** 開いているファイル。タブの並び */
    list: (): readonly OpenFile[] => order.map((path) => tabs.get(path)!),
    current: (): OpenFile | null => (current === null ? null : (tabs.get(current) ?? null)),
    /** タブに出す値 */
    rows: (): readonly OpenFileRow[] => {
      const { machine_id, session_id } = files.place;
      const hasRepos = files.getState().others.length > 0;
      return store.list().map((file) => ({ machine_id, session_id, id: file.id, path: file.path, talk, preview: file.preview, dirty: isRead(file) && file.dirty, current: file.path === current, repo: splitEditorPath(file.path).repo, hasRepos }));
    },
    setWorking(next: boolean) {
      working = next;
    },
    show,
    /** プレビューのタブを固定する */
    pin(tab: OpenFile) {
      if (!tab.preview) return;
      tab.preview = false;
      notify();
    },
    dropPreview,
    /** ファイルのその行を開き、前に出す。開いていれば、読み直さずにそのタブへ移る。プレビューで開くと、どのセッションのものでも、前のプレビューのタブと入れ替える */
    async open({ target, preview, talk: from }: FileOpen, plan: OpenPlan): Promise<void> {
      talk = from;
      const [{ path, place }] = plan.candidates;
      const found = tabs.get(path);
      if (found !== undefined) {
        found.preview &&= preview;
        found.note = isRead(found) ? placeNoteOf(plan.issue, place) : null;
        show(path, target.line);
        raise(found.id);
        return isRead(found) ? undefined : await read(found);
      }
      const id = (preview ? takePreview() : null) ?? (`editor:${++lastId}` as const);
      const opening: OpeningFile = { id, path, plan, line: target.line, preview, note: null };
      tabs.set(path, opening);
      order = [...order, path];
      show(path);
      raise(id);
      await read(opening);
    },
    save,
    rename,
    /** 名前を変えた後に、元の path と新しい path を受ける */
    onRenamed(one: (from: string, to: string) => void) {
      renameListeners.add(one);
      return () => void renameListeners.delete(one);
    },
    close,
    /** 保存し、書けたと分かったら閉じる。保存できないか、待つ間に変わったら、閉じずに残す */
    async saveAndClose(path: string) {
      const tab = readAt(path);
      await save(path);
      // 保存を待つ間に、名前が変わったか閉じたことがある
      if (tab !== undefined && tabs.get(tab.path) === tab && !tab.dirty && tab.conflict === null) close(tab.path);
    },
    async showDiff(tab: FileTab) {
      const reply = await files.request({ op: "read", path: tab.path });
      if (!readOk(reply)) return setNote(tab, "local.editor.saveFailed");
      tab.diff = { theirs: reply.content, sha: reply.sha256, mine: tab.state.doc };
      notify();
    },
    async takeTheirs(tab: FileTab) {
      const reply = await files.request({ op: "read", path: tab.path });
      if (readOk(reply)) replace(tab, reply.content, reply.sha256);
      else setNote(tab, "local.editor.saveFailed");
    },
    overwrite: (tab: FileTab) => write(tab, tab.state.doc, tab.conflict?.sha ?? null),
    /** 差分の右（自分の方）を、差分を見たときの AI の版に重ねて書く */
    saveMine: (tab: FileTab, { mine, sha }: NonNullable<FileTab["diff"]>) => write(tab, mine, sha),
  };
  return store;
}
export type OpenFiles = ReturnType<typeof createOpenFiles>;

const kept = new WeakMap<SessionFiles, OpenFiles>();

/** その接続のセッションの、開いているファイルの置き場 */
export function openFilesOf(files: SessionFiles): OpenFiles {
  const open = kept.get(files) ?? createOpenFiles(files);
  kept.set(files, open);
  stores.add(open);
  return open;
}
