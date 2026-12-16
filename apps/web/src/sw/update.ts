import { type Clock, createClock } from "@nd-factory/core/clock";
import { DRAFT_LOCK } from "../ui/draft.ts";
import { saveViews, takeViews } from "./kept-view.ts";

// 新しい版を見つけて、失うものも読んでいる人も無いときに自動で切り替える。
// 切り替えると、Service Worker がどのタブの受け持ちも新しい版へ移し、どのタブも controllerchange で読み直す

/** 新しい版を探す間隔。表示へ戻らないタブも探す @internal */
export const LOOK_MS = 2 * 60_000;
/** 操作がこの長さ無ければ、読んでいる人がいないとみなす @internal */
export const IDLE_MS = 60_000;
/** 読んでいる人がいても切り替えるまでの長さ。書きかけなどの失うものは、この後も待つ @internal */
export const READING_MAX_MS = 30 * 60_000;
/** 切り替えた後、次に切り替えるまでに空ける長さ。配信が 2 つの版を交互に返しても、読み直しを繰り返さない @internal */
export const GAP_MS = 3 * 60_000;
// 切り替えてよいかを確かめる間隔
const CHECK_MS = 5_000;

// 表示していて、操作が続いているタブが共有で持つロック。ほかのタブで読んでいる間も切り替えない
const READING_LOCK = "nd-reading";
const USES = ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"] as const;

type UpdateResult = "switching" | "writing";

export type AppUpdate = {
  // 新しい版への切り替えを始める。この版では API が動かず、新しい版が待っていると onStale を呼ぶ。返す関数で止める
  watch(onStale: () => void): () => void;
  // 利用者が押したとき。読んでいるかを見ずに、失うものがどのタブにも無いときだけ切り替える
  apply(): Promise<UpdateResult>;
  // この版では API の応答を読めなかった
  apiUnreadable(): void;
};

type UpdateWindow = Pick<Window, "addEventListener" | "removeEventListener" | "setInterval" | "clearInterval"> & {
  navigator: { onLine: boolean; serviceWorker?: ServiceWorkerContainer; locks: Pick<LockManager, "request"> };
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  location: Pick<Location, "reload" | "pathname">;
  sessionStorage: Pick<Storage, "getItem" | "setItem">;
};

export function createAppUpdate(win: UpdateWindow, clock: Clock = createClock()): AppUpdate {
  const container = win.navigator.serviceWorker;
  const { locks } = win.navigator;
  const switchedAt = takeViews(win);
  // 起動の途中に替わると controllerchange を受け取れないので、組んだときの受け持ちを覚える
  const first = container?.controller;
  let registration: ServiceWorkerRegistration | undefined;
  let unreadable = false;
  let notify = () => {};

  // 失うものがどのタブにも無いときだけ run を呼ぶ。待ちの列に並ぶと後から始まる書きかけのロックを塞ぐので、空いていなければやめる
  const whenFree = (run: () => void | Promise<void>): Promise<boolean> =>
    locks.request(DRAFT_LOCK, { ifAvailable: true }, async (lock) => {
      if (lock !== null) await run();
      return lock !== null;
    });
  const activate = () => registration?.waiting?.postMessage({ type: "activate" });
  const tellStale = () => {
    if (unreadable && registration?.waiting) notify();
  };
  // 探せない・入れられないときは、今の版で使い続け、次の回に探す
  const look = () => void registration?.update().catch(() => {});

  return {
    watch(onStale) {
      if (container === undefined) return () => {};
      notify = onStale;
      const stop = new AbortController();
      const { signal } = stop;
      let usedAt = clock.epochMs();
      let lookedAt = usedAt;
      let waitingSince: number | null = null;
      let taken = container.controller !== first;
      let reloading = false;
      let stopReading: (() => void) | null = null;

      const visible = () => win.document.visibilityState === "visible";
      const markReading = () => {
        const reading = visible() && clock.epochMs() - usedAt < IDLE_MS;
        if (reading === (stopReading !== null)) return;
        if (!reading) {
          stopReading?.();
          stopReading = null;
          return;
        }
        const done = new Promise<void>((resolve) => (stopReading = resolve));
        locks.request(READING_LOCK, { mode: "shared" }, () => done).catch(() => {});
      };
      const used = () => {
        usedAt = clock.epochMs();
        markReading();
      };

      const reload = () => {
        if (reloading) return;
        reloading = true;
        saveViews(win, clock.epochMs());
        win.location.reload();
      };
      const proceed = async () => {
        // 受け持ちはもう新しい版なので、このタブも読み直す。切り替えの途中で書き始めた文があれば、終わるまで待つ
        if (taken) return void (await whenFree(reload));
        // つながらない間に読み直すと、端末に写しの無い中身を失う
        if (!registration?.waiting || !win.navigator.onLine) return;
        const now = clock.epochMs();
        waitingSince ??= now;
        if (switchedAt !== null && now - switchedAt < GAP_MS) return;
        if (now - waitingSince >= READING_MAX_MS) return void (await whenFree(activate));
        await whenFree(() => locks.request(READING_LOCK, { ifAvailable: true }, (lock) => (lock === null ? undefined : activate())));
      };
      const check = () => {
        markReading();
        if (!signal.aborted) void proceed().catch(() => {});
      };

      container.addEventListener("controllerchange", () => ((taken = true), check()), { signal });
      for (const name of USES) win.addEventListener(name, used, { signal, capture: true, passive: true });
      win.document.addEventListener(
        "visibilitychange",
        () => {
          // 表示へ戻った人は、これから読む。裏に回ったら、すぐに切り替えを試す
          if (visible()) {
            used();
            look();
          }
          check();
        },
        { signal },
      );
      const timer = win.setInterval(() => {
        if (clock.epochMs() - lookedAt >= LOOK_MS) {
          lookedAt = clock.epochMs();
          look();
        }
        check();
      }, CHECK_MS);
      signal.addEventListener("abort", () => {
        win.clearInterval(timer);
        stopReading?.();
      });
      markReading();

      void container.ready.then((found) => {
        if (signal.aborted) return;
        registration = found;
        const installed = () => (tellStale(), check());
        const follow = () => found.installing?.addEventListener("statechange", installed, { signal });
        found.addEventListener("updatefound", follow, { signal });
        follow();
        installed();
      });
      return () => stop.abort();
    },
    async apply() {
      return (await whenFree(activate)) ? "switching" : "writing";
    },
    apiUnreadable() {
      if (!unreadable) look();
      unreadable = true;
      tellStale();
    },
  };
}
