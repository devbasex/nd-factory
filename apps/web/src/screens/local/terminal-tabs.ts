import type { Capacity } from "@nd-factory/contracts/capacity";
import { TERMINALS_PER_SESSION } from "@nd-factory/contracts/rows/local/session-terminals";
import { decodeTerminalReply, TERMINAL_LIMITS, type TerminalEvent, type TerminalExitReason, type TerminalRequest, type TerminalSize } from "@nd-factory/core/terminal-relay";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { capacityOf } from "../shared/reply-verdict.ts";
import { classifyDirect } from "../shared/write-send.ts";
import type { Opened } from "./editor-files-link.ts";
import { type EditorBlock, editorBlockOf } from "./editor-state.ts";

// ターミナルパネル（docs/nd-factory/terminal-panel.md）の、セッションごとのタブの一覧とシェルの状態。端末の表示とパネルの配置は持たない。
// 中継は editor-connection.ts の 1 本を使う。中継がつながるたびに、同じ ID で開く操作を呼び直してから、表示を送り直してもらう。
// 打った文字と出力は、このファイルに残さない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;
type TerminalPlace = Pick<ContainerRow, "machine_id" | "session_id">;

/** 開けない理由。offline はフロントがつながっていない、others は PC の持ち主でない、limit は 8 つを超える、endpoint は PC の Docker の接続先では開けない。ほかはエディターと同じ */
export type TerminalBlock = Exclude<EditorBlock, "outside"> | "offline" | "limit" | "endpoint";

/** 開く操作が断った理由の、パネルに出す理由。terminal_closed は断りでなく、シェルの終わりとして扱う */
const REFUSED: Readonly<Record<string, TerminalBlock | "ended">> = {
  terminal_not_owner: "others",
  session_not_running: "stopped",
  machine_offline: "disconnected",
  runtime_outdated: "outdated",
  repo_not_in_project: "unregistered",
  terminal_limit: "limit",
  terminal_closed: "ended",
  editors_unavailable: "unavailable",
  feature_disabled: "unavailable",
};

/** API が渡した ID を nd ランタイムがまだ知らない（unknown）ときに、送り直すまでの長さ @internal */
export const TERMINAL_UNKNOWN_WAIT_MS = 1_000;
/** 送り直す回数の上限。指示は、長くて次のハートビート（60 秒）で届く @internal */
export const TERMINAL_UNKNOWN_TRIES = 65;

/** 開く操作が断られた理由。capacity は、待っても通らない上限で断られ、API が今の値・上限・減らし方を返したときだけ持つ */
export type TerminalRefusal = { readonly refused: TerminalBlock | "ended"; readonly capacity?: Capacity };

type OpenedTerminal = { readonly terminal_id: string; readonly link: Opened | null };

/** 開く操作を呼び、ターミナルの ID と、新しい中継を開いたならそのチケットを返す。断られたら理由を返す */
export async function openTerminal(client: LocalClient, place: TerminalPlace, { terminal_id, editor_id }: { readonly terminal_id: string | null; readonly editor_id: string | null }): Promise<OpenedTerminal | TerminalRefusal> {
  const item = { ...place, ...(terminal_id === null ? {} : { terminal_id: terminal_id as never }), ...(editor_id === null ? {} : { editor_id: editor_id as never }) };
  const reply = await client.call("session_terminals.open", [item]).catch(() => null);
  if (reply === null || reply.kind === "aborted") return { refused: "failed" };
  const verdict = classifyDirect(reply, false);
  if (verdict.kind === "confirmed") return verdict.item["item"] as OpenedTerminal;
  if (verdict.kind !== "rejected") return { refused: "failed" };
  return { refused: REFUSED[verdict.reason] ?? "failed", ...capacityOf(verdict) };
}

/** 端末の表示。screen は今の表示と過去の行で、前の表示を消してから書く */
export type TerminalView = { reset(screen: string): void; write(output: Uint8Array): void };

