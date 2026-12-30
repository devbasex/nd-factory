import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import { useSyncExternalStore } from "react";
import type { RouteClient } from "../../app/operations.ts";
import type { PaneId, SessionIds, TerminalPanelId } from "../../ui/panels.ts";
import { sessionFilesOf } from "./editor-connection.ts";
import { createTerminalRecord, forgetTerminalRecord, hasTerminalRecord, type KeptTerminal, type TerminalRecord } from "./terminal-record.ts";
import type { SessionTerminals } from "./terminal-tabs.ts";

// 開いているターミナルのタブの、すべてのセッションをまとめた一覧（docs/nd-factory/terminal-panel.md の「開く場所と数」）。
// パネルの配置（screens/frame/layout-sync.ts）が、この一覧に合わせてタブを出し入れする。シェルの状態は、セッションごとの置き場（terminal-tabs.ts）が持つ。
// 一覧かタブの置き場所が変わるたびに記録（terminal-record.ts）を作り直し、読み込み直した後は、そこからタブを戻す（docs/nd-factory/terminal-panel-reload.md）

/** タブ 1 つ。number は題（「ターミナル 1」）の番号で、talk は開いたときに見ていた会話。isRestored は、読み込み直した後に戻したか */
export type TerminalRow = { readonly id: TerminalPanelId; readonly number: number; readonly talk: SessionIds; readonly terminals: SessionTerminals; readonly isRestored: boolean };

/** raised は、最後に開くか選んで前に出したタブと、その回数。isLimited は、8 つあって新しく開けず、開いているタブを出したか */
type TerminalList = { readonly rows: readonly TerminalRow[]; readonly raised: { readonly id: TerminalPanelId; readonly count: number; readonly isLimited: boolean } | null };

/** タブの置き場所。pane は、4 つのペインの形で最後にあったペインで、まだ無ければ null。isFront は、そのペインか、1 つずつ出す幅の会話で、前に出ているか */
type TerminalPlacement = { readonly pane: PaneId | null; readonly isFront: boolean };

let list: TerminalList = { rows: [], raised: null };
// タブの id の通し番号。閉じたタブの id を使い回さない
let serial = 0;
const watchers = new Set<() => void>();
// 変化を受けているセッションの置き場
const watched = new Set<SessionTerminals>();
// タブの置き場所。順は、パネルの配置の並び順
let placements: ReadonlyMap<TerminalPanelId, TerminalPlacement> = new Map();

// 記録の置き場。前のページの記録を引き継ぐまでと、記録できないブラウザーでは null で、書かない
let record: TerminalRecord | null = null;
let claiming: Promise<readonly KeptTerminal[]> | null = null;
let isDecided = false;
// 戻すかを決める前に「ターミナルを開く」を押した会話
let waiting: readonly SessionIds[] = [];

/** 読み込み直す前の記録があり、戻すかをまだ決めていないか */
const isRestoring = (): boolean => !isDecided && hasTerminalRecord(window.sessionStorage);

/** 今の一覧から、記録を作り直す。戻すかを決めるまでは、一覧が空でも前のページの記録を残す。つなぐシェルの無いタブと、別の接続に取られたタブは残さない */
function save(): void {
  if (!isDecided) return;
  record?.write(
    [...placements].flatMap(([id, { pane, isFront }]): KeptTerminal[] => {
      const row = list.rows.find((one) => one.id === id);
      const tab = row?.terminals.getState().tabs.find(({ number }) => number === row.number);
      if (row === undefined || tab === undefined || tab.terminalId === null || (tab.status.kind === "ended" && tab.status.reason === "taken")) return [];
      const { machine_id, container_id, session_id } = row.talk;
      return [{ number: row.number, pane, isFront, machine_id, container_id, session_id, terminal_id: tab.terminalId }];
    }),
  );
}

function setList(part: Partial<TerminalList>): void {
  list = { ...list, ...part };
  for (const notify of watchers) notify();
  save();
}

/** 置き場から消えたタブ（閉じた・セッションの削除・サインアウト）を、一覧からも外す。ターミナルの ID が替わったら、記録も直す */
function watch(terminals: SessionTerminals): void {
  if (watched.has(terminals)) return;
  watched.add(terminals);
  const stop = terminals.subscribe(() => {
    const { tabs } = terminals.getState();
    const rows = list.rows.filter((row) => row.terminals !== terminals || tabs.some(({ number }) => number === row.number));
    if (rows.length !== list.rows.length) setList({ rows });
    else save();
    if (tabs.length > 0) return;
    stop();
    watched.delete(terminals);
  });
}

const terminalsOf = ({ machine_id, container_id }: SessionIds): SessionTerminals => sessionFilesOf({ machine_id, session_id: container_id }).terminals;

/** 置き場に足したタブを、一覧にも足す */
function addRow(row: Omit<TerminalRow, "id">, placement: TerminalPlacement): TerminalPanelId {
  watch(row.terminals);
  serial += 1;
  const id: TerminalPanelId = `terminal:${serial}`;
  placements = new Map(placements).set(id, placement);
  setList({ rows: [...list.rows, { id, ...row }] });
  return id;
}

