/**
 * 拡張機能に足せるオリジンなら、そのオリジンだけに当たる Chrome の match pattern を返す。足せるのは `https://` と `http://localhost` だけ。
 * ポートを省いた pattern はすべてのポートに当たるので、既定のポートも書く
 */
export function originPattern(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const { protocol, hostname, port } = new URL(url);
  // ホストの `*` は、pattern ではほかのホストにも当たる
  if (hostname.includes("*")) return undefined;
  if (protocol === "https:") return `https://${hostname}:${port || "443"}/*`;
  if (protocol === "http:" && hostname === "localhost") return `http://localhost:${port || "80"}/*`;
  return undefined;
}

/** 1 つのオリジンだけに当たる許可を選ぶ。Chrome の設定で広い許可（`https://*` など）が付いても、差し込む先を広げない */
export const singleOrigins = (patterns: string[] = []): string[] => patterns.filter((pattern) => originPattern(pattern) === pattern);

/** originPattern が返した pattern の、もとのオリジン */
export const originOf = (pattern: string): string => new URL(pattern.slice(0, -1)).origin;

/** 足した nd-factory のオリジン。正本は Chrome の許可で、写しを持たない */
export const addedOrigins = async (): Promise<string[]> => singleOrigins((await chrome.permissions.getAll()).origins).map(originOf);
