// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- フロントの置き場のクライアントを組む（#2710。横断の部品に S3 の呼び出しは無い）
import { S3Client } from "@aws-sdk/client-s3";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import { purgeWebFiles } from "../modules/web-files/purge.ts";
import { createWebFileStore } from "../modules/web-files/store.ts";

// フロントの置き場の古い版のファイルを消す Lambda の起点。スケジュールが 1 日 1 回呼ぶ。中身は modules/web-files/purge.ts にある。
// 読み書きできなければ投げ、Lambda の失敗として残す。消し残しは次の日の回が消す
export const handler = async (): Promise<void> => {
  const bucket = process.env[API_ENV_NAMES.webBucket];
  if (bucket === undefined || bucket === "") throw new Error(`環境変数 ${API_ENV_NAMES.webBucket} が無い`);
  await purgeWebFiles({ store: createWebFileStore(awsClient(S3Client, "aws-control"), bucket), released: { runtimeRelease: process.env["ND_RUNTIME_RELEASE"] ?? "", channelDev: process.env[API_ENV_NAMES.releaseChannelDev] ?? "" }, clock: createClock(), log: createLogger({ request_id: "scheduled", fn: "web-purge-fn", endpoint: "scheduled" }) });
};
