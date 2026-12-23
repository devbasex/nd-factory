import type { CfnElement } from "aws-cdk-lib";
import { Match } from "aws-cdk-lib/assertions";
import type { Settings } from "@nd-factory/contracts/settings";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE_SETTINGS, INFRA_SETTINGS, PIPELINE_SETTINGS, hourlyCostResources, nameViolations, resources, stackRuleViolations, untaggedResources, withClientId } from "../support.ts";
import { type Built, EXPECTED_TABLES, LOGIN_DOMAIN, build, onlyResource, secretNamed, tableNamed } from "./support.ts";

// どの領域も使う土台（決まり・表・ネットワークと進行表の DB と予算・秘密の器）

let built: Built;
beforeAll(() => {
  built = build(BASE_SETTINGS);
});

// どの領域の資源にも当たる決まり（名前・タグ・費用・Lambda の実行環境・スタックの決まり）
describe("AppStack の決まり（client_id なし）", () => {
  it("名前を持つ資源はすべて <prefix>-<environment>- で始まり、スタックの名前も同じ頭を持つ", () => {
    expect(built.stack.stackName).toBe("acme-test-app");
    expect(nameViolations(built.template, BASE_SETTINGS)).toEqual([]);
    built.template.hasResourceProperties("AWS::DynamoDB::GlobalTable", { TableName: "acme-test-db-users" });
    built.template.hasResourceProperties("AWS::Cognito::UserPoolDomain", { Domain: LOGIN_DOMAIN });
    built.template.hasResourceProperties("AWS::SecretsManager::Secret", { Name: "acme/test/google-oauth" });
  });

  it("すべての資源にタグ app-prefix と app-env が付く", () => {
    expect(untaggedResources(built.stack, BASE_SETTINGS)).toEqual([]);
  });

  it("時間で費用が掛かる資源を作らない", () => {
    expect(hourlyCostResources(built.template)).toEqual([]);
  });

  it("Node の Lambda はどれも nodejs24.x で動く（束ねる依存の engines の下限を満たす。p-retry 9 は node>=22）", () => {
    const runtimes = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::Lambda::Function")
      .map((r) => String(r.Properties?.Runtime))
      .filter((rt) => rt.startsWith("nodejs"));
    expect(runtimes.length).toBeGreaterThan(0);
    expect(new Set(runtimes)).toEqual(new Set(["nodejs24.x"]));
  });

  it("スタックの決まりの 9 をどれも破らない", () => {
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});

describe("AppStack の決まり（client_id あり）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(withClientId(BASE_SETTINGS));
  });

  it("名前・タグ・費用の決まりは client_id があっても同じ", () => {
    expect(nameViolations(built.template, BASE_SETTINGS)).toEqual([]);
    expect(untaggedResources(built.stack, BASE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});

// 骨組みの古い利用者の表（accounts）の論理 ID。#1207 の 2 回目の反映で定義を外し、反映のパイプラインが表を消す
const OLD_TABLE_ID = "UsersTable9725E9C8";

describe("AppStack の表", () => {
  it("利用者の表は要求の数の課金で、pk と sk の文字列の鍵を持つ", () => {
    built.template.hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      AttributeDefinitions: Match.arrayWith([
        { AttributeName: "pk", AttributeType: "S" },
        { AttributeName: "sk", AttributeType: "S" },
      ]),
    });
  });

  it("db-users の表は GitHub の設定が無くても 1 つあり、構成の ID は DbUsers で、expire_at の TTL を持ち、残る", () => {
    const { id, resource } = tableNamed(built.template, "acme-test-db-users");
    expect(id).toBe("DbUsersTableA852859C");
    expect(id).not.toBe(OLD_TABLE_ID);
    expect(resource.Properties?.TimeToLiveSpecification).toEqual({ AttributeName: "expire_at", Enabled: true });
    expect(resource.DeletionPolicy).toBe("Retain");
    expect(resource.UpdateReplacePolicy).toBe("Retain");
  });

  it("DynamoDB の表は、fixtures/app-stack/tables/ に置いた表とちょうど同じで、どれも決めた論理 ID で残る", () => {
    const tables = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::DynamoDB::GlobalTable");
    expect(tables.map((r) => r.Properties?.TableName).sort()).toEqual(EXPECTED_TABLES.map((t) => t.table).sort());
    for (const { table, logicalId } of EXPECTED_TABLES) {
      const { id, resource } = tableNamed(built.template, table);
      expect(id.startsWith(logicalId), table).toBe(true);
      expect(resource.DeletionPolicy, table).toBe("Retain");
    }
  });

  it("古い accounts の表は定義ごと外れ、論理 ID も名前もどこからも指されない（#1207 の 2 回目の反映で表が消える）", () => {
    const template = JSON.stringify(built.template.toJSON());
    expect(template).not.toContain(OLD_TABLE_ID);
    expect(template).not.toContain("acme-test-accounts");
  });

  it("サービスの表は PITR を持ち、表とフロントの置き場はスタックを消しても残る", () => {
    for (const name of ["acme-test-db-users", "acme-test-db-teams", "acme-test-db-audit", "acme-test-db-idempotency"]) {
      const { resource } = tableNamed(built.template, name);
      expect(resource.Properties?.Replicas).toEqual([
        expect.objectContaining({ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } }),
      ]);
      expect(resource.DeletionPolicy).toBe("Retain");
      expect(resource.UpdateReplacePolicy).toBe("Retain");
    }
    built.template.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
  });
});

