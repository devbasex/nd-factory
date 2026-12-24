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
