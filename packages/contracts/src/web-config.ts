import { z } from "zod";
import { idp } from "./rows/users.ts";

// Web Push の VAPID の公開鍵（P-256 の点の 65 バイトの base64url）
export const vapidPublicKey = z.string().regex(/^B[A-Za-z0-9_-]{86}$/, "VAPID の公開鍵（B で始まる 87 文字の base64url）にする");

// 画面の設定の値（配信の置き場の /config.json）の形。反映のときにスタックが書き、画面が起動時に読む。
// authority は利用者プールのドメインの URL（例 https://<prefix>-<environment>-login.auth.<region>.amazoncognito.com）で、
// 画面はここから認可と token の端点を作る
export const webConfigSchema = z.strictObject({
  api_url: z.url(),
  authority: z.url(),
  client_id: z.string().min(1),
  // Google のクライアントの ID が設定に入るまで偽。偽の間は画面がログインへ送らない
  login_ready: z.boolean(),
  // サインインに出す IdP の一覧（R1 の選択肢と R14 のつなぐ候補）。1 つ以上で重複しない。
  // スタックは、`login.github.client_id` がある設置でだけ github を含める
  idps: z
    .array(idp)
    .min(1)
    .refine((names) => new Set(names).size === names.length, { message: "idps は重複しない" }),
  // この端末を通知先に足すときに使う。web_push を設定した設置だけが持つ
  web_push_public_key: vapidPublicKey.optional(),
  // 画面を独自のドメインへ移した設置だけが持つ（#693）。ブラウザの保存は URL ごとなので、サインインの画面で、
  // 新しい URL でのサインインと通知の端末の追加をし直す案内を出す
  origin_moved: z.literal(true).optional(),
});

// 古い URL から独自のドメインへ移した要求に、CloudFront の関数が付けるクエリの名前（#718）。
// 画面は、origin_moved が真で、開いた URL にこのクエリがあるときだけ、URL が変わった知らせを出し、URL からクエリを消す
export const ORIGIN_MOVED_QUERY = "moved";

export type WebConfig = z.infer<typeof webConfigSchema>;

// IdP の名前の、Cognito での名前（認可の URL の identity_provider の値）。
// 画面が R1 で渡す値と、スタックが作る IdP の名前の 1 か所の出所にする
export const IDP_PROVIDER_NAMES = { google: "Google", github: "github" } as const satisfies Record<z.infer<typeof idp>, string>;

// セッションのエディターのページ（エディターのオリジンの /config.json）の設定の値（docs/nd-factory/detail/session-editor.md の「エディターのページ」）。
// 反映のときにスタックが書き、読み込むページが起動時に読む。app_origin は画面のオリジンで、チケットを postMessage で受けるときに送り元と照らす。
// relay_url は中継の WebSocket の URL。どちらも設置の値なので、ページのファイルには埋め込まない
export const editorPageConfigSchema = z.strictObject({
  app_origin: z.url({ protocol: /^https?$/ }),
  relay_url: z.url({ protocol: /^wss?$/ }),
});

export type EditorPageConfig = z.infer<typeof editorPageConfigSchema>;

/** エディターのページから拡張機能の情報を読む先（Open VSX）。CSP の接続先に許すのは、中継とこれだけ */
export const EDITOR_GALLERY_ORIGIN = "https://open-vsx.org";

/**
 * エディターのオリジンが配る読み込むページ・スクリプト・Service Worker の CSP。CloudFront の関数が応答に付ける。
 * 接続先は中継と Open VSX だけで、枠に入れてよいのは画面のオリジンだけにする
 */
export function editorPageCsp(origins: { readonly appOrigin: string; readonly relayUrl: string }): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    `connect-src 'self' ${origins.relayUrl} ${EDITOR_GALLERY_ORIGIN}`,
    "frame-src 'self'",
    "worker-src 'self'",
    `frame-ancestors ${origins.appOrigin}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * Service Worker が中継から返す VS Code の画面（code-server の応答）に足す CSP。code-server の CSP に重ねて効く。
 * 中継は読み込むページが運ぶので、VS Code の画面からの接続先は同じオリジン（Service Worker が中継へ渡す）と Open VSX だけにする
 */
export function editorWorkbenchCsp(appOrigin: string): string {
  return [`connect-src 'self' blob: data: ${EDITOR_GALLERY_ORIGIN}`, `frame-ancestors 'self' ${appOrigin}`, "base-uri 'self'", "form-action 'self'"].join("; ");
}
