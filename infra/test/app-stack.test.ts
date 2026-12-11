import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import type { Settings } from "@nd-factory/contracts/settings";
import { App, type CfnElement } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import routesData from "@nd-factory/contracts/generated/routes.json" with { type: "json" };
import { beforeAll, describe, expect, it } from "vitest";
import { AppStack, SIGNIN_TEAM_OPERATIONS } from "../lib/app-stack.ts";
import { WEB_REWRITE_CODE } from "../lib/web-rewrite.ts";
import {
  BASE_SETTINGS,
  GOOGLE_CLIENT_ID,
  PIPELINE_SETTINGS,
  TEST_ENV,
  INFRA_SETTINGS,
  hourlyCostResources,
  nameViolations,
  resources,
  stackRuleViolations,
  tempWebDist,
  untaggedResources,
  withClientId,
} from "./support.ts";

// 利用者プールのドメインの名前。端点の URL はこの名前から組み立てる（ソースに端点の文字列を書くと漏れの検査に当たる。#98）
const LOGIN_DOMAIN = "acme-test-login";

type Built = { stack: AppStack; template: Template; missing: unknown[] };

function build(s: Settings): Built {
  const app = new App();
  const stack = new AppStack(app, "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist() });
  const template = Template.fromStack(stack);
  // 合成が求めた context の値（lookup）。1 つでもあれば CLI が cdk.context.json を作る
  const missing = app.synth().manifest.missing ?? [];
  return { stack, template, missing };
}

type FoundResource = { id: string; props: Record<string, unknown> };
type TemplateResource = ReturnType<typeof resources>[string];

// 条件に合う資源がちょうど 1 つあることを確かめ、その論理 ID と Properties を返す
function soleResource(template: Template, label: string, matches: (r: TemplateResource) => boolean): FoundResource {
  const found = Object.entries(resources(template)).filter(([, r]) => matches(r));
  expect(found, label).toHaveLength(1);
  const [id, r] = found[0]!;
  return { id, props: r.Properties ?? {} };
}

function secretNamed(template: Template, name: string): FoundResource {
  return soleResource(template, name, (r) => r.Type === "AWS::SecretsManager::Secret" && r.Properties?.Name === name);
}

function onlyResource(template: Template, type: string): FoundResource {
  return soleResource(template, type, (r) => r.Type === type);
}

type CacheBehavior = {
  PathPattern?: string;
  TargetOriginId: string;
  ViewerProtocolPolicy: string;
  FunctionAssociations?: { EventType: string; FunctionARN: unknown }[];
};
type DistributionConfig = {
  DefaultCacheBehavior: CacheBehavior;
  CacheBehaviors?: CacheBehavior[];
  CustomErrorResponses?: unknown[];
  Origins: { Id: string; OriginAccessControlId?: unknown }[];
};

function tableNamed(template: Template, name: string) {
  const found = Object.entries(resources(template)).filter(
    ([, r]) => r.Type === "AWS::DynamoDB::GlobalTable" && r.Properties?.TableName === name,
  );
  expect(found, name).toHaveLength(1);
  const [id, resource] = found[0]!;
  return { id, resource };
}

// 古い利用者の表（骨組みの accounts）。#15 が消すまで、前の反映と同じ定義のまま残す。
// 論理 ID か定義が変わると、反映で表が置き換わるか管理から外れる
const OLD_TABLE_ID = "UsersTable9725E9C8";
const OLD_TABLE = {
  Type: "AWS::DynamoDB::GlobalTable",
  Properties: {
    AttributeDefinitions: [
      { AttributeName: "pk", AttributeType: "S" },
      { AttributeName: "sk", AttributeType: "S" },
    ],
    BillingMode: "PAY_PER_REQUEST",
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ],
    Replicas: [
      {
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        Region: "us-west-2",
        Tags: [
          { Key: "app-env", Value: "test" },
          { Key: "app-prefix", Value: "acme" },
        ],
      },
    ],
    TableName: "acme-test-accounts",
  },
  UpdateReplacePolicy: "Retain",
  DeletionPolicy: "Retain",
};

