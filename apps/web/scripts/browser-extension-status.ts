import { statusLines, withStore, type StoreDeps } from "./chrome-web-store.ts";

// Chrome ウェブストアに提出した拡張機能の版と状態を出す（`npm run extension:status`。docs/operations/browser-extension-store.md）

export const mainStatus = (env: Readonly<Record<string, string | undefined>>, deps: Partial<StoreDeps> = {}) =>
  withStore(env, "read", deps, async (store, out) => {
    for (const line of statusLines(await store.status())) out(line);
  });

if (import.meta.main) process.exitCode = await mainStatus(process.env);
