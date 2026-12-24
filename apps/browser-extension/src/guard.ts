import { ND_FACTORY_APP_HEADER } from "@nd-factory/contracts/app-mark";

// 操作してよい範囲の判定と、通信を止める規則（docs/nd-factory/local-browser.md の「操作してよい範囲」と「nd-factory のページを守る」）。
// セッションのコンテナ・中継・フロントのページからの申告は使わない

type Rule = chrome.declarativeNetRequest.Rule;
type Params = Record<string, unknown>;

const GITHUB = "github.com";
/** ページとして開く通信。埋め込みも、許していないオリジンは開かない（スクリプトで足した埋め込みから、中身を読める） */
const PAGES: Rule["condition"]["resourceTypes"] = ["main_frame", "sub_frame"];

/** 許せないオリジン。範囲に入らないので、ページとしても埋め込みとしても開かない。`added` は拡張機能に足した nd-factory。末尾が `.` のホストは、同じサーバーへ別の名前で届く */
export function isProtected(origin: string, added: readonly string[]): boolean {
  const { hostname } = new URL(origin);
  return added.includes(origin) || hostname === GITHUB || hostname.endsWith(`.${GITHUB}`) || hostname.endsWith(".");
}

/** AI が開いてよい URL か。`scope` は許したオリジン（許せないものを除いたもの） */
export function canOpen(url: unknown, scope: ReadonlySet<string>): boolean {
  if (url === "about:blank") return true;
  if (typeof url !== "string" || !URL.canParse(url)) return false;
  const { protocol, origin } = new URL(url);
  return /^https?:$/.test(protocol) && scope.has(origin);
}

/** タブのページか埋め込みとして出ていてよい URL か。通信の出ないページと、止めたときに Chrome が出すページも通す */
const canShow = (url: string, scope: ReadonlySet<string>): boolean => /^(about|data|chrome-error):/.test(url) || (URL.canParse(url) && scope.has(new URL(url).origin));

/** 規則をくぐって開いたページの知らせか。Service Worker が返したページは、通信が出ないので規則に当たらない */
export function isStray(method: string, params: Params, scope: ReadonlySet<string>): boolean {
  if (method === "Page.frameNavigated") return !canShow((params["frame"] as { url: string }).url, scope);
  return method === "Network.responseReceived" && params["type"] === "Document" && (params["response"] as { fromServiceWorker?: boolean }).fromServiceWorker === true;
}

type FrameTree = { frame: { url: string }; childFrames?: FrameTree[] };
/** 守りを掛ける前から開いていたページの確かめ。タブか埋め込みの中に、出ていてはならないページがあるか。まだ何も開いていないフレームの URL は空か `:` */
export function holdsStray({ frame, childFrames = [] }: FrameTree, scope: ReadonlySet<string>): boolean {
  return (!/^:?$/.test(frame.url) && !canShow(frame.url, scope)) || childFrames.some((child) => holdsStray(child, scope));
}

/** 確かめるタブで `/` を開いた結果。`url` は最後に求めた URL、`status` は応答の番号 */
export type Probe = { errorText?: unknown; url?: string | undefined; status?: number | undefined };
/** オリジンが nd-factory か。`/assets/*` と失敗の応答には印が付かないので、応答ごとでなく、必ず印の付く `/` で見分ける。見分けられなければ unknown で、開かせない */
export function judge(origin: string, { errorText, url, status }: Probe): "nd-factory" | "other" | "unknown" {
  // 印の規則で止まったか、`/` が別のオリジンへ転送して止まったか。nd-factory の `/` は転送しない
  if (errorText === "net::ERR_BLOCKED_BY_CLIENT") return url !== undefined && new URL(url).origin !== origin ? "other" : "nd-factory";
  if (errorText !== undefined || status === undefined) return "unknown";
  // nd-factory の配信も、一時的な失敗では印を付けずに返す
  return status === 403 || status === 429 || status >= 500 ? "unknown" : "other";
}

