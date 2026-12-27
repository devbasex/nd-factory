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

/** セッション 1 つの、開いているファイルの置き場の中身。下の関数はどれも、これを受けて読み書きする */
type Shelf = {
  readonly files: SessionFiles;
  readonly tabs: Map<string, OpenFile>;
  /** タブの並び */
  order: readonly string[];
  current: string | null;
  /** 最後にファイルを開いた会話のパス */
  talk: string;
  /** 会話が作業中。読むだけにして、保存もしない */
  working: boolean;
  /** 最後に見た順の path と、今見張らせている path */
  seen: readonly string[];
  watched: ReadonlySet<string>;
  /** 中身を読んでいるファイル */
  readonly reading: Set<OpeningFile>;
  /** 書けたかの答えを待つ保存 */
  readonly writing: Set<Promise<void>>;
  /** 答えを待つ名前の変更と、その元の path */
  renaming: { readonly from: string; readonly done: Promise<unknown> } | null;
  /** 名前を変えた後に、元の path と新しい path を受ける */
  readonly renameListeners: Set<(from: string, to: string) => void>;
  version: number;
  readonly watchers: Set<() => void>;
  /** 保存していない変更がある間の、版の切り替えの待ちと標準の確認を外す。無ければ null */
  release: (() => void) | null;
};

/** 中身を読めたファイル。まだ読めていないか、閉じていれば undefined */
function readAt(shelf: Shelf, path: string): FileTab | undefined {
  const file = shelf.tabs.get(path);
  return file !== undefined && isRead(file) ? file : undefined;
}

/** 保存していない変更がある間だけ、版の切り替えを待たせ、ブラウザーの標準の確認を出す */
function guard(shelf: Shelf): void {
  const unsaved = [...shelf.tabs.values()].some((file) => isRead(file) && file.dirty);
  if (unsaved === (shelf.release !== null)) return;
  shelf.release?.();
  shelf.release = null;
  if (!unsaved) return;
  const releaseSwitch = holdSwitch();
  window.addEventListener("beforeunload", warnUnload);
  shelf.release = () => {
    releaseSwitch();
    window.removeEventListener("beforeunload", warnUnload);
  };
}

function notify(shelf: Shelf): void {
  shelf.version += 1;
  guard(shelf);
  for (const one of shelf.watchers) one();
  publish();
}

function setNote(shelf: Shelf, file: OpenFile, next: MessageKey | null): void {
  file.note = next;
  notify(shelf);
}

/** 開いているファイルを見張らせる。上限を超えたら、最後に見たものを残す */
function watch(shelf: Shelf): void {
  const paths = shelf.seen.slice(-EDITOR_FILE_LIMITS.maxWatched);
  shelf.watched = new Set(paths);
  void shelf.files.request({ op: "watch", paths });
}

/** 本文の状態を作る。保存とカーソルの動きを、この置き場へ返す。名前が変わっても同じファイルへ返せるよう、path でなくファイルを引く */
function stateOf(shelf: Shelf, path: string, doc: string, tabOf: () => FileTab): EditorState {
  return code!.codeState(doc, {
    readOnly: shelf.working,
    label: editorPathLabel(path),
    onSave: () => void save(shelf, tabOf().path),
    onUpdate: (update) => {
      const tab = tabOf();
      if (shelf.tabs.get(tab.path) !== tab) return;
      tab.state = update.state;
      if (!update.docChanged && !update.selectionSet) return;
      tab.dirty = !update.state.doc.eq(tab.saved);
      // 編集したファイルは、次に開くファイルと入れ替えない
      tab.preview &&= !tab.dirty;
      notify(shelf);
    },
  });
}

/** 今のファイルにする。AI の変えた中身を見たことにする */
function show(shelf: Shelf, path: string, line: number | null = null): void {
  const tab = shelf.tabs.get(path);
  if (tab === undefined) return;
  if (line !== null) tab.line = line;
  shelf.current = path;
  if (!isRead(tab)) return notify(shelf);
  shelf.seen = [...shelf.seen.filter((one) => one !== path), path];
  shelf.files.mark(path, false);
  if (!shelf.watched.has(path)) {
    watch(shelf);
    void recheck(shelf, tab);
  }
  notify(shelf);
}

