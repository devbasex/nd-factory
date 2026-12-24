// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 通知先の秘密を読むクライアントを awsClient で作る（横断の部品に Secrets Manager の呼び出しは無い）
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { createClock } from "@nd-factory/core/clock";
import { createDb, dynamoDocumentClient } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import type { DynamoDBStreamEvent } from "aws-lambda";
import { type DeliverDeps, deliverNotice } from "../modules/notices/deliver.ts";
import { createSender, vapidOf } from "../modules/notices/send.ts";
import { featureFlagsOf } from "../modules/saas/flags.ts";
import { createGithubApp, githubAppConfigOf, secretReader } from "../modules/projects/github-app.ts";
import { type ApiClients, tableNamesOf } from "./api-fn.ts";

// 通知を送る Lambda の起点。通知の表のストリームが、行ができるたびに呼ぶ。中身は modules/notices/deliver.ts にある

const FN = "notify-fn";

export function defaultDeliverDeps(env: Readonly<Record<string, string | undefined>>, client?: DynamoDBDocumentClient, clients: Pick<ApiClients, "fetch" | "secrets"> = {}): DeliverDeps {
  const clock = createClock();
  const log = createLogger({ request_id: "-", fn: FN, endpoint: "scheduled" });
  const webOrigin = env[API_ENV_NAMES.webOrigin];
  if (webOrigin === undefined || webOrigin === "") throw new Error("フロントの URL の環境変数が無い");
  const secret = secretReader(clients.secrets ?? awsClient(SecretsManagerClient, "aws-control"), clock);
  const outbound = { log, clock, ...(clients.fetch === undefined ? {} : { fetch: clients.fetch }) };
  const db = createDb(client ?? dynamoDocumentClient(), tableNamesOf(env));
  const githubConfig = githubAppConfigOf(env);
  const github = githubConfig === null ? null : createGithubApp(githubConfig, secret, outbound);
  return { db, github, clock, log, webOrigin, flags: featureFlagsOf(db, clock, log), send: createSender({ secret, vapid: vapidOf(env), webOrigin, outbound }) };
}

// 行を読み書きできなければ投げ、Lambda が同じまとまりを送り直す。送り終えた通知は行の送達の状態で見分け、2 度送らない
export function createNotifyHandler(deps: () => DeliverDeps): (event: DynamoDBStreamEvent) => Promise<void> {
  return async (event) => {
    const keys = event.Records.filter((r) => r.eventName === "INSERT").map((r) => ({ pk: r.dynamodb?.Keys?.["pk"]?.S ?? "", sk: r.dynamodb?.Keys?.["sk"]?.S ?? "" }));
    const ready = deps();
    const results = await Promise.allSettled(keys.filter((k) => k.sk.startsWith("NOTICE#")).map((key) => deliverNotice(ready, key)));
    const failures = results.filter((r) => r.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map((f) => f.reason as unknown), "通知を送れない");
  };
}

// 実行環境ごとに 1 回だけ組む。フラグの提供者は組むたびに SDK に登録され、読んだ値も使い回せなくなる
let ready: DeliverDeps | undefined;
export const deliverDepsOnce = (): DeliverDeps => (ready ??= defaultDeliverDeps(process.env));

export const handler = createNotifyHandler(deliverDepsOnce);
