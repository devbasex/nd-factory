import type { ExtensionCookies } from "@nd-factory/contracts/browser-extension";
import { cookiesOf, type ServiceCookie, serviceCookies } from "@nd-factory/contracts/connector-login";
import origins from "@nd-factory/contracts/generated/connector-logins.json" with { type: "json" };

// ログインの型のコネクタのために、本人の Chrome からサービスの Cookie だけを読む（docs/nd-factory/connectors.md の「ログインの型」）。
// 読むオリジンは、種類の宣言から作った一覧から引く。ページからは指せない
const ORIGINS = new Map<string, string>(Object.entries(origins));

/** `tabId` は、求めたページのタブ。命令を送る口として、読む間だけつなぐ。AI が操作しているタブにはつなげず、failed になる */
export async function readCookies(connector: string, tabId: number | undefined): Promise<ExtensionCookies> {
  const answer = { type: "nd-extension:cookies", connector } as const;
  const origin = ORIGINS.get(connector);
  if (origin === undefined) return { ...answer, outcome: "unknown" };
  if (tabId === undefined) return { ...answer, outcome: "failed" };
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    try {
      const { cookies } = (await chrome.debugger.sendCommand({ tabId }, "Storage.getCookies")) as { cookies: (ServiceCookie & { partitionKey?: unknown })[] };
      // 名前の無いものと、ほかのサイトに埋め込まれたときだけのもの（partitionKey）は、ログインに使えない
      const usable = cookies.filter(({ name, partitionKey }) => name !== "" && partitionKey === undefined);
      return { ...answer, outcome: "read", cookies: serviceCookies.parse(cookiesOf(origin, usable)) };
    } finally {
      await chrome.debugger.detach({ tabId }).catch(() => undefined);
    }
  } catch {
    // 誤りの文に Cookie が載りうるので、残さない
    return { ...answer, outcome: "failed" };
  }
}
