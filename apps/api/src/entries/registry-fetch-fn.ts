// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 検索の元の写しの置き場のクライアントを組む（#3753。横断の部品に S3 の呼び出しは無い）
import { S3Client } from "@aws-sdk/client-s3";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import type { Context } from "aws-lambda";
import { createCatalogCopies } from "../modules/plugins/catalog-copies.ts";
import { fetchRegistry } from "../modules/plugins/catalog-mcp-registry.ts";

// MCP Registry を取得して写しを置き換える Lambda の起点。api-fn が、写しが古いときの検索で起こす。中身は modules/plugins/catalog-mcp-registry.ts にある
export const handler = async (_event: unknown, context: Context): Promise<void> => {
  const bucket = process.env[API_ENV_NAMES.pluginCatalogBucket];
  if (bucket === undefined || bucket === "") throw new Error(`環境変数 ${API_ENV_NAMES.pluginCatalogBucket} が無い`);
  await fetchRegistry({
    copies: createCatalogCopies(awsClient(S3Client, "aws-control"), bucket),
    log: createLogger({ request_id: context.awsRequestId, fn: "registry-fetch-fn", endpoint: "event" }),
    clock: createClock(),
    remainingMs: () => context.getRemainingTimeInMillis(),
  });
};
