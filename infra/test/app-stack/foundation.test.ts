import { Match } from "aws-cdk-lib/assertions";
import type { Settings } from "@nd-factory/contracts/settings";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE_SETTINGS, INFRA_SETTINGS, PIPELINE_SETTINGS, hourlyCostResources, nameViolations, RETIRING_IDS, resources, stackRuleViolations, untaggedResources, withClientId } from "../support.ts";
import { type Built, EXPECTED_TABLES, LOGIN_DOMAIN, build, onlyResource, secretNamed, tableNamed } from "./support.ts";

// どの領域も使う土台（決まり・表・予算・秘密の器）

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

  it("スタックの決まりの 8 をどれも破らない", () => {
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

  it("DynamoDB の表は、fixtures/app-stack/tables/ に置いた表とちょうど同じで、どれも決めた論理 ID を持ち、使わなくなった表だけが消す設定で、ほかは残る", () => {
    const tables = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::DynamoDB::GlobalTable");
    expect(tables.map((r) => r.Properties?.TableName).sort()).toEqual(EXPECTED_TABLES.map((t) => t.table).sort());
    for (const { table, logicalId, retired } of EXPECTED_TABLES) {
      const { id, resource } = tableNamed(built.template, table);
      expect(id.startsWith(logicalId), table).toBe(true);
      expect([resource.DeletionPolicy, resource.UpdateReplacePolicy], table).toEqual(retired === true ? ["Delete", "Delete"] : ["Retain", "Retain"]);
    }
  });

  it("使わなくなった sprints・events の表は、論理 ID・名前・鍵を変えずに定義が残り、消す設定になっている（#3348）", () => {
    const tables = Object.entries(resources(built.template)).filter(([, r]) => r.Type === "AWS::DynamoDB::GlobalTable" && r.DeletionPolicy === "Delete");
    const keySchema = [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }];
    expect(tables.map(([id, r]) => ({ id, name: r.Properties?.TableName, keySchema: r.Properties?.KeySchema }))).toEqual([
      { id: "DbSprintsTable2AECE7A8", name: "acme-test-db-sprints", keySchema },
      { id: "DbEventsTable40077CAC", name: "acme-test-db-events", keySchema },
    ]);
    expect(tables.map(([id]) => id)).toEqual(RETIRING_IDS);
  });

  it("どの関数も、使わなくなった sprints・events・usage の表の権限と環境変数を持たない（#3348）", () => {
    const all = Object.entries(resources(built.template));
    const functions = all.filter(([, r]) => r.Type === "AWS::Lambda::Function");
    expect(functions.length).toBeGreaterThan(0);
    for (const [id, r] of functions) {
      const text = JSON.stringify(r.Properties);
      for (const word of ["SPRINTS_TABLE", "EVENTS_TABLE", "USAGE_TABLE"]) expect(text, id).not.toContain(word);
    }
    // 表の定義の外（関数・ロールの方針など）は、表の論理 ID も名前も指さない
    const outside = JSON.stringify(all.filter(([, r]) => r.Type !== "AWS::DynamoDB::GlobalTable"));
    for (const word of ["DbSprints", "DbEvents", "DbUsage", "acme-test-db-sprints", "acme-test-db-events", "acme-test-db-usage"]) expect(outside).not.toContain(word);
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

describe("AppStack の予算", () => {
  it("予算と知らせのトピックが app のスタックにあり、進行テーブルの DB・ネットワーク・ECS のクラスタは無い（#2730）", () => {
    const types = Object.values(resources(built.template)).map((r) => r.Type);
    expect(types.filter((type) => /^(AWS::(RDS|EC2|ECS)::|Custom::VpcRestrictDefaultSG$)/.test(type))).toEqual([]);
    built.template.resourceCountIs("AWS::Budgets::Budget", 1);
    built.template.resourceCountIs("AWS::SNS::Topic", 1);
    expect(built.missing).toEqual([]);
  });
});

describe("AppStack（インフラのキーあり）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(INFRA_SETTINGS);
  });

  it("設定のファイルの値で予算の額と範囲・宛先が変わる", () => {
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
    expect(secrets.map((r) => r.Properties?.Name).sort()).toEqual(["acme/test/google-oauth"]);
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
    const seen = templates.map((template) => {
      const secret = secretNamed(template, "acme/test/google-oauth");
      return JSON.stringify({ id: secret.id, props: secret.props });
    });
    expect(new Set(seen).size).toBe(1);
  }, 30_000);
});
