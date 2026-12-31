import { z } from "zod";
import { connectorId } from "./rows/connectors.ts";

// ログインの型のコネクタで、コネクタの中継と「ブラウザーの関数」が交わす形（docs/nd-factory/connector-connections.md の「中継とブラウザーの関数の契約」）。
// 中継は Cookie を復号して渡し、関数は種類の宣言のオリジンだけを開いて、決めた手順を 1 回行う

// サービスの Cookie 1 つ。欄は Playwright の storageState と同じで、expires の -1 はブラウザーを閉じると消えるもの
const serviceCookie = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().regex(/^\//),
  expires: z.number(),
  httpOnly: z.boolean(),
  secure: z.boolean(),
  sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
});
// 包んだ暗号文が、行の列の上限（40 KB）に収まる大きさ
const COOKIES_MAX_LENGTH = 36_000;
export const serviceCookies = z.array(serviceCookie).refine((cookies) => JSON.stringify(cookies).length <= COOKIES_MAX_LENGTH, { message: "Cookie が大きすぎる" });
export type ServiceCookie = z.infer<typeof serviceCookie>;

/** サービスのオリジンへ送られる Cookie だけを残す。途中で通った認証の側（Google など）の Cookie は預からない */
export function cookiesOf(origin: string, cookies: readonly ServiceCookie[]): ServiceCookie[] {
  const { hostname } = new URL(origin);
  return cookies.filter(({ domain }) => {
    const host = domain.toLowerCase();
    // 先頭の点は、下のホストへも送られる印。無ければ、そのホストだけへ送られる
    return host.startsWith(".") ? `.${hostname}`.endsWith(host) : hostname === host;
  });
}

/** 中継が渡す、道具の呼び出し 1 回。arguments が道具の引数の形に合うことは、中継が関数を呼ぶ前に確かめている */
export const connectorBrowserRequest = z.strictObject({ connector: connectorId, tool: z.string().min(1), arguments: z.record(z.string(), z.unknown()), cookies: serviceCookies });
export type ConnectorBrowserRequest = z.infer<typeof connectorBrowserRequest>;

/** 関数の答え。cookies は、手順の後にブラウザーが持つ Cookie の全部で、中継が次の呼び出しのために保存し直す */
export const connectorBrowserAnswer = z.discriminatedUnion("outcome", [
  // result は、手順で決めた項目だけ。ページの文をそのまま入れない
  z.strictObject({ outcome: z.literal("done"), result: z.record(z.string(), z.unknown()), cookies: serviceCookies }),
  // 認証のページへ移った。書く道具でも、何も書いていない
  z.strictObject({ outcome: z.literal("signed_out") }),
  // 決めた見出しが無い。書く道具では、書いた後に読めなくなったこともある
  z.strictObject({ outcome: z.literal("unreadable"), cookies: serviceCookies }),
]);
export type ConnectorBrowserAnswer = z.infer<typeof connectorBrowserAnswer>;
