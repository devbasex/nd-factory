import { createClock } from "@nd-factory/core/clock";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { outdatedReply } from "../../src/app/compose.ts";
import { keepOnSwitch, keptView, saveViews, takeViews } from "../../src/sw/kept-view.ts";
import { type AppUpdate, createAppUpdate, GAP_MS, IDLE_MS, LOOK_MS, READING_MAX_MS } from "../../src/sw/update.ts";
import { MessageComposer } from "../../src/screens/local/message-composer.tsx";
import { ConfirmDialog } from "../../src/ui/confirm-dialog.tsx";
import { TextField } from "../../src/ui/text-field.tsx";
import { UpdateNotice } from "../../src/ui/update-notice.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "../support/render.tsx";

afterEach(() => {
  unmountAll();
  Reflect.deleteProperty(navigator, "locks");
});

// 取られたロックと、放されたかを覚える
function stubLocks() {
  const held = new Set<string>();
  const request = async (name: string, options: unknown, fn: () => Promise<void>) => {
    const key = `${name} ${JSON.stringify(options)}`;
    held.add(key);
    await fn();
    held.delete(key);
  };
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  return held;
}
const DRAFT = ['nd-draft {"mode":"shared"}'];
const settle = () => act(async () => {});

describe("書きかけの印", () => {
  it("手元の会話の欄は、文がある間だけロックを持ち、空に戻すと放す", async () => {
    const held = stubLocks();
    const { host } = render(<MessageComposer inputs={[]} history={() => []} online busy={false} working={false} stopped={false} now={0} delayReason="local.message.delay.unknown" terminalWaiting={false} send={() => {}} withdraw={() => {}} stop={null} stopState={null} />);
    expect([...held]).toEqual([]);
    typeInto(host.querySelector("textarea"), "続けて");
    expect([...held]).toEqual(DRAFT);
    typeInto(host.querySelector("textarea"), "");
    await settle();
    expect([...held]).toEqual([]);
  });

  it("1 行の欄は、開いたときの値のままなら持たず、欄が消えると放す", async () => {
    const held = stubLocks();
    const field = (value: string) => <TextField label="名前" value={value} onChange={() => {}} />;
    const { rerender } = render(field("acme"));
    expect([...held]).toEqual([]);
    rerender(field("acme 2"));
    expect([...held]).toEqual(DRAFT);
    rerender(<p />);
    await settle();
    expect([...held]).toEqual([]);
  });
});

describe("古い版の知らせ", () => {
  it("押しても、失うものがあれば切り替えずに理由を出す", async () => {
    const apply = vi.fn<AppUpdate["apply"]>(async () => "writing");
    const { host } = render(<UpdateNotice update={{ watch: () => () => {}, apply, apiUnreadable: () => {} }} />);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("古いバージョン");
    click(buttonNamed(host, "新しいバージョンに切り替える"));
    await settle();
    expect(host.textContent).toContain("切り替えていません");
  });
});

describe("失うものの印", () => {
  it("確認のダイアログを開いている間だけ、切り替えを止める", async () => {
    const held = stubLocks();
    const dialog = (open: boolean) => <ConfirmDialog open={open} title="消す" body="消します" confirmLabel="消す" onConfirm={() => {}} onClose={() => {}} />;
    const { rerender } = render(dialog(true));
    expect([...held]).toEqual(DRAFT);
    rerender(dialog(false));
    await settle();
    expect([...held]).toEqual([]);
  });

  it("保存して、欄の文が保存済みの値と同じになると放す", async () => {
    const held = stubLocks();
    const field = (value: string, saved: string) => <TextField label="名前" value={value} saved={saved} onChange={() => {}} />;
    const { rerender } = render(field("acme", "acme"));
    rerender(field("acme 2", "acme"));
    expect([...held]).toEqual(DRAFT);
    rerender(field("acme 2", "acme 2"));
    await settle();
    expect([...held]).toEqual([]);
  });
});

// 時刻・間隔・ロックを手で進める窓。busy に入れた名前のロックは、ほかのタブが持っているものとして取れない
function fakeApp({ switchedAt }: { switchedAt?: number } = {}) {
  let now = 1_000_000;
  let tick = () => {};
  const busy = new Set<string>();
  const post = vi.fn();
  const reload = vi.fn();
  const store = new Map<string, string>(switchedAt === undefined ? [] : [["nd-switched", JSON.stringify({ at: now - switchedAt })]]);
  const registration = Object.assign(new EventTarget(), { waiting: null as { postMessage: typeof post } | null, installing: null, update: vi.fn(async () => {}) });
  const container = Object.assign(new EventTarget(), { ready: Promise.resolve(registration) });
  // 自分の共有のロックは、読んでいる間の nd-reading だけ
  const request = async (name: string, options: { mode?: string }, fn: (lock: unknown) => unknown) => {
    if (options.mode !== "shared") return fn(busy.has(name) ? null : {});
    busy.add(name);
    await fn({});
    busy.delete(name);
  };
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = Object.assign(new EventTarget(), {
    navigator: { onLine: true, serviceWorker: container, locks: { request } },
    document: doc,
    location: { pathname: "/", reload },
    sessionStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) },
    setInterval: (fn: () => void) => ((tick = fn), 1),
    clearInterval: () => (tick = () => {}),
  });
  const update = createAppUpdate(win as never, createClock(() => now));
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  return {
    update, registration, container, win, doc, busy, post, reload, flush,
    arrive: () => void (registration.waiting = { postMessage: post }),
    // 時刻を進めて、確かめる間隔の 1 回を 2 度まわす（1 度目で読んでいる印を放す）
    async pass(ms: number) {
      now += ms;
      for (let i = 0; i < 2; i += 1) {
        tick();
        await flush();
      }
    },
  };
}