describe("AppStack のネットワーク・進行表の DB・予算", () => {
  it("ネットワーク・進行表の DB・予算が app のスタックにあり、ECS のクラスタは無い（受け入れ条件 4、#1204）", () => {
    built.template.resourceCountIs("AWS::EC2::VPC", 1);
    built.template.resourceCountIs("AWS::RDS::DBCluster", 1);
    built.template.resourceCountIs("AWS::ECS::Cluster", 0);
    built.template.resourceCountIs("AWS::Budgets::Budget", 1);
    built.template.resourceCountIs("AWS::SNS::Topic", 1);
    built.template.hasResourceProperties("AWS::EC2::VPC", { CidrBlock: "10.80.0.0/16" });
  });

  it("DB の用意の関数が app のスタックにあり、スタックの進行表の DB を指し、DynamoDB の権限を持たない（受け入れ条件 4）", () => {
    const { stack, template } = built;
    const fnId = stack.getLogicalId(stack.dbPrep.fn.node.defaultChild as CfnElement);
    const fn = resources(template)[fnId]!;
    expect(fn.Properties?.FunctionName).toBe("acme-test-db-prep");
    expect(fn.Properties?.VpcConfig).toBeUndefined();
    const clusterId = stack.getLogicalId(stack.progressDb.cluster.node.defaultChild as CfnElement);
    const vars = (fn.Properties?.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(JSON.stringify(vars.DB_PREP_CLUSTER_ARN)).toContain(JSON.stringify({ Ref: clusterId }));
    expect(vars.DB_PREP_SECRET_PREFIX).toBe("acme/test/progress-db/");
    // 終わりの記録の口の権限は #6 が grantCompletionAccess で足す。この課題の版は足さない
    const roleId = stack.getLogicalId(stack.dbPrep.fn.role!.node.defaultChild as CfnElement);
    const policies = Object.values(resources(template)).filter(
      (r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles ?? []).includes(`"${roleId}"`),
    );
    expect(policies.length).toBeGreaterThan(0);
    expect(JSON.stringify(policies)).not.toContain("dynamodb:");
  });

  it("サブネットの AZ は Fn::GetAZs の先頭の 2 つで、合成は AZ の lookup を求めない（cdk.context.json を作らない）", () => {
    const subnets = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::EC2::Subnet");
    const azs = subnets.map((r) => JSON.stringify(r.Properties?.AvailabilityZone)).sort();
    const select = (i: number) => JSON.stringify({ "Fn::Select": [i, { "Fn::GetAZs": "" }] });
    expect(azs).toEqual([select(0), select(1)]);
    expect(built.missing).toEqual([]);
  });
});

describe("AppStack（インフラのキーあり）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(INFRA_SETTINGS);
  });

  it("設定のファイルの値で VPC の範囲・最大 ACU・予算の額と範囲・宛先が変わる", () => {
    built.template.hasResourceProperties("AWS::EC2::VPC", { CidrBlock: "10.20.0.0/20" });
    built.template.hasResourceProperties("AWS::RDS::DBCluster", {
      ServerlessV2ScalingConfiguration: Match.objectLike({ MaxCapacity: 16 }),
    });
    const budget = onlyResource(built.template, "AWS::Budgets::Budget").props.Budget as Record<string, unknown>;
    expect(budget.BudgetLimit).toEqual({ Amount: 100, Unit: "USD" });
    expect(budget.FilterExpression).toBeUndefined();
    built.template.resourceCountIs("AWS::SNS::Subscription", 2);
    // 名前・タグ・費用・スタックの決まりは同じ
    expect(nameViolations(built.template, INFRA_SETTINGS)).toEqual([]);
    expect(untaggedResources(built.stack, INFRA_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});

describe("AppStack の秘密の器", () => {
  it("合成の出力に秘密の値が無い（器は自動で作る値の設定だけを持つ）", () => {
    const secrets = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::SecretsManager::Secret");
    expect(secrets.map((r) => r.Properties?.Name).sort()).toEqual(["acme/test/google-oauth", "acme/test/progress-db-admin"]);
    for (const secret of secrets) {
      expect(secret.Properties?.SecretString).toBeUndefined();
      expect(secret.Properties?.GenerateSecretString).toBeDefined();
    }
    expect(JSON.stringify(built.template.toJSON())).not.toContain('"SecretString"');
  });

  it("器の論理 ID・名前・生成の設定は、接頭辞と環境のほかの設定の値で変わらない", () => {
    const variants: Settings[] = [
      BASE_SETTINGS,
      withClientId(BASE_SETTINGS),
      PIPELINE_SETTINGS,
      { ...PIPELINE_SETTINGS, pipeline: { repository: "example-org/other-app", branch: "release" } },
      INFRA_SETTINGS,
    ];
    // 合成は api-fn の束ねを含み 1 回が重いため、設定ごとに 1 回だけ作る
    const templates = variants.map((s) => build(s).template);
    for (const name of ["acme/test/google-oauth", "acme/test/progress-db-admin"]) {
      const seen = templates.map((template) => {
        const secret = secretNamed(template, name);
        return JSON.stringify({ id: secret.id, props: secret.props });
      });
      expect(new Set(seen).size, name).toBe(1);
    }
  }, 30_000);
});
