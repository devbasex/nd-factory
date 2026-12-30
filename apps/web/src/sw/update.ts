import { type Clock, createClock } from "@nd-factory/core/clock";
import { DRAFT_LOCK, READING_LOCK } from "../ui/draft.ts";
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
/** 切り替える前に、配信の最新の版を探して端末に入れ終えるのを待つ長さ。過ぎたら、待っている版へ切り替える @internal */
export const LATEST_MS = 15_000;
/** 切り替えを頼んでから、替わるのを待つ長さ。Service Worker が設定の値を待つ上限（CONFIG_MS）より長くする @internal */
export const SWITCH_MS = 10_000;
// 切り替えてよいかを確かめる間隔
const CHECK_MS = 5_000;

// 空きの確かめを、どのタブの分も 1 つずつ行うためのロック。重なると、ほかの確かめを書きかけと取り違える
const CHECK_LOCK = "nd-switch-check";
const USES = ["pointerdown", "pointermove", "wheel", "touchmove", "keydown"] as const;

// 切り替わると読み直しで終わるので、返るのは切り替わらなかったときだけ。stuck は、頼んだのに替わらない
type UpdateResult = "writing" | "stuck";

export type AppUpdate = {
  // 新しい版への切り替えを始める。この版では API が動かず、新しい版が待っていると onStale を呼ぶ。返す関数で止める
  watch(onStale: () => void): () => void;
  // 利用者が押したとき。読んでいるかを見ずに、失うものがどのタブにも無いときだけ切り替える
  apply(): Promise<UpdateResult>;
  // この版では API の応答を読めなかった
  apiUnreadable(): void;
};

type UpdateWindow = Pick<Window, "addEventListener" | "removeEventListener" | "setInterval" | "clearInterval" | "setTimeout"> & {
  navigator: { onLine: boolean; serviceWorker?: ServiceWorkerContainer; locks: Pick<LockManager, "request"> };
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  location: Pick<Location, "reload" | "pathname">;
  sessionStorage: Pick<Storage, "getItem" | "setItem">;
};

/** 失うものの有無を確かめ、新しい版を探し、切り替えを頼む */
function createSwitcher(win: UpdateWindow) {
  const { locks } = win.navigator;
  let registration: ServiceWorkerRegistration | undefined;
  const wait = (ms: number) => new Promise<void>((resolve) => void win.setTimeout(resolve, ms));
  return {
    wait,
    found(next: ServiceWorkerRegistration) {
      registration = next;
    },
    waiting: () => Boolean(registration?.waiting),
    // 失うものがどのタブにも無いときだけ run を呼ぶ。待ちの列に並ぶと後から始まる書きかけのロックを塞ぐので、空いていなければやめる
    whenFree: (run: () => void | Promise<void>): Promise<boolean> =>
      locks.request(CHECK_LOCK, {}, () =>
        locks.request(DRAFT_LOCK, { ifAvailable: true }, async (lock) => {
          if (lock !== null) await run();
          return lock !== null;
        }),
      ),
    // 待っている版より新しい版が配信されていれば、それが待つまで待つ。古い方へ替えると、読み直した直後にまた切り替えが要る。
    // 探せない・入れられない・時間が過ぎたときは、待っている版のままにする
    findLatest: () => {
      const search = async () => {
        await registration?.update();
        const next = registration?.installing;
        if (next) await new Promise((resolve) => next.addEventListener("statechange", resolve, { once: true }));
      };
      return Promise.race([search().catch(() => {}), wait(LATEST_MS)]);
    },
    activate: () => registration?.waiting?.postMessage({ type: "activate" }),
    // 探せない・入れられないときは、今の版で使い続け、次の回に探す
    look: () => void registration?.update().catch(() => {}),
  };
}
type Switcher = ReturnType<typeof createSwitcher>;

const isVisible = (win: UpdateWindow) => win.document.visibilityState === "visible";

/** このタブを読んでいる人がいる間、読んでいる印のロックを持つ */
function createReadingMark(win: UpdateWindow, clock: Clock) {
  let usedAt = clock.epochMs();
  let stopReading: (() => void) | null = null;
  const mark = () => {
    const reading = isVisible(win) && clock.epochMs() - usedAt < IDLE_MS;
    if (reading === (stopReading !== null)) return;
    if (!reading) {
      stopReading?.();
      stopReading = null;
      return;
    }
    const done = new Promise<void>((resolve) => (stopReading = resolve));
    win.navigator.locks.request(READING_LOCK, { mode: "shared" }, () => done).catch(() => {});
  };
  return {
    mark,
    used() {
      usedAt = clock.epochMs();
      mark();
    },
    release: () => stopReading?.(),
  };
}

