import { BROWSER_PRESENCE_PREFIX, browserPresenceCodec, type BrowserPresenceRow, LOCAL_BROWSER_PREFIX, localBrowserCodec, type LocalBrowserRow } from "@nd-factory/contracts/rows/users";
import type { Db } from "@nd-factory/core/db";
import { type Loaded, loadAll } from "../projects/rows.ts";

// 登録した手元の Chrome の行と、そこでフロントを開いていることの行の読み。接続（local/browser-connections.ts）も、つなぐ相手をここで確かめる

export const browsersOf = (db: Db, userId: string): Promise<Loaded<LocalBrowserRow>[]> => loadAll(db, localBrowserCodec, `USER#${userId}`, LOCAL_BROWSER_PREFIX, "users");
/** 本人が登録した Chrome。ほかの人の Chrome と、登録していない Chrome は undefined */
export const findOwnBrowser = async (db: Db, userId: string, id: string): Promise<Loaded<LocalBrowserRow> | undefined> => (await browsersOf(db, userId)).find((b) => b.row.local_browser_id === id);

/** 最後の知らせから、フロントを開いているとみなす長さ。フロントは 15 秒ごとに知らせるので、2 回の失敗までは開いているとみなす */
const PRESENCE_MS = 50_000;
/** 選ばれた Chrome がつなぐのを待つ長さ。過ぎたら、選んだことは無かったことにする */
const CHOICE_MS = 60_000;

/** 本人の Chrome で、フロントを開いていることの行。閉じた後の行も含む */
export const presencesOf = (db: Db, userId: string): Promise<Loaded<BrowserPresenceRow>[]> => loadAll(db, browserPresenceCodec, `USER#${userId}`, BROWSER_PRESENCE_PREFIX, "users");

/** 今の状態。フロントを開いていなければ closed */
export const presenceState = (row: BrowserPresenceRow | undefined, nowMs: number): BrowserPresenceRow["state"] | "closed" => (row === undefined || nowMs - Date.parse(row.seen_at) >= PRESENCE_MS ? "closed" : row.state);

/** 本人がこの Chrome でつなぐと選び、まだ待っている接続。無ければ null */
export function pendingChoice(row: BrowserPresenceRow | undefined, nowMs: number): NonNullable<BrowserPresenceRow["choice"]> | null {
  const choice = row?.choice ?? null;
  return choice === null || nowMs - Date.parse(choice.chosen_at) >= CHOICE_MS ? null : choice;
}
