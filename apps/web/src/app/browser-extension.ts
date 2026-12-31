import { type ConnectionAnswer, connectionAnswer, type ConnectionRequest, extensionAllowed, extensionAnswer, extensionCookies, extensionReload, type ExtensionReload, type ExtensionRequest } from "@nd-factory/contracts/browser-extension";
import type { ServiceCookie } from "@nd-factory/contracts/connector-login";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { version as latest } from "virtual:nd-browser-extension";
import { browserEnvironment, isAppleBrowser } from "./browser-environment.ts";

// 手元の Chrome の拡張機能とのやり取り（docs/nd-factory/detail/browser-extension.md の「公開鍵のやり取り」と、docs/nd-factory/local-browser.md の「つなぐときのやり取り」）。
// 話せるのは、利用者がこのオリジンを足した拡張機能だけで、足すと page.js がページの印を付ける

const MARK = "data-nd-browser-extension";
/** ストアから入れたことの印 */
const STORE_MARK = "data-nd-browser-extension-store";
/** ストアに初めて出したバージョン。まだ STORE_MARK を付けない */
const FIRST_STORE_VERSION = "2026.1226.934.11533";
const REQUEST: ExtensionRequest = { type: "nd-extension:public-key-request" };
// 拡張機能の許可を外した後も、開いたままのページには印が残り、答えだけが来なくなる
const ANSWER_MS = 3000;

function watchMark(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributeFilter: [MARK, STORE_MARK] });
  return () => observer.disconnect();
}
const installed = (): string | null => document.documentElement.getAttribute(MARK);

/** 拡張機能が、このページと話せるようになっているか。ページを開いたままオリジンを足しても変わる */
export const useExtensionReady = (): boolean => useSyncExternalStore(watchMark, installed) !== null;

/** ページを開いたまま、本人がアイコンからこのオリジンを足したときに呼ぶ。開いたときから話せるなら呼ばない */
export function useExtensionAdded(onAdded: () => void): void {
  const ready = useExtensionReady();
  const before = useRef(ready);
  const added = useEffectEvent(onAdded);
  useEffect(() => {
    if (ready && !before.current) added();
    before.current = ready;
  }, [ready]);
}

/**
 * 拡張機能のバージョン `current` が、配布中の `newest` より古いか。形は `2026.1225.952.41234` で、最後の数は中身の要約、その前は束ねる元の時刻。
 * 束ねる元だけが変わって中身が同じなら、手での更新を求めない @internal
 */
export function isOlderExtension(current: string, newest: string): boolean {
  const split = (version: string) => {
    const at = version.lastIndexOf(".");
    return { time: version.slice(0, at), content: version.slice(at + 1) };
  };
  const [mine, distributed] = [split(current), split(newest)];
  return mine.content !== distributed.content && mine.time.localeCompare(distributed.time, "en", { numeric: true }) < 0;
}

function isOutdated(): boolean {
  const version = installed();
  if (version === null || version === FIRST_STORE_VERSION || document.documentElement.hasAttribute(STORE_MARK)) return false;
  return isOlderExtension(version, latest);
}

/** このページと話している拡張機能が、フォルダーから読み込んだもので、配布中のものより古いか。ストアのものは Chrome が更新するので、古くても数えない */
export const useExtensionOutdated = (): boolean => useSyncExternalStore(watchMark, isOutdated);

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
function ask<T extends string | object>(request: ExtensionRequest | ConnectionRequest, pick: (data: unknown) => T | null): Promise<T | null> {
  return new Promise((resolve) => {
    const finish = (value: T | null) => {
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

/** 書いたファイルで動き直すよう拡張機能に頼み、いつ読み込み直すかを受ける。この頼みを知らない古い拡張機能なら null */
export const askReload = (): Promise<ExtensionReload["when"] | null> => ask({ type: "nd-extension:reload-request" }, (data) => extensionReload.safeParse(data).data?.when ?? null);

/** 本人が「すべてのサイト」を許し済みで、つなぐときに窓が出ないか。この頼みを知らない古い拡張機能なら null */
export const askAllowed = async (): Promise<boolean | null> => {
  const answer = await ask({ type: "nd-extension:allowed-request" }, (data) => {
    const all = extensionAllowed.safeParse(data).data?.all_sites;
    return all === undefined ? null : all ? "yes" : "no";
  });
  return answer === null ? null : answer === "yes";
};

/** missing は拡張機能が無いか、この nd-factory を足していない。outdated は、Cookie の頼みかその種類を知らない前の版 */
export type CookiesRefusal = "missing" | "outdated" | "failed";

/** ログインの型の種類の、サービスの Cookie を求める。拡張機能は、本人がこのページを押した直後にだけ答えるので、押した処理の中で待たずに呼ぶ */
export async function askCookies(connector: string): Promise<readonly ServiceCookie[] | CookiesRefusal> {
  if (installed() === null) return "missing";
  const answer = await ask({ type: "nd-extension:cookies-request", connector }, (data) => {
    const read = extensionCookies.safeParse(data).data;
    return read?.connector === connector ? read : null;
  });
  if (answer === null || answer.outcome === "unknown") return "outdated";
  return answer.outcome === "read" ? answer.cookies : "failed";
}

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
  const os = isAppleBrowser() ? "macos" : browserEnvironment().os === "windows" ? "windows" : "linux";
  return { os, name: OS_NAMES[os] };
}
