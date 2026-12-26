import type { EditorFileEvent, EditorFileReply, EditorFileRequest, EditorRepository } from "@nd-factory/core/editor-files";
import type { EditorFileTarget } from "@nd-factory/core/editor-relay";
import { useEffect, useSyncExternalStore } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { startEvery } from "../shared/poll.ts";
import { containerKey } from "./session-list.ts";
import { connectFilesLink, type FilesLink, openEditor, type Opened } from "./editor-files-link.ts";
import { EDITOR_DROP_WAIT_MS, EDITOR_EXTEND_INTERVAL_MS, type EditorBlock, editorBlockOf } from "./editor-state.ts";

// 作業場所のツリー・検索・エディターのパネルが分け合う、セッションごとに 1 本のファイルの操作の接続（docs/nd-factory/panel-layout.md の「作業場所と検索」）。
// どれかが使っている間だけつなぎ、どれも使わなくなったら切る。ファイルの名前も中身も、このページのメモリの外へ残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;
type FilesPlace = Pick<ContainerRow, "machine_id" | "session_id">;

/** エディターのパネルで開く求め。line が null なら、開いているファイルの今の行のまま出す。preview は、次に開くファイルと入れ替わるプレビューのタブで開くか */
export type FileOpen = { readonly target: Omit<EditorFileTarget, "line"> & { readonly line: number | null }; readonly preview: boolean };

type FilesState = {
  /** 開く操作が断られたか、切れて戻らない理由 */
  readonly refused: EditorBlock | null;
  readonly opened: boolean;
  readonly linked: boolean;
  /** エディターのパネルがまだ受け取っていない、開く求め */
  readonly waiting: FileOpen | null;
  /** 開いているファイルのうち、AI が変えて、まだ開き直していないもの */
  readonly changed: ReadonlySet<string>;
  /** 主リポジトリのほかのリポジトリ。まだ答えを受けていないか、リポジトリが 1 つか、前の版の nd ランタイムなら空 */
  readonly others: readonly EditorRepository[];
};

const INITIAL: FilesState = { refused: null, opened: false, linked: false, waiting: null, changed: new Set(), others: [] };
const FAILED: EditorFileReply = { ok: false, error: "failed" };

const isSameRepositories = (a: readonly EditorRepository[], b: readonly EditorRepository[]): boolean => a.length === b.length && a.every(({ repo, cloned }, i) => repo === b[i]?.repo && cloned === b[i].cloned);

