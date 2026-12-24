import { type IDBPDatabase, openDB } from "idb";

/** 拡張機能の IndexedDB。keys は鍵の組（keys.ts）、ranges は許した範囲（ranges.ts） */
export async function withDatabase<T>(run: (db: IDBPDatabase) => Promise<T>): Promise<T> {
  const db = await openDB("nd-browser-extension", 2, {
    // 前の版で作った鍵の組は残す
    upgrade: (created, before) => {
      if (before < 1) created.createObjectStore("keys");
      created.createObjectStore("ranges");
    },
  });
  try {
    return await run(db);
  } finally {
    db.close();
  }
}
