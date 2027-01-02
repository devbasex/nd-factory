import { createClock } from "@nd-factory/core/clock";
import { type IDBPDatabase, openDB } from "idb";
import type { NoticePress } from "./notice-messages.ts";

// 通知を押した後の段階と、開けなかった依頼の場所を、端末に残す（docs/nd-factory/detail/web-navigation.md の「通知を押したとき」）。
// Service Worker は止まるのでメモリに持たない。段階には、依頼の題・中身・ID・URL を入れない

const PRESSES_DB = "nd-notice-presses";
// 「問題を伝える」の文は 4,000 字までなので、多く残しても添えられない
const MAX_PRESSES = 3;
const UNOPENED_KEY = "url";

async function withPresses<T>(use: (db: IDBPDatabase) => Promise<T>): Promise<T> {
  const db = await openDB(PRESSES_DB, 1, {
    upgrade: (made) => {
      made.createObjectStore("presses");
      made.createObjectStore("unopened");
    },
  });
  try {
    return await use(db);
  } finally {
    db.close();
  }
}

/** 失敗の種類。例外の文は残さない */
export const failureOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

export type PressLog = { press: NoticePress; keep: () => Promise<void> };

/** 押した 1 回の記録。press を書き換えて keep を呼ぶと、呼んだ時点の段階を、前の書き込みの後に残す。残せなくても失敗にしない */
export function startPress(): PressLog {
  const press: NoticePress = { at: createClock().epochMs(), windows: null, focus: [], opened: null };
  let saved: Promise<void> = Promise.resolve();
  const keep = () => {
    const now = structuredClone(press);
    saved = saved
      .then(() =>
        withPresses(async (db) => {
          await db.put("presses", now, now.at);
          for (const old of (await db.getAllKeys("presses")).slice(0, -MAX_PRESSES)) await db.delete("presses", old);
        }),
      )
      .catch(() => {});
    return saved;
  };
  return { press, keep };
}

/** 残っている記録。古い順。読めなければ空 */
export const readPresses = (): Promise<NoticePress[]> => withPresses((db) => db.getAll("presses") as Promise<NoticePress[]>).catch(() => []);

/** どこにも開けなかった依頼の場所を残す。開けたら null を渡し、前に残したものを消す */
export const keepUnopened = (url: string | null): Promise<void> =>
  withPresses(async (db) => {
    if (url === null) await db.delete("unopened", UNOPENED_KEY);
    else await db.put("unopened", url, UNOPENED_KEY);
  }).catch(() => {});

/** 開けなかった依頼の場所を取り出して消す。2 つのページが同時に頼んでも、渡すのは 1 回だけ */
export const takeUnopened = (): Promise<string | undefined> =>
  withPresses(async (db) => {
    const tx = db.transaction("unopened", "readwrite");
    const url = (await tx.store.get(UNOPENED_KEY)) as string | undefined;
    await tx.store.delete(UNOPENED_KEY);
    await tx.done;
    return url;
  }).catch(() => undefined);

/** サインアウトで消す。次の人へ、前の人の依頼の場所を渡さない */
export const forgetPresses = (databases: IDBFactory | undefined): void => void databases?.deleteDatabase(PRESSES_DB);
