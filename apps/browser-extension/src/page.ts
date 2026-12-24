import type { ConnectionAnswer, ConnectionRequest, ExtensionAnswer, ExtensionRequest } from "@nd-factory/contracts/browser-extension";

// 足したオリジンのページに差し込むスクリプト。差し込まれたことをページの印で示し、ページからの求めと拡張機能の答えを運ぶ。
// 範囲も形も確かめない（確かめるのは background.ts）。Chrome はモジュールとして読まないので、型のほかを import しない
document.documentElement.dataset.ndBrowserExtension = chrome.runtime.getManifest().version;

const REQUEST: ExtensionRequest = { type: "nd-extension:public-key-request" };
// 答えも同じ窓に送るので、求めだけを選ぶ
const CONNECTION_REQUESTS: Record<ConnectionRequest["type"], true> = {
  "nd-extension:signature-request": true,
  "nd-extension:connect": true,
  "nd-extension:command": true,
  "nd-extension:disconnect": true,
};

// 1 つのページに 2 回差し込まれることがある。同じ頼みを 2 回送らないよう、前のものを止める
const shared = globalThis as { ndBrowserPage?: AbortController };
shared.ndBrowserPage?.abort();
const { signal } = (shared.ndBrowserPage = new AbortController());

let port: chrome.runtime.Port | undefined;
let connected: ConnectionRequest["connection_id"] | undefined;
const answer = (message: ExtensionAnswer | ConnectionAnswer) => window.postMessage(message, location.origin);

function openPort(): chrome.runtime.Port {
  const opened = chrome.runtime.connect();
  opened.onMessage.addListener((message: ConnectionAnswer) => {
    if (message.type === "nd-extension:disconnected" && message.connection_id === connected) connected = undefined;
    answer(message);
  });
  // 拡張機能の側が止まった。つないでいなければ、次の求めで開き直すだけでよい
  opened.onDisconnect.addListener(() => {
    port = undefined;
    if (connected !== undefined) answer({ type: "nd-extension:disconnected", connection_id: connected, reason: "failed" });
    connected = undefined;
  });
  return opened;
}
signal.addEventListener("abort", () => {
  port?.disconnect();
  // 束ねると、ここの変数は 2 回目に差し込んだものと同じになる
  port = connected = undefined;
});

window.addEventListener(
  "message",
  async ({ source, data }: MessageEvent<Partial<ExtensionRequest | ConnectionRequest> | null>) => {
    // 埋め込んだページや、このページを開いた別のサイトからの求めには答えない
    if (source !== window || data?.type === undefined) return;
    if (data.type === REQUEST.type) {
      const key = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionAnswer | undefined>(REQUEST);
      if (key) answer(key);
      return;
    }
    if (!Object.hasOwn(CONNECTION_REQUESTS, data.type)) return;
    port ??= openPort();
    if (data.type === "nd-extension:connect") connected ??= data.connection_id;
    port.postMessage(data);
  },
  { signal },
);
