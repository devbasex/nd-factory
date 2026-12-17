import type { Clock } from "@nd-factory/core/clock";
import type { LogContext, Logger } from "@nd-factory/core/log";
import type { SignerPort } from "../oidc-signing/ports.ts";
import type { CloudOidcConfig } from "./config.ts";

// 公開の端点の処理が外の資源（KMS の公開鍵の読み）を呼ぶための型。中身は入口が渡し、テストでは差し替える。
// 公開の端点は署名しないので、署名のポートのうち公開鍵の読みだけを受ける

export type CloudOidcDeps = {
  // 環境変数が足りないか形が違えば null
  readonly config: CloudOidcConfig | null;
  readonly signer: Pick<SignerPort, "publicKey">;
  readonly clock: Clock;
  // 要求ごとのログの書き手を、文脈（要求の ID と端点の名前）から作る
  readonly log: (context: LogContext) => Logger;
};
