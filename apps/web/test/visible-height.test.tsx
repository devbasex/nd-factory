// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { useVisibleHeight } from "../src/ui/visible-height.ts";
import { render, unmountAll } from "./support/render.tsx";

// 会話の入力欄の高さの上限に使う、見えている高さ（#883）

function Probe() {
  useVisibleHeight();
  return null;
}
const height = () => document.documentElement.style.getPropertyValue("--nd-visible-height");

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it("キーボードが出て見えている高さが減ると、その高さを渡し、指の拡大では変えず、欄が無くなれば外す", () => {
  const viewport = Object.assign(new EventTarget(), { height: 780, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  render(<Probe />);
  expect(height()).toBe("780px");
  const resize = (to: { height: number; scale: number }) => {
    Object.assign(viewport, to);
    viewport.dispatchEvent(new Event("resize"));
  };
  resize({ height: 420, scale: 1 });
  expect(height()).toBe("420px");
  resize({ height: 210, scale: 2 });
  expect(height()).toBe("420px");
  unmountAll();
  expect(height()).toBe("");
});