/**
 * タブの状態。waiting は端末の表示を待っている、ended は終わった（reason が null なら、つながっていない間に終わり、理由が分からない）。
 * blocked は開けないか、つなぎ直せない
 */
export type TerminalStatus =
  | { readonly kind: "waiting" | "opening" | "open" | "reconnecting" }
  | { readonly kind: "ended"; readonly reason: TerminalExitReason | null; readonly code: number | null }
  | { readonly kind: "blocked"; readonly block: TerminalBlock; readonly capacity?: Capacity };

/** number は題（「ターミナル 1」）の番号で、空いている一番小さい数。タブの間で重ならない。terminalId は、API が渡した ID で、まだなら null */
type TerminalTab = { readonly number: number; readonly status: TerminalStatus; readonly terminalId: string | null };

type TerminalsState = {
  /** 新しいターミナルを開けない理由。開けるなら null */
  readonly block: TerminalBlock | null;
  readonly tabs: readonly TerminalTab[];
};

/** ターミナルが使う、セッションの中継の 1 本 */
export type TerminalRelay = {
  /** つながっている中継の ID。つながっていなければ null */
  linkedId(): string | null;
  /** 開く操作を呼び、要れば新しい中継へつなぐ。editor_id は、載せる中継 */
  open(by: LocalClient, terminalId: string | null): Promise<{ readonly terminal_id: string; readonly editor_id: string | null } | TerminalRefusal>;
  send(channel: number, request: TerminalRequest): void;
  /** 中継を使い始める。返す関数で使い終える */
  hold(by: LocalClient): () => void;
  allow(allowed: boolean): void;
  /** つなぎ直しを諦めていれば、つなぎ直す */
  retry(): void;
};

/** シェル 1 つ。タブで新しいシェルを開くと作り直す。channel は、同じ中継でほかのシェルと重ねない */
type Shell = {
  readonly channel: number;
  /** API が渡した ID。まだなら null */
  terminalId: string | null;
  /** 最後に開く操作で認められた中継の ID */
  grantedOn: string | null;
  asking: boolean;
  /** 読み込み直す前も含めて、1 度でも開いたか */
  opened: boolean;
  unknowns: number;
  unknownTimer: ReturnType<typeof setTimeout> | undefined;
};
type Tab = { readonly number: number; status: TerminalStatus; by: LocalClient | null; view: TerminalView | null; size: TerminalSize; shell: Shell };

/** 端末の表示ができて測るまでの大きさ */
const FIRST_SIZE: TerminalSize = { cols: 80, rows: 24 };

const HIGH_SURROGATE = /[\uD800-\uDBFF]$/;

/** 1 回に送れる長さに分ける。2 つで 1 文字の組は分けない */
function* splitInput(text: string): Generator<string> {
  for (let at = 0; at < text.length; ) {
    const part = text.slice(at, at + TERMINAL_LIMITS.maxInputChars);
    const whole = at + part.length < text.length && HIGH_SURROGATE.test(part) ? part.slice(0, -1) : part;
    yield whole;
    at += whole.length;
  }
}

type TerminalPlaceState = { readonly online: boolean; readonly container: Pick<ContainerRow, "state"> | null; readonly machine: Pick<MachineRow, "state" | "paused"> | null };

/** 今のセッションとマシンの状態で、ターミナルを開けない理由。開けるなら null。container は、自分の PC のセッションでなければ null */
export function terminalBlockOf({ online, container, machine }: TerminalPlaceState): Exclude<EditorBlock, "outside"> | "offline" | null {
  if (!online) return "offline";
  return container === null ? "others" : (editorBlockOf(container, machine) as Exclude<EditorBlock, "outside"> | null);
}

/** つなぐ相手のシェルがあるか */
const isLive = ({ status, shell }: Tab): boolean => shell.terminalId !== null && status.kind !== "ended";
const pending = ({ shell }: Tab): TerminalStatus => ({ kind: shell.opened ? "reconnecting" : "opening" });

