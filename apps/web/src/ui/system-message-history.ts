import type { Clock } from "@nd-factory/core/clock";
import { createContext, useSyncExternalStore } from "react";
import { STATE_TARGET } from "../app/device-copies.ts";
import type { ScreenDevice } from "../app/device-view.ts";
import { messageId, type MessageRecord, type MessageStyle, type SyncedMessages, type SystemMessage } from "./system-messages.ts";

// システムメッセージの履歴（docs/nd-factory/detail/system-messages.md の「システムメッセージの履歴」）。
// 出たものを、利用者ごとに暗号化した端末のデータに残す。サインアウトは端末のデータを丸ごと消すので、履歴も一緒に消える

/** 残す長さと件数。先に当たる方で消す @internal */
export const HISTORY_MS = 7 * 24 * 60 * 60 * 1000;
/** @internal */
export const HISTORY_LIMIT = 200;
const LOCK = "nd-system-message-history";

/** 同じ知らせの続きをまとめた 1 行。時刻は UTC のミリ秒 */
export type HistoryRow = {
  scope: string;
  kind: string;
  mark: string;
  style: MessageStyle;
  record: MessageRecord;
  firstAt: number;
  /** 最後に起きた時刻 */
  lastAt: number;
  count: number;
  /** 直った時刻。直っていないか、直るものでない（notice）なら null */
  resolvedAt: number | null;
  seen: boolean;
};
type Rows = readonly HistoryRow[];
type Change = (rows: Rows) => Rows;

/** 行の見分け。同じ知らせでも、消した後や「解消」の後に起きたものは別の行になる */
export const historyRowId = (row: Pick<HistoryRow, "scope" | "kind" | "firstAt">): string => `${messageId(row)}:${row.firstAt}`;

/** まとめて消せる行。直ったものと、対処の要らないもの */
export const isClearable = ({ style, resolvedAt }: Pick<HistoryRow, "style" | "resolvedAt">): boolean => style === "notice" || resolvedAt !== null;

/** 端末のデータとのつながり。reading は端末の行を読んでいる間、saved は残せている、unsaved は開いている間だけ覚えている */
export type HistoryStorage = "reading" | "saved" | "unsaved";

type Occurrence = Pick<HistoryRow, "scope" | "kind" | "mark" | "style" | "record">;

// 残すものだけを写す。題と文と部品（title・text・detail）は落とす
const occurrenceOf = ({ scope, kind, mark, style, record: { title, lines, targets } }: SystemMessage): Occurrence => ({
  scope,
  kind,
  mark,
  style,
  record: { ...(title === undefined ? {} : { title }), lines, targets },
});

const wordingOf = ({ title, lines }: MessageRecord): string => [title, ...lines].map((line) => line?.key ?? "").join(" ");
const contentOf = ({ style, record }: Pick<HistoryRow, "style" | "record">): string => JSON.stringify([style, record.title, record.lines, record.targets]);

const resolved = (row: HistoryRow, at: number): HistoryRow => (row.style === "notice" || row.resolvedAt !== null ? row : { ...row, resolvedAt: at });

/** 変わらなければ、同じ rows を返す。行は新しい順に並ぶ */
function withOccurrence(rows: Rows, next: Occurrence, isNew: boolean, at: number): Rows {
  const index = rows.findIndex((row) => messageId(row) === messageId(next));
  const last = rows[index];
  // 同じ出来事が続いている間は、段階の文だけを書き替える
  if (last !== undefined && last.mark === next.mark && last.resolvedAt === null) {
    return contentOf(last) === contentOf(next) ? rows : rows.with(index, { ...last, ...next });
  }
  // 前から出ているのに行が無いか直っているのは、消した後か、ほかのタブが先に直ったと書いた後である
  if (!isNew) return rows;
  const row: HistoryRow = { ...next, firstAt: at, lastAt: at, count: 1, resolvedAt: null, seen: false };
  if (last === undefined) return [row, ...rows];
  const isResult = last.style === "progress" && last.resolvedAt === null && next.style !== "progress";
  if (isResult) return [{ ...row, firstAt: last.firstAt }, ...rows.toSpliced(index, 1)];
  if (wordingOf(last.record) === wordingOf(next.record)) return [{ ...row, firstAt: last.firstAt, count: last.count + 1 }, ...rows.toSpliced(index, 1)];
  return [row, ...rows.with(index, resolved(last, at))];
}

function withResolved(rows: Rows, scopes: readonly string[], alive: ReadonlySet<string>, at: number): Rows {
  const next = rows.map((row) => (scopes.includes(row.scope) && !alive.has(messageId(row)) ? resolved(row, at) : row));
  return next.some((row, index) => row !== rows[index]) ? next : rows;
}

function pruned(rows: Rows, now: number): Rows {
  const kept = rows.filter(({ lastAt }) => now - lastAt <= HISTORY_MS).toSorted((a, b) => b.lastAt - a.lastAt).slice(0, HISTORY_LIMIT);
  return kept.length === rows.length && kept.every((row, index) => row === rows[index]) ? rows : kept;
}

type Device = Pick<ScreenDevice, "readSnapshot" | "remember">;

export type SystemMessageHistory = {
  /** 端末のデータを使えるようになったら渡す。渡すまでと、使えない端末では、開いている間だけ覚える。opening は、端末のデータを開いている途中か */
  attach: (device: Device | null, opening?: boolean) => void;
  /** システムメッセージの口（createSystemMessages）に渡す */
  record: (synced: SyncedMessages) => void;
  /** 新しい順。変わるまで同じ値を返す */
  snapshot: () => Rows;
  subscribe: (listener: () => void) => () => void;
  /** まだ見ていない行の数 */
  unseen: () => number;
  markSeen: () => void;
  /** 選んだ行（historyRowId）のうち、消せるものを消す。出したままのトーストは消さない。返す関数で元に戻す。消した後に届いた行は残す */
  clear: (ids: ReadonlySet<string>) => () => void;
  storage: () => HistoryStorage;
  /** @internal 端末への書き込みが終わるのを待つ */
  idle: () => Promise<void>;
};

