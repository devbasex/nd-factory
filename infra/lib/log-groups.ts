import { CfnResource, RemovalPolicy, type Stack } from "aws-cdk-lib";
import { type CfnProject, Project } from "aws-cdk-lib/aws-codebuild";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import { LOG_RETENTION_DAYS } from "./log-retention.ts";

// 期限のあるロググループを、ログの行き先の無い関数と CodeBuild のすべてに作ってつなぐ。つながないと、動いたときに AWS が
// 期限の無いものを作る。CDK が足す関数（フロントの配置など）も漏らさないよう、スタックの資源を作り終えた後に呼ぶ。
// 名前は関数かプロジェクトと同じにする。前の版が残した /aws/lambda/<名前> と同じ名前では、既にあるので作れない。
// 名前の無い関数の分は CloudFormation がスタックの名前から付け、どちらもアプリの権限の境界が書き込みを許す名前に収まる
export function addLogGroups(stack: Stack): void {
  const create = (scope: Construct, logGroupName: string | undefined) =>
    new LogGroup(scope, "LogGroup", { logGroupName, retention: LOG_RETENTION_DAYS, removalPolicy: RemovalPolicy.DESTROY });
  for (const c of stack.node.findAll()) {
    if (c instanceof Project) {
      const cfn = c.node.defaultChild as CfnProject;
      const group = create(c, cfn.name);
      group.grantWrite(c);
      cfn.addPropertyOverride("LogsConfig.CloudWatchLogs", { Status: "ENABLED", GroupName: group.logGroupName });
    } else if (CfnResource.isCfnResource(c) && c.cfnResourceType === "AWS::Lambda::Function") {
      if (c instanceof CfnFunction && c.loggingConfig !== undefined) continue;
      const group = create(c.node.scope!, c instanceof CfnFunction ? c.functionName : undefined);
      c.addPropertyOverride("LoggingConfig", { LogGroup: group.logGroupName });
    }
  }
}
