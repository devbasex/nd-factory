import { z } from "zod";

// AWS の SSO の開始 URL とリージョンの形と、2 つから組み立てる設定ファイル（docs/nd-factory/detail/secrets.md の「AWS の開始 URL とリージョン」）。
// フロントも読むので node: の組み込みを使わない

/** 設定ファイルを指す、AWS の CLI と SDK の環境変数。2 つの値で登録できるのは、この名前だけ */
export const AWS_CONFIG_NAME = "AWS_CONFIG_FILE";

// 設定ファイルの 1 行にそのまま入るので、空白・改行・制御文字を含まない印字できる ASCII だけを受ける。
// z.url は前後の空白を除き、改行とタブを無視して読むので使わない。@ と \ は、別のホストへ見せかける形に使われるので受けない
export const ssoStartUrl = z.string().max(256).regex(/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?([/?#][\x21-\x3f\x41-\x5b\x5d-\x7e]*)?$/);

// us-east-1・us-gov-west-1・eusc-de-east-1 の形。新しいリージョンを受けられるよう、一覧では照らさない
export const ssoRegion = z.string().regex(/^[a-z]{2,6}(-[a-z]{2,9}){1,2}-[0-9]{1,2}$/);

/** 開始 URL とリージョンの組。登録では両方が要る */
export const awsSso = z.strictObject({ start_url: ssoStartUrl, region: ssoRegion });

/** 登録した後の変更。片方だけでもよい */
export const awsSsoChange = z.union([awsSso.partial({ region: true }), awsSso.partial({ start_url: true })]);

/** 2 つの値から、[sso-session] の区画だけを持つ AWS の設定ファイルを組み立てる。形を外れた値では組み立てずに投げる（例外に値は載らない） */
export function awsSsoConfig(values: z.infer<typeof awsSso>): string {
  const { start_url, region } = awsSso.parse(values);
  return `[sso-session nd-factory]\nsso_start_url = ${start_url}\nsso_region = ${region}\nsso_registration_scopes = sso:account:access\n`;
}
