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

  it("消した記録の行は期限で消える", () => {
    const table = all.find(([, r]) => r.Properties?.["TableName"] === "acme-test-db-secrets")![1];
    expect(table.Properties).toMatchObject({ TimeToLiveSpecification: { AttributeName: "expire_at", Enabled: true } });
  });

  it("鍵の権限は api-fn とマシンの API の関数と受け取りの関数と値の表示の関数だけが持ち、api-fn と受け取りの関数はシークレットの暗号化（とデータキーの作成）だけ、マシンの API の関数は復号と読み取りだけ、定期の処理はテーブルの読み出しと行の削除だけ、行の版の移行は読みと書き直しだけ、数え上げは読み出しだけを許す", () => {
    const tableId = all.find(([, r]) => r.Properties?.["TableName"] === "acme-test-db-secrets")![0];
    const roleOf = (name: string) => (all.find(([, r]) => r.Properties?.["FunctionName"] === name)![1].Properties!["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const view = roleOf("acme-test-secret-view");
    const [api, machine, intake, purge, migrate, census] = [roleOf("acme-test-api-fn"), roleOf("acme-test-machine-api"), roleOf("acme-test-secret-intake"), roleOf("acme-test-local-purge"), roleOf("acme-test-row-migrate"), roleOf("acme-test-row-census")];
    const granted = (id: string) => all.filter(([, r]) => (r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy" || r.Type === "AWS::IAM::Role") && JSON.stringify(r.Properties).includes(id)).map(([, r]) => r);
    const statements = (id: string, role: string) =>
      granted(id)
        .filter((r) => JSON.stringify(r.Properties!["Roles"]) === JSON.stringify([{ Ref: role }]))
        .flatMap((r) => (r.Properties!["PolicyDocument"] as { Statement: Statement[] }).Statement)
        .filter((s) => JSON.stringify(s).includes(id));
    const holders = (id: string) => granted(id).map((r) => (r.Properties!["Roles"] as { Ref: string }[]).map((x) => x.Ref)).flat().sort();
    expect(holders(keyId)).toEqual([api, machine, intake, view].sort());
    expect(holders(tableId)).toEqual([api, machine, intake, view, purge, migrate, census].sort());
    const use = (action: string | string[], purpose = "secret") => [{ Effect: "Allow", Action: action, Resource: { "Fn::GetAtt": [keyId, "Arn"] }, Condition: { StringEquals: { "kms:EncryptionContext:purpose": purpose } } }];
    // 4 KB を超える値はデータキーに包むので、暗号化の側だけがデータキーを作れる（#1505）
    // api-fn が復号できるのは、用途 mfa の暗号文（認証アプリのキー）だけ（#3714）
    expect(statements(keyId, api)).toEqual([...use(["kms:Encrypt", "kms:GenerateDataKey"]), ...use(["kms:Encrypt", "kms:Decrypt"], "mfa")]);
    expect(statements(keyId, machine)).toEqual(use("kms:Decrypt"));
    expect(statements(tableId, machine).map((s) => s.Action)).toEqual([["dynamodb:GetItem", "dynamodb:Query"]]);
    // 登録済みの値を返す関数（#4175）は、復号と 1 行の読み取りだけ。暗号化も書き込みもできない
    expect(statements(keyId, view)).toEqual(use("kms:Decrypt"));
    expect(statements(tableId, view).map((s) => s.Action)).toEqual(["dynamodb:GetItem"]);
    // PC から転送の値を受ける関数（#1505）は、暗号化と登録の書き込みだけ。復号も行の削除もできない
    expect(statements(keyId, intake)).toEqual(use(["kms:Encrypt", "kms:GenerateDataKey"]));
    expect(statements(tableId, intake).map((s) => s.Action)).toEqual([["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"]]);
    // 移したかアーカイブしたプロジェクトの分（Scan）と、消した利用者とチームの置き場の分（Query。#131）
    expect(statements(tableId, purge).map((s) => s.Action)).toEqual([
      ["dynamodb:Scan", "dynamodb:DeleteItem"],
      ["dynamodb:Query", "dynamodb:DeleteItem"],
    ]);
    // 行の版を上げるとき（database.md の「行の版を上げる」）。鍵は持たず、暗号文のまま読んで書き直す
    expect(statements(tableId, migrate).map((s) => s.Action)).toEqual([["dynamodb:Scan", "dynamodb:GetItem"], "dynamodb:PutItem"]);
    expect(statements(tableId, census).map((s) => s.Action)).toEqual(["dynamodb:Scan"]);
  });
});
