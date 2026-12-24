import type { BrowserContext } from "@playwright/test";

// つなぐ先の絞り込み（verification-browser.md の「動かし方」）。渡したページの URL・その /config.json にある利用者プールと API・GitHub だけへ送り、
// ほかへの要求は止めて失敗にする。本番の環境や別のサイトへ送らないためである

/** フロントの設定の値のうち、つなぐ先を決めるもの */
export type AppConfig = { api_url: string; authority: string };

/** GitHub のサインインの画面が読む起点。画像と行動の計測のような、ほかの GitHub の起点は止める */
export const GITHUB_ORIGINS = ["https://github.com", "https://github.githubassets.com"] as const;

/** 送ってよい起点の一覧 */
export function allowedOrigins(appUrl: string, config: AppConfig, github: readonly string[] = GITHUB_ORIGINS): ReadonlySet<string> {
  return new Set([appUrl, config.authority, config.api_url, ...github].map((url) => new URL(url).origin));
}

/** 一覧の外への要求を止める。止めた起点（パスとクエリは持たない）を返す配列に足す */
export async function restrictOrigins(context: BrowserContext, allowed: ReadonlySet<string>): Promise<string[]> {
  const blocked: string[] = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    // data: と blob: は外へ出ない
    if (url.protocol === "data:" || url.protocol === "blob:" || allowed.has(url.origin)) return route.fallback();
    if (!blocked.includes(url.origin)) blocked.push(url.origin);
    return route.abort("blockedbyclient");
  });
  return blocked;
}