/** タブの一覧と、開けない理由。変えたら publish で知らせ、中継を使うかを決め直す */
function createTabList(relay: TerminalRelay) {
  // 読むまでは開かせない
  let before: TerminalBlock | null = "disconnected";
  let tabs: readonly Tab[] = [];
  let nextChannel = 1;
  let release: (() => void) | null = null;
  const watchers = new Set<() => void>();
  let state: TerminalsState = { block: before, tabs: [] };

  const newShell = (): Shell => ({ channel: nextChannel++, terminalId: null, grantedOn: null, asking: false, opened: false, unknowns: 0, unknownTimer: undefined });
  const tabOf = (number: number): Tab | undefined => tabs.find((tab) => tab.number === number);

  /** 変えた状態を知らせ、つなぐ相手のシェルがある間だけ中継を使う */
  const publish = (): void => {
    state = { block: before ?? (tabs.length >= TERMINALS_PER_SESSION ? "limit" : null), tabs: tabs.map(({ number, status, shell }) => ({ number, status, terminalId: shell.terminalId })) };
    for (const notify of watchers) notify();
    const by = tabs.find(isLive)?.by ?? null;
    if (by === null) {
      const done = release;
      release = null;
      done?.();
    } else release ??= relay.hold(by);
  };

  return {
    getState: () => state,
    subscribe(notify: () => void) {
      watchers.add(notify);
      return () => void watchers.delete(notify);
    },
    publish,
    newShell,
    tabOf,
    all: () => tabs,
    isCurrent: (tab: Tab, shell: Shell): boolean => tabs.includes(tab) && tab.shell === shell && tab.status.kind !== "ended",
    /** セッションとマシンの状態のために、開けない理由。開けるなら null */
    blockedBy: () => before,
    blockBy(next: TerminalBlock | null): void {
      if (before === next) return;
      before = next;
      publish();
    },
    setStatus(tab: Tab, status: TerminalStatus): void {
      tab.status = status;
      if (status.kind === "ended" || status.kind === "blocked") clearTimeout(tab.shell.unknownTimer);
      publish();
    },
    /** タブを足し、その番号を返す。シェルは、端末の表示ができて start を呼んだときに開く。8 つあれば足さずに null を返す */
    add(): number | null {
      if (tabs.length >= TERMINALS_PER_SESSION) return null;
      let number = 1;
      while (tabOf(number) !== undefined) number += 1;
      tabs = [...tabs, { number, status: { kind: "waiting" }, by: null, view: null, size: FIRST_SIZE, shell: newShell() }];
      publish();
      return number;
    },
    /** 読み込み直す前のシェルを持つタブを戻す。端末の表示はまだ無い */
    addKept(number: number, by: LocalClient, terminalId: string): Tab {
      const tab: Tab = { number, status: { kind: "reconnecting" }, by, view: null, size: FIRST_SIZE, shell: { ...newShell(), terminalId, opened: true } };
      tabs = [...tabs, tab];
      publish();
      return tab;
    },
    remove(tab: Tab): void {
      clearTimeout(tab.shell.unknownTimer);
      tabs = tabs.filter((one) => one !== tab);
      publish();
    },
    /** タブをすべて捨てる。シェルは、サインアウト・削除・席を外れたときに API が終える */
    forget(): void {
      for (const { shell } of tabs) clearTimeout(shell.unknownTimer);
      tabs = [];
      publish();
    },
  };
}
type TabList = ReturnType<typeof createTabList>;

