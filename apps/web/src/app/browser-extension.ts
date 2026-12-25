import { type ConnectionAnswer, connectionAnswer, type ConnectionRequest, extensionAnswer, type ExtensionRequest } from "@nd-factory/contracts/browser-extension";
import { useSyncExternalStore } from "react";

// 手元の Chrome の拡張機能とのやり取り（docs/nd-factory/detail/browser-extension.md の「公開鍵のやり取り」と、docs/nd-factory/local-browser.md の「つなぐときのやり取り」）。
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

/** この窓に届いた通を受ける。やめる関数を返す */
function listen(receive: (data: unknown) => void): () => void {
  const listener = ({ source, data }: MessageEvent<unknown>) => {
    // 埋め込んだページや、このページを開いた別のサイトは、別の公開鍵や署名を送れる。自分の窓から届いたものだけを使う
    if (source === window) receive(data);
  };
  window.addEventListener("message", listener);
  return () => window.removeEventListener("message", listener);
}

/** 頼みを 1 つ送り、`pick` が値を返す答えを待つ。答えが無ければ null。同じ答えが 2 回届いても、初めの 1 回だけを使う */
function ask(request: ExtensionRequest | ConnectionRequest, pick: (data: unknown) => string | null): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (value: string | null) => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const stop = listen((data) => {
      const value = pick(data);
      if (value !== null) finish(value);
    });
    const timer = setTimeout(() => finish(null), ANSWER_MS);
    window.postMessage(request, location.origin);
  });
}

/** 拡張機能の公開鍵を求める。答えが無ければ null */
export const askPublicKey = (): Promise<string | null> => ask(REQUEST, (data) => extensionAnswer.safeParse(data).data?.public_key ?? null);

type ConnectionId = ConnectionRequest["connection_id"];

/** API が出した 1 回だけの値への署名を求める。答えが無ければ null */
export const askSignature = (connection_id: ConnectionId, challenge: string): Promise<string | null> =>
  ask({ type: "nd-extension:signature-request", connection_id, challenge }, (data) => {
    const answer = connectionAnswer.safeParse(data).data;
    return answer?.type === "nd-extension:signature" && answer.connection_id === connection_id ? answer.signature : null;
  });

type OmitId<T> = T extends unknown ? Omit<T, "connection_id"> : never;
export type ExtensionTalk = { send(message: OmitId<ConnectionRequest>): void; stop(): void };

/** 接続 1 つについて拡張機能と話す。前の接続から遅れて届いた答えと、形の合わない答えは捨てる */
export function talkToExtension(connection_id: ConnectionId, onAnswer: (answer: ConnectionAnswer) => void): ExtensionTalk {
  const stop = listen((data) => {
    const answer = connectionAnswer.safeParse(data).data;
    if (answer?.connection_id === connection_id) onAnswer(answer);
  });
  return { send: (message) => window.postMessage({ ...message, connection_id }, location.origin), stop };
}

const OS_NAMES = { macos: "macOS", windows: "Windows", linux: "Linux" } as const;

/** 登録するときの、この PC の OS と、フロントに出すその名前 */
export function thisOs(): { os: keyof typeof OS_NAMES; name: string } {
  const os = /Windows/.test(navigator.userAgent) ? "windows" : /Mac/.test(navigator.userAgent) ? "macos" : "linux";
  return { os, name: OS_NAMES[os] };
}