describe("自動の切り替え", () => {
  it("操作が続いている間は切り替えず、操作が無いまま待つ時間を過ぎると切り替える", async () => {
    const app = fakeApp();
    app.update.watch(() => {});
    await app.flush();
    app.arrive();
    await app.pass(IDLE_MS - 1);
    app.win.dispatchEvent(new Event("pointermove"));
    await app.pass(IDLE_MS - 1);
    expect(app.post).not.toHaveBeenCalled();
    await app.pass(1);
    expect(app.post).toHaveBeenCalledWith({ type: "activate" });
  });

  it("タブが裏に回ると、待たずに切り替える", async () => {
    const app = fakeApp();
    app.update.watch(() => {});
    await app.flush();
    app.arrive();
    app.doc.visibilityState = "hidden";
    app.doc.dispatchEvent(new Event("visibilitychange"));
    await app.flush();
    await app.pass(0);
    expect(app.post).toHaveBeenCalled();
  });

  it("読み続けていても上限で切り替え、失うものがある間は上限を過ぎても切り替えない", async () => {
    const app = fakeApp();
    app.update.watch(() => {});
    await app.flush();
    app.arrive();
    app.busy.add("nd-draft");
    await app.pass(0);
    app.win.dispatchEvent(new Event("keydown"));
    await app.pass(READING_MAX_MS);
    app.win.dispatchEvent(new Event("keydown"));
    await app.pass(0);
    expect(app.post).not.toHaveBeenCalled();
    app.busy.delete("nd-draft");
    await app.pass(0);
    expect(app.post).toHaveBeenCalled();
  });

  it("切り替えた直後に別の版が待っても、間を空けるまで切り替えない", async () => {
    const app = fakeApp({ switchedAt: 0 });
    app.update.watch(() => {});
    await app.flush();
    app.arrive();
    await app.pass(GAP_MS - 1);
    expect(app.post).not.toHaveBeenCalled();
    await app.pass(1);
    expect(app.post).toHaveBeenCalled();
  });

  it("受け持ちが替わると 1 度だけ読み直す。書きかけがあれば、終わるまで待つ", async () => {
    const app = fakeApp();
    app.update.watch(() => {});
    await app.flush();
    app.busy.add("nd-draft");
    app.container.dispatchEvent(new Event("controllerchange"));
    await app.flush();
    expect(app.reload).not.toHaveBeenCalled();
    app.busy.delete("nd-draft");
    await app.pass(0);
    expect(app.reload).toHaveBeenCalledTimes(1);
  });

  it("起動の途中で受け持ちが替わったタブも、見張りを始めると読み直す", async () => {
    const app = fakeApp();
    Object.assign(app.container, { controller: {} });
    app.update.watch(() => {});
    await app.pass(0);
    expect(app.reload).toHaveBeenCalledTimes(1);
  });

  it("表示へ戻らないタブも間を空けて新しい版を探し、探せなくても今の版で続ける", async () => {
    const app = fakeApp();
    app.registration.update.mockRejectedValue(new Error("offline"));
    const stop = app.update.watch(() => {});
    await app.flush();
    app.doc.visibilityState = "hidden";
    await app.pass(LOOK_MS);
    await app.pass(LOOK_MS);
    expect(app.registration.update).toHaveBeenCalledTimes(2);
    expect(app.reload).not.toHaveBeenCalled();
    stop();
    await app.pass(LOOK_MS);
    expect(app.registration.update).toHaveBeenCalledTimes(2);
  });

  it("API の応答を読めず、新しい版が待っているときだけ知らせる", async () => {
    const app = fakeApp();
    const onStale = vi.fn();
    app.update.watch(onStale);
    await app.flush();
    app.update.apiUnreadable();
    expect(onStale).not.toHaveBeenCalled();
    app.arrive();
    app.update.apiUnreadable();
    expect(onStale).toHaveBeenCalled();
  });
});

describe("切り替えをまたいで残す見え方", () => {
  it("同じ画面でだけ 1 度返し、その後の読み直しでは返さない", () => {
    const store = new Map<string, string>();
    const win = { location: { pathname: window.location.pathname }, sessionStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) } };
    const stop = keepOnSwitch("mode", () => "machine");
    saveViews(win, 5);
    stop();
    expect(takeViews(win)).toBe(5);
    expect(keptView("mode")).toBe("machine");
    expect(keptView("mode")).toBeNull();
    expect(takeViews(win)).toBe(5);
    expect(keptView("mode")).toBeNull();

    saveViews({ ...win, location: { pathname: "/ほか" } }, 6);
    takeViews(win);
    expect(keptView("mode")).toBeNull();
  });
});

describe("この版では API が動かないことの見分け", () => {
  const reply = (status: number, reason: string) => ({ kind: "response", status, result: { ok: false, status: 0, reason } }) as never;
  it.each([
    [200, "response_invalid", true],
    [404, "response_invalid", true],
    [502, "response_invalid", false],
    [429, "response_invalid", false],
    [404, "not_found", false],
  ])("HTTP %i の %s は %s", (status, reason, outdated) => {
    expect(outdatedReply(reply(status, reason))).toBe(outdated);
  });
});