export function createSystemMessageHistory(clock: Pick<Clock, "epochMs">): SystemMessageHistory {
  let rows: Rows = [];
  let device: Device | null = null;
  let isLoaded = false;
  let storage: HistoryStorage = "unsaved";
  // 端末にまだ書いていない変更。ほかのタブが書いた行を消さないよう、書くときに端末の今の行へ当て直す
  let pending: readonly Change[] = [];
  // 端末の行を読む前に直っていた出どころ。読んだ行を「解消」にするために覚える
  const early = new Map<string, Change>();
  let writing: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();

  const show = (next: Rows) => {
    if (next === rows) return;
    rows = next;
    for (const listener of listeners) listener();
  };

  const setStorage = (next: HistoryStorage) => {
    if (next === storage) return;
    storage = next;
    for (const listener of listeners) listener();
  };

  async function write(): Promise<void> {
    const target = device;
    if (target === null || (isLoaded && pending.length === 0)) return;
    const found = await target.readSnapshot("system-messages", STATE_TARGET);
    // 今は読めないだけなら、残したものを上書きしない。次の変更で書き直す
    if (target !== device) return;
    if (found.kind !== "value" && found.kind !== "none") return setStorage("unsaved");
    const stored = found.kind === "value" ? (found.value as { rows: Rows }).rows : [];
    const taken = [...pending];
    const settled = [...early.values()];
    const next = pruned([...taken, ...settled].reduce((before, change) => change(before), stored), clock.epochMs());
    if (next !== stored) await target.remember("system-messages", { rows: next });
    if (target !== device) return;
    pending = pending.filter((change) => !taken.includes(change));
    isLoaded = true;
    setStorage("saved");
    show(pending.reduce((before, change) => change(before), next));
    // 書いている間に届いたもの
    const late = [...early.values()].filter((change) => !settled.includes(change));
    early.clear();
    for (const change of late) apply(change);
  }

  const flush = () => {
    if (device === null) return;
    // 読めないときは、開いている間だけ覚える
    writing = writing.then(() => navigator.locks.request(LOCK, write)).catch(() => setStorage("unsaved"));
  };

  const apply = (change: Change) => {
    const next = change(rows);
    if (next === rows) return;
    // 端末のデータを使えないままでも、溜め続けない
    pending = [...pending, change].slice(-HISTORY_LIMIT);
    show(next);
    flush();
  };

  return {
    attach(next, opening = false) {
      if (next === null) setStorage(opening ? "reading" : "unsaved");
      if (next === device) return;
      // 前の端末のデータの持ち主の行を、次の持ち主へ渡さない
      if (device !== null) {
        pending = [];
        early.clear();
        show([]);
      }
      device = next;
      isLoaded = false;
      if (next !== null) setStorage("reading");
      flush();
    },
    record({ scopes, alive, shown }) {
      const at = clock.epochMs();
      const occurrences = shown.map(({ message, isNew }) => ({ next: occurrenceOf(message), isNew }));
      if (!isLoaded) for (const scope of scopes) early.set(scope, (before) => withResolved(before, [scope], alive, at));
      apply((before) => pruned(occurrences.reduce((all, { next, isNew }) => withOccurrence(all, next, isNew, at), withResolved(before, scopes, alive, at)), at));
    },
    snapshot: () => rows,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    unseen: () => rows.filter(({ seen }) => !seen).length,
    markSeen: () => apply((before) => (before.every(({ seen }) => seen) ? before : before.map((row) => ({ ...row, seen: true })))),
    clear(ids) {
      const from = device;
      const gone = rows.filter((row) => ids.has(historyRowId(row)) && isClearable(row));
      const goneIds = new Set(gone.map(historyRowId));
      // ほかのタブで、また起きて直っていない行になっていれば残す
      apply((before) => (before.some((row) => goneIds.has(historyRowId(row)) && isClearable(row)) ? before.filter((row) => !(goneIds.has(historyRowId(row)) && isClearable(row))) : before));
      return () => {
        // 端末のデータの持ち主が替わっていれば、前の持ち主の行を戻さない
        if (from !== null && from !== device) return;
        apply((before) => {
          const left = new Set(before.map(historyRowId));
          return pruned([...before, ...gone.filter((row) => !left.has(historyRowId(row)))], clock.epochMs());
        });
      };
    },
    storage: () => storage,
    idle: () => writing,
  };
}

/** ログインの間に 1 つだけ置く。枠の無い所では null */
export const SystemMessageHistoryContext = createContext<SystemMessageHistory | null>(null);

const NO_ROWS: Rows = [];
const noSubscribe = () => () => {};

/** 履歴の今の値。履歴の無い所では、空の値を返す */
export function useHistoryValue(history: SystemMessageHistory | null): { rows: Rows; storage: HistoryStorage; unseen: number } {
  const subscribe = history?.subscribe ?? noSubscribe;
  const rows = useSyncExternalStore(subscribe, history?.snapshot ?? (() => NO_ROWS));
  const storage = useSyncExternalStore(subscribe, history?.storage ?? (() => "unsaved" as const));
  return { rows, storage, unseen: history?.unseen() ?? 0 };
}
