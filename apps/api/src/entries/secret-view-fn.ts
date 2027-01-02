import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createLogger } from "@nd-factory/core/log";
import { createSecretDecryptor, type SecretDecryptor } from "../modules/secrets/encrypt.ts";
import { createSecretViewHandlers } from "../modules/secrets/view.ts";
import { API_ENV, type ApiDeps, createApiHandler, defaultApiDeps } from "./api-fn.ts";

// 値の表示の関数（secret-view-fn）の起点（docs/nd-factory/secret-view.md の「値の表示の関数」）。認証・認可・追加認証・記録は api-fn と同じ部品を通し、
// 操作は secret_values.get だけを組む。エンドポイント machine の要求は受けない

const FN = "secret-view-fn";

export function secretViewDeps(env: Readonly<Record<string, string | undefined>>, client?: DynamoDBDocumentClient, decrypt: SecretDecryptor = createSecretDecryptor(env[API_ENV.secretsKeyId])): ApiDeps {
  const { machine: _machine, ...deps } = defaultApiDeps(env, client);
  return { ...deps, handlers: createSecretViewHandlers(decrypt), log: (context) => createLogger({ ...context, fn: FN }) };
}

// 実行環境ごとに 1 回組む
export const handler = createApiHandler(secretViewDeps(process.env));
