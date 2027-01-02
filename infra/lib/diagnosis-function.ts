import { fileURLToPath } from "node:url";
import type { Settings } from "@nd-factory/contracts/settings";
import { Duration, RemovalPolicy, type Stack } from "aws-cdk-lib";
import { AttributeType, Billing, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import type { IFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { DIAGNOSIS_CONFIG_ENV, type DiagnosisConfig } from "./diagnosis/config.ts";
import { LOG_RETENTION_DAYS, autoLogGroupPrefixes } from "./log-retention.ts";
import { appFunctionNames, appResourceNames, installationPrefixes, pipelineResourceNames } from "./naming.ts";
import { nodeFunction } from "./node-function.ts";

// 診断の関数（docs/nd-factory/server-diagnosis.md）。アプリの関数のログの本文を読めるので、main へのマージだけで中身を変えられないよう、
// 人が差分を見て反映するパイプラインのスタックに置く。書けるのは、回数の表と自分のログだけ

const ENTRY = fileURLToPath(new URL("diagnosis/handler.ts", import.meta.url));

/** フロントの置き場の、アプリのスタックでの論理 ID の頭（app-stack.ts の WebBucket） */
export const WEB_BUCKET_ID = "WebBucket";

export function addDiagnosisFunction(stack: Stack, s: Settings, appStack: string): IFunction {
  const name = pipelineResourceNames(s).diagnosis;
  const app = appResourceNames(s);
  const namePrefix = `${installationPrefixes(s).resource}-`;
  const functionGroups = appFunctionNames(s);
  const arn = (service: string, resource: string) => `arn:${stack.partition}:${service}:${stack.region}:${stack.account}:${resource}`;

  // その日の回数だけを持つ。失っても、その日の回数が 0 に戻るだけなので、残さず、控えも取らない
  const calls = new TableV2(stack, "DiagnosisCalls", {
    tableName: name,
    partitionKey: { name: "day", type: AttributeType.STRING },
    billing: Billing.onDemand(),
    timeToLiveAttribute: "expires_at",
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const logGroup = new LogGroup(stack, "DiagnosisLogs", { logGroupName: name, retention: LOG_RETENTION_DAYS, removalPolicy: RemovalPolicy.DESTROY });

  // 既定のロールに付く AWS の管理ポリシーは、すべてのロググループに書ける。使わずに自分のロググループだけを許す
  const role = new Role(stack, "DiagnosisRole", { assumedBy: new ServicePrincipal("lambda.amazonaws.com") });
  logGroup.grantWrite(role);
  const allow = (action: string, resources: string[]) => role.addToPolicy(new PolicyStatement({ actions: [action], resources }));
  allow("dynamodb:UpdateItem", [calls.tableArn]);
  allow("logs:StartQuery", functionGroups.map((group) => arn("logs", `log-group:${group}:*`)));
  allow("logs:DescribeLogGroups", [arn("logs", "log-group:*")]);
  allow("cloudformation:ListStackResources", [arn("cloudformation", `stack/${appStack}/*`)]);
  // この 2 つは資源で限れない
  allow("logs:GetQueryResults", ["*"]);
  allow("cloudwatch:GetMetricData", ["*"]);

  const config: DiagnosisConfig = {
    namePrefix,
    functionGroups,
    requestGroups: [app.apiFunction, app.machineApiFunction, app.secretIntakeFunction, app.secretViewFunction],
    groupPrefixes: [namePrefix, ...autoLogGroupPrefixes(s), name.slice(0, -"check-read".length)],
    appStack,
    webBucketId: WEB_BUCKET_ID,
    callsTable: name,
  };
  return nodeFunction(stack, "DiagnosisFunction", {
    functionName: name,
    entry: ENTRY,
    // クエリの待ち（source.ts の QUERY_DEADLINE_MS）より長く、AWS CLI の読み取りの待ち（60 秒）より短くする。CLI が待ちきれずに呼び直すと、回数を余分に使う
    timeout: Duration.seconds(55),
    role,
    logGroup,
    environment: { [DIAGNOSIS_CONFIG_ENV]: JSON.stringify(config) },
  });
}
