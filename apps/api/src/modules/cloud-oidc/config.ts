import { z } from "zod";
import { signingKeysEnv } from "../oidc-signing/config.ts";
import type { SigningKeySlot } from "../oidc-signing/ports.ts";

// クラウドの 1 時間の証明の発行者の設定。環境変数はアプリのスタックだけが書き、ここだけが読む
// （docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）

// 公開の端点の設定。公開鍵だけを出すので、署名に使う枠は読まない
export type CloudOidcConfig = {
  // 発行者の URL（iss）。API の端点の下の /oidc/cloud
  readonly issuer: string;
  readonly signingKeys: readonly SigningKeySlot[];
};

// 証明を出すマシンの API の関数の設定
export type CloudSigningConfig = CloudOidcConfig & {
  // 署名に使う枠の名前
  readonly activeSlot: string;
};

const issuerEnv = z.string().startsWith("https://");
const environment = z.object({ CLOUD_OIDC_ISSUER: issuerEnv, CLOUD_SIGNING_KEYS: signingKeysEnv });
const signingEnvironment = environment
  .extend({ CLOUD_ACTIVE_SIGNING_KEY: z.string() })
  .refine((env) => env.CLOUD_SIGNING_KEYS.some((key) => key.slot === env.CLOUD_ACTIVE_SIGNING_KEY));

// 2 つの環境変数を読んで照合する。欠けるか形が違えば null（振り分けが要求ごとに 503 にする）
export function readCloudOidcConfig(env: Readonly<Record<string, string | undefined>>): CloudOidcConfig | null {
  const read = environment.safeParse(env);
  if (!read.success) return null;
  return { issuer: read.data.CLOUD_OIDC_ISSUER, signingKeys: read.data.CLOUD_SIGNING_KEYS };
}

// 連携を使わない設置では、3 つの環境変数が無く null（マシンの API は証明を出さない）
export function readCloudSigningConfig(env: Readonly<Record<string, string | undefined>>): CloudSigningConfig | null {
  const config = readCloudOidcConfig(env);
  const read = signingEnvironment.safeParse(env);
  return config === null || !read.success ? null : { ...config, activeSlot: read.data.CLOUD_ACTIVE_SIGNING_KEY };
}

// 発行者の URL だけ。プロジェクトの設定の操作が、利用者の手順に出すために読む。連携を使わない設置では null
export function readCloudIssuer(env: Readonly<Record<string, string | undefined>>): string | null {
  return issuerEnv.safeParse(env["CLOUD_OIDC_ISSUER"]).data ?? null;
}
