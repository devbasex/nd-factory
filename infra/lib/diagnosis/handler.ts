import { setTimeout as wait } from "node:timers/promises";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DIAGNOSIS_CONFIG_ENV, type DiagnosisConfig } from "./config.ts";
import { diagnose } from "./diagnose.ts";
import { createSource } from "./source.ts";

// 診断の関数の起点。中身は diagnose.ts にある。確認のロールが aws lambda invoke で呼ぶ

export const handler = async (event: unknown): Promise<object> => {
  const config = JSON.parse(process.env[DIAGNOSIS_CONFIG_ENV]!) as DiagnosisConfig;
  const clients = {
    logs: new CloudWatchLogsClient({}),
    metrics: new CloudWatchClient({}),
    stacks: new CloudFormationClient({}),
    db: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  };
  const source = createSource(clients, config, { now: Date.now, wait });
  return await diagnose(event, { source, config, now: Date.now, log: (line) => console.log(JSON.stringify(line)) });
};
