import type { EditorState, Extension, Text } from "@codemirror/state";
import { EDITOR_FILE_LIMITS, type EditorFileEvent, type EditorFileReply } from "@nd-factory/core/editor-files";
import type { MessageKey } from "../../i18n/translate.ts";
import { holdSwitch } from "../../ui/draft.ts";
import { digestOf } from "../shared/digest.ts";
import { codeState, languageOf } from "./editor-code.ts";
import type { FileOpen, SessionFiles } from "./editor-connection.ts";
import { editorPathLabel, type OpenPlan, placeNoteOf } from "./editor-state.ts";

// 開いているファイルの置き場（docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」）。セッションごとに 1 つで、本文の状態・要約値・書きかけ・AI の変更とのぶつかりを持つ。
// 描く部品の外に置くので、パネルを隠しても、動かしても、閉じても、幅を跨いで作り直しても残る。このページのメモリの外へは残さない

/** 開いているファイル 1 つ。path は作業場所からの相対の path（実行の作業場所なら `.worktrees/run/<番号>/` から）で、サブリポジトリのファイルなら `/<owner>/<name>/` から始まる */
export type FileTab = {
  readonly path: string;
  state: EditorState;
  /** 次に本文を出すときに移る行。移ったら null に戻す */
  line: number | null;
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

/** ブラウザーのタブを閉じる・読み直すときに、ブラウザーの標準の確認を出す */
const warnUnload = (event: BeforeUnloadEvent): void => event.preventDefault();

function createOpenFiles(files: SessionFiles) {
  const tabs = new Map<string, FileTab>();
  /** タブの並び */
  let order: readonly string[] = [];
  let current: string | null = null;
  let note: MessageKey | null = null;
  /** 会話が作業中。読むだけにして、保存もしない */
  let working = false;
  /** 最後に見た順の path と、今見張らせている path */
  let seen: readonly string[] = [];
  let watched: ReadonlySet<string> = new Set();
  /** 接続が切れたままの間があり、その間の変更の知らせを受けていないか */
  let missed = !files.getState().opened;
  let wasLinked = files.getState().linked;
  // 最後に受けた、開く求め。読むのを待つ間に次の求めが来たプレビューは出さない
  let asked: FileOpen | null = null;
  let version = 0;
  const watchers = new Set<() => void>();
  let release: (() => void) | null = null;

  /** 保存していない変更がある間だけ、版の切り替えを待たせ、ブラウザーの標準の確認を出す */
  const guard = (): void => {
    const unsaved = [...tabs.values()].some(({ dirty }) => dirty);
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
  };
  const setNote = (next: MessageKey | null): void => {
    note = next;
    notify();
  };

  /** 開いているファイルを見張らせる。上限を超えたら、最後に見たものを残す */
  const watch = (): void => {
    const paths = seen.slice(-EDITOR_FILE_LIMITS.maxWatched);
    watched = new Set(paths);
    void files.request({ op: "watch", paths });
  };

  /** 本文の状態を作る。保存とカーソルの動きを、この置き場へ返す */
  const stateOf = (path: string, doc: string): EditorState =>
    codeState(doc, {
      readOnly: working,
      label: editorPathLabel(path),
      onSave: () => void save(path),
      onUpdate: (update) => {
        const tab = tabs.get(path);
        if (tab === undefined) return;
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

  /** プレビューのタブを、次に開くファイルのために外す。隣のファイルへは移らない */
  const dropPreviews = (): void => {
    for (const { path, preview } of [...tabs.values()]) {
      if (!preview) continue;
      if (current === path) current = null;
      remove(path);
    }
  };

  /** 読んだ中身でファイルを置き換える（AI の変更を読む）。保存していない変更は捨てる */
  const replace = (tab: FileTab, content: string, sha: string): void => {
    tab.line = tab.state.doc.lineAt(tab.state.selection.main.head).number;
    tab.state = stateOf(tab.path, content);
    tab.base = sha;
    tab.saved = tab.state.doc;
    tab.unconfirmed.clear();
    tab.dirty = false;
    tab.conflict = null;
    tab.diff = null;
    notify();
  };

  /** 書く。読んだときの要約値が今の中身と合わなければ書かずに、AI が変えたことを出す。答えの届かなかった自分の保存だったときは、それに重ねて書き直す */
  const write = async (tab: FileTab, text: Text, base: string | null): Promise<void> => {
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
        tab.state = stateOf(tab.path, content);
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
      note = null;
    } else if (reply.error === "conflict") {
      tab.conflict = { sha: reply.sha256 ?? null };
    } else note = "local.editor.saveFailed";
    notify();
  };

  const save = async (path: string): Promise<void> => {
    const tab = tabs.get(path);
    if (tab === undefined || working || tab.conflict !== null || !tab.dirty) return;
    await write(tab, tab.state.doc, tab.base);
  };

  /** 開いているファイルが変わった。保存していない変更が無ければ読み直し、あれば黙って上書きせずに知らせる */
  const changed = async ({ path, sha256 }: Pick<EditorFileEvent, "path" | "sha256">): Promise<void> => {
    const tab = tabs.get(path);
    if (tab === undefined || sha256 === tab.base) return;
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
  const recheck = async ({ path }: FileTab): Promise<void> => {
    const reply = await files.request({ op: "read", path });
    if (readOk(reply)) await changed({ path, sha256: reply.sha256 });
    else if (!reply.ok && reply.error === "not_found") await changed({ path, sha256: null });
  };

  files.listen((event) => void changed(event));
  // つなぎ直したら、開いているファイルをまとめて見張らせる。パネルを閉じていたか、セッションが止まっていたなら、その間の変更も確かめる
  files.subscribe(() => {
    const { opened, linked } = files.getState();
    missed ||= !opened;
    if (linked && !wasLinked && tabs.size > 0) {
      watch();
      if (missed) for (const path of watched) void recheck(tabs.get(path)!);
    }
    if (linked) missed = false;
    wasLinked = linked;
  });
  files.onForget = () => {
    tabs.clear();
    order = [];
    seen = [];
    current = null;
    note = null;
    notify();
  };

  return {
    getVersion: () => version,
    subscribe(one: () => void) {
      watchers.add(one);
      return () => void watchers.delete(one);
    },
    /** 開いているファイル。タブの並び */
    list: (): readonly FileTab[] => order.map((path) => tabs.get(path)!),
    current: (): FileTab | null => (current === null ? null : (tabs.get(current) ?? null)),
    note: () => note,
    setWorking(next: boolean) {
      working = next;
    },
    show,
    /** プレビューのタブを固定する */
    pin(tab: FileTab) {
      tab.preview = false;
      notify();
    },
    /** ファイルのその行を開く。開いていれば読み直さずに移る。プレビューで開くと、前のプレビューのタブと入れ替える */
    async open(open: FileOpen, { issue, candidates }: OpenPlan) {
      asked = open;
      const { target, preview } = open;
      setNote(null);
      for (const { path, place } of candidates) {
        let tab = tabs.get(path);
        if (tab === undefined) {
          const reply = await files.request({ op: "read", path });
          if (preview && asked !== open) return;
          if (!readOk(reply)) continue;
          tab = tabs.get(path);
          if (tab === undefined) {
            if (preview) dropPreviews();
            const state = stateOf(path, reply.content);
            const opened: FileTab = { path, state, line: null, language: [], base: reply.sha256, saved: state.doc, unconfirmed: new Map(), dirty: false, preview, conflict: null, diff: null };
            tab = opened;
            tabs.set(path, opened);
            order = [...order, path];
            // 今読んだばかりなので、見張りの前の中身は照らさない
            seen = [...seen, path];
            watch();
            void languageOf(path).then((language) => {
              if (language === null) return;
              opened.language = language;
              notify();
            });
          }
        }
        tab.preview &&= preview;
        note = placeNoteOf(issue, place);
        show(path, target.line);
        return;
      }
      setNote(placeNoteOf(issue, null));
    },
    save,
    close,
    /** 保存し、書けたと分かったら閉じる。保存できないか、待つ間に変わったら、閉じずに残す */
    async saveAndClose(path: string) {
      await save(path);
      const tab = tabs.get(path);
      if (tab !== undefined && !tab.dirty && tab.conflict === null) close(path);
    },
    async showDiff(tab: FileTab) {
      const reply = await files.request({ op: "read", path: tab.path });
      if (!readOk(reply)) return setNote("local.editor.saveFailed");
      tab.diff = { theirs: reply.content, sha: reply.sha256, mine: tab.state.doc };
      notify();
    },
    async takeTheirs(tab: FileTab) {
      const reply = await files.request({ op: "read", path: tab.path });
      if (readOk(reply)) replace(tab, reply.content, reply.sha256);
      else setNote("local.editor.saveFailed");
    },
    overwrite: (tab: FileTab) => write(tab, tab.state.doc, tab.conflict?.sha ?? null),
    /** 差分の右（自分の方）を、差分を見たときの AI の版に重ねて書く */
    saveMine: (tab: FileTab, { mine, sha }: NonNullable<FileTab["diff"]>) => write(tab, mine, sha),
  };
}
export type OpenFiles = ReturnType<typeof createOpenFiles>;

const kept = new WeakMap<SessionFiles, OpenFiles>();

/** その接続のセッションの、開いているファイルの置き場 */
export function openFilesOf(files: SessionFiles): OpenFiles {
  const open = kept.get(files) ?? createOpenFiles(files);
  kept.set(files, open);
  return open;
}
