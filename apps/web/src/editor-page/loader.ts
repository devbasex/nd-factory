import { editorPageConfigSchema } from "@nd-factory/contracts/web-config";
import { startLoader } from "./loader-page.ts";
import { newLinkId } from "./protocol.ts";
import { FRAME_LINK_KEY } from "./relay-websocket.ts";

// エディターの読み込むページ（/index.html が読む loader.js）の起点。設定の値を読み、Service Worker を入れてから、中身（loader-page.ts）を始める。
// 開いた中継への入口を window に置き、VS Code の画面の WebSocket の置き換え（frame.js）が使う

async function main(win: Window & typeof globalThis): Promise<void> {
  // 枠に入れずに開いたときは何もしない（チケットを渡す親がいない）
  if (win.parent === win) return;
  const config = editorPageConfigSchema.parse(await (await win.fetch("/config.json", { cache: "no-store" })).json());
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  const loader = startLoader({
    config,
    linkId: newLinkId(),
    window,
    connect: (url, protocols) => new WebSocket(url, protocols),
    channel: (name) => new BroadcastChannel(name),
    openFrame(src) {
      const frame = document.createElement("iframe");
      frame.src = src;
      frame.allow = "clipboard-read; clipboard-write";
      Object.assign(frame.style, { border: "0", width: "100%", height: "100%", display: "block" });
      Object.assign(document.documentElement.style, { height: "100%" });
      Object.assign(document.body.style, { margin: "0", height: "100%", overflow: "hidden" });
      document.body.append(frame);
    },
  });
  (window as unknown as Record<string, unknown>)[FRAME_LINK_KEY] = loader;
}

void main(window);
