import type { ExtensionAnswer, ExtensionRequest } from "@nd-factory/contracts/browser-extension";

// 足したオリジンのページに差し込むスクリプト。差し込まれたことをページの印で示し、ページが求めたら拡張機能の公開鍵を渡す。
// 1 つのページに 2 回差し込まれることがあり、そのときは同じ答えが 2 回届く。Chrome はモジュールとして読まないので、型のほかを import しない
document.documentElement.dataset.ndBrowserExtension = chrome.runtime.getManifest().version;

const REQUEST: ExtensionRequest = { type: "nd-extension:public-key-request" };

window.addEventListener("message", async ({ source, data }: MessageEvent<Partial<ExtensionRequest> | null>) => {
  // 埋め込んだページや、このページを開いた別のサイトからの求めには答えない
  if (source !== window || data?.type !== REQUEST.type) return;
  const answer = await chrome.runtime.sendMessage<ExtensionRequest, ExtensionAnswer | undefined>(REQUEST);
  if (answer) window.postMessage(answer, location.origin);
});
