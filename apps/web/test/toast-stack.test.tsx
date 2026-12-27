// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLocation } from "react-router";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { createSystemMessages, type SystemMessage, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { NOTICE_MS, ToastStack } from "../src/ui/toast-stack.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// システムメッセージのトースト（#2224）。時間は偽の時計で進める

const message = (kind: string, over: Partial<SystemMessage> = {}): SystemMessage => ({ scope: "pc-1", kind, mark: kind, style: "action", title: "acme-pc", text: `文 ${kind}`, record: { lines: [], targets: [] }, ...over });
const updated = message("update", { style: "notice", text: "更新しました" });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  window.localStorage.clear();
});

let place: unknown;
function Place() {
  place = useLocation().state;
  return null;
}

/** フィーチャートグル message_history。既定は、読めていないのと同じ Off */
let flags = new Map<string, boolean>();
afterEach(() => void (flags = new Map()));

function open(...messages: SystemMessage[]) {
  const store = createSystemMessages();
  const { host } = render(
    <SystemMessagesContext value={store}>
      <button type="button" id="before" />
      <Place />
      <FeatureFlagsContext value={flags}>
        <ToastStack />
      </FeatureFlagsContext>
    </SystemMessagesContext>,
  );
  const sync = (...next: SystemMessage[]) => act(() => store.sync(["pc-1"], next));
  sync(...messages);
  const toast = (kind: string) => host.querySelector<HTMLElement>(`[data-message="${kind}"]`);
  return { host, sync, toast, kinds: () => [...host.querySelectorAll("[data-message]")].map((e) => e.getAttribute("data-message")) };
}
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const closeOf = (toast: HTMLElement | null) => toast!.querySelector<HTMLButtonElement>('[data-part="toast-close"]')!;

describe("ToastStack", () => {
  it("出すものが無ければ何も描かない", () => {
    expect(open().host.querySelector('[data-part="toasts"]')).toBeNull();
  });

  it("対処が要るものは時間では消えず、閉じると消える", () => {
    const { toast } = open(message("collector"));
    pass(NOTICE_MS * 100);
    expect(toast("collector")).not.toBeNull();
    click(closeOf(toast("collector")));
    expect(toast("collector")).toBeNull();
  });

  it("対処が要らないものは数秒で消え、読み直しても同じ出来事では出さない", () => {
    const { toast, sync } = open(updated);
    pass(NOTICE_MS - 1);
    expect(toast("update")).not.toBeNull();
    pass(1);
    expect(toast("update")).toBeNull();
    sync(updated);
    expect(toast("update")).toBeNull();
  });

  it("フォーカスかポインターがある間は消えず、離れてから数え直す", () => {
    const { host, toast } = open(updated);
    act(() => closeOf(toast("update")).focus());
    pass(NOTICE_MS * 2);
    expect(toast("update")).not.toBeNull();
    act(() => host.querySelector<HTMLElement>("#before")!.focus());
    act(() => void toast("update")!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
    pass(NOTICE_MS * 2);
    expect(toast("update")).not.toBeNull();
    act(() => void toast("update")!.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
    pass(NOTICE_MS);
    expect(toast("update")).toBeNull();
  });

  it("進んでいるものは同じトーストの文を書き替え、終わったら結果に替わる", () => {
    const underway = message("update", { mark: "underway", style: "progress", text: "取得しています" });
    const { host, toast, sync } = open(underway);
    const first = toast("update");
    sync({ ...underway, text: "置き換えています" });
    expect(toast("update")).toBe(first);
    expect(first!.textContent).toContain("置き換えています");
    sync(updated);
    expect(host.querySelectorAll("[data-message]")).toHaveLength(1);
    expect(toast("update")!.dataset["style"]).toBe("notice");
  });

  it("対処が要るものから 3 件まで出し、残りは「ほか N 件」を押すと全部出す", () => {
    const { host, kinds } = open(updated, message("a"), message("b"), message("c"), message("d"));
    expect(kinds()).toEqual(["a", "b", "c"]);
    click(buttonNamed(host, "ほか 2 件"));
    expect(kinds()).toEqual(["a", "b", "c", "d", "update"]);
    click(buttonNamed(host, "まとめて表示"));
    expect(kinds()).toEqual(["a", "b", "c"]);
  });

  it("履歴のトグルが On なら、「ほか N 件」は履歴を開き、期限のある問いだけを残して、出ていたものを閉じる", () => {
    flags = new Map([["message_history", true]]);
    const { host, kinds } = open(updated, message("a"), message("b"), message("c"), message("ask", { first: true }));
    expect(kinds()).toEqual(["ask", "a", "b"]);
    const more = buttonNamed(host, "ほか 2 件")!;
    expect(more.hasAttribute("aria-expanded")).toBe(false);
    click(more);
    expect(kinds()).toEqual(["ask"]);
    // パネルの配置の無い所では、1 つのページで開く
    expect(place).toMatchObject({ messages: true });
  });

  it("まとめて隠れている間は、消えるまでの時間を数えない", () => {
    const { host, toast } = open(updated, message("a"), message("b"), message("c"));
    pass(NOTICE_MS * 2);
    click(buttonNamed(host, "ほか 1 件"));
    expect(toast("update")).not.toBeNull();
  });

  it("対処が要るものは alert、ほかは status で伝え、まとめて開き直しても 2 度伝えない", () => {
    const { host, toast } = open(updated, message("a"), message("b"));
    expect(toast("a")!.querySelector('[role="alert"]')!.textContent).toContain("文 a");
    expect(toast("update")!.querySelector('[role="status"]')!.textContent).toContain("更新しました");
    unmountAll();
    const many = open(message("a"), message("b"), message("c"), message("d"));
    for (const name of ["ほか 1 件", "まとめて表示", "ほか 1 件"]) click(buttonNamed(many.host, name));
    expect(many.toast("d")!.querySelector('[role="alert"]')).toBeNull();
    expect(host.isConnected).toBe(false);
  });

  it("出てもフォーカスを動かさず、キーボードで閉じると次のトースト、無くなれば元の要素へ戻す", () => {
    const { host, toast, sync } = open();
    const before = host.querySelector<HTMLElement>("#before")!;
    act(() => before.focus());
    sync(message("a"), message("b"));
    expect(document.activeElement).toBe(before);
    act(() => closeOf(toast("a")).focus());
    act(() => void closeOf(toast("a")).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(closeOf(toast("b")));
    click(closeOf(toast("b")));
    expect(document.activeElement).toBe(before);
  });
});
