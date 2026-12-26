import { AGENT_CONNECTION_HEADER, ND_FACTORY_APP_HEADER } from "@nd-factory/contracts/app-mark";

// nd-factory のページの判定と、通信に掛ける規則（docs/nd-factory/detail/browser-extension.md の「nd-factory のページの扱い」）。
// ほかのサイトは絞らない。セッションのコンテナ・中継・フロントのページからの申告は使わない

type Rule = chrome.declarativeNetRequest.Rule;

/** 操作させないオリジン `origins` と、そのうち開いてよい、要求に印の付くもの `opened` */
export type Locked = { readonly origins: readonly string[]; readonly opened: readonly string[] };

/** 操作させないオリジンの URL か。末尾が `.` のホストは、同じサーバーへ別の名前で届く。印は付かないので、開いてよいものに入れない */
export function isLocked(url: string, { origins, opened }: Locked): boolean {
  if (!URL.canParse(url)) return false;
  const { origin } = new URL(url);
  return !opened.includes(origin) && origins.includes(origin.replace(/\.(?=:\d+$|$)/, ""));
}

/** AI が開いてよい URL か。ブラウザーと拡張機能のページと、PC のファイルは開かない */
export const canOpen = (url: unknown, locked: Locked): boolean => typeof url === "string" && /^(https?|about|data|blob):/i.test(url) && !isLocked(url, locked);

/** 引数の `url` へ通信を出す、移動のほかの命令。通信の規則に当たらず、印も付かない（e2e/guard.spec.ts で確かめた） */
const UNRULED_COMMANDS = new Set(["Target.createTarget", "Fetch.continueRequest", "Network.loadNetworkResource"]);
/** 開いてはならない URL へ通信を出す命令か */
export function opensRefused(method: string, params: Record<string, unknown>, locked: Locked): boolean {
  if (!("url" in params)) return false;
  if (method === "Page.navigate") return !canOpen(params["url"], locked);
  return UNRULED_COMMANDS.has(method) && !canOpen(params["url"], { ...locked, opened: [] });
}
/** 守りを外す命令。Chrome へは送らず、済んだとだけ答える */
export const GUARD_REMOVERS: ReadonlySet<string> = new Set(["Network.disable", "Network.setBypassServiceWorker", "Page.disable", "Target.detachFromTarget"]);

type FrameTree = { frame: { url: string }; childFrames?: FrameTree[] };
/** タブか埋め込みの中に、操作させないページがあるか */
export const holdsLocked = ({ frame, childFrames = [] }: FrameTree, locked: Locked): boolean => isLocked(frame.url, locked) || childFrames.some((child) => holdsLocked(child, locked));

/**
 * もう開いているページを見分ける式。応答のヘッダーは後から読めないので、nd-factory の HTML にある同じ名前の印を見る。
 * オリジンも返すのは、nd-factory のページが開いた空のタブが、URL は about:blank のまま nd-factory のオリジンで動くため
 */
export const LOOK = `(async () => {
  if (document.readyState === "loading") await new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
  return { origin: self.origin, marked: document.querySelector('meta[name="${ND_FACTORY_APP_HEADER}"]') !== null };
})()`;
export type Look = { origin: string; marked: boolean };

/** nd-factory のオリジンへの、どの種類の通信にも当たる正規表現。WebSocket と、利用者の名前の付いた URL も含む。`dot` は、ホストの末尾の `.` */
function anyRequestTo(origin: string, dot = "\\.?"): string {
  const { protocol, hostname, port } = new URL(origin);
  const scheme = protocol === "https:" ? "(https|wss)" : "(http|ws)";
  return `^${scheme}://([^/]*@)?${hostname.replaceAll(".", "\\.")}${dot}${port && `:${port}`}/`;
}

/** 規則の優先の順。Chrome は、通す規則より後の順の規則を、印を付けるものも含めて当てない */
const PRIORITY = { mark: 3, allow: 2, block: 1 };

/**
 * 操作しているタブの要求に、AI の操作だと API が見分ける印を付ける規則。Chrome が付けるのは、拡張機能がホストの権限を持つ相手
 * （足した nd-factory と、manifest.json の host_permissions にある API のホスト）への要求だけで、ほかのサイトには届かない
 */
const markOf = (connectionId: string, tabIds: number[]): Omit<Rule, "id"> => ({
  priority: PRIORITY.mark,
  action: { type: "modifyHeaders", requestHeaders: [{ header: AGENT_CONNECTION_HEADER, operation: "set", value: connectionId }] },
  condition: { tabIds, resourceTypes: Object.values(chrome.declarativeNetRequest.ResourceType) },
});

/** 規則を掛けるタブ。`operated` は操作しているタブ、`made` は AI のために開いたタブ（操作の外に出たものも含む） */
type RuledTabs = { readonly operated: readonly number[]; readonly made: readonly number[] };

/**
 * 操作しているタブの要求に印を付け、nd-factory への通信を出る前に止める規則。AI のために開いたタブでは、足した nd-factory だけを通す。
 * `origins` は足した nd-factory と見分けた nd-factory、`opened` はそのうち足したもの
 */
export function rulesOf(connectionId: string, { origins, opened }: Locked, { operated, made }: RuledTabs): Rule[] {
  const resourceTypes = Object.values(chrome.declarativeNetRequest.ResourceType);
  const block = (condition: Rule["condition"]) => ({ priority: PRIORITY.block, action: { type: "block" as const }, condition: { resourceTypes, ...condition } });
  const allow = (condition: Rule["condition"]) => ({ priority: PRIORITY.allow, action: { type: "allow" as const }, condition: { tabIds: [...made], resourceTypes, ...condition } });
  const tabIds = [...operated];
  const inTabs = [block({ tabIds, responseHeaders: [{ header: ND_FACTORY_APP_HEADER }] }), ...origins.map((origin) => block({ tabIds, regexFilter: anyRequestTo(origin) }))];
  const inMade = [
    ...opened.map((origin) => allow({ regexFilter: anyRequestTo(origin, "") })),
    // API の応答にも nd-factory の印がある。ページを開く通信は通さない
    allow({ initiatorDomains: opened.map((origin) => new URL(origin).hostname), resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST] }),
  ];
  // SharedWorker の通信はタブに当たらない。nd-factory 自身の Service Worker は止めない
  const tabless = origins.map((origin) => block({ tabIds: [chrome.tabs.TAB_ID_NONE], regexFilter: anyRequestTo(origin), excludedInitiatorDomains: [new URL(origin).hostname] }));
  const marked = [...new Set([...operated, ...made])];
  return [...(marked.length > 0 ? [markOf(connectionId, marked)] : []), ...(operated.length > 0 ? inTabs : []), ...(made.length > 0 ? inMade : []), ...tabless].map((rule, index) => ({ id: index + 1, ...rule }));
}
