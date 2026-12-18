import { z } from "zod";
import { signingKeysEnv } from "../oidc-signing/config.ts";
import type { SigningKeySlot } from "../oidc-signing/ports.ts";

// 仲介の設定。環境変数はアプリのスタックだけが書き、ここだけが読む（docs/nd-factory/detail/signin.md の「GitHub の仲介の端点」）

export type GithubIdpConfig = {
  readonly issuer: string;
  readonly clientId: string;
  // 利用者プールの戻り先。認可と token の端点がこれと完全に一致する戻り先だけを通す
  readonly redirectUri: string;
  readonly signingKeys: readonly SigningKeySlot[];
  // 署名に使う枠。signingKeys のどれかに当たる
  readonly activeSlot: string;
  readonly usersTable: string;
};

const text = z.string().min(1);
const httpsUrl = z.string().startsWith("https://");

const environment = z
  .object({
    GITHUB_IDP_ISSUER: httpsUrl,
    GITHUB_CLIENT_ID: text,
    GITHUB_IDP_REDIRECT_URI: httpsUrl,
    GITHUB_SIGNING_KEYS: signingKeysEnv,
    GITHUB_ACTIVE_SIGNING_KEY: text,
    USERS_TABLE: text,
  })
  .refine((env) => env.GITHUB_SIGNING_KEYS.some((key) => key.slot === env.GITHUB_ACTIVE_SIGNING_KEY));

// 6 つの環境変数を読んで照合する。1 つでも欠けるか形が違えば null（振り分けが要求ごとに 503 にする）
export function readGithubIdpConfig(env: Readonly<Record<string, string | undefined>>): GithubIdpConfig | null {
  const read = environment.safeParse(env);
  if (!read.success) return null;
  return {
    issuer: read.data.GITHUB_IDP_ISSUER,
    clientId: read.data.GITHUB_CLIENT_ID,
    redirectUri: read.data.GITHUB_IDP_REDIRECT_URI,
    signingKeys: read.data.GITHUB_SIGNING_KEYS,
    activeSlot: read.data.GITHUB_ACTIVE_SIGNING_KEY,
    usersTable: read.data.USERS_TABLE,
  };
}