/** 切り替えてよいときに、新しい版への切り替えと、替わった後の読み直しを進める。taken は、受け持ちがもう替わっているか */
function createAutoSwitch(win: UpdateWindow, clock: Clock, switcher: Switcher, { switchedAt, taken }: { switchedAt: number | null; taken: boolean }) {
  let waitingSince: number | null = null;
  let reloading = false;
  let switching = false;

  const reload = () => {
    if (reloading) return;
    reloading = true;
    saveViews(win, clock.epochMs());
    win.location.reload();
  };
  // つながらない間に読み直すと、端末に写しの無い中身を失う
  const ready = () => !taken && switcher.waiting() && win.navigator.onLine;
  // 失うものが無く、読んでいる人もいないときだけ run を呼ぶ。待つ上限を過ぎたら、読んでいるかを見ない
  const whenUnread = async (run: () => void): Promise<boolean> => {
    let ran = false;
    const go = () => ((ran = true), run());
    const overdue = waitingSince !== null && clock.epochMs() - waitingSince >= READING_MAX_MS;
    await switcher.whenFree(overdue ? go : () => win.navigator.locks.request(READING_LOCK, { ifAvailable: true }, (lock) => (lock === null ? undefined : go())));
    return ran;
  };
  return {
    take() {
      taken = true;
    },
    async proceed() {
      // 受け持ちはもう新しい版なので、このタブも読み直す。切り替えの途中で書き始めた文があれば、終わるまで待つ
      if (taken) return void (await switcher.whenFree(reload));
      if (switching || !ready()) return;
      const now = clock.epochMs();
      waitingSince ??= now;
      if (switchedAt !== null && now - switchedAt < GAP_MS) return;
      switching = true;
      try {
        if (!(await whenUnread(() => {}))) return;
        await switcher.findLatest();
        // 探す間に書き始めた文や読み始めた人があれば、次の回に任せる。頼んだ後は、替わるのを待ってから頼み直す
        if (ready() && (await whenUnread(switcher.activate))) await switcher.wait(SWITCH_MS);
      } finally {
        switching = false;
      }
    },
  };
}

export function createAppUpdate(win: UpdateWindow, clock: Clock = createClock()): AppUpdate {
  const container = win.navigator.serviceWorker;
  const switchedAt = takeViews(win);
  // 起動の途中に替わると controllerchange を受け取れないので、組んだときの受け持ちを覚える
  const first = container?.controller;
  const switcher = createSwitcher(win);
  const { whenFree, look } = switcher;
  let unreadable = false;
  let notify = () => {};
  const tellStale = () => {
    if (unreadable && switcher.waiting()) notify();
  };

  return {
    watch(onStale) {
      if (container === undefined) return () => {};
      notify = onStale;
      const stop = new AbortController();
      const { signal } = stop;
      let lookedAt = clock.epochMs();
      const reading = createReadingMark(win, clock);
      const auto = createAutoSwitch(win, clock, switcher, { switchedAt, taken: container.controller !== first });
      const check = () => {
        reading.mark();
        if (!signal.aborted) void auto.proceed().catch(() => {});
      };

      container.addEventListener("controllerchange", () => (auto.take(), check()), { signal });
      for (const name of USES) win.addEventListener(name, reading.used, { signal, capture: true, passive: true });
      win.document.addEventListener(
        "visibilitychange",
        () => {
          // 表示へ戻った人は、これから読む。裏に回ったら、すぐに切り替えを試す
          if (isVisible(win)) {
            reading.used();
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
        reading.release();
      });
      reading.mark();

      void container.ready.then((found) => {
        if (signal.aborted) return;
        switcher.found(found);
        const installed = () => (tellStale(), check());
        const follow = () => found.installing?.addEventListener("statechange", installed, { signal });
        found.addEventListener("updatefound", follow, { signal });
        follow();
        installed();
      });
      return () => stop.abort();
    },
    async apply() {
      if (!(await whenFree(() => {}))) return "writing";
      await switcher.findLatest();
      if (!(await whenFree(switcher.activate))) return "writing";
      await switcher.wait(SWITCH_MS);
      // 替わっていても、途中で書き始めた文があれば読み直しを待っている
      return (await whenFree(() => {})) ? "stuck" : "writing";
    },
    apiUnreadable() {
      if (!unreadable) look();
      unreadable = true;
      tellStale();
    },
  };
}
