import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { isPaneId, type PaneId, type SessionIds } from "../../ui/panels.ts";

// 読み込み直した後にターミナルを続きから使うための記録（docs/nd-factory/terminal-panel-reload.md の「残すもの」）。このブラウザーのタブの sessionStorage に、1 つの値で置く。
// 平文なので、セッションの名前・入力・出力を入れない。項目を足すときは、先に設計書を直す

/** @internal */
export const TERMINAL_RECORD_KEY = "nd.terminals";
/** 形を変えたら上げる。版の違う記録は、使わずに消す */
const VERSION = 1;
/** 読み込み直す前のページがロックを手放すのを待つ長さ。過ぎたら、複製したタブとして扱う（決め方は設計書の「待つ長さ」） */
const TERMINAL_CLAIM_WAIT_MS = 2_000;

/** タブ 1 つ。並び順は配列の順。pane は、まだパネルの配置に置いていなければ null。isFront は、前に出ていたか */
export type KeptTerminal = SessionIds & { readonly number: number; readonly pane: PaneId | null; readonly isFront: boolean; readonly terminal_id: string };
type Stored = { readonly version: typeof VERSION; readonly owner: string; readonly mark: string; readonly tabs: readonly KeptTerminal[] };
type RecordStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const isKept = (value: unknown): value is KeptTerminal => {
  const tab = value as Partial<Record<keyof KeptTerminal, unknown>> | null;
  if (typeof tab !== "object" || tab === null) return false;
  const { number, pane, isFront, ...ids } = tab;
  const isPlaced = pane === null || (typeof pane === "string" && isPaneId(pane));
  return Number.isInteger(number) && isPlaced && typeof isFront === "boolean" && [ids.machine_id, ids.container_id, ids.session_id, ids.terminal_id].every((id) => typeof id === "string");
};

function readStored(storage: RecordStorage): Stored | null {
  try {
    const value = JSON.parse(storage.getItem(TERMINAL_RECORD_KEY) ?? "null") as Partial<Stored> | null;
    const isValid = value?.version === VERSION && typeof value.owner === "string" && typeof value.mark === "string" && Array.isArray(value.tabs) && value.tabs.every(isKept);
    return isValid ? (value as Stored) : null;
  } catch {
    return null;
  }
}

/** 記録があるか。中身は確かめない */
export function hasTerminalRecord(storage: RecordStorage): boolean {
  try {
    return storage.getItem(TERMINAL_RECORD_KEY) !== null;
  } catch {
    return false;
  }
}

export function forgetTerminalRecord(storage: Pick<Storage, "removeItem">): void {
  try {
    storage.removeItem(TERMINAL_RECORD_KEY);
  } catch {
    // 使えない置き場には、記録も無い
  }
}

/** ページの印のロックを、ページが無くなるまで持つ。signal が止めるまでに取れなければ偽 */
const holdMark = (locks: LockManager, mark: string, signal?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    const hold = (): Promise<never> => {
      resolve(true);
      return new Promise(() => {});
    };
    locks.request(`nd-terminals:${mark}`, signal === undefined ? {} : { signal }, hold).catch(() => resolve(false));
  });

export type TerminalRecord = ReturnType<typeof createTerminalRecord>;

/** owner の記録の置き場 */
export function createTerminalRecord(storage: RecordStorage, locks: LockManager, owner: string) {
  // このページがロックを持つ印。まだ持っていなければ null
  let mark: string | null = null;
  return {
    /** 前のページの記録を引き継ぐ。無いか、別の利用者のものか、元のページがまだ使っていれば、この側の写しを消して空を返す */
    async claim(): Promise<readonly KeptTerminal[]> {
      const stored = readStored(storage);
      if (stored !== null && stored.owner === owner && (await holdMark(locks, stored.mark, AbortSignal.timeout(TERMINAL_CLAIM_WAIT_MS)))) {
        mark = stored.mark;
        return stored.tabs;
      }
      forgetTerminalRecord(storage);
      return [];
    },
    write(tabs: readonly KeptTerminal[]): void {
      if (tabs.length === 0) return forgetTerminalRecord(storage);
      if (mark === null) {
        mark = newIdempotencyKey(createClock());
        void holdMark(locks, mark);
      }
      try {
        storage.setItem(TERMINAL_RECORD_KEY, JSON.stringify({ version: VERSION, owner, mark, tabs } satisfies Stored));
      } catch {
        // 置けなければ、読み込み直したときに消える。ターミナルを使うことは止めない
      }
    },
  };
}
