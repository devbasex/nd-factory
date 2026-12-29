import type { Page } from "@playwright/test";

// 端末のデータベース（IndexedDB の nd-device）を、フロントの外から読む e2e の部品

/** 端末のデータベースにある写しの種類（写しごとに 1 つ）。データベースか保存先がまだ無ければ空 */
export const snapshotKinds = (page: Page): Promise<string[]> =>
  page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "nd-device")) return [];
    return new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("nd-device");
      open.onerror = () => reject(open.error ?? new Error("開けない"));
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("snapshots")) {
          db.close();
          resolve([]);
          return;
        }
        const rows = db.transaction("snapshots").objectStore("snapshots").getAll();
        rows.onerror = () => {
          db.close();
          reject(rows.error ?? new Error("読めない"));
        };
        rows.onsuccess = () => {
          db.close();
          resolve((rows.result as { kind: string }[]).map((row) => row.kind));
        };
      };
    });
  });

/** その種類の写しの数 */
export const snapshotCount = async (page: Page, kind: string): Promise<number> => (await snapshotKinds(page)).filter((k) => k === kind).length;

/** ダミーの mode の送り手が、送った順に残した書き込みの対象の ID（src/dummy/device.ts の data-nd-sent） */
export const sentIds = (page: Page): Promise<string[]> =>
  page.evaluate(() => JSON.parse(document.documentElement.dataset["ndSent"] ?? "[]") as string[]);
