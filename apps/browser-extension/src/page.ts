import type { ConnectionAnswer, ConnectionRequest, ExtensionAnswer, ExtensionRequest } from "@nd-factory/contracts/browser-extension";

// 足したオリジンのページに差し込むスクリプト。差し込まれたことをページの印で示し、ページからの求めと拡張機能の答えを運ぶ。
// 範囲も形も確かめない（確かめるのは background.ts）。Chrome はモジュールとして読まないので、型のほかを import しない
const manifest = chrome.runtime.getManifest();
document.documentElement.dataset.ndBrowserExtension = manifest.version;
// ストアから入れたものにだけ、ストアが update_url を足す。Chrome が自分で更新するので、フロントは更新の案内を出さない
document.documentElement.toggleAttribute("data-nd-browser-extension-store", manifest.update_url !== undefined);

// 答えも同じ窓に送るので、求めだけを選ぶ
const REQUESTS: Record<ExtensionRequest["type"], true> = { "nd-extension:public-key-request": true, "nd-extension:reload-request": true, "nd-extension:allowed-request": true, "nd-extension:cookies-request": true };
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
    // 拡張機能を読み込み直すと、前に差し込んだものは Chrome と話せなくなり、新しく差し込んだものが答える
    if (chrome.runtime?.id === undefined) return;
    if (Object.hasOwn(REQUESTS, data.type)) {
      const request = data as ExtensionRequest;
      // 本人がこのページを押した直後だけ、Cookie を求められる。この印は Chrome が付け、ページのスクリプトからは作れない
      if (request.type === "nd-extension:cookies-request" && !navigator.userActivation.isActive) return;
      const answered = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionAnswer | undefined>(request);
      if (answered) answer(answered);
      return;
    }
    if (!Object.hasOwn(CONNECTION_REQUESTS, data.type)) return;
    port ??= openPort();
    if (data.type === "nd-extension:connect") connected ??= data.connection_id;
    port.postMessage(data);
  },
  { signal },
);