/** タブを前に出す */
export function raiseTerminal(id: TerminalPanelId, isLimited = false): void {
  const talk = list.rows.find((row) => row.id === id)?.talk;
  const own = new Set(list.rows.filter((row) => row.talk.container_id === talk?.container_id).map((row) => row.id));
  placements = new Map([...placements].map(([one, placement]) => [one, own.has(one) ? { ...placement, isFront: one === id } : placement]));
  setList({ raised: { id, count: (list.raised?.count ?? 0) + 1, isLimited } });
}

/** その会話のセッションで、新しいターミナルのタブを開く。8 つあれば、最後に開いたタブを前に出す。読み込み直した後は、前のタブを戻すかを決めてから開く */
export function openTerminalPanel(talk: SessionIds): void {
  if (isRestoring()) return void (waiting = [...waiting, talk]);
  const terminals = terminalsOf(talk);
  const number = terminals.add();
  if (number === null) {
    const last = list.rows.findLast((row) => row.terminals === terminals);
    if (last !== undefined) raiseTerminal(last.id, true);
    return;
  }
  raiseTerminal(addRow({ number, talk, terminals, isRestored: false }, { pane: null, isFront: true }));
}

/** 測った端末の大きさを伝える。同じペインの、まだ見えたことの無い戻したタブも、同じ大きさにする */
export function resizeTerminal(id: TerminalPanelId, size: TerminalSize): void {
  const { pane } = terminalPlacement(id);
  for (const row of list.rows) {
    const isBehind = row.isRestored && row.terminals.isUnseen(row.number) && terminalPlacement(row.id).pane === pane;
    if (row.id === id || isBehind) row.terminals.resize(row.number, size);
  }
}

/** タブを閉じ、シェルを終える */
export function closeTerminalPanel(id: TerminalPanelId): void {
  const row = list.rows.find((one) => one.id === id);
  row?.terminals.close(row.number);
}

export const terminalPlacement = (id: TerminalPanelId): TerminalPlacement => placements.get(id) ?? { pane: null, isFront: false };

/** パネルの配置の、今のタブの並び。pane が null なら（1 つのペインで出す幅）、前のペインのままにする */
export function placeTerminals(shown: readonly (TerminalPlacement & { readonly id: TerminalPanelId })[]): void {
  const next = new Map(shown.map(({ id, pane, isFront }) => [id, { pane: pane ?? terminalPlacement(id).pane, isFront }]));
  for (const [id, placement] of placements) if (!next.has(id) && list.rows.some((row) => row.id === id)) next.set(id, placement);
  placements = next;
  save();
}

/** 前のページの記録を引き継ぐ。何度呼んでも、引き継ぐのは 1 度だけ */
export function claimTerminals(owner: string | null): Promise<readonly KeptTerminal[]> {
  // Web Locks の無いブラウザーでは、複製したタブを見分けられないので、記録しない
  const locks = navigator.locks as LockManager | undefined;
  if (owner === null || locks === undefined) {
    forgetTerminalRecord(window.sessionStorage);
    return Promise.resolve([]);
  }
  const made = createTerminalRecord(window.sessionStorage, locks, owner);
  claiming ??= made.claim().then((tabs) => {
    record = isDecided ? null : made;
    return tabs;
  });
  return claiming;
}

/** 戻すタブを決めた。タブを戻して、見えていないものもすぐにつなぎ、待たせていた「ターミナルを開く」を行う */
export function restoreTerminals(client: RouteClient<"R17">, tabs: readonly KeptTerminal[]): void {
  if (isDecided) return;
  isDecided = true;
  for (const { number, pane, isFront, terminal_id, machine_id, container_id, session_id } of tabs) {
    const talk: SessionIds = { machine_id, container_id, session_id };
    const terminals = terminalsOf(talk);
    terminals.restore(number, client, terminal_id);
    addRow({ number, talk, terminals, isRestored: true }, { pane, isFront });
  }
  const asked = waiting;
  waiting = [];
  setList({});
  for (const talk of asked) openTerminalPanel(talk);
}

/** サインアウトした。記録を消し、戻している途中ならやめる。開いているタブは、置き場（forgetSessionFiles）が消す */
export function forgetTerminals(): void {
  isDecided = true;
  record = null;
  waiting = [];
  forgetTerminalRecord(window.sessionStorage);
}

/** 1 つのセッションの、開いているターミナルと、前に出ている 1 つ。1 つずつ出す幅（640 px 未満）で使う。別の PC へ移しても、コンテナの ID は変わらない */
export function terminalsOfSession({ rows, raised }: TerminalList, containerId: string): { readonly rows: readonly TerminalRow[]; readonly front: TerminalRow | undefined } {
  const own = rows.filter(({ talk }) => talk.container_id === containerId);
  return { rows: own, front: own.find(({ id }) => id === raised?.id) ?? own.find(({ id }) => terminalPlacement(id).isFront) ?? own.at(-1) };
}

const subscribe = (notify: () => void): (() => void) => {
  watchers.add(notify);
  return () => void watchers.delete(notify);
};

/** すべてのセッションの、開いているターミナルのタブ */
export const useTerminalPanels = (): TerminalList => useSyncExternalStore(subscribe, () => list);

/** 読み込み直した後、前のターミナルを戻すかをまだ決めていないか */
export const useRestoringTerminals = (): boolean => useSyncExternalStore(subscribe, isRestoring);
