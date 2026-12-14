import { DRAFT_LOCK } from "../ui/draft.ts";

// 待っている新しい版の知らせと、利用者が押したときの切り替え。
// 切り替えると、Service Worker がどのタブの受け持ちも新しい版へ移し、どのタブも controllerchange で読み直す

type UpdateResult = "switching" | "writing";

export type AppUpdate = {
  // 新しい版が待つと呼ぶ。返す関数で止める
  watch(onWaiting: () => void): () => void;
  // 書きかけの文がどのタブにも無いときだけ切り替える
  apply(): Promise<UpdateResult>;
};

type UpdateWindow = {
  navigator: { serviceWorker?: ServiceWorkerContainer; locks: Pick<LockManager, "request"> };
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  location: Pick<Location, "reload">;
};

export function createAppUpdate(win: UpdateWindow): AppUpdate {
  const container = win.navigator.serviceWorker;
  const { locks } = win.navigator;
  return {
    watch(onWaiting) {
      if (container === undefined) return () => {};
      const stop = new AbortController();
      const { signal } = stop;
      // 受け持ちが替わるのは、どれかのタブで切り替えを押したときだけ。押した後に書き始めた文があれば、終わるまで待つ
      container.addEventListener("controllerchange", () => void locks.request(DRAFT_LOCK, () => win.location.reload()), { signal });
      void container.ready.then((registration) => {
        if (signal.aborted) return;
        const check = () => {
          if (!signal.aborted && registration.waiting !== null) onWaiting();
        };
        const follow = () => registration.installing?.addEventListener("statechange", check, { signal });
        registration.addEventListener("updatefound", follow, { signal });
        follow();
        check();
        // 開いたままのアプリは頁を移らず、ブラウザーが新しい版を探さないので、表示へ戻るたびに探す
        const look = () => {
          if (win.document.visibilityState === "visible") registration.update().catch(() => {});
        };
        win.document.addEventListener("visibilitychange", look);
        signal.addEventListener("abort", () => win.document.removeEventListener("visibilitychange", look));
      });
      return () => stop.abort();
    },
    async apply() {
      const registration = await container?.getRegistration();
      return await locks.request(DRAFT_LOCK, { ifAvailable: true }, (lock): UpdateResult => {
        if (lock === null) return "writing";
        // 待つ版が無ければ、もう有効になっている
        if (registration?.waiting) registration.waiting.postMessage({ type: "activate" });
        else win.location.reload();
        return "switching";
      });
    },
  };
}
