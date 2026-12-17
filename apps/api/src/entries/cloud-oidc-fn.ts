// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 署名のポートへ渡す KMS のクライアントを作る（#1018。横断の部品に KMS の呼び出しは無い）
import { KMSClient } from "@aws-sdk/client-kms";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import { readCloudOidcConfig } from "../modules/cloud-oidc/config.ts";
import { createCloudOidcHandler } from "../modules/cloud-oidc/index.ts";
import type { CloudOidcDeps } from "../modules/cloud-oidc/ports.ts";
import { createKmsSigner } from "../modules/oidc-signing/kms-signer.ts";

// クラウドの 1 時間の証明の発行者の公開の端点の関数（Lambda）の起点。設定とポートの中身を組み、createCloudOidcHandler の結果を出す。
// この関数の権限は kms:GetPublicKey だけで、署名と復号はできない

// 事後条件: 設定が読めなくても依存を返す（処理が要求ごとに 503 にする）。クライアントは作るだけで、呼ばない
export function defaultCloudOidcDeps(env: Readonly<Record<string, string | undefined>>, clients: { readonly kms?: KMSClient } = {}): CloudOidcDeps {
  const config = readCloudOidcConfig(env);
  return {
    config,
    signer: createKmsSigner(clients.kms ?? awsClient(KMSClient, "aws-control"), config?.signingKeys ?? []),
    clock: createClock(),
    log: (context) => createLogger(context),
  };
}

// 実行環境ごとに 1 回組む
export const handler = createCloudOidcHandler(defaultCloudOidcDeps(process.env));
