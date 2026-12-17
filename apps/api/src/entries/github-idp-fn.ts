// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 署名のポートへ渡す KMS のクライアントを作る（#86 の詳細設計。横断の部品に KMS の呼び出しは無い）
import { KMSClient } from "@aws-sdk/client-kms";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createClock } from "@nd-factory/core/clock";
import { createDb, dynamoDocumentClient, TABLE_PURPOSES, type TableNames } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import { createCodeMarks } from "../modules/github-idp/code-marks.ts";
import { readGithubIdpConfig } from "../modules/github-idp/config.ts";
import { createGithubClient } from "../modules/github-idp/github-client.ts";
import { createGithubIdpHandler } from "../modules/github-idp/index.ts";
import type { GithubIdpDeps } from "../modules/github-idp/ports.ts";
import { createKmsSigner } from "../modules/oidc-signing/kms-signer.ts";

// GitHub のサインインの仲介の関数（Lambda）の起点。設定とポートの中身を組み、createGithubIdpHandler の結果を出す。
// GitHub の client secret は利用者プールが token の要求に載せて送るため、秘密の値の置き場を読むクライアントを作らない

// 関数の名前（ログの文脈の fn）
const FN = "github-idp-fn";

// 仲介が書くのは利用者の表（使った認可コードの印の行）だけで、ほかの表の名前は空のままにする
function tableNamesOf(usersTable: string): TableNames {
  return Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, purpose === "users" ? usersTable : ""])) as TableNames;
}

// 事後条件: 設定が読めなくても依存を返す（処理が要求ごとに 503 にする）。クライアントは作るだけで、呼ばない
export function defaultGithubIdpDeps(
  env: Readonly<Record<string, string | undefined>>,
  clients: { readonly dynamo?: DynamoDBDocumentClient; readonly kms?: KMSClient } = {},
): GithubIdpDeps {
  const clock = createClock();
  const config = readGithubIdpConfig(env);
  return {
    config,
    // GitHub への呼び出しの要約は実行環境ごとの書き手で出す。要求ごとの行は処理が書く
    github: createGithubClient({ clock, log: createLogger({ request_id: "-", fn: FN, endpoint: "github" }) }),
    signer: createKmsSigner(clients.kms ?? awsClient(KMSClient, "aws-control"), config?.signingKeys ?? []),
    marks: createCodeMarks(createDb(clients.dynamo ?? dynamoDocumentClient(), tableNamesOf(config?.usersTable ?? "")), clock),
    clock,
    log: (context) => createLogger(context),
  };
}

// 実行環境ごとに 1 回組む
export const handler = createGithubIdpHandler(defaultGithubIdpDeps(process.env));