function apiFunction(template: Template): FoundResource {
  return soleResource(template, "acme-test-api-fn", (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-api-fn");
}

type PolicyStatementJson = { Action: string | string[]; Resource: unknown };

// api-fn の実行のロールに付いた方針の文
function apiStatements(template: Template): PolicyStatementJson[] {
  const role = (apiFunction(template).props.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  return Object.values(resources(template))
    .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${role}"`))
    .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement);
}

function distributionConfig(template: Template): DistributionConfig {
  return onlyResource(template, "AWS::CloudFront::Distribution").props.DistributionConfig as DistributionConfig;
}

describe("AppStack（client_id なし）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });

  it("名前を持つ資源はすべて <prefix>-<environment>- で始まり、スタックの名前も同じ頭を持つ", () => {
    expect(built.stack.stackName).toBe("acme-test-app");
    expect(nameViolations(built.template, BASE_SETTINGS)).toEqual([]);
    built.template.hasResourceProperties("AWS::DynamoDB::GlobalTable", { TableName: "acme-test-accounts" });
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

  it("API の関数は api-fn の 1 つで、骨組みの users-api が無い（#4 の受け入れ条件 43）", () => {
    const names = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::Lambda::Function")
      .map((r) => r.Properties?.FunctionName)
      .filter((name) => typeof name === "string");
    expect(names).toContain("acme-test-api-fn");
    expect(names).not.toContain("acme-test-users-api");
    expect(JSON.stringify(built.template.toJSON())).not.toContain("UsersFunction");
  });

  it("api-fn は 4 つの表の名前と Cognito・画面の値を環境変数で受け、古い表を受けない（#4 の受け入れ条件 42）", () => {
    const fn = apiFunction(built.template);
    const vars = (fn.props.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(Object.keys(vars).sort()).toEqual(
      [
        "AUDIT_TABLE",
        "COGNITO_APP_CLIENT_ID",
        "COGNITO_AUTHORIZE_URL",
        "COGNITO_TOKEN_URL",
        "COGNITO_USER_POOL_ID",
        "ENABLED_IDPS",
        "IDEMPOTENCY_TABLE",
        "IDP_NAMES",
        "TEAMS_TABLE",
        "USERS_TABLE",
        "WEB_ORIGIN",
      ].sort(),
    );
    for (const [env, name] of [
      ["USERS_TABLE", "acme-test-db-users"],
      ["TEAMS_TABLE", "acme-test-db-teams"],
      ["AUDIT_TABLE", "acme-test-db-audit"],
      ["IDEMPOTENCY_TABLE", "acme-test-db-idempotency"],
    ] as const) {
      expect(vars[env], env).toEqual({ Ref: tableNamed(built.template, name).id });
    }
    expect(vars.COGNITO_USER_POOL_ID).toEqual({ Ref: onlyResource(built.template, "AWS::Cognito::UserPool").id });
    expect(vars.COGNITO_APP_CLIENT_ID).toEqual({ Ref: onlyResource(built.template, "AWS::Cognito::UserPoolClient").id });
    expect(vars.COGNITO_AUTHORIZE_URL).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com/oauth2/authorize`);
    expect(vars.COGNITO_TOKEN_URL).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com/oauth2/token`);
    expect(vars.WEB_ORIGIN).toEqual({ "Fn::Join": ["", ["https://", { "Fn::GetAtt": [onlyResource(built.template, "AWS::CloudFront::Distribution").id, "DomainName"] }]] });
    expect(JSON.parse(String(vars.IDP_NAMES))).toEqual({ google: "Google", github: "github" });
    // GitHub の client ID の無い設置は Google だけ。画面の設定の idps と同じ値から作る
    expect(vars.ENABLED_IDPS).toBe("google");
    expect(built.stack.webConfig.idps).toEqual(["google"]);
  });

  it("api-fn のタイムアウトは API_FUNCTION_TIMING.functionTimeoutSeconds（10 秒。#106 の受け入れ条件 5・不変条件 L4）", () => {
    const fn = apiFunction(built.template);
    expect(API_FUNCTION_TIMING.functionTimeoutSeconds).toBe(10);
    expect(fn.props["Timeout"]).toBe(API_FUNCTION_TIMING.functionTimeoutSeconds);
  });

  it("api-fn の権限は 4 つの表の読み書きと、利用者プールの 3 つの管理の操作で、古い表に権限を持たない", () => {
    const statements = apiStatements(built.template);
    const tableIds = ["acme-test-db-users", "acme-test-db-teams", "acme-test-db-audit", "acme-test-db-idempotency"].map(
      (name) => tableNamed(built.template, name).id,
    );
    const dynamo = JSON.stringify(statements.filter((s) => [s.Action].flat().some((a) => String(a).startsWith("dynamodb:"))));
    for (const id of tableIds) expect(dynamo, id).toContain(`"${id}"`);
    const cognito = statements.filter((s) => [s.Action].flat().some((a) => String(a).startsWith("cognito-idp:")));
    expect(cognito).toHaveLength(1);
    expect([cognito[0]!.Action].flat().sort()).toEqual(["cognito-idp:AdminDeleteUser", "cognito-idp:AdminGetUser", "cognito-idp:AdminUserGlobalSignOut"]);
    expect(cognito[0]!.Resource).toEqual({ "Fn::GetAtt": [onlyResource(built.template, "AWS::Cognito::UserPool").id, "Arn"] });
  });

  it("db-users の表は GitHub の設定が無くても 1 つあり、構成の ID は DbUsers で、expire_at の TTL を持ち、残る", () => {
    const { id, resource } = tableNamed(built.template, "acme-test-db-users");
    expect(id).toBe("DbUsersTableA852859C");
    expect(id).not.toBe(OLD_TABLE_ID);
    expect(resource.Properties?.TimeToLiveSpecification).toEqual({ AttributeName: "expire_at", Enabled: true });
    expect(resource.DeletionPolicy).toBe("Retain");
    expect(resource.UpdateReplacePolicy).toBe("Retain");
  });

  it("DynamoDB の表は古い accounts と db-users・db-teams・db-audit・db-idempotency の 5 つで、db-teams などは残る", () => {
    const tables = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::DynamoDB::GlobalTable");
    expect(tables.map((r) => r.Properties?.TableName).sort()).toEqual([
      "acme-test-accounts",
      "acme-test-db-audit",
      "acme-test-db-idempotency",
      "acme-test-db-teams",
      "acme-test-db-users",
    ]);
    for (const [name, construct] of [
      ["acme-test-db-teams", "DbTeams"],
      ["acme-test-db-audit", "DbAudit"],
      ["acme-test-db-idempotency", "DbIdempotency"],
    ] as const) {
      const { id, resource } = tableNamed(built.template, name);
      expect(id.startsWith(`${construct}Table`), name).toBe(true);
      expect(resource.DeletionPolicy).toBe("Retain");
    }
  });

  it("古い accounts の表は、論理 ID・名前・鍵・残す設定が前の反映と同じで、合成の差分に消す行が無い（#4 の受け入れ条件 42）", () => {
    expect(resources(built.template)[OLD_TABLE_ID]).toEqual(OLD_TABLE);
  });

  it("古い表を指すのは表の定義だけで、関数の環境変数と権限のどこからも参照しない（#4 の受け入れ条件 42）", () => {
    const referring = Object.entries(resources(built.template))
      .filter(([id]) => id !== OLD_TABLE_ID)
      .filter(([, r]) => JSON.stringify(r).includes(OLD_TABLE_ID))
      .map(([id]) => id);
    expect(referring).toEqual([]);
  });

  it("Node の Lambda はどれも nodejs24.x で動く（束ねる依存の engines の下限を満たす。p-retry 9 は node>=22）", () => {
    const runtimes = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::Lambda::Function")
      .map((r) => String(r.Properties?.Runtime))
      .filter((rt) => rt.startsWith("nodejs"));
    expect(runtimes.length).toBeGreaterThan(0);
    expect(new Set(runtimes)).toEqual(new Set(["nodejs24.x"]));
  });

  it("Google の IdP を作らず、アプリのクライアントは利用者プールの直のログインだけ", () => {
    built.template.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 0);
    built.template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      SupportedIdentityProviders: ["COGNITO"],
      AllowedOAuthFlows: ["code"],
      AllowedOAuthScopes: Match.arrayEquals(["openid", "email", "profile"]),
      GenerateSecret: false,
    });
    built.template.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
    expect(built.stack.webConfig.login_ready).toBe(false);
  });

  // 画面のサインアウト（apps/web の signout.ts）は /logout の logout_uri と、続く /oauth2/authorize の redirect_uri に
  // /signed-out を渡す。設計（docs/design/platform.md）は戻り先に 3 つを、ログアウト先に /signed-out だけを登録する
  it("戻り先は配信の頁の根・ログインをつなぐ戻り先・サインアウトの戻り先、ログアウト先はサインアウトの戻り先だけ", () => {
    const { props } = onlyResource(built.template, "AWS::Cognito::UserPoolClient");
    const callbacks = (props.CallbackURLs as unknown[]).map((url) => JSON.stringify(url));
    expect(callbacks).toHaveLength(3);
    for (const callback of callbacks) {
      expect(callback).toContain("https://");
      expect(callback).toContain("DomainName");
    }
    expect(callbacks[0]).toMatch(/"\/"\]/);
    expect(callbacks[1]).toMatch(/"\/me\/logins\/return"\]/);
    expect(callbacks[2]).toMatch(/"\/signed-out"\]/);
    expect(props.LogoutURLs).toEqual([(props.CallbackURLs as unknown[])[2]]);
  });

  // サインアウトの確認（prompt=none）と連携の prompt は managed login でだけ効く。設計（docs/design/platform.md）は
  // ドメインの版を 2 にし、画面のアプリのクライアントに managed login のスタイルを 1 件結ぶと決めている
  it("利用者プールのドメインは managed login（版 2）で、画面のアプリのクライアントに managed login のスタイルを 1 件結ぶ", () => {
    built.template.hasResourceProperties("AWS::Cognito::UserPoolDomain", { Domain: LOGIN_DOMAIN, ManagedLoginVersion: 2 });
    const { id: clientId } = onlyResource(built.template, "AWS::Cognito::UserPoolClient");
    const brandings = built.template.findResources("AWS::Cognito::ManagedLoginBranding");
    expect(Object.values(brandings)).toHaveLength(1);
    const [branding] = Object.values(brandings) as { Properties: Record<string, unknown> }[];
    expect(branding?.Properties.ClientId).toEqual({ Ref: clientId });
    expect(branding?.Properties.UseCognitoProvidedValues).toBe(true);
  });

  it("画面の設定の値は利用者プールのドメインの URL・API の URL・クライアントの ID を持つ", () => {
    const cfg = built.stack.resolve(built.stack.webConfig) as Record<string, unknown>;
    expect(cfg.authority).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com`);
    expect(JSON.stringify(cfg.api_url)).toContain("ApiEndpoint");
    expect(JSON.stringify(cfg.client_id)).toContain("Ref");
    const deploy = onlyResource(built.template, "Custom::CDKBucketDeployment");
    expect(deploy.props.SourceMarkers).toBeDefined();
    expect(deploy.props.DistributionPaths).toEqual(["/*"]);
    // 開いたままのページが前の版のチャンクを取れるように、旧いファイルを消さない（#12 の決定 2）
    expect(deploy.props.Prune).toBe(false);
  });

  it("経路は利用者とチームの 18 の操作の POST で、どれも api-fn へつながり、JWT の認可も骨組みの PUT の経路も無い", () => {
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route");
    const expected = routesData.filter((r) => SIGNIN_TEAM_OPERATIONS.includes(r.operation)).map((r) => `POST ${r.path}`);
    expect(expected).toHaveLength(18);
    expect(routes.map((r) => r.Properties?.RouteKey).sort()).toEqual([...expected].sort());
    const fnId = apiFunction(built.template).id;
    for (const route of routes) {
      expect(route.Properties?.AuthorizationType).toBe("NONE");
      expect(route.Properties?.AuthorizerId).toBeUndefined();
      const integrationId = JSON.stringify(route.Properties?.Target).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      expect(JSON.stringify(resources(built.template)[integrationId]?.Properties?.IntegrationUri)).toContain(fnId);
    }
    built.template.resourceCountIs("AWS::ApiGatewayV2::Authorizer", 0);
    // 呼び出しの許可は経路ごとに作らず、この API からの 1 件を共有する（関数のリソースベースポリシーの上限）
    const permissions = Object.values(resources(built.template)).filter(
      (r) => r.Type === "AWS::Lambda::Permission" && JSON.stringify(r.Properties?.FunctionName).includes(fnId),
    );
    expect(permissions).toHaveLength(1);
  });

  it("CORS は配信の頁の元だけで、POST を許す", () => {
    const api = onlyResource(built.template, "AWS::ApiGatewayV2::Api");
    const cors = api.props.CorsConfiguration as { AllowOrigins: unknown[]; AllowMethods: string[]; ExposeHeaders: string[] };
    expect(cors.AllowOrigins).toHaveLength(1);
    expect(JSON.stringify(cors.AllowOrigins)).toContain("DomainName");
    expect(cors.AllowMethods).toEqual(["POST"]);
    // 画面が API の時刻を読めるよう Date を公開する。Retry-After は #196 で足す
    expect(cors.ExposeHeaders).toEqual(["date"]);
  });

  it("画面の置き場は公開せず、配信は OAC で読む", () => {
    built.template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    built.template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: Match.objectLike({ Name: "acme-test-web", OriginAccessControlOriginType: "s3" }),
    });
    built.template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({ DefaultRootObject: "index.html" }),
    });
  });

  it("配信の既定の振る舞いは HTTP を HTTPS へ転送する（#177 の受け入れ条件 14）", () => {
    const config = distributionConfig(built.template);
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe("redirect-to-https");
  });

  it("既定の振る舞いに、書き換えの関数が viewer request でちょうど 1 つ結ばれる（#177 の受け入れ条件 8）", () => {
    const fn = onlyResource(built.template, "AWS::CloudFront::Function");
    expect(fn.props.Name).toBe("acme-test-web-rewrite");
    expect(fn.props.AutoPublish).toBe(true);
    expect(fn.props.FunctionCode).toBe(WEB_REWRITE_CODE);
    expect((fn.props.FunctionConfig as { Runtime: string }).Runtime).toBe("cloudfront-js-2.0");
    const associations = distributionConfig(built.template).DefaultCacheBehavior.FunctionAssociations ?? [];
    expect(associations).toHaveLength(1);
    expect(associations[0]!.EventType).toBe("viewer-request");
    expect(associations[0]!.FunctionARN).toEqual({ "Fn::GetAtt": [fn.id, "FunctionARN"] });
  });

  it("/assets/* の振る舞いがあり、関数を結ばず、既定と同じ保存先を読み HTTPS へ転送する（#177 の受け入れ条件 9・10）", () => {
    const config = distributionConfig(built.template);
    const assets = (config.CacheBehaviors ?? []).filter((b) => b.PathPattern === "/assets/*");
    expect(assets).toHaveLength(1);
    expect(assets[0]!.FunctionAssociations ?? []).toEqual([]);
    expect(assets[0]!.TargetOriginId).toBe(config.DefaultCacheBehavior.TargetOriginId);
    expect(assets[0]!.ViewerProtocolPolicy).toBe("redirect-to-https");
    expect(config.Origins).toHaveLength(1);
    expect(config.Origins[0]!.OriginAccessControlId).toBeDefined();
  });

  it("403 か 404 を差し替えるエラーレスポンスの設定が無い（#177 の受け入れ条件 11）", () => {
    expect(distributionConfig(built.template).CustomErrorResponses).toBeUndefined();
  });

  it("合成の出力に秘密の値が無い（器は自動で作る値の設定だけを持つ）", () => {
    const secrets = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::SecretsManager::Secret");
    expect(secrets.map((r) => r.Properties?.Name).sort()).toEqual(["acme/test/google-oauth", "acme/test/progress-db-admin"]);
    for (const secret of secrets) {
      expect(secret.Properties?.SecretString).toBeUndefined();
      expect(secret.Properties?.GenerateSecretString).toBeDefined();
    }
    expect(JSON.stringify(built.template.toJSON())).not.toContain('"SecretString"');
  });

  it("ネットワーク・進行表の DB・ECS のクラスタ・予算が app のスタックにある（受け入れ条件 4）", () => {
    built.template.resourceCountIs("AWS::EC2::VPC", 1);
    built.template.resourceCountIs("AWS::RDS::DBCluster", 1);
    built.template.resourceCountIs("AWS::ECS::Cluster", 1);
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
    expect(azs).toEqual([select(0), select(0), select(1), select(1)]);
    expect(built.missing).toEqual([]);
  });

  it("スタックの決まりの 11 をどれも破らない", () => {
    expect(stackRuleViolations(built.template)).toEqual([]);
  });

  it("タスクの役割にインラインとマネージドのどちらの許可の文も無い（I11）", () => {
    const roleId = built.stack.getLogicalId(built.stack.tasks.taskRole.node.defaultChild as CfnElement);
    const role = resources(built.template)[roleId]!;
    expect(role.Properties?.Policies).toBeUndefined();
    expect(role.Properties?.ManagedPolicyArns).toBeUndefined();
    const attached = Object.values(resources(built.template)).filter(
      (r) => (r.Type === "AWS::IAM::Policy" || r.Type === "AWS::IAM::ManagedPolicy") && JSON.stringify(r.Properties?.Roles ?? []).includes(roleId),
    );
    expect(attached).toEqual([]);
  });

  it("サービスの表は PITR を持ち、表と画面の置き場はスタックを消しても残る", () => {
    for (const name of ["acme-test-accounts", "acme-test-db-users", "acme-test-db-teams", "acme-test-db-audit", "acme-test-db-idempotency"]) {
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

describe("AppStack（client_id あり）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(withClientId(BASE_SETTINGS));
  });

  it("Google の IdP を作り、secret は器への動的な参照で渡す", () => {
    const idp = onlyResource(built.template, "AWS::Cognito::UserPoolIdentityProvider");
    expect(idp.props.ProviderType).toBe("Google");
    const details = idp.props.ProviderDetails as Record<string, unknown>;
    expect(details.client_id).toBe(GOOGLE_CLIENT_ID);
    expect(details.authorize_scopes).toBe("openid email profile");
    expect(JSON.stringify(details.client_secret)).toContain("{{resolve:secretsmanager:");
    expect(JSON.stringify(built.template.toJSON())).not.toContain('"SecretString"');
  });

  it("アプリのクライアントは Google だけを受け、画面はログインの準備ができている", () => {
    built.template.hasResourceProperties("AWS::Cognito::UserPoolClient", { SupportedIdentityProviders: ["Google"] });
    // クライアントは IdP ができた後に作る。先に作ると Google を受けられない
    const idp = onlyResource(built.template, "AWS::Cognito::UserPoolIdentityProvider");
    const client = Object.values(built.template.toJSON().Resources as Record<string, { Type: string; DependsOn?: string[] }>).find(
      (r) => r.Type === "AWS::Cognito::UserPoolClient",
    );
    expect(client?.DependsOn).toContain(idp.id);
    expect(built.stack.webConfig.login_ready).toBe(true);
  });

  it("名前・タグ・費用の決まりは client_id があっても同じ", () => {
    expect(nameViolations(built.template, BASE_SETTINGS)).toEqual([]);
    expect(untaggedResources(built.stack, BASE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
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