/** ファイルをタブから外す。今のファイルなら、隣（右、無ければ左）のファイルへ移る */
function remove(shelf: Shelf, path: string): void {
  const at = shelf.order.indexOf(path);
  if (at < 0) return;
  shelf.tabs.delete(path);
  shelf.order = shelf.order.filter((one) => one !== path);
  shelf.seen = shelf.seen.filter((one) => one !== path);
  shelf.files.mark(path, false);
  guard(shelf);
  if (shelf.current !== path) return;
  shelf.current = null;
  const next = shelf.order[at] ?? shelf.order[at - 1];
  if (next !== undefined) show(shelf, next);
}

/** 聞かずに閉じる。保存していない変更は捨てる */
function close(shelf: Shelf, path: string): void {
  remove(shelf, path);
  watch(shelf);
  notify(shelf);
}

/** プレビューのタブを、次に開くファイルのために外し、その id を返す。無ければ null */
function dropPreview(shelf: Shelf): EditorPanelId | null {
  const preview = [...shelf.tabs.values()].find((file) => file.preview);
  if (preview === undefined) return null;
  const wasCurrent = shelf.current === preview.path;
  if (wasCurrent) shelf.current = null;
  remove(shelf, preview.path);
  // 残ったファイルは開き直したのではないので、AI の変えた印は消さない
  if (wasCurrent) shelf.current = shelf.seen.at(-1) ?? shelf.order.at(-1) ?? null;
  notify(shelf);
  return preview.id;
}

/** 読んだ中身でファイルを置き換える（AI の変更を読む）。保存していない変更は捨てる */
function replace(shelf: Shelf, tab: FileTab, content: string, sha: string): void {
  tab.line = tab.state.doc.lineAt(tab.state.selection.main.head).number;
  tab.state = stateOf(shelf, tab.path, content, () => tab);
  tab.base = sha;
  tab.saved = tab.state.doc;
  tab.unconfirmed.clear();
  tab.dirty = false;
  tab.conflict = null;
  tab.diff = null;
  notify(shelf);
}

/** 名前の変更の答えを待ってから書く。元の名前へ書くと、ファイルが 2 つになる */
async function write(shelf: Shelf, tab: FileTab, text: Text, base: string | null): Promise<void> {
  while (shelf.renaming !== null) await shelf.renaming.done;
  const done = writeNow(shelf, tab, text, base);
  shelf.writing.add(done);
  try {
    await done;
  } finally {
    shelf.writing.delete(done);
  }
}

