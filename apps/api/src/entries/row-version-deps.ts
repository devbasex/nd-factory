// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 表の移しと版の数えが自分を起こし直す Lambda のクライアントを awsClient で作る（#88。横断の部品に Lambda の呼び出しは無い）
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { TABLES } from "@nd-factory/contracts/tables";
import { createClock } from "@nd-factory/core/clock";
import { createDb, dynamoDocumentClient } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { awsClient } from "@nd-factory/core/outbound";
import { tableNamesOf } from "./api-fn.ts";
import type { MigrateDeps } from "./migrate.ts";

// 表の移しと版の数えの関数（docs/nd-factory/detail/database.md の「行の版を上げる」）の起点が共有する依存。
// 時間切れの前の続きの起動は、自分の関数（Lambda が入れる AWS_LAMBDA_FUNCTION_NAME）だけを Event の呼び出しで起こす。
// 実行のロールは、自分の関数の ARN にだけ lambda:InvokeFunction を持つ

type LambdaSender = Pick<LambdaClient, "send">;

export type RowVersionClients = { readonly db?: DynamoDBDocumentClient; readonly lambda?: LambdaSender };

// 自分の関数の名前が無ければ投げる（Lambda の失敗として残し、ほかの関数を起こさない）
export function selfInvoker(env: Readonly<Record<string, string | undefined>>, client: LambdaSender = awsClient(LambdaClient, "aws-control")): (event: object) => Promise<void> {
  const functionName = env["AWS_LAMBDA_FUNCTION_NAME"];
  if (functionName === undefined || functionName.length === 0) throw Object.assign(new Error("自分の関数の名前の環境変数が無い"), { name: "FunctionNameMissing" });
  return async (event) => {
    await client.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "Event", Payload: new TextEncoder().encode(JSON.stringify(event)) }));
  };
}

// fn はログの文脈の関数の名前で、受け口の名前も兼ねる
export function rowVersionDeps(
  env: Readonly<Record<string, string | undefined>>,
  fn: "migrate" | "census",
  clients: RowVersionClients = {},
): Omit<MigrateDeps, "remainingMs"> & { readonly reinvoke: (event: object) => Promise<void> } {
  return {
    db: createDb(clients.db ?? dynamoDocumentClient(), tableNamesOf(env)),
    clock: createClock(),
    log: createLogger({ request_id: fn, fn: `row-${fn}`, endpoint: fn }),
    tables: TABLES,
    reinvoke: selfInvoker(env, clients.lambda),
  };
}