function createSessionFiles(place: FilesPlace) {
  let state = INITIAL;
  const watchers = new Set<() => void>();
  const listeners = new Set<(event: EditorFileEvent) => void>();
  let client: LocalClient | null = null;
  // 使っている部品の数
  let holders = 0;
  // 開く前に分かる、開けない理由が無いか
  let allowed = false;
  let opening = false;
  let link: FilesLink | null = null;
  let editorId: string | null = null;
  let dropTimer: ReturnType<typeof setTimeout> | undefined;
  let stopExtending: (() => void) | null = null;

  const set = (part: Partial<FilesState>): void => {
    state = { ...state, ...part };
    for (const notify of watchers) notify();
  };

  const send = (name: "session_editors.close" | "session_editors.extend", id: string): void => {
    void client?.call(name, [{ ...place, editor_id: id as never }]).catch(() => undefined);
  };

  const closeEditor = (): void => {
    if (editorId !== null) send("session_editors.close", editorId);
    editorId = null;
  };

  /** 接続を切り、エディターを閉じる */
  const disconnect = (): void => {
    clearTimeout(dropTimer);
    stopExtending?.();
    stopExtending = null;
    link?.close();
    link = null;
    closeEditor();
  };

  // 切れたら新しいチケットを受けてつなぎ直し、30 秒戻らなければ、つながらないことを出す
  const connect = ({ relay_url, ticket }: Opened): void => {
    link?.close();
    link = connectFilesLink({
      relayUrl: relay_url,
      ticket,
      connect: (url, protocols) => new WebSocket(url, protocols),
      onLinked: () => {
        clearTimeout(dropTimer);
        set({ linked: true, refused: state.refused === "dropped" ? null : state.refused });
      },
      onClosed: () => {
        set({ linked: false });
        clearTimeout(dropTimer);
        dropTimer = setTimeout(() => set({ refused: "dropped" }), EDITOR_DROP_WAIT_MS);
        void open();
      },
      onEvent: (event) => {
        for (const listen of listeners) listen(event);
      },
    });
    // 開いている間は、10 分ごとに結んだ接続の期限を延ばす（裏のタブでも）。延ばせなかった（もう閉じた）ときは、中継が切った知らせで開き直す
    stopExtending ??= startEvery(() => {
      if (editorId !== null) send("session_editors.extend", editorId);
    }, EDITOR_EXTEND_INTERVAL_MS);
  };

  const open = async (): Promise<void> => {
    if (opening || client === null) return;
    opening = true;
    const result = await openEditor(client, place).catch((): EditorBlock => "failed");
    opening = false;
    if (typeof result === "string") {
      if (holders > 0) set({ refused: result });
      return;
    }
    closeEditor();
    editorId = result.editor_id;
    // 開くのを待つ間に、使う部品が無くなったか、開けなくなった
    if (holders === 0 || !allowed) return disconnect();
    set({ refused: null, opened: true, linked: false });
    connect(result);
  };

  /** 使う部品があり、開けない理由が無ければ開く。開いた後にセッションが止まったかマシンが離れたら閉じる（API もそのエディターを閉じる） */
  const sync = (): void => {
    if (holders === 0) return;
    if (allowed) {
      if (!state.opened && state.refused === null) void open();
    } else if (state.opened) {
      disconnect();
      set({ opened: false, linked: false });
    }
  };

  return {
    /** ツリーの開いているフォルダー。ツリーを描き直しても、会話を行き来しても保つ */
    expanded: [] as string[],
    /** リポジトリの行を 1 度でも並べたか。初めて並べるときだけ、主リポジトリを開いて始める */
    hasRepositories: false,
    /** 検索の 2 つの欄の文。結果の行を開いて戻っても保つ */
    queries: { find: "", grep: "" },
    /** 開いているファイルの置き場（editor-open-files.ts）が、中身を消す関数を入れる */
    onForget: () => {},
    getState: () => state,
    subscribe(notify: () => void) {
      watchers.add(notify);
      return () => void watchers.delete(notify);
    },
    /** 部品が使い始める。返す関数で使い終える */
    hold(by: LocalClient) {
      holders += 1;
      client = by;
      sync();
      return () => {
        holders -= 1;
        if (holders > 0) return;
        disconnect();
        // 開く求めが残っていれば、次に描くエディターのパネルへ渡す（スマートフォンの幅で、作業場所からエディターへ移る間）
        set({ ...INITIAL, others: state.others, waiting: state.waiting });
      };
    },
    allow(next: boolean) {
      allowed = next;
      sync();
    },
    /** 新しいチケットで開き直す */
    retry() {
      disconnect();
      set({ refused: null, opened: false, linked: false });
      sync();
    },
    async request(one: EditorFileRequest): Promise<EditorFileReply> {
      const reply = await (link?.request(one) ?? FAILED);
      if (reply.ok && !isSameRepositories(reply.others ?? [], state.others)) set({ others: reply.others ?? [] });
      return reply;
    },
    /** 見張っているファイルが変わった知らせを受ける */
    listen(listener: (event: EditorFileEvent) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** エディターのパネルに開かせる。受け取られる前の求めは、後の求めに替える */
    openFile: (waiting: FileOpen) => set({ waiting }),
    /** 開く求めを受け取り終えた */
    taken: () => set({ waiting: null }),
    /** 接続を切り、ファイルの名前と中身を捨てる */
    forget() {
      allowed = false;
      disconnect();
      set(INITIAL);
      this.onForget();
    },
    /** AI がそのファイルを変えたか、変えた中身を開いたか */
    mark(path: string, changed: boolean) {
      if (state.changed.has(path) === changed) return;
      const next = new Set(state.changed);
      if (changed) next.add(path);
      else next.delete(path);
      set({ changed: next });
    },
  };
}
export type SessionFiles = ReturnType<typeof createSessionFiles>;

const kept = new Map<string, SessionFiles>();

/** そのセッションの接続。初めて求めたときに作り、使う部品があるまではつながない */
export function sessionFilesOf({ machine_id, session_id }: FilesPlace): SessionFiles {
  const key = containerKey({ machine_id, session_id });
  const files = kept.get(key) ?? createSessionFiles({ machine_id, session_id });
  kept.set(key, files);
  return files;
}

/** 開いているファイルと書きかけを、聞かずに消す。サインアウトではすべて、セッションを削除したか席を失ったときは isGone の当たるセッションの分 */
export function forgetSessionFiles(isGone: (key: string) => boolean = () => true): void {
  for (const [key, files] of kept) {
    if (!isGone(key)) continue;
    // 描いている部品が知らせを受けて描き直すときに、空の接続を引けるよう、先に外す
    kept.delete(key);
    files.forget();
  }
}

/** 部品を描いている間、セッションの接続を使う。返すのは、接続と今の状態と、開けない理由 */
export function useSessionFiles(client: LocalClient, machine: MachineRow | null, container: ContainerRow): { files: SessionFiles; state: FilesState; block: EditorBlock | null } {
  // 一覧を読み直すたびに container は別のオブジェクトになるが、同じセッションなら同じ接続になる
  const files = sessionFilesOf(container);
  const state = useSyncExternalStore(files.subscribe, files.getState);
  const before = editorBlockOf(container, machine);
  const isAllowed = before === null;
  // 使い始める前に、開いてよいかを渡す
  useEffect(() => files.allow(isAllowed), [files, isAllowed]);
  useEffect(() => files.hold(client), [files, client]);
  return { files, state, block: before ?? state.refused };
}