/** 書く。読んだときの要約値が今の中身と合わなければ書かずに、AI が変えたことを出す。答えの届かなかった自分の保存だったときは、それに重ねて書き直す */
async function writeNow(shelf: Shelf, tab: FileTab, text: Text, base: string | null): Promise<void> {
  const content = text.toString();
  const sha = await digestOf(content);
  // 送った順に並べる。書けたと分かったら、それより前に送ったものも片付ける（後から送って答えを待つものは残す）
  tab.unconfirmed.delete(sha);
  tab.unconfirmed.set(sha, text);
  let reply = await shelf.files.request({ op: "write", path: tab.path, content, base });
  if (!reply.ok && reply.error === "conflict" && adoptOwnWrite(tab, reply.sha256 ?? null)) reply = await shelf.files.request({ op: "write", path: tab.path, content, base: tab.base });
  if (reply.ok) {
    // 差分から自分の方を保存したときは、保存した中身を本文にする。保存を待つ間に打った文字は、保存していない変更として残す
    if (tab.diff !== null) {
      tab.state = stateOf(shelf, tab.path, content, () => tab);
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
  notify(shelf);
}

async function save(shelf: Shelf, path: string): Promise<void> {
  const tab = readAt(shelf, path);
  if (tab === undefined || shelf.working || tab.conflict !== null || !tab.dirty) return;
  await write(shelf, tab, tab.state.doc, tab.base);
}

/** 開いているファイルが変わった。保存していない変更が無ければ読み直し、あれば黙って上書きせずに知らせる */
async function changed(shelf: Shelf, { path, sha256 }: Pick<EditorFileEvent, "path" | "sha256">): Promise<void> {
  const tab = readAt(shelf, path);
  // 名前を変えている間は、元の名前が消えたことを AI の変更と取り違えない。変え終えてから照らし直す
  if (tab === undefined || sha256 === tab.base || path === shelf.renaming?.from) return;
  if (adoptOwnWrite(tab, sha256)) return notify(shelf);
  // 本文を差し替えても、人が開き直すまでは印を残す
  shelf.files.mark(path, true);
  if (tab.dirty || sha256 === null) {
    tab.conflict = { sha: sha256 };
    return notify(shelf);
  }
  const reply = await shelf.files.request({ op: "read", path });
  if (!readOk(reply)) return;
  if (!tab.dirty) return replace(shelf, tab, reply.content, reply.sha256);
  tab.conflict = { sha: reply.sha256 };
  notify(shelf);
}

/** 見張っていなかった間に変わっていないかを、今の中身と照らす */
async function recheck(shelf: Shelf, { path }: Pick<FileTab, "path">): Promise<void> {
  const reply = await shelf.files.request({ op: "read", path });
  if (readOk(reply)) await changed(shelf, { path, sha256: reply.sha256 });
  else if (!reply.ok && reply.error === "not_found") await changed(shelf, { path, sha256: null });
}

/** 接続がつながるまで待つ */
function untilLinked(shelf: Shelf): Promise<void> {
  return new Promise((resolve) => {
    if (shelf.files.getState().linked) return resolve();
    const stop = shelf.files.subscribe(() => {
      if (!shelf.files.getState().linked) return;
      stop();
      resolve();
    });
  });
}

/** 名前の変更の答えが届かなかったときに、変わっていたかを、つながった後の実際のファイルで確かめる。確かめる間にまた切れたら、やり直す */
async function wasRenamed(shelf: Shelf, from: string, to: string, tab: FileTab | undefined): Promise<boolean> {
  for (;;) {
    await untilLinked(shelf);
    const now = await shelf.files.request({ op: "read", path: to });
    const old = await shelf.files.request({ op: "read", path: from });
    if (!shelf.files.getState().linked) continue;
    if (old.ok || old.error !== "not_found") return false;
    if (tab !== undefined) return readOk(now) && isKnown(tab, now.sha256);
    // 開いていないファイルは比べる中身が無い。大きすぎるか文字でなくても、新しい名前のファイルがある
    return now.ok || now.error === "too_large" || now.error === "binary";
  }
}

/** 言語の色分けを、ファイルの名前から読む。読む間にまた名前が変わったら、何もしない */
async function colour(shelf: Shelf, tab: FileTab): Promise<void> {
  const { path } = tab;
  const language = await code!.languageOf(path);
  if (tab.path !== path) return;
  tab.language = language ?? [];
  notify(shelf);
}

/** 開いているファイルを新しい名前に替える。本文・書きかけ・元に戻す履歴・カーソルは残す。まだ読めていないファイルは、新しい名前で読む */
function move(shelf: Shelf, from: string, to: string): void {
  const file = shelf.tabs.get(from);
  if (file === undefined) return;
  const isMarked = shelf.files.getState().changed.has(from);
  const moved: OpenFile = isRead(file) ? file : { ...file, path: to, plan: { issue: null, candidates: [{ path: to, place: "main" }] }, note: null };
  if (isRead(moved)) moved.path = to;
  moved.preview = false;
  const renamed = (path: string): string => (path === from ? to : path);
  shelf.tabs.delete(from);
  shelf.tabs.set(to, moved);
  shelf.order = shelf.order.map(renamed);
  shelf.seen = shelf.seen.map(renamed);
  if (shelf.current === from) shelf.current = to;
  shelf.files.mark(from, false);
  shelf.files.mark(to, isMarked);
  watch(shelf);
  notify(shelf);
  void (isRead(moved) ? colour(shelf, moved) : read(shelf, moved));
}

/** 名前を変える要求を送り、変わっていれば true、断られたら理由を返す */
async function sendRename(shelf: Shelf, path: string, to: string, tab: FileTab | undefined): Promise<true | MessageKey> {
  const reply = await shelf.files.request({ op: "rename", path, name: fileNameOf(to) });
  if (reply.ok || (reply.error === "failed" && (await wasRenamed(shelf, path, to, tab)))) return true;
  return RENAME_REFUSED[reply.error] ?? "local.editor.rename.failed";
}

/** ファイルの名前を変える。開いていないファイルも変えられる。変えられなければ、その理由を返す。保存の答えを待ってから送る */
async function rename(shelf: Shelf, path: string, name: string): Promise<MessageKey | null> {
  const to = renamedEditorPath(path, name);
  if (to === null) return "local.editor.rename.invalid";
  if (shelf.tabs.has(to)) return "local.editor.rename.opened";
  while (shelf.renaming !== null || shelf.writing.size > 0) await Promise.all([shelf.renaming?.done, ...shelf.writing]);
  const tab = readAt(shelf, path);
  const done = sendRename(shelf, path, to, tab);
  shelf.renaming = { from: path, done };
  let result: true | MessageKey;
  try {
    result = await done;
    if (result === true) move(shelf, path, to);
  } finally {
    shelf.renaming = null;
  }
  // 名前を変えている間の、変わった知らせの分
  if (tab !== undefined) void recheck(shelf, tab);
  if (result !== true) return result;
  for (const one of shelf.renameListeners) one(path, to);
  return null;
}

/** 開いているファイル（opening が探していたもの）へ移り、opening のタブを外す */
function joinOpen(shelf: Shelf, opening: OpeningFile, file: OpenFile, note: MessageKey | null): void {
  const isCurrent = shelf.current === opening.path;
  if (isCurrent) shelf.current = null;
  remove(shelf, opening.path);
  file.preview &&= opening.preview;
  file.note = note;
  if (!isCurrent) return notify(shelf);
  show(shelf, file.path, opening.line);
  raise(file.id);
}

/** 中身を読み、同じ id のまま、書けるファイルに替える。つながっていなければ何もせず、つながったときに読む */
async function read(shelf: Shelf, opening: OpeningFile): Promise<void> {
  if (!shelf.files.getState().linked || shelf.reading.has(opening)) return;
  const { issue, candidates } = opening.plan;
  // 読む間に、閉じたか、次のプレビューと入れ替わったか
  const isGone = (): boolean => shelf.tabs.get(opening.path) !== opening;
  shelf.reading.add(opening);
  try {
    for (const { path, place } of candidates) {
      const found = shelf.tabs.get(path);
      if (found !== undefined && found !== opening) return joinOpen(shelf, opening, found, placeNoteOf(issue, place));
      const reply = await shelf.files.request({ op: "read", path });
      if (isGone()) return;
      if (!readOk(reply)) {
        if (!shelf.files.getState().linked) return;
        continue;
      }
      code ??= await import("./editor-code.ts");
      if (isGone()) return;
      const { id, preview, line } = opening;
      const state = stateOf(shelf, path, reply.content, () => opened);
      const opened: FileTab = { id, path, state, line, scroll: null, note: placeNoteOf(issue, place), language: [], base: reply.sha256, saved: state.doc, unconfirmed: new Map(), dirty: false, preview, conflict: null, diff: null };
      shelf.tabs.delete(opening.path);
      shelf.tabs.set(path, opened);
      shelf.order = shelf.order.map((one) => (one === opening.path ? path : one));
      if (shelf.current === opening.path) shelf.current = path;
      // 今読んだばかりなので、見張りの前の中身は照らさない
      shelf.seen = [...shelf.seen, path];
      shelf.files.mark(path, false);
      watch(shelf);
      notify(shelf);
      void colour(shelf, opened);
      return;
    }
    setNote(shelf, opening, placeNoteOf(issue, null));
  } catch {
    // 本文の組み立てを読み込めなかった
    if (!isGone()) setNote(shelf, opening, "local.editor.openFailed");
  } finally {
    shelf.reading.delete(opening);
  }
}

/** 開いているファイル。タブの並び */
const listOf = (shelf: Shelf): readonly OpenFile[] => shelf.order.map((path) => shelf.tabs.get(path)!);

/** タブに出す値 */
function rowsOf(shelf: Shelf): readonly OpenFileRow[] {
  const { files, talk, current } = shelf;
  const { machine_id, session_id } = files.place;
  const hasRepos = files.getState().others.length > 0;
  return listOf(shelf).map((file) => ({ machine_id, session_id, id: file.id, path: file.path, talk, preview: file.preview, dirty: isRead(file) && file.dirty, current: file.path === current, repo: splitEditorPath(file.path).repo, hasRepos }));
}

/** ファイルのその行を開き、前に出す。開いていれば、読み直さずにそのタブへ移る。プレビューで開くと、どのセッションのものでも、前のプレビューのタブと入れ替える */
async function openIn(shelf: Shelf, { target, preview, talk }: FileOpen, plan: OpenPlan): Promise<void> {
  shelf.talk = talk;
  const [{ path, place }] = plan.candidates;
  const found = shelf.tabs.get(path);
  if (found !== undefined) {
    found.preview &&= preview;
    found.note = isRead(found) ? placeNoteOf(plan.issue, place) : null;
    show(shelf, path, target.line);
    raise(found.id);
    return isRead(found) ? undefined : await read(shelf, found);
  }
  const id = (preview ? takePreview() : null) ?? (`editor:${++lastId}` as const);
  const opening: OpeningFile = { id, path, plan, line: target.line, preview, note: null };
  shelf.tabs.set(path, opening);
  shelf.order = [...shelf.order, path];
  show(shelf, path);
  raise(id);
  await read(shelf, opening);
}

/** 保存し、書けたと分かったら閉じる。保存できないか、待つ間に変わったら、閉じずに残す */
async function saveAndClose(shelf: Shelf, path: string): Promise<void> {
  const tab = readAt(shelf, path);
  await save(shelf, path);
  // 保存を待つ間に、名前が変わったか閉じたことがある
  if (tab !== undefined && shelf.tabs.get(tab.path) === tab && !tab.dirty && tab.conflict === null) close(shelf, tab.path);
}

/** 今のファイルの中身を読み、本文との差分を出す */
async function showDiff(shelf: Shelf, tab: FileTab): Promise<void> {
  const reply = await shelf.files.request({ op: "read", path: tab.path });
  if (!readOk(reply)) return setNote(shelf, tab, "local.editor.saveFailed");
  tab.diff = { theirs: reply.content, sha: reply.sha256, mine: tab.state.doc };
  notify(shelf);
}

/** 今のファイルの中身を読み、本文を置き換える */
async function takeTheirs(shelf: Shelf, tab: FileTab): Promise<void> {
  const reply = await shelf.files.request({ op: "read", path: tab.path });
  if (readOk(reply)) replace(shelf, tab, reply.content, reply.sha256);
  else setNote(shelf, tab, "local.editor.saveFailed");
}

/** つなぎ直したら、開いているファイルをまとめて見張らせる。パネルを閉じていたか、セッションが止まっていたなら、その間の変更も確かめる */
function followLink(shelf: Shelf): void {
  const { files } = shelf;
  /** 接続が切れたままの間があり、その間の変更の知らせを受けていないか */
  let missed = !files.getState().opened;
  let wasLinked = files.getState().linked;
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
    if (shelf.seen.length > 0) {
      watch(shelf);
      if (wasMissed) for (const path of shelf.watched) void recheck(shelf, { path });
    }
    // つながる前に受けた開く求めと、読む間に切れたファイルを読む
    for (const file of shelf.tabs.values()) if (!isRead(file) && file.note === null) void read(shelf, file);
  });
}

