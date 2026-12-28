import { useSyncExternalStore } from "react";
import type { SessionIds, TerminalPanelId } from "../../ui/panels.ts";
import { sessionFilesOf } from "./editor-connection.ts";
import type { SessionTerminals } from "./terminal-tabs.ts";

// 開いているターミナルのタブの、すべてのセッションをまとめた一覧（docs/nd-factory/terminal-panel.md の「開く場所と数」）。
// パネルの配置（screens/frame/layout-sync.ts）が、この一覧に合わせてタブを出し入れする。シェルの状態は、セッションごとの置き場（terminal-tabs.ts）が持つ

/** タブ 1 つ。number は題（「ターミナル 1」）の番号で、talk は開いたときに見ていた会話 */
export type TerminalRow = { readonly id: TerminalPanelId; readonly number: number; readonly talk: SessionIds; readonly terminals: SessionTerminals };

/** raised は、最後に開くか選んで前に出したタブと、その回数。isLimited は、8 つあって新しく開けず、開いているタブを出したか */
type TerminalList = { readonly rows: readonly TerminalRow[]; readonly raised: { readonly id: TerminalPanelId; readonly count: number; readonly isLimited: boolean } | null };

let list: TerminalList = { rows: [], raised: null };
// タブの id の通し番号。閉じたタブの id を使い回さない
let serial = 0;
const watchers = new Set<() => void>();
// 変化を受けているセッションの置き場
const watched = new Set<SessionTerminals>();

function setList(part: Partial<TerminalList>): void {
  list = { ...list, ...part };
  for (const notify of watchers) notify();
}

/** 置き場から消えたタブ（閉じた・セッションの削除・サインアウト）を、一覧からも外す */
function watch(terminals: SessionTerminals): void {
  if (watched.has(terminals)) return;
  watched.add(terminals);
  const stop = terminals.subscribe(() => {
    const { tabs } = terminals.getState();
    const rows = list.rows.filter((row) => row.terminals !== terminals || tabs.some(({ number }) => number === row.number));
    if (rows.length !== list.rows.length) setList({ rows });
    if (tabs.length > 0) return;
    stop();
    watched.delete(terminals);
  });
}

/** タブを前に出す */
export const raiseTerminal = (id: TerminalPanelId, isLimited = false): void => setList({ raised: { id, count: (list.raised?.count ?? 0) + 1, isLimited } });

/** その会話のセッションで、新しいターミナルのタブを開く。8 つあれば、最後に開いたタブを前に出す */
export function openTerminalPanel(talk: SessionIds): void {
  const { terminals } = sessionFilesOf({ machine_id: talk.machine_id, session_id: talk.container_id });
  const number = terminals.add();
  if (number === null) {
    const last = list.rows.findLast((row) => row.terminals === terminals);
    if (last !== undefined) raiseTerminal(last.id, true);
    return;
  }
  watch(terminals);
  serial += 1;
  const id: TerminalPanelId = `terminal:${serial}`;
  setList({ rows: [...list.rows, { id, number, talk, terminals }] });
  raiseTerminal(id);
}

/** タブを閉じ、シェルを終える */
export function closeTerminalPanel(id: TerminalPanelId): void {
  const row = list.rows.find((one) => one.id === id);
  row?.terminals.close(row.number);
}

/** 1 つのセッションの、開いているターミナルと、前に出ている 1 つ。1 つずつ出す幅（640 px 未満）で使う。別の PC へ移しても、コンテナの ID は変わらない */
export function terminalsOfSession({ rows, raised }: TerminalList, containerId: string): { readonly rows: readonly TerminalRow[]; readonly front: TerminalRow | undefined } {
  const own = rows.filter(({ talk }) => talk.container_id === containerId);
  return { rows: own, front: own.find(({ id }) => id === raised?.id) ?? own.at(-1) };
}

const subscribe = (notify: () => void): (() => void) => {
  watchers.add(notify);
  return () => void watchers.delete(notify);
};

/** すべてのセッションの、開いているターミナルのタブ */
export const useTerminalPanels = (): TerminalList => useSyncExternalStore(subscribe, () => list);
