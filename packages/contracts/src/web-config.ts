import { z } from "zod";
import { idp } from "./rows/users.ts";

// Web Push の VAPID の公開鍵（P-256 の点の 65 バイトの base64url）
export const vapidPublicKey = z.string().regex(/^B[A-Za-z0-9_-]{86}$/, "VAPID の公開鍵（B で始まる 87 文字の base64url）にする");

// フロントの設定の値（配信の置き場の /config.json）の形。反映のときにスタックが書き、フロントが起動時に読む。
// authority は利用者プールのドメインの URL（例 https://<prefix>-<environment>-login.auth.<region>.amazoncognito.com）で、
// フロントはここから認可と token の端点を作る
export const webConfigSchema = z.strictObject({
  api_url: z.url(),
  authority: z.url(),
  client_id: z.string().min(1),
  // Google のクライアントの ID が設定に入るまで偽。偽の間はフロントがログインへ送らない
  login_ready: z.boolean(),
  // サインインに出す IdP の一覧（R1 の選択肢と R14 のつなぐ候補）。1 つ以上で重複しない。
  // スタックは、`login.github.client_id` がある設置でだけ github を含める
  idps: z
    .array(idp)
    .min(1)
    .refine((names) => new Set(names).size === names.length, { message: "idps は重複しない" }),
  // この端末を通知先に足すときに使う。web_push を設定した設置だけが持つ
  web_push_public_key: vapidPublicKey.optional(),
  // フロントを独自のドメインへ移した設置だけが持つ（#693）。ブラウザの保存は URL ごとなので、サインインのページで、
  // 新しい URL でのサインインと通知の端末の追加をし直す案内を出す
  origin_moved: z.literal(true).optional(),
  // 今のサービスのバージョンとコミットの番号（`2026.12.16-2230+0123456789ab`）。フロントが見せる番号の出どころで、ビルドには埋めない（#3071）。
  // 端末に残る前の値と、番号を渡さない合成には無い。無ければフロントは番号を出さない
  service_version: z.string().min(1).optional(),
});

// 古い URL から独自のドメインへ移した要求に、CloudFront の関数が付けるクエリの名前（#718）。
// フロントは、origin_moved が真で、開いた URL にこのクエリがあるときだけ、URL が変わった知らせを出し、URL からクエリを消す
export const ORIGIN_MOVED_QUERY = "moved";

export type WebConfig = z.infer<typeof webConfigSchema>;

// IdP の名前の、Cognito での名前（認可の URL の identity_provider の値）。
// フロントが R1 で渡す値と、スタックが作る IdP の名前の 1 か所の出所にする
export const IDP_PROVIDER_NAMES = { google: "Google", github: "github" } as const satisfies Record<z.infer<typeof idp>, string>;
