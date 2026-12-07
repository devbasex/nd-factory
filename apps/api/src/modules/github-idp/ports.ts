import type { Clock } from "@nd-factory/core/clock";
import type { LogContext, Logger } from "@nd-factory/core/log";
import type { GithubIdpConfig } from "./config.ts";

// 処理が外の資源（GitHub・KMS の署名・使った認可コードの印の行）を呼ぶための型。中身は入口が渡し、テストでは差し替える。
// 端点の処理はこの型だけを読み、AWS の SDK と外の呼び出しの部品を直に読まない

export type SigningKeySlot = { readonly slot: string; readonly keyArn: string };

export type ExchangeResult =
  | { readonly kind: "ok"; readonly accessToken: string }
  // error は GitHub が返した誤りの符号（ログに出せる）
  | { readonly kind: "client_rejected"; readonly error?: string }
  | { readonly kind: "grant_rejected"; readonly error?: string }
  | { readonly kind: "unavailable" };

export type ReadResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "token_rejected" }
  | { readonly kind: "unavailable" };

export type GithubPort = {
  exchangeCode(request: {
    readonly code: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly redirectUri: string;
    readonly codeVerifier?: string;
  }): Promise<ExchangeResult>;
  readUser(accessToken: string): Promise<ReadResult<{ readonly id: number }>>;
  // 主のアドレスが無いか読めないときは value が null
  readPrimaryEmail(accessToken: string): Promise<ReadResult<{ readonly email: string; readonly verified: boolean } | null>>;
};

export type SignerPort = {
  sign(slot: string, message: Uint8Array): Promise<Uint8Array>;
  // DER の SubjectPublicKeyInfo
  publicKey(slot: string): Promise<Uint8Array>;
};

export type CodeMarkPort = {
  markUsed(code: string): Promise<"marked" | "already_used">;
};

export type GithubIdpDeps = {
  // 環境変数が足りないか形が違えば null
  readonly config: GithubIdpConfig | null;
  readonly github: GithubPort;
  readonly signer: SignerPort;
  readonly marks: CodeMarkPort;
  readonly clock: Clock;
  // 要求ごとのログの書き手を、文脈（要求の ID と端点の名前）から作る
  readonly log: (context: LogContext) => Logger;
};

// 端点の処理が受ける依存。設定はあり、ログは要求ごとの書き手
export type EndpointDeps = Omit<GithubIdpDeps, "config" | "log"> & { readonly config: GithubIdpConfig; readonly log: Logger };
