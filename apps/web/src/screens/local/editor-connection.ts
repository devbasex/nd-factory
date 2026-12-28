import type { EditorFileEntry, EditorFileEvent, EditorFileReply, EditorFileRequest, EditorRepository } from "@nd-factory/core/editor-files";
import { useEffect, useSyncExternalStore } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { startEvery } from "../shared/poll.ts";
import { containerKey } from "./session-list.ts";
import { connectFilesLink, type FilesLink, type FilesLinkOptions, openEditor, type Opened } from "./editor-files-link.ts";
import { createSessionTerminals, openTerminal, type SessionTerminals } from "./terminal-tabs.ts";
import { EDITOR_DROP_WAIT_MS, EDITOR_EXTEND_INTERVAL_MS, EDITOR_LINGER_MS, type EditorBlock, editorBlockOf } from "./editor-state.ts";

// リポジトリのツリー・検索・開いているファイルが分け合う、セッションごとに 1 本のファイルの操作の接続（docs/nd-factory/panel-layout.md の「リポジトリと検索」）。
// どれかが使っている間つなぎ、どれも使わなくなったら、しばらく残してから切る。
// ターミナルパネル（terminal-tabs.ts）も同じ 1 本に載せる（docs/nd-factory/terminal-panel.md の「運ぶ道」）。ファイルの名前も中身も、このページのメモリの外へ残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;
type FilesPlace = Pick<ContainerRow, "machine_id" | "session_id">;

type FilesState = {
  /** 開く操作が断られたか、切れて戻らない理由 */
  readonly refused: EditorBlock | null;
  readonly opened: boolean;
  readonly linked: boolean;
  /** 開いているファイルのうち、AI が変えて、まだ開き直していないもの */
  readonly changed: ReadonlySet<string>;
  /** 主リポジトリのほかのリポジトリ。まだ答えを受けていないか、リポジトリが 1 つか、前の版の nd ランタイムなら空 */
  readonly others: readonly EditorRepository[];
};

/** ツリーの 1 行。id はファイルの操作の path。missing は、まだ clone の無いリポジトリ */
export type TreeRow = { readonly id: string; readonly data: { readonly name: string; readonly kind: EditorFileEntry["kind"] | "missing" } };

const INITIAL: FilesState = { refused: null, opened: false, linked: false, changed: new Set(), others: [] };
const FAILED: EditorFileReply = { ok: false, error: "failed" };

const isSameRepositories = (a: readonly EditorRepository[], b: readonly EditorRepository[]): boolean => a.length === b.length && a.every(({ repo, cloned }, i) => repo === b[i]?.repo && cloned === b[i].cloned);

/** 接続の今の状態と、変わったことの知らせ */
function createFilesStore() {
  let state = INITIAL;
  const watchers = new Set<() => void>();
  return {
    getState: () => state,
    set(part: Partial<FilesState>): void {
      state = { ...state, ...part };
      for (const notify of watchers) notify();
    },
    subscribe(notify: () => void) {
      watchers.add(notify);
      return () => void watchers.delete(notify);
    },
  };
}
type FilesStore = ReturnType<typeof createFilesStore>;

/** 前に渡した操作が終わってから、次の操作を行う列 */
function createTurns() {
  let turn: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const done = turn.then(work);
    turn = done.catch(() => undefined);
    return done;
  };
}

/** 接続を使っている部品の数え方。最後の部品が使い終えたら、canLinger なら、しばらく残してから end を呼ぶ */
function createHolders(canLinger: () => boolean, end: () => void) {
  let holders = 0;
  // 使う部品が無くなってから、接続を残している間のタイマー。残していなければ null
  let lingerTimer: ReturnType<typeof setTimeout> | null = null;
  const stopLingering = (): void => {
    if (lingerTimer !== null) clearTimeout(lingerTimer);
    lingerTimer = null;
  };
  return {
    inUse: () => holders > 0,
    isLingering: () => lingerTimer !== null,
    stopLingering,
    add(): void {
      stopLingering();
      holders += 1;
    },
    remove(): void {
      holders -= 1;
      if (holders > 0) return;
      if (!canLinger()) return end();
      lingerTimer = setTimeout(end, EDITOR_LINGER_MS);
    },
  };
}

type RelayLineEvents = Pick<FilesLinkOptions, "onLinked" | "onClosed" | "onEvent" | "onTerminal" | "usesTerminals">;

