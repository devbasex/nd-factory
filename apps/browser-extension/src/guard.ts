import { AGENT_CONNECTION_HEADER, ND_FACTORY_APP_HEADER } from "@nd-factory/contracts/app-mark";

// nd-factory のページを操作させないための判定と、通信を止める規則（docs/nd-factory/detail/browser-extension.md の「nd-factory のページを外す」）。
// ほかのサイトは絞らない。セッションのコンテナ・中継・フロントのページからの申告は使わない。`locked` は、操作させないオリジン

type Rule = chrome.declarativeNetRequest.Rule;

/** 操作させないオリジンの URL か。末尾が `.` のホストは、同じサーバーへ別の名前で届く */
export const isLocked = (url: string, locked: readonly string[]): boolean => URL.canParse(url) && locked.includes(new URL(url).origin.replace(/\.(?=:\d+$|$)/, ""));

/** AI が開いてよい URL か。ブラウザーと拡張機能のページと、PC のファイルは開かない */
export const canOpen = (url: unknown, locked: readonly string[]): boolean => typeof url === "string" && /^(https?|about|data|blob):/i.test(url) && !isLocked(url, locked);

/** 引数の `url` へ通信を出す命令。移動のほかは、通信を止める規則に当たらない（e2e/guard.spec.ts で確かめた） */
const URL_COMMANDS = new Set(["Page.navigate", "Target.createTarget", "Fetch.continueRequest", "Network.loadNetworkResource"]);
/** 開いてはならない URL へ通信を出す命令か */
export const opensRefused = (method: string, params: Record<string, unknown>, locked: readonly string[]): boolean => URL_COMMANDS.has(method) && "url" in params && !canOpen(params["url"], locked);
/** 守りを外す命令。Chrome へは送らず、済んだとだけ答える */
export const GUARD_REMOVERS: ReadonlySet<string> = new Set(["Network.disable", "Network.setBypassServiceWorker", "Page.disable", "Target.detachFromTarget"]);

type FrameTree = { frame: { url: string }; childFrames?: FrameTree[] };
/** タブか埋め込みの中に、操作させないページがあるか */
export const holdsLocked = ({ frame, childFrames = [] }: FrameTree, locked: readonly string[]): boolean => isLocked(frame.url, locked) || childFrames.some((child) => holdsLocked(child, locked));

/**
 * もう開いているページを見分ける式。応答のヘッダーは後から読めないので、nd-factory の HTML にある同じ名前の印を見る。
 * オリジンも返すのは、nd-factory のページが開いた空のタブが、URL は about:blank のまま nd-factory のオリジンで動くため
 */
export const LOOK = `(async () => {
  if (document.readyState === "loading") await new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
  return { origin: self.origin, marked: document.querySelector('meta[name="${ND_FACTORY_APP_HEADER}"]') !== null };
})()`;
export type Look = { origin: string; marked: boolean };

/** nd-factory のオリジンへの、どの種類の通信にも当たる正規表現。WebSocket と、利用者の名前の付いた URL も含む */
function anyRequestTo(origin: string): string {
  const { protocol, hostname, port } = new URL(origin);
  const scheme = protocol === "https:" ? "(https|wss)" : "(http|ws)";
  return `^${scheme}://([^/]*@)?${hostname.replaceAll(".", "\\.")}\\.?${port && `:${port}`}/`;
}

/**
 * 操作しているタブの要求に、AI の操作だと API が見分ける印を付ける規則。Chrome が付けるのは、拡張機能がホストの権限を持つ相手
 * （足した nd-factory と、manifest.json の host_permissions にある API のホスト）への要求だけで、ほかのサイトには届かない
 */
const markOf = (connectionId: string, tabIds: number[]): Omit<Rule, "id"> => ({
  action: { type: "modifyHeaders", requestHeaders: [{ header: AGENT_CONNECTION_HEADER, operation: "set", value: connectionId }] },
  condition: { tabIds, resourceTypes: Object.values(chrome.declarativeNetRequest.ResourceType) },
});

/** 操作しているタブの要求に印を付け、nd-factory への通信を出る前に止める規則。`factories` は足した nd-factory と見分けた nd-factory、`tabIds` は操作しているタブ */
export function rulesOf(connectionId: string, factories: readonly string[], tabIds: number[]): Rule[] {
  const resourceTypes = Object.values(chrome.declarativeNetRequest.ResourceType);
  const block = (condition: Rule["condition"]) => ({ action: { type: "block" as const }, condition: { resourceTypes, ...condition } });
  const inTabs = [markOf(connectionId, tabIds), block({ tabIds, responseHeaders: [{ header: ND_FACTORY_APP_HEADER }] }), ...factories.map((origin) => block({ tabIds, regexFilter: anyRequestTo(origin) }))];
  // SharedWorker の通信はタブに当たらない。nd-factory 自身の Service Worker は止めない
  const tabless = factories.map((origin) => block({ tabIds: [chrome.tabs.TAB_ID_NONE], regexFilter: anyRequestTo(origin), excludedInitiatorDomains: [new URL(origin).hostname] }));
  return [...(tabIds.length > 0 ? inTabs : []), ...tabless].map((rule, index) => ({ id: index + 1, ...rule }));
}
