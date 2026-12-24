import { withDatabase } from "./database.ts";

// 拡張機能の窓で本人が許したオリジンを、足した nd-factory のオリジンごとに覚える。この中の頼みなら、次からは窓を出さない。
// API が持つ一覧（local_browsers の origins）は、ここの代わりにしない
const STORE = "ranges";

export const allowedRange = (page: string): Promise<string[]> => withDatabase(async (db) => ((await db.get(STORE, page)) as string[] | undefined) ?? []);

export const allowRange = (page: string, origins: string[]): Promise<void> =>
  withDatabase(async (db) => {
    const tx = db.transaction(STORE, "readwrite");
    const before = ((await tx.store.get(page)) as string[] | undefined) ?? [];
    await tx.store.put([...new Set([...before, ...origins])], page);
    await tx.done;
  });

export const forgetRange = (page: string): Promise<void> => withDatabase((db) => db.delete(STORE, page));
