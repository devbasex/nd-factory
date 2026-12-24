import { LOCAL_BROWSER_PREFIX, localBrowserCodec, type LocalBrowserRow } from "@nd-factory/contracts/rows/users";
import type { Db } from "@nd-factory/core/db";
import { type Loaded, loadAll } from "../projects/rows.ts";

// 登録した手元の Chrome の行の読み。接続（local/browser-connections.ts）も、つなぐ相手をここで確かめる

export const browsersOf = (db: Db, userId: string): Promise<Loaded<LocalBrowserRow>[]> => loadAll(db, localBrowserCodec, `USER#${userId}`, LOCAL_BROWSER_PREFIX, "users");
/** 本人が登録した Chrome。ほかの人の Chrome と、登録していない Chrome は undefined */
export const findOwnBrowser = async (db: Db, userId: string, id: string): Promise<Loaded<LocalBrowserRow> | undefined> => (await browsersOf(db, userId)).find((b) => b.row.local_browser_id === id);
