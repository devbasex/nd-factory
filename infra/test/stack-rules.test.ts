import { type CfnElement, CfnResource, RemovalPolicy } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { AttributeType, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { CfnNatGateway } from "aws-cdk-lib/aws-ec2";
import { CfnService, CfnTaskSet } from "aws-cdk-lib/aws-ecs";
import { CfnFunction } from "aws-cdk-lib/aws-lambda";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { describe, expect, it } from "vitest";
import type { Construct } from "constructs";
import type { AppStack } from "../lib/app-stack.ts";
import { build, newAppStack } from "./app-stack/support.ts";
import { BASE_SETTINGS, type StackRule, type StackRuleViolation, stackRuleViolations } from "./support.ts";

// スタックの決まりの検査。今の AppStack に違反を 1 つだけ足した合成の出力で、その 1 件だけが当たることを照らす

function idOf(stack: AppStack, el: CfnElement): string {
  return stack.getLogicalId(el);
}

// 構成の下にある、その種類の L1 の資源（ただ 1 つ）
function cfnOf(scope: Construct, type: string): CfnResource {
  const root = type === "AWS::CloudFront::Distribution" ? scope.node.findChild("WebDistribution") : type === "AWS::CloudFront::Function" ? scope.node.findChild("WebRewrite") : scope;
  const found = root.node.findAll().filter((c): c is CfnResource => CfnResource.isCfnResource(c) && c.cfnResourceType === type);
  expect(found).toHaveLength(1);
  return found[0]!;
}

// 違反を 1 つ足し、当たるべき論理 ID を返す
const BREAKS: Record<StackRule, (stack: AppStack) => string> = {
  nat: (stack) => idOf(stack, new CfnNatGateway(stack, "BadNat", { subnetId: "subnet-0example" })),
  lambda_in_vpc: (stack) =>
    idOf(
      stack,
      new CfnFunction(stack, "BadFunction", {
        code: { zipFile: "exports.handler = async () => {};" },
        role: "arn:aws:iam::123456789012:role/example",
        runtime: "nodejs24.x",
        handler: "index.handler",
        vpcConfig: { subnetIds: ["subnet-0example"], securityGroupIds: ["sg-0example"] },
      }),
    ),
  ecs_service: (stack) => idOf(stack, new CfnService(stack, "BadService", { cluster: "example-cluster" })),
  deletable: (stack) => {
    const bucket = new Bucket(stack, "BadBucket", { removalPolicy: RemovalPolicy.DESTROY });
    return idOf(stack, bucket.node.defaultChild as CfnElement);
  },
  pitr: (stack) => {
    const table = new TableV2(stack, "BadTable", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    return idOf(stack, table.node.defaultChild as CfnElement);
  },
  web_rewrite_missing: (stack) => {
    const dist = cfnOf(stack, "AWS::CloudFront::Distribution");
    dist.addPropertyDeletionOverride("DistributionConfig.DefaultCacheBehavior.FunctionAssociations");
    return idOf(stack, dist);
  },
  assets_function: (stack) => {
    const dist = cfnOf(stack, "AWS::CloudFront::Distribution");
    const fn = cfnOf(stack, "AWS::CloudFront::Function");
    dist.addPropertyOverride("DistributionConfig.CacheBehaviors.0.FunctionAssociations", [
      { EventType: "viewer-request", FunctionARN: fn.getAtt("FunctionARN") },
    ]);
    return idOf(stack, dist);
  },
  error_fallback: (stack) => {
    const dist = cfnOf(stack, "AWS::CloudFront::Distribution");
    dist.addPropertyOverride("DistributionConfig.CustomErrorResponses", [
      { ErrorCode: 404, ResponseCode: 200, ResponsePagePath: "/index.html" },
    ]);
    return idOf(stack, dist);
  },
};

describe("stackRuleViolations", () => {
  it("今の AppStack では 0 件", () => {
    expect(stackRuleViolations(build(BASE_SETTINGS).template)).toEqual([]);
  });

  // 合成は 1 回に 1 秒ほどかかるので、違反をまとめて足して 1 回だけ合成する。どの違反も、自分の決まりと論理 ID の 1 件だけに当たる
  it("決まりごとの違反とタスクセットを 1 つずつ足すと、足した分だけを 1 件ずつ返す", () => {
    const stack = newAppStack(BASE_SETTINGS);
    const added = (Object.keys(BREAKS) as StackRule[]).map((rule) => ({ rule, id: BREAKS[rule](stack) }));
    const taskSet = new CfnTaskSet(stack, "BadTaskSet", {
      cluster: "example-cluster",
      service: "example-service",
      taskDefinition: "arn:aws:ecs:ap-northeast-1:123456789012:task-definition/example:1",
    });
    added.push({ rule: "ecs_service", id: idOf(stack, taskSet) });
    const sorted = (list: StackRuleViolation[]) => list.map((v) => `${v.rule} ${v.id}`).sort();
    expect(sorted(stackRuleViolations(Template.fromStack(stack)))).toEqual(sorted(added));
  });
});
