import type { Settings } from "@nd-factory/contracts/settings";
import { DefaultStackSynthesizer } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { appQualifier } from "../lib/naming.ts";
import { BASE_SETTINGS, newApp, PIPELINE_SETTINGS, resources, TEST_ENV, tempNdRuntimeBundle, tempWebDist, untaggedResources } from "./support.ts";

// シークレットの保管（#754）の鍵とテーブル。パイプラインのある設置は、入口（bin/app.ts）と同じくアプリ専用の bootstrap で合成する

function build(settings: Settings) {
  const stack = new AppStack(newApp(), "acme-test-app", {
    env: TEST_ENV,
    settings,
    webDistPath: tempWebDist(),
    ndRuntimeBundlePath: tempNdRuntimeBundle(),
    ...(settings.pipeline ? { synthesizer: new DefaultStackSynthesizer({ qualifier: appQualifier(settings) }) } : {}),
  });
  return { stack, all: Object.entries(resources(Template.fromStack(stack))) };
}

type Statement = { Effect: string; Action: string | string[]; Principal?: unknown; Condition?: unknown };

describe.each([
  ["パイプラインの無い設置", BASE_SETTINGS, "hnb659fds"],
  ["パイプラインのある設置", PIPELINE_SETTINGS, appQualifier(PIPELINE_SETTINGS)],
])("シークレットの保管（%s）", (_name, settings, qualifier) => {
  const { stack, all } = build(settings);
  const [keyId, key] = all.find(([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith("SecretsKey"))!;

  it("鍵は対称で毎年入れ替わり、スタックを消しても残り、この設置のタグが付く", () => {
    expect(key).toMatchObject({ DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain", Properties: { EnableKeyRotation: true } });
    // 指定が無ければ、暗号化と復号に使う対称の鍵になる
    expect(key.Properties).not.toHaveProperty("KeySpec");
    expect(key.Properties).not.toHaveProperty("KeyUsage");
    expect(untaggedResources(stack, settings)).toEqual([]);
  });

  it("鍵の側の方針が、反映の実行のロールによる削除の予約と無効化だけを拒む", () => {
    const denies = (key.Properties!["KeyPolicy"] as { Statement: Statement[] }).Statement.filter((s) => s.Effect === "Deny");
    const role = `:iam::123456789012:role/cdk-${qualifier}-cfn-exec-role-123456789012-us-west-2`;
    expect(denies).toEqual([
      {
        Effect: "Deny",
        Action: ["kms:ScheduleKeyDeletion", "kms:DisableKey"],
        Principal: { AWS: "*" },
        Resource: "*",
        Condition: { ArnEquals: { "aws:PrincipalArn": { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, role]] } } },
      },
    ]);
  });

  it("テーブル secrets は時点を指した復元ができ、スタックを消しても残る", () => {
    const table = all.find(([, r]) => r.Properties?.["TableName"] === "acme-test-db-secrets")![1];
    expect(table).toMatchObject({ DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain", Properties: { Replicas: [{ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } }] } });
  });

  it("使う操作ができるまで、どのロールにも鍵とテーブルの権限を与えない", () => {
    const tableId = all.find(([, r]) => r.Properties?.["TableName"] === "acme-test-db-secrets")![0];
    const policies = all.filter(([, r]) => r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::Role").map(([, r]) => JSON.stringify(r.Properties));
    expect(policies.length).toBeGreaterThan(0);
    for (const id of [keyId, tableId]) expect(policies.filter((p) => p.includes(id))).toEqual([]);
  });
});