function createOpenFiles(files: SessionFiles) {
  const shelf: Shelf = {
    files,
    tabs: new Map(),
    order: [],
    current: null,
    talk: "",
    working: false,
    seen: [],
    watched: new Set(),
    reading: new Set(),
    writing: new Set(),
    renaming: null,
    renameListeners: new Set(),
    version: 0,
    watchers: new Set(),
    release: null,
  };
  files.listen((event) => void changed(shelf, event));
  followLink(shelf);
  files.onForget = () => {
    shelf.tabs.clear();
    shelf.order = [];
    shelf.seen = [];
    shelf.current = null;
    stores.delete(store);
    notify(shelf);
  };

  const store = {
    files,
    getVersion: () => shelf.version,
    subscribe(one: () => void) {
      shelf.watchers.add(one);
      return () => void shelf.watchers.delete(one);
    },
    list: () => listOf(shelf),
    current: (): OpenFile | null => (shelf.current === null ? null : (shelf.tabs.get(shelf.current) ?? null)),
    rows: () => rowsOf(shelf),
    setWorking(next: boolean) {
      shelf.working = next;
    },
    show: (path: string) => show(shelf, path),
    /** プレビューのタブを固定する */
    pin(tab: OpenFile) {
      if (!tab.preview) return;
      tab.preview = false;
      notify(shelf);
    },
    dropPreview: () => dropPreview(shelf),
    open: (want: FileOpen, plan: OpenPlan) => openIn(shelf, want, plan),
    save: (path: string) => save(shelf, path),
    rename: (path: string, name: string) => rename(shelf, path, name),
    /** 名前を変えた後に、元の path と新しい path を受ける */
    onRenamed(one: (from: string, to: string) => void) {
      shelf.renameListeners.add(one);
      return () => void shelf.renameListeners.delete(one);
    },
    close: (path: string) => close(shelf, path),
    saveAndClose: (path: string) => saveAndClose(shelf, path),
    showDiff: (tab: FileTab) => showDiff(shelf, tab),
    takeTheirs: (tab: FileTab) => takeTheirs(shelf, tab),
    overwrite: (tab: FileTab) => write(shelf, tab, tab.state.doc, tab.conflict?.sha ?? null),
    /** 差分の右（自分の方）を、差分を見たときの AI の版に重ねて書く */
    saveMine: (tab: FileTab, { mine, sha }: NonNullable<FileTab["diff"]>) => write(shelf, tab, mine, sha),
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
