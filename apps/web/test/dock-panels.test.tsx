// @vitest-environment jsdom
import { act, startTransition, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { type Location, type Navigator, Router } from "react-router";
import { afterEach, expect, it } from "vitest";
import { type DockPanels, useDockPanels } from "../src/screens/frame/dock-places.ts";

// 会話の横のパネルの場所を覚える部品（docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」）が、URL の移動とほかの更新が重なっても移った先を出すこと

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TALK = "/m/mch_1/c/dev-0/sessions/organizer-1";
const at = (pathname: string, search = ""): Location => ({ pathname, search, hash: "", state: null, key: `${pathname}${search}` });
const navigator: Navigator = { createHref: () => "", go: () => {}, push: () => {}, replace: () => {} };

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

it("進捗を開く更新が済む前に依頼の行を開いても、その依頼を出す", async () => {
  let panels!: DockPanels;
  let move!: (to: Location) => void;
  function Probe() {
    panels = useDockPanels(true);
    return null;
  }
  function App() {
    const [location, setLocation] = useState(at("/approvals"));
    move = setLocation;
    return (
      <Router location={location} navigator={navigator}>
        <Probe />
      </Router>
    );
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(<App />));

  await act(async () => {
    // 後回しになる更新を残したまま、URL を先に移す
    startTransition(() => panels.offer(TALK));
    flushSync(() => move(at("/approvals", "?item=approval%3Aa1")));
  });

  expect(panels.places.details["waiting:approval:a1"]?.search).toBe("?item=approval%3Aa1");
});
