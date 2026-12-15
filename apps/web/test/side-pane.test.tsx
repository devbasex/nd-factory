// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SideControls } from "../src/screens/frame/side-controls.tsx";
import { savedSidePane, SIDE_PANE_KEY, useSidePane } from "../src/screens/frame/side-pane.ts";
import { NO_FEED } from "../src/screens/local/session-feed.ts";
import { SIDE_WIDTH } from "../src/ui/side-width.ts";
import tokens from "../src/ui/tokens.json" with { type: "json" };
import { click, render, unmountAll } from "./support/render.tsx";

// 左ペインの開閉と幅（docs/nd-factory/detail/web-routes.md の「左ペインの開閉と幅」）。ドラッグと並べ方は e2e/side-pane.spec.ts が見る

afterEach(() => {
  unmountAll();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function Pane({ paned = true }: { paned?: boolean }) {
  const pane = useSidePane();
  return (
    <>
      <div className="nd-side">
        <SideControls open={pane.open} toggle={pane.toggle} paned={paned} feed={NO_FEED} teamId={null} owned={[]} />
        <button type="button" data-inside="" onClick={() => pane.setWidth(320)} />
      </div>
      <p>{`${pane.open} ${pane.width}`}</p>
    </>
  );
}
const toggleOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-part="side-toggle"]')!;
const shown = (host: HTMLElement) => host.querySelector("p")!.textContent;
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { key: "b", bubbles: true, cancelable: true, ...init });
  act(() => void window.dispatchEvent(event));
  return event.defaultPrevented;
};

describe("端末に覚えた値", () => {
  const read = (value: string | null) => savedSidePane(() => ({ getItem: () => value, setItem: () => {} }));

  it("無い・壊れた・読めない値は、開いた既定の幅にする", () => {
    const initial = { open: true, width: 270 };
    expect([read(null), read("{"), read("null"), read('{"open":"no","width":"1"}')]).toEqual([initial, initial, initial, initial]);
    expect(
      savedSidePane(() => {
        throw new Error("使えない");
      }),
    ).toEqual(initial);
  });

  it("範囲の外の幅は、下限と上限に収める", () => {
    expect([read('{"open":false,"width":1}'), read('{"open":true,"width":9999}')]).toEqual([
      { open: false, width: 200 },
      { open: true, width: 480 },
    ]);
  });

  it("既定の幅は、見た目の値と同じ", () => {
    expect(tokens.size.side.$value).toBe(`${SIDE_WIDTH.default}px`);
  });
});

describe("開閉の操作", () => {
  it("閉じている間だけ「新しいセッション」を並べ、開閉と幅を描き直しの後も保つ", () => {
    const { host } = render(<Pane />);
    expect(host.querySelector('[data-part="side-new-session"]')).toBeNull();
    click(host.querySelector("[data-inside]"));
    expect(toggleOf(host).getAttribute("aria-label")).toBe("左ペインを閉じる");
    click(toggleOf(host));
    expect(toggleOf(host).getAttribute("aria-label")).toBe("左ペインを開く");
    expect(host.querySelector('[data-part="side-new-session"]')).not.toBeNull();
    unmountAll();
    expect(shown(render(<Pane />).host)).toBe("false 320");
  });

  it("Ctrl B で開閉し、閉じるときは左ペインの中のフォーカスをボタンへ移す。macOS では ⌘B だけを取る", () => {
    const { host } = render(<Pane />);
    host.querySelector<HTMLElement>("[data-inside]")!.focus();
    expect(press({ metaKey: true })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(true);
    expect([shown(host), document.activeElement === toggleOf(host)]).toEqual(["false 270", true]);
    // 閉じている間だけの「新しいセッション」から開いても、フォーカスを失わない
    host.querySelector<HTMLElement>('[data-part="side-new-session"]')!.focus();
    press({ ctrlKey: true });
    expect([shown(host), document.activeElement === toggleOf(host)]).toEqual(["true 270", true]);
    press({ ctrlKey: true });
    unmountAll();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const mac = render(<Pane />).host;
    expect([press({ ctrlKey: true }), shown(mac)]).toEqual([false, "false 270"]);
    expect([press({ metaKey: true }), shown(mac)]).toEqual([true, "true 270"]);
  });

  it("左ペインを横に並べない幅では、キーを取らず、何も覚えない", () => {
    const { host } = render(<Pane paned={false} />);
    expect([press({ ctrlKey: true }), shown(host), window.localStorage.getItem(SIDE_PANE_KEY)]).toEqual([false, "true 270", null]);
  });
});