/** 開いた中継の 1 本と、そのエディター。clientOf は、エディターを閉じるときと期限を延ばすときに使う API の口 */
function createRelayLine(place: FilesPlace, clientOf: () => LocalClient | null, events: RelayLineEvents) {
  let link: FilesLink | null = null;
  let editorId: string | null = null;
  let dropTimer: ReturnType<typeof setTimeout> | undefined;
  let stopExtending: (() => void) | null = null;

  const send = (name: "session_editors.close" | "session_editors.extend"): void => {
    if (editorId !== null) void clientOf()?.call(name, [{ ...place, editor_id: editorId as never }]).catch(() => undefined);
  };
  const closeEditor = (): void => {
    send("session_editors.close");
    editorId = null;
  };

  return {
    link: () => link,
    editorId: () => editorId,
    /** 開いたエディターに替え、前のエディターを閉じる */
    replaceEditor(id: string): void {
      closeEditor();
      editorId = id;
    },
    connect({ relay_url, ticket }: Opened): void {
      link?.close();
      link = connectFilesLink({
        ...events,
        relayUrl: relay_url,
        ticket,
        connect: (url, protocols) => new WebSocket(url, protocols),
        onLinked: () => {
          clearTimeout(dropTimer);
          events.onLinked();
        },
      });
      // 開いている間は、10 分ごとに結んだ接続の期限を延ばす（裏のタブでも）。延ばせなかった（もう閉じた）ときは、中継が切った知らせで開き直す
      stopExtending ??= startEvery(() => send("session_editors.extend"), EDITOR_EXTEND_INTERVAL_MS);
    },
    /** 切れた中継を外す */
    lose(): void {
      link = null;
    },
    /** 30 秒戻らなければ onDropped を呼ぶ */
    waitForReturn(onDropped: () => void): void {
      clearTimeout(dropTimer);
      dropTimer = setTimeout(onDropped, EDITOR_DROP_WAIT_MS);
    },
    /** 接続を切り、エディターを閉じる */
    close(): void {
      clearTimeout(dropTimer);
      stopExtending?.();
      stopExtending = null;
      link?.close();
      link = null;
      closeEditor();
    },
  };
}

/** 中継を使う側。中継をいつまで使うかを決める */
type RelayUser = {
  inUse(): boolean;
  /** 開き終えた中継が、まだ要るか */
  isWanted(): boolean;
  /** 接続を切り、エディターを閉じる */
  disconnect(): void;
  /** 使う部品が無いまま、接続を終える */
  end(): void;
  /** つながらない理由を出す */
  refuse(refused: EditorBlock): void;
  terminals(): SessionTerminals;
};

/** 中継を開いてつなぎ、切れたらつなぎ直す。ファイルの操作とターミナルが、同じ 1 本を使う */
function createRelay(place: FilesPlace, { getState, set }: FilesStore, user: RelayUser, onEvent: (event: EditorFileEvent) => void) {
  let client: LocalClient | null = null;
  let opening = false;
  // 中継を開く操作の列。ファイルの操作とターミナルが、別々に中継を開かないようにする
  const inTurn = createTurns();

  // 切れたら新しいチケットを受けてつなぎ直し、30 秒戻らなければ、つながらないことを出す
  const line = createRelayLine(place, () => client, {
    onLinked: () => {
      const { refused } = getState();
      set({ linked: true, refused: refused === "dropped" ? null : refused });
      user.terminals().linked();
    },
    onClosed: () => {
      // 残しているだけの接続は、つなぎ直さない
      if (!user.inUse()) return user.end();
      line.lose();
      set({ linked: false });
      user.terminals().dropped();
      line.waitForReturn(() => user.refuse("dropped"));
      void open();
    },
    onEvent,
    onTerminal: (channel, data) => user.terminals().receive(channel, data),
    usesTerminals: () => user.terminals().inUse(),
  });

  /** 開いた中継へつなぐ。前の中継は閉じる。もう要らなければ、つながずに閉じる */
  const adopt = (opened: Opened, isWanted: boolean): void => {
    line.replaceEditor(opened.editor_id);
    if (!isWanted) return user.disconnect();
    set({ refused: null, opened: true, linked: false });
    line.connect(opened);
  };

  const open = async (): Promise<void> => {
    if (opening || client === null) return;
    const by = client;
    opening = true;
    await inTurn(async () => {
      // 順を待つ間に、ターミナルが中継を開いていれば、それを使う
      const result = line.link() !== null ? null : await openEditor(by, place).catch((): EditorBlock => "failed");
      opening = false;
      if (result === null) return;
      if (typeof result === "string") return user.refuse(result);
      adopt(result, user.isWanted());
    });
  };

  return {
    link: line.link,
    editorId: line.editorId,
    close: line.close,
    open,
    /** これからの操作に使う API の口を替える */
    setClient(by: LocalClient): void {
      client = by;
    },
    /** ターミナルを開く。新しい中継を受けたら、isAllowed ならそれへつなぐ */
    openTerminal: (by: LocalClient, terminalId: string | null, isAllowed: () => boolean) =>
      inTurn(async () => {
        const asked = line.link() === null ? null : line.editorId();
        const opened = await openTerminal(by, place, { terminal_id: terminalId, editor_id: asked });
        if (typeof opened === "string") return opened;
        if (opened.link !== null) {
          client = by;
          adopt(opened.link, isAllowed());
        }
        return { terminal_id: opened.terminal_id, editor_id: opened.link?.editor_id ?? asked };
      }),
  };
}