/** タブのシェルを、API に認めてもらい、中継の先の nd ランタイムにつなぐ */
function createShellLinks(place: TerminalPlace, relay: TerminalRelay, list: TabList) {
  const { setStatus } = list;
  const endOnServer = (by: LocalClient, terminalId: string): void => void by.call("session_terminals.close", [{ ...place, terminal_id: terminalId as never }]).catch(() => undefined);

  /** 開く操作を呼び、認められたらシェルを開く */
  const grant = async (tab: Tab): Promise<void> => {
    const { shell, by } = tab;
    if (shell.asking || by === null) return;
    const before = list.blockedBy();
    if (before !== null) return setStatus(tab, { kind: "blocked", block: before });
    shell.asking = true;
    const isNew = shell.terminalId === null;
    setStatus(tab, pending(tab));
    const granted = await relay.open(by, shell.terminalId).catch((): TerminalRefusal => ({ refused: "failed" }));
    shell.asking = false;
    if (!list.isCurrent(tab, shell)) {
      // 待つ間に閉じた。閉じるときにはまだ ID が無かったので、ここで終える
      if (!("refused" in granted) && isNew) endOnServer(by, granted.terminal_id);
      return;
    }
    if ("refused" in granted) {
      if (granted.refused === "ended") return setStatus(tab, { kind: "ended", reason: null, code: null });
      return setStatus(tab, { kind: "blocked", block: granted.refused, ...capacityOf(granted) });
    }
    shell.terminalId = granted.terminal_id;
    shell.grantedOn = granted.editor_id;
    list.publish();
    attach(tab);
  };

  /** つながっている中継で、シェルを開くか続ける。つながっていなければ、つながったとき（linked）に行う */
  const attach = (tab: Tab): void => {
    const { shell, size } = tab;
    const linkedId = relay.linkedId();
    if (linkedId === null || shell.terminalId === null || shell.asking) return;
    if (shell.grantedOn !== linkedId) return void grant(tab);
    clearTimeout(shell.unknownTimer);
    if (tab.status.kind !== "opening" && tab.status.kind !== "reconnecting") setStatus(tab, pending(tab));
    relay.send(shell.channel, { op: "open", terminal_id: shell.terminalId, ...size });
  };

  /** 開けなかったか、つなぎ直せなかったタブを、もう一度開く */
  const resume = (tab: Tab): void => {
    if (tab.shell.terminalId === null) return void grant(tab);
    if (list.blockedBy() !== null) return;
    setStatus(tab, pending(tab));
    if (relay.linkedId() === null) relay.retry();
    else attach(tab);
  };

  const onEvent = (tab: Tab, event: TerminalEvent): void => {
    const { shell } = tab;
    if (event.event === "exit") return setStatus(tab, { kind: "ended", reason: event.reason, code: event.code });
    if (event.event === "opened") {
      shell.opened = true;
      shell.unknowns = 0;
      tab.view?.reset(event.screen);
      return setStatus(tab, { kind: "open" });
    }
    if (event.reason === "ended") return setStatus(tab, { kind: "ended", reason: null, code: null });
    if (event.reason === "unknown" && shell.unknowns < TERMINAL_UNKNOWN_TRIES) {
      shell.unknowns += 1;
      clearTimeout(shell.unknownTimer);
      shell.unknownTimer = setTimeout(() => attach(tab), TERMINAL_UNKNOWN_WAIT_MS);
      return;
    }
    shell.unknowns = 0;
    setStatus(tab, { kind: "blocked", block: event.reason === "endpoint" ? "endpoint" : "failed" });
  };

  return { grant, attach, resume, onEvent, endOnServer };
}
type ShellLinks = ReturnType<typeof createShellLinks>;

/** 中継の側（editor-connection.ts）が呼ぶ操作 */
const relaySideOf = (list: TabList, { attach, onEvent }: ShellLinks) => ({
  /** つなぐ相手のシェルがあるか */
  inUse: () => list.all().some(isLive),
  linked() {
    for (const tab of list.all()) if (isLive(tab)) attach(tab);
  },
  dropped() {
    for (const tab of list.all()) {
      clearTimeout(tab.shell.unknownTimer);
      if (tab.status.kind === "open") tab.status = pending(tab);
    }
    list.publish();
  },
  /** 中継を開けないか、切れて戻らない */
  refused(block: EditorBlock) {
    for (const tab of list.all()) if (isLive(tab)) tab.status = { kind: "blocked", block: block === "outside" ? "others" : block };
    list.publish();
  },
  receive(channel: number, data: Uint8Array) {
    const tab = list.all().find(({ shell }) => shell.channel === channel);
    const reply = decodeTerminalReply(data);
    if (tab === undefined || !isLive(tab) || reply === null) return;
    if (reply instanceof Uint8Array) tab.view?.write(reply);
    else onEvent(tab, reply);
  },
});

