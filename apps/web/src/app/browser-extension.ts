import { extensionAnswer, type ExtensionRequest } from "@nd-factory/contracts/browser-extension";
import { useSyncExternalStore } from "react";

// 手元の Chrome の拡張機能とのやり取り（docs/nd-factory/detail/browser-extension.md の「公開鍵のやり取り」）。
// 話せるのは、利用者がこのオリジンを足した拡張機能だけで、足すと page.js がページの印を付ける

const MARK = "data-nd-browser-extension";
const REQUEST: ExtensionRequest = { type: "nd-extension:public-key-request" };
// 拡張機能の許可を外した後も、開いたままのページには印が残り、答えだけが来なくなる
const ANSWER_MS = 3000;

function watchMark(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributeFilter: [MARK] });
  return () => observer.disconnect();
}
const marked = (): boolean => document.documentElement.hasAttribute(MARK);

/** 拡張機能が、このページと話せるようになっているか。ページを開いたままオリジンを足しても変わる */
export const useExtensionReady = (): boolean => useSyncExternalStore(watchMark, marked);

/** 拡張機能の公開鍵を求める。答えが無ければ null。同じ答えが 2 回届いても、初めの 1 回だけを使う */
export function askPublicKey(): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (key: string | null) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(key);
    };
    const receive = ({ source, data }: MessageEvent<unknown>) => {
      // 埋め込んだページや、このページを開いた別のサイトは、別の公開鍵を登録させられる。自分の窓から届いたものだけを使う
      if (source !== window) return;
      const answer = extensionAnswer.safeParse(data);
      if (answer.success) finish(answer.data.public_key);
    };
    const timer = setTimeout(() => finish(null), ANSWER_MS);
    window.addEventListener("message", receive);
    window.postMessage(REQUEST, location.origin);
  });
}
