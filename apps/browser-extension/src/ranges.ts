import { withDatabase } from "./database.ts";

// 拡張機能の窓で本人が「すべてのサイト」を許したことを、足した nd-factory のオリジンごとに覚える。許してあれば、次からは窓を出さない。
// 前の版は、許したオリジンの配列を置いていた。それは「すべてのサイト」を許したことにしない
const STORE = "ranges";

export const isAllowed = (page: string): Promise<boolean> => withDatabase(async (db) => (await db.get(STORE, page)) === true);

export const allow = (page: string): Promise<unknown> => withDatabase((db) => db.put(STORE, true, page));

export const forget = (page: string): Promise<void> => withDatabase((db) => db.delete(STORE, page));
