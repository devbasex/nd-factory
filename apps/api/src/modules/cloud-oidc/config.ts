import { z } from "zod";
import { signingKeysEnv } from "../oidc-signing/config.ts";
import type { SigningKeySlot } from "../oidc-signing/ports.ts";

// クラウドの 1 時間の証明の発行者の公開の端点の設定。環境変数はアプリのスタックだけが書き、ここだけが読む
// （docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）。公開鍵だけを出すので、署名に使う枠は読まない

export type CloudOidcConfig = {
  // 発行者の URL（iss）。API の端点の下の /oidc/cloud
  readonly issuer: string;
  readonly signingKeys: readonly SigningKeySlot[];
};

const environment = z.object({
  CLOUD_OIDC_ISSUER: z.string().startsWith("https://"),
  CLOUD_SIGNING_KEYS: signingKeysEnv,
});

// 2 つの環境変数を読んで照合する。欠けるか形が違えば null（振り分けが要求ごとに 503 にする）
export function readCloudOidcConfig(env: Readonly<Record<string, string | undefined>>): CloudOidcConfig | null {
  const read = environment.safeParse(env);
  if (!read.success) return null;
  return { issuer: read.data.CLOUD_OIDC_ISSUER, signingKeys: read.data.CLOUD_SIGNING_KEYS };
}