/** Cookie の値が載るので、渡さない知らせ */
const COOKIE_EVENTS: ReadonlySet<string> = new Set([
  "Network.requestWillBeSentExtraInfo",
  "Network.responseReceivedExtraInfo",
  "Network.responseReceivedEarlyHints",
  "Network.webSocketWillSendHandshakeRequest",
  "Network.webSocketHandshakeResponseReceived",
]);
/** 知らせを、Cookie の値を除いた形にする。載せるものが無ければ null。渡さない知らせを相手が待たないよう、続きがあるという印も消す */
export function withoutCookie(method: string, params: Params): Params | null {
  if (COOKIE_EVENTS.has(method)) return null;
  if (method === "Network.responseReceived") return { ...params, hasExtraInfo: false };
  return method === "Network.requestWillBeSent" ? { ...params, redirectHasExtraInfo: false } : params;
}

/** PC のファイルを、ドラッグしたことにしてページへ渡す命令か */
export const dropsFiles = (method: string, params: Params): boolean => method === "Input.dispatchDragEvent" && ((params["data"] as { files?: unknown[] } | undefined)?.files?.length ?? 0) > 0;

/** nd-factory のオリジンへの、どの種類の通信にも当たる正規表現。WebSocket と、利用者の名前の付いた URL も含む */
function anyRequestTo(origin: string): string {
  const { protocol, hostname, port } = new URL(origin);
  const scheme = protocol === "https:" ? "(https|wss)" : "(http|ws)";
  return `^${scheme}://([^/]*@)?${hostname.replaceAll(".", "\\.")}\\.?${port && `:${port}`}/`;
}

/** 通信が出る前に止める規則。`scope` は開いてよいオリジン、`added` は足した nd-factory と見分けた nd-factory、`tabIds` は操作しているタブ、`probes` は確かめるタブと、そこで開くオリジン */
export function rulesOf(scope: readonly string[], added: readonly string[], tabIds: number[], probes: readonly (readonly [number, string])[] = []): Rule[] {
  const all = Object.values(chrome.declarativeNetRequest.ResourceType);
  const marked = [{ header: ND_FACTORY_APP_HEADER }];
  const block = (priority: number, condition: Rule["condition"]) => ({ priority, action: { type: "block" as const }, condition });
  const allow = (origin: string, ids: number[]) => ({ priority: 2, action: { type: "allow" as const }, condition: { tabIds: ids, resourceTypes: PAGES, urlFilter: `|${origin}/` } });
  const guarded = [...tabIds, ...probes.map(([tabId]) => tabId)];
  const inTabs = [
    block(1, { tabIds: guarded, resourceTypes: PAGES }),
    ...(tabIds.length > 0 ? scope.map((origin) => allow(origin, tabIds)) : []),
    ...probes.map(([tabId, origin]) => allow(origin, [tabId])),
    block(3, { tabIds: guarded, resourceTypes: all, responseHeaders: marked }),
    ...added.map((origin) => block(3, { tabIds: guarded, resourceTypes: all, regexFilter: anyRequestTo(origin) })),
  ];
  const outside = [
    // 操作しているタブから開いた新しいタブは、タブを指定した規則に入る前に読み込みを始める
    ...scope.map((origin) => block(3, { resourceTypes: PAGES, urlFilter: `|${origin}/`, responseHeaders: marked })),
    ...added.flatMap((origin) => {
      const tabless = { tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: all, regexFilter: anyRequestTo(origin) };
      const { hostname } = new URL(origin);
      // 除いたドメインは下のドメインにも当たるので、そこを許したときは別に止める
      const below = scope.map((one) => new URL(one).hostname).filter((host) => host.endsWith(`.${hostname}`));
      // SharedWorker の通信はタブに当たらない。nd-factory 自身の Service Worker は止めない
      return [block(3, { ...tabless, excludedInitiatorDomains: [hostname] }), ...(below.length > 0 ? [block(3, { ...tabless, initiatorDomains: below })] : [])];
    }),
  ];
  return [...(guarded.length > 0 ? inTabs : []), ...outside].map((rule, index) => ({ id: index + 1, ...rule }));
}
