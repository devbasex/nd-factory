import type { Page } from "@playwright/test";

/** 新しい版が待っている体にする。API の応答をこの版で読めなければ、古い版の知らせが出る。Service Worker の登録をブラウザーの手前で差し替える */
export async function stubUpdateWaiting(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const registration = Object.assign(new EventTarget(), { waiting: { postMessage: () => {} }, installing: null, update: async () => {} });
    const container = Object.assign(new EventTarget(), {
      controller: null,
      ready: Promise.resolve(registration),
      register: async () => registration,
      getRegistration: async () => registration,
    });
    Object.defineProperty(navigator, "serviceWorker", { value: container, configurable: true });
  });
}