/** 使う部品がある間、接続を保つ */
function createConnection(place: FilesPlace, store: FilesStore, onEvent: (event: EditorFileEvent) => void) {
  const { getState, set } = store;
  // 開く前に分かる、開けない理由が無いか
  let allowed = false;

  const disconnect = (): void => {
    holders.stopLingering();
    relay.close();
    terminals.dropped();
  };

  /** 使う部品が無いまま、接続を終える。前に読んだツリーは残す */
  const end = (): void => {
    disconnect();
    set({ ...INITIAL, others: getState().others });
  };
  const holders = createHolders(() => allowed && getState().refused === null, end);

  const relay = createRelay(
    place,
    store,
    {
      inUse: holders.inUse,
      // 開くのを待つ間に、残す長さを過ぎたか、開けなくなれば、もう要らない
      isWanted: () => (holders.inUse() || holders.isLingering()) && allowed,
      disconnect,
      end,
      refuse: (refused) => {
        // 使う部品が無ければ、出さずに終える
        if (!holders.inUse()) return end();
        set({ refused });
        terminals.refused(refused);
      },
      terminals: () => terminals,
    },
    onEvent,
  );

  /** 使う部品があり、開けない理由が無ければ開く。開いた後にセッションが止まったかマシンが離れたら閉じる（API もそのエディターを閉じる） */
  const sync = (): void => {
    if (!holders.inUse()) return;
    const { opened, refused } = getState();
    if (allowed) {
      if (!opened && refused === null) void relay.open();
    } else if (opened) {
      disconnect();
      set({ opened: false, linked: false });
    }
  };

  /** 部品が使い始める。返す関数で使い終える */
  const hold = (by: LocalClient): (() => void) => {
    holders.add();
    relay.setClient(by);
    sync();
    return holders.remove;
  };

  const allow = (next: boolean): void => {
    allowed = next;
    sync();
  };

  /** 新しいチケットで開き直す */
  const retry = (): void => {
    disconnect();
    set({ refused: null, opened: false, linked: false });
    sync();
  };

  const terminals: SessionTerminals = createSessionTerminals(place, {
    linkedId: () => (getState().linked ? relay.editorId() : null),
    open: (by, terminalId) => relay.openTerminal(by, terminalId, () => allowed),
    send: (channel, request) => relay.link()?.sendTerminal(channel, request),
    hold,
    allow,
    retry: () => {
      if (getState().refused !== null) retry();
    },
  });

  /** ターミナルを捨て、次に allow されるまで開かない */
  const forbid = (): void => {
    allowed = false;
    terminals.forget();
  };

  return { hold, allow, retry, terminals, link: relay.link, isLingering: holders.isLingering, disconnect, end, forbid };
}

function createSessionFiles(place: FilesPlace) {
  const store = createFilesStore();
  const { getState, set, subscribe } = store;
  const listeners = new Set<(event: EditorFileEvent) => void>();
  // 前に読んだツリー。フォルダーの path から、その中の行を引く
  const listings = new Map<string, readonly TreeRow[]>();
  const connection = createConnection(place, store, (event) => {
    for (const listen of listeners) listen(event);
  });
  const { hold, allow, retry, terminals } = connection;

  return {
    /** どのセッションの接続か */
    place,
    /** ツリーの開いているフォルダー。ツリーを描き直しても、会話を行き来しても保つ */
    expanded: [] as string[],
    /** 前に読んだツリー。開き直したときに、つながるのを待たずに出す */
    listings: listings as ReadonlyMap<string, readonly TreeRow[]>,
    /** 読んだフォルダーの中の行を覚える */
    remember(path: string, rows: readonly TreeRow[]) {
      listings.set(path, rows);
    },
    /** リポジトリの行を 1 度でも並べたか。初めて並べるときだけ、主リポジトリを開いて始める */
    hasRepositories: false,
    /** 検索の 2 つの欄の文。結果の行を開いて戻っても保つ */
    queries: { find: "", grep: "" },
    /** 開いているファイルの置き場（editor-open-files.ts）が、中身を消す関数を入れる */
    onForget: () => {},
    getState,
    subscribe,
    hold,
    allow,
    retry,
    /** このセッションのターミナル */
    terminals,
    async request(one: EditorFileRequest): Promise<EditorFileReply> {
      const reply = await (connection.link()?.request(one) ?? FAILED);
      if (reply.ok && !isSameRepositories(reply.others ?? [], getState().others)) set({ others: reply.others ?? [] });
      return reply;
    },
    /** 見張っているファイルが変わった知らせを受ける */
    listen(listener: (event: EditorFileEvent) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** セッションが止まった。前に読んだツリーを捨て、残している接続を切る。使う部品があれば、その部品が切る。開いているファイルと書きかけは残す */
    rest() {
      listings.clear();
      if (connection.isLingering()) connection.end();
    },
    /** 接続を切り、ファイルの名前と中身を捨てる */
    forget() {
      connection.forbid();
      listings.clear();
      connection.disconnect();
      set(INITIAL);
      this.onForget();
    },
    /** AI がそのファイルを変えたか、変えた中身を開いたか */
    mark(path: string, changed: boolean) {
      const before = getState().changed;
      if (before.has(path) === changed) return;
      const next = new Set(before);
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

/** 止まったセッションの、前に読んだツリーと、残している接続を消す */
export function restSessionFiles(isStopped: (key: string) => boolean): void {
  for (const [key, files] of kept) if (isStopped(key)) files.rest();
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