export type SessionTerminals = ReturnType<typeof createSessionTerminals>;

export function createSessionTerminals(place: TerminalPlace, relay: TerminalRelay) {
  const list = createTabList(relay);
  const links = createShellLinks(place, relay, list);
  const { getState, subscribe, tabOf, add, forget } = list;
  const { grant, attach, resume, endOnServer } = links;

  return {
    getState,
    subscribe,
    add,
    forget,
    /** 読み込み直す前のタブを戻し、端末の表示を待たずに、同じシェルへつなぐ */
    restore(number: number, by: LocalClient, terminalId: string) {
      resume(list.addKept(number, by, terminalId));
    },
    /** 今のセッションとマシンの状態を受け、開けるかを決める。開けるようになったら、開けなかったタブを開き直す */
    check(at: TerminalPlaceState) {
      const next = terminalBlockOf(at);
      const isFreed = list.blockedBy() !== null && next === null;
      list.blockBy(next);
      // つながらない間も、開ける状態のセッションの中継は使ってよいままにする
      relay.allow(terminalBlockOf({ ...at, online: true }) === null);
      if (isFreed) for (const tab of list.all()) if (tab.status.kind === "blocked") resume(tab);
    },
    /** 端末の表示ができたタブで、シェルを開く。戻したタブでは、測った大きさで同じシェルを開き直し、今の表示を受け取り直す */
    start(number: number, by: LocalClient, view: TerminalView, { cols, rows }: TerminalSize) {
      const tab = tabOf(number);
      if (tab === undefined || tab.view !== null) return;
      Object.assign(tab, { by, view, size: { cols, rows } });
      if (tab.status.kind === "waiting") void grant(tab);
      else if (isLive(tab) && tab.status.kind !== "blocked") attach(tab);
    },
    /** 終わったタブでは新しいシェルを開き、開けなかったタブではもう一度開く */
    reopen(number: number) {
      const tab = tabOf(number);
      if (tab?.status.kind === "blocked") resume(tab);
      if (tab?.status.kind !== "ended") return;
      tab.shell = list.newShell();
      void grant(tab);
    },
    /** 打った文字か貼り付けた文を送る。つながっていない間は捨てる */
    input(number: number, text: string) {
      const tab = tabOf(number);
      if (tab?.status.kind !== "open") return;
      for (const data of splitInput(text)) relay.send(tab.shell.channel, { op: "input", data });
    },
    /** 端末の表示がまだ無いか */
    isUnseen: (number: number): boolean => tabOf(number)?.view === null,
    /** 大きさを覚え、変わっていて開いていれば伝える。開いていなければ、開くときに伝える */
    resize(number: number, { cols, rows }: TerminalSize) {
      const tab = tabOf(number);
      if (tab === undefined || (tab.size.cols === cols && tab.size.rows === rows)) return;
      tab.size = { cols, rows };
      if (tab.status.kind === "open") relay.send(tab.shell.channel, { op: "resize", cols, rows });
    },
    /** タブを閉じ、シェルを終える */
    close(number: number) {
      const tab = tabOf(number);
      if (tab === undefined) return;
      const { by, shell } = tab;
      if (by !== null && shell.terminalId !== null && isLive(tab)) {
        // 中継ですぐ終え、中継が切れていても終わるよう、API にも伝える
        if (shell.grantedOn !== null && shell.grantedOn === relay.linkedId()) relay.send(shell.channel, { op: "close" });
        endOnServer(by, shell.terminalId);
      }
      list.remove(tab);
    },
    ...relaySideOf(list, links),
  };
}
