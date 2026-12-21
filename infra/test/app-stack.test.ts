import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { ND_RUNTIME_MIN_VERSION } from "@nd-factory/contracts/machine-endpoint";
import { TABLE_PURPOSES } from "@nd-factory/contracts/tables";
import { localValues, type Settings } from "@nd-factory/contracts/settings";
import { App, type CfnElement } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import routesData from "@nd-factory/contracts/generated/routes.json" with { type: "json" };
import { beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_DOMAIN_OPERATIONS, DECISION_OPERATIONS, FEATURE_FLAG_OPERATIONS, LOCAL_USER_OPERATIONS, NOTICE_OPERATIONS, PROJECT_OPERATIONS, SECRET_OPERATIONS, SIGNIN_TEAM_OPERATIONS } from "../lib/api-operations.ts";
import { AppStack } from "../lib/app-stack.ts";
import { checkTemplateStage } from "../lib/assembly-check.ts";
import { confirmationStage } from "../lib/confirmation-stage.ts";
import { MACHINE_API_ENV } from "../../packages/contracts/test/fixtures/machine-env.ts";
import { MACHINE_API_GRANTS, SECRET_INTAKE_GRANTS } from "../../packages/contracts/test/fixtures/machine-tables.ts";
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
  newApp,
  tempNdRuntimeBundle,
  tempWebDist,
  untaggedResources,
  withClientId,
} from "./support.ts";

// 利用者プールのドメインの名前。端点の URL はこの名前から組み立てる（ソースに端点の文字列を書くと漏れの検査に当たる。#98）
const LOGIN_DOMAIN = "acme-test-login";

type Built = { stack: AppStack; template: Template; missing: unknown[] };

function build(s: Settings): Built {
  const app = newApp();
  const stack = new AppStack(app, "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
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

// フロントの配信（説明が <prefix>-<environment>-web）。エディターのオリジンの配信（#681）と分ける
function webDistribution(template: Template): FoundResource {
  return soleResource(template, "フロントの配信", (r) => r.Type === "AWS::CloudFront::Distribution" && (r.Properties?.["DistributionConfig"] as { Comment?: unknown } | undefined)?.Comment === "acme-test-web");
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

// 骨組みの古い利用者の表（accounts）の論理 ID。#1207 の 2 回目の反映で定義を外し、反映のパイプラインが表を消す
const OLD_TABLE_ID = "UsersTable9725E9C8";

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
  return webDistribution(template).props.DistributionConfig as DistributionConfig;
}

describe("AppStack（client_id なし）", () => {
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });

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

  it("api-fn は表の名前と Cognito・フロントの値と、表 local と手元のマシンの値を環境変数で受け、古い表を受けない（#4 の受け入れ条件 42）", () => {
    const fn = apiFunction(built.template);
    const vars = (fn.props.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(Object.keys(vars).sort()).toEqual(
      [
        "API_URL",
        "AUDIT_TABLE",
        "COGNITO_APP_CLIENT_ID",
        "COGNITO_AUTHORIZE_URL",
        "COGNITO_TOKEN_URL",
        "COGNITO_USER_POOL_ID",
        "EDITOR_ORIGIN",
        "EDITOR_RELAY_ENDPOINT",
        "EDITOR_RELAY_URL",
        "EDITOR_TABLE",
        "ENABLED_IDPS",
        "IDEMPOTENCY_TABLE",
        "IDP_NAMES",
        "INPUT_IMAGES_BUCKET",
        "LOCAL_MAX_MACHINES_PER_USER",
        "LOCAL_MAX_REQUESTS_PER_MINUTE",
        "LOCAL_MAX_STORED_BYTES",
        "LOCAL_TABLE",
        "MACHINE_SOCKET_ENDPOINT",
        "ND_CONFIRMATION_STAGE",
        "ND_RUNTIME_DOWNLOAD_URL",
        "ND_RUNTIME_MIN_VERSION",
        "ND_RUNTIME_SHA256",
        "ND_SETUP_SHA256",
        "ND_SETUP_URL",
        "NOTICES_TABLE",
        "NOTIFY_SECRET_PREFIX",
        "PROJECTS_TABLE",
        "SAAS_TABLE",
        "SECRETS_KEY_ID",
        "SECRETS_TABLE",
        "SPRINTS_TABLE",
        "EVENTS_TABLE",
        "DECISIONS_TABLE",
        "TEAMS_TABLE",
        "USERS_TABLE",
        "WEB_ORIGIN",
      ].sort(),
    );
    for (const [env, name] of [
      ["USERS_TABLE", "acme-test-db-users"],
      ["TEAMS_TABLE", "acme-test-db-teams"],
      ["PROJECTS_TABLE", "acme-test-db-projects"],
      ["SPRINTS_TABLE", "acme-test-db-sprints"],
      ["EVENTS_TABLE", "acme-test-db-events"],
      ["DECISIONS_TABLE", "acme-test-db-decisions"],
      ["NOTICES_TABLE", "acme-test-db-notices"],
      ["SECRETS_TABLE", "acme-test-db-secrets"],
      ["AUDIT_TABLE", "acme-test-db-audit"],
      ["IDEMPOTENCY_TABLE", "acme-test-db-idempotency"],
      ["LOCAL_TABLE", "acme-test-db-local"],
    ] as const) {
      expect(vars[env], env).toEqual({ Ref: tableNamed(built.template, name).id });
    }
    expect(vars.COGNITO_USER_POOL_ID).toEqual({ Ref: onlyResource(built.template, "AWS::Cognito::UserPool").id });
    expect(vars.COGNITO_APP_CLIENT_ID).toEqual({ Ref: onlyResource(built.template, "AWS::Cognito::UserPoolClient").id });
    expect(vars.COGNITO_AUTHORIZE_URL).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com/oauth2/authorize`);
    expect(vars.COGNITO_TOKEN_URL).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com/oauth2/token`);
    expect(vars.WEB_ORIGIN).toEqual({ "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] });
    expect(JSON.parse(String(vars.IDP_NAMES))).toEqual({ google: "Google", github: "github" });
    // GitHub の client ID の無い設置は Google だけ。フロントの設定の idps と同じ値から作る
    expect(vars.ENABLED_IDPS).toBe("google");
    expect(built.stack.webConfig.idps).toEqual(["google"]);
  });

  it("api-fn のタイムアウトは API_FUNCTION_TIMING.functionTimeoutSeconds（10 秒。#106 の受け入れ条件 5・不変条件 L4）", () => {
    const fn = apiFunction(built.template);
    expect(API_FUNCTION_TIMING.functionTimeoutSeconds).toBe(10);
    expect(fn.props["Timeout"]).toBe(API_FUNCTION_TIMING.functionTimeoutSeconds);
  });

  it("api-fn の権限は 9 つの表の読み書きと、利用者プールの 3 つの管理の操作で、古い表に権限を持たない", () => {
    const statements = apiStatements(built.template);
    const tableIds = ["acme-test-db-users", "acme-test-db-teams", "acme-test-db-projects", "acme-test-db-sprints", "acme-test-db-events", "acme-test-db-decisions", "acme-test-db-notices", "acme-test-db-audit", "acme-test-db-idempotency"].map(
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

  it("DynamoDB の表は db-users・db-teams・db-projects・db-sprints・db-events・db-decisions・db-notices・db-audit・db-idempotency・db-local・db-secrets・db-saas・editor-tickets の 13 で、db-teams などは残る", () => {
    const tables = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::DynamoDB::GlobalTable");
    expect(tables.map((r) => r.Properties?.TableName).sort()).toEqual([
      "acme-test-db-audit",
      "acme-test-db-decisions",
      "acme-test-db-events",
      "acme-test-db-idempotency",
      "acme-test-db-local",
      "acme-test-db-notices",
      "acme-test-db-projects",
      "acme-test-db-saas",
      "acme-test-db-secrets",
      "acme-test-db-sprints",
      "acme-test-db-teams",
      "acme-test-db-users",
      "acme-test-editor-tickets",
    ]);
    for (const [name, construct] of [
      ["acme-test-db-teams", "DbTeams"],
      ["acme-test-db-projects", "DbProjects"],
      ["acme-test-db-sprints", "DbSprints"],
      ["acme-test-db-events", "DbEvents"],
      ["acme-test-db-decisions", "DbDecisions"],
      ["acme-test-db-notices", "DbNotices"],
      ["acme-test-db-audit", "DbAudit"],
      ["acme-test-db-idempotency", "DbIdempotency"],
    ] as const) {
      const { id, resource } = tableNamed(built.template, name);
      expect(id.startsWith(`${construct}Table`), name).toBe(true);
      expect(resource.DeletionPolicy).toBe("Retain");
    }
  });

  it("古い accounts の表は定義ごと外れ、論理 ID も名前もどこからも指されない（#1207 の 2 回目の反映で表が消える）", () => {
    const template = JSON.stringify(built.template.toJSON());
    expect(template).not.toContain(OLD_TABLE_ID);
    expect(template).not.toContain("acme-test-accounts");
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

  // フロントのサインアウト（apps/web の signout.ts）は /logout の logout_uri と、続く /oauth2/authorize の redirect_uri に
  // /signed-out を渡す。設計（docs/nd-factory/detail/app-stack.md）は戻り先に 3 つを、ログアウト先に /signed-out だけを登録する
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

  // サインアウトの確認（prompt=none）と連携の prompt は managed login でだけ効く。設計（docs/nd-factory/detail/app-stack.md）は
  // ドメインの版を 2 にし、フロントのアプリのクライアントに managed login のスタイルを 1 件結ぶと決めている
  it("利用者プールのドメインは managed login（版 2）で、フロントのアプリのクライアントに managed login のスタイルを 1 件結ぶ", () => {
    built.template.hasResourceProperties("AWS::Cognito::UserPoolDomain", { Domain: LOGIN_DOMAIN, ManagedLoginVersion: 2 });
    const { id: clientId } = onlyResource(built.template, "AWS::Cognito::UserPoolClient");
    const brandings = built.template.findResources("AWS::Cognito::ManagedLoginBranding");
    expect(Object.values(brandings)).toHaveLength(1);
    const [branding] = Object.values(brandings) as { Properties: Record<string, unknown> }[];
    expect(branding?.Properties.ClientId).toEqual({ Ref: clientId });
    expect(branding?.Properties.UseCognitoProvidedValues).toBe(true);
  });

  it("フロントの設定の値は利用者プールのドメインの URL・API の URL・クライアントの ID を持つ", () => {
    const cfg = built.stack.resolve(built.stack.webConfig) as Record<string, unknown>;
    expect(cfg.authority).toBe(`https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com`);
    expect(JSON.stringify(cfg.api_url)).toContain("ApiEndpoint");
    expect(JSON.stringify(cfg.client_id)).toContain("Ref");
    // フロントの配信の置き換え（SourceMarkers に config.json を持つもの）。nd ランタイムの配布物の置き換えは別に 1 つある
    const deploy = soleResource(built.template, "WebDeployment", (r) => r.Type === "Custom::CDKBucketDeployment" && r.Properties?.SourceMarkers !== undefined && JSON.stringify(r.Properties?.DestinationBucketName).includes("WebBucket"));
    expect(deploy.props.SourceMarkers).toBeDefined();
    expect(deploy.props.DistributionPaths).toEqual(["/*"]);
    // 消去は頼むが完了を待たない。CloudFront の確かめの遅れで配布と戻しが失敗し、スタックが止まらないように（#1333）
    expect(deploy.props.WaitForDistributionInvalidation).toBe(false);
    // 開いたままのページが前の版のチャンクを取れるように、旧いファイルを消さない（#12 の決定 2）
    expect(deploy.props.Prune).toBe(false);
  });

  it("人が呼ぶ経路は利用者とチームの 21 の操作と、手元のマシンと手元の会話とセッションのコンテナとセッションのキューと相談とコマンド 1 つの登録と使用するチームと同時実行の上限と nd ランタイムの更新と NDF の認証と開発コンテナと ndf設定と引継ぎ文書の一覧とセッションのエディターと相談の差分と既存のプロジェクトへ伝える操作と PC の認証情報の候補を探す操作と転送の確定と実行の会話の履歴の読み出しの 56 の操作と、プロジェクトと ndf-home のリポジトリと共有文書とクラウドの連携の 29 の操作と、待ちの数と承認の 4 の操作と、通知の 7 の操作と、許可されたドメインの 3 の操作と、シークレットの 8 の操作と、フィーチャートグルの読み出しと、SaaS 管理の 6 の操作の POST で、どれも api-fn へつながり、JWT の認可も骨組みの PUT の経路も無い", () => {
    const routes = Object.values(resources(built.template)).filter(
      // エンドポイント machine の経路と WebSocket の経路は「手元のマシンと手元の会話の資源」のテストが照らす
      (r) => r.Type === "AWS::ApiGatewayV2::Route" && !/^(\$|POST \/v1\/machine\/)/.test(String(r.Properties?.RouteKey)),
    );
    const expected = routesData.filter((r) => [...SIGNIN_TEAM_OPERATIONS, ...LOCAL_USER_OPERATIONS, ...PROJECT_OPERATIONS, ...DECISION_OPERATIONS, ...NOTICE_OPERATIONS, ...ALLOWED_DOMAIN_OPERATIONS, ...SECRET_OPERATIONS, ...FEATURE_FLAG_OPERATIONS].includes(r.operation)).map((r) => `POST ${r.path}`);
    expect(expected).toHaveLength(21 + 56 + 29 + 4 + 7 + 3 + 8 + 1 + 6);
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
    const api = soleResource(built.template, "HTTP API", (r) => r.Type === "AWS::ApiGatewayV2::Api" && r.Properties?.ProtocolType === "HTTP");
    const cors = api.props.CorsConfiguration as { AllowOrigins: unknown[]; AllowMethods: string[]; ExposeHeaders: string[] };
    expect(cors.AllowOrigins).toHaveLength(1);
    expect(JSON.stringify(cors.AllowOrigins)).toContain("DomainName");
    expect(cors.AllowMethods).toEqual(["POST"]);
    // フロントが API の時刻と、呼びすぎのときに待つ長さを読む
    expect(cors.ExposeHeaders).toEqual(["date", "retry-after"]);
  });

  it("フロントの置き場は公開せず、配信は OAC で読む", () => {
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
    const fn = soleResource(built.template, "書き換えの関数", (r) => r.Type === "AWS::CloudFront::Function" && r.Properties?.Name === "acme-test-web-rewrite");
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

  it("スタックの決まりの 9 をどれも破らない", () => {
    expect(stackRuleViolations(built.template)).toEqual([]);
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

  it("アプリのクライアントは Google だけを受け、フロントはログインの準備ができている", () => {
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

// api-fn が読める秘密の器のうち、通知先の値の器（名前の頭で許す）を除くもの
const secretReads = (b: Built): unknown[] =>
  apiStatements(b.template)
    .filter((s) => [s.Action].flat().includes("secretsmanager:GetSecretValue"))
    .flatMap((s) => [s.Resource].flat())
    .filter((r) => !JSON.stringify(r).includes("secret:acme/test/notify/*"));

describe("AppStack のリポジトリの GitHub App（#259）", () => {
  const SECRETS = ["acme/test/github-app-client-secret", "acme/test/github-app-private-key"];
  const variables = (b: Built) => (apiFunction(b.template).props.Environment as { Variables: Record<string, unknown> }).Variables;

  it("github_app: {} では秘密の器だけを作り、api-fn に値も読み取りの権限も渡さない", () => {
    const b = build({ ...BASE_SETTINGS, github_app: {} });
    for (const name of SECRETS) secretNamed(b.template, name);
    expect(Object.keys(variables(b)).filter((k) => k.startsWith("GITHUB_APP_"))).toEqual([]);
    expect(secretReads(b)).toEqual([]);
  });

  it("github_app.app を書くと、api-fn が App の値と器の ARN を受け、2 つの器だけを読める", () => {
    const b = build({ ...BASE_SETTINGS, github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } } });
    const [clientSecret, privateKey] = SECRETS.map((name) => ({ Ref: secretNamed(b.template, name).id }));
    expect(variables(b)).toMatchObject({
      GITHUB_APP_ID: "1234",
      GITHUB_APP_CLIENT_ID: "example-app-client",
      GITHUB_APP_SLUG: "acme-app",
      GITHUB_APP_CLIENT_SECRET_ID: clientSecret,
      GITHUB_APP_PRIVATE_KEY_ID: privateKey,
    });
    expect(secretReads(b)).toEqual([clientSecret, privateKey]);
  });
});

describe("AppStack の通知（#286）", () => {
  const PRIVATE_KEY = "acme/test/web-push-private-key";
  const PUBLIC_KEY = `B${"a".repeat(86)}`;
  const notifyFunction = (b: Built) => soleResource(b.template, "NotifyFunction", (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-notify-fn");
  let built: Built;
  beforeAll(() => {
    built = build(BASE_SETTINGS);
  });
  const variablesOf = (props: Record<string, unknown>) => (props["Environment"] as { Variables: Record<string, unknown> }).Variables;

  it("通知の表のストリームが、通知の行ができたときだけ送る関数を呼ぶ", () => {
    const table = tableNamed(built.template, "acme-test-db-notices");
    expect(table.resource.Properties?.StreamSpecification).toEqual({ StreamViewType: "KEYS_ONLY" });
    const mapping = onlyResource(built.template, "AWS::Lambda::EventSourceMapping").props;
    expect(mapping).toMatchObject({ FunctionName: { Ref: notifyFunction(built).id }, EventSourceArn: { "Fn::GetAtt": [table.id, "StreamArn"] }, MaximumRetryAttempts: 3, MaximumRecordAgeInSeconds: 3600 });
    expect(JSON.parse((mapping["FilterCriteria"] as { Filters: { Pattern: string }[] }).Filters[0]!.Pattern)).toEqual({ eventName: ["INSERT"], dynamodb: { Keys: { sk: { S: [{ prefix: "NOTICE#" }] } } } });
  });

  it("api-fn は通知先の値の器を作り・読み・消せるが、名前の頭がこの設置の notify の器だけで、送る関数は読むだけ", () => {
    const ofNotify = (s: PolicyStatementJson) => JSON.stringify(s.Resource ?? "").includes("secret:acme/test/notify/*");
    const policies = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::IAM::Policy").flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement);
    expect(policies.filter(ofNotify).map((s) => [s.Action].flat().sort()).sort((a, b) => b.length - a.length)).toEqual([
      ["secretsmanager:CreateSecret", "secretsmanager:DeleteSecret", "secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"],
      ["secretsmanager:GetSecretValue"],
      ["secretsmanager:GetSecretValue"],
    ]);
  });

  it("まとめて受け取る通知先へ送る関数を 5 分ごとに呼び、送る 2 つの関数は承認の依頼とセッションのキューを 1 行ずつ読める（#814）", () => {
    const all = resources(built.template);
    const [digestId] = Object.entries(all).find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] === "acme-test-notify-digest") ?? [];
    expect(digestId).toBeDefined();
    const schedule = Object.values(all).find((r) => r.Type === "AWS::Scheduler::Schedule" && r.Properties?.["Name"] === "acme-test-notify-digest")?.Properties ?? {};
    expect(schedule["ScheduleExpression"]).toBe("rate(5 minutes)");
    expect((schedule["Target"] as { Arn: { "Fn::GetAtt": [string, string] } }).Arn["Fn::GetAtt"][0]).toBe(digestId);
    const roleOf = (id: string) => ((all[id]?.Properties?.["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0]);
    const statementsOf = (role: string) =>
      Object.values(all)
        .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.["Roles"]).includes(role))
        .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement);
    for (const id of [notifyFunction(built).id, digestId!]) {
      const text = JSON.stringify(statementsOf(roleOf(id)));
      for (const table of ["DbDecisions", "DbLocal"]) expect(text).toContain(table);
      expect(text).toContain("kms:Decrypt");
      expect(text).not.toMatch(/dynamodb:(UpdateItem|DeleteItem|BatchWriteItem)/);
    }
    expect(JSON.stringify(statementsOf(roleOf(digestId!)))).toContain("/index/digest-pending");
  });

  it("web_push: {} では秘密鍵の器だけを作り、公開鍵を書くと送る 2 つの関数とフロントの設定へ渡す", () => {
    const empty = build({ ...BASE_SETTINGS, web_push: {} });
    secretNamed(empty.template, PRIVATE_KEY);
    expect(variablesOf(notifyFunction(empty).props)).not.toHaveProperty("VAPID_PUBLIC_KEY");
    expect(empty.stack.webConfig).not.toHaveProperty("web_push_public_key");
    const full = build({ ...BASE_SETTINGS, web_push: { public_key: PUBLIC_KEY } });
    const vapid = { VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY_ID: { Ref: secretNamed(full.template, PRIVATE_KEY).id } };
    expect(variablesOf(notifyFunction(full).props)).toMatchObject(vapid);
    expect(variablesOf(apiFunction(full.template).props)).toMatchObject(vapid);
    expect(full.stack.webConfig.web_push_public_key).toBe(PUBLIC_KEY);
    expect(secretReads(full)).toEqual([vapid.VAPID_PRIVATE_KEY_ID]);
  });
});

// アプリ専用の実行のロールは管理ポリシーを作れない（app-bootstrap-template.ts が iam:CreatePolicy を拒む）。
// CDK はインラインの方針が 10,000 字を超えると、あふれた文を管理ポリシーに分けるので、反映が失敗する（#590）
describe("AppStack のロールの方針の大きさ（#590）", () => {
  // 参照の長さの見積もりは、CDK があふれを決めるときの値（150 字）に合わせる
  const sizeOf = (document: unknown) =>
    JSON.stringify(document, (_key, v: unknown) =>
      v !== null && typeof v === "object" && ["Ref", "Fn::GetAtt", "Fn::Join"].some((k) => k in v) ? "x".repeat(150) : v,
    ).length;
  // 次の機能の許可を足す余裕を残す上限
  const ROOMY_POLICY_SIZE = 7_500;
  const TABLE_ACTIONS = ["ConditionCheckItem", "DeleteItem", "GetItem", "PutItem", "Query", "UpdateItem"];
  let built: Built;
  let policies: { id: string; document: { Statement: PolicyStatementJson[] } }[];
  beforeAll(() => {
    // 許可の文がいちばん多くなる、使える設定をすべて書いた設置
    built = build({
      ...INFRA_SETTINGS,
      login: { google: { client_id: GOOGLE_CLIENT_ID }, github: { client_id: "example-github-client", signing_keys: ["k1"], active_signing_key: "k1" } },
      github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } },
      web_push: { public_key: `B${"a".repeat(86)}` },
    });
    policies = Object.entries(resources(built.template))
      .filter(([, r]) => r.Type === "AWS::IAM::Policy")
      .map(([id, r]) => ({ id, document: r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] } }));
  });

  // 関数が表に対して持つ操作。索引の ARN だけの許可は数えない
  const tableActions = (fn: string, table: string): string[] => {
    const arn = JSON.stringify({ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${table}`).id, "Arn"] });
    const all = [...TABLE_ACTIONS, "BatchGetItem", "BatchWriteItem", "DescribeTable", "GetRecords", "GetShardIterator", "Scan"];
    return all.filter((action) =>
      statementsFor(built.template, functionNamed(built.template, fn), `dynamodb:${action}`).some((s) => [s["Resource"]].flat().some((r) => JSON.stringify(r) === arn)),
    );
  };

  it("管理ポリシーを 1 つも作らず、どのロールの方針も上限に余裕を持つ", () => {
    built.template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
    expect(policies.length).toBeGreaterThan(0);
    expect(policies.map((p) => ({ id: p.id, size: sizeOf(p.document) })).filter((p) => p.size > ROOMY_POLICY_SIZE)).toEqual([]);
  });

  it("api-fn は表ごとに使う操作だけを持ち、索引を引け、操作の記録は追記と一覧だけ", () => {
    for (const table of ["users", "teams", "projects", "sprints", "events", "decisions", "notices", "idempotency", "local", "saas"]) {
      expect(tableActions("acme-test-api-fn", table), table).toEqual(TABLE_ACTIONS);
    }
    expect(tableActions("acme-test-api-fn", "audit")).toEqual(["PutItem", "Query"]);
    const queries = JSON.stringify(statementsFor(built.template, functionNamed(built.template, "acme-test-api-fn"), "dynamodb:Query"));
    for (const table of ["teams", "projects", "sprints", "decisions", "local"]) {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${table}`).id, "Arn"] }, "/index/*"]] };
      expect(queries, table).toContain(JSON.stringify(index));
    }
  });

  it("手元のマシンの 3 つの関数も、表 local に同じ操作だけを持ち、鍵を使える", () => {
    for (const fn of ["acme-test-machine-api", "acme-test-machine-socket", "acme-test-local-purge", "acme-test-api-fn"]) {
      expect(tableActions(fn, "local"), fn).toEqual(TABLE_ACTIONS);
      const keys = statementsFor(built.template, functionNamed(built.template, fn), "kms:Decrypt").filter((s) => !JSON.stringify(s["Resource"]).includes("SecretsKey"));
      expect(keys.map((s) => s["Action"]), fn).toEqual([["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"]]);
      expect(JSON.stringify(keys[0]!["Resource"]), fn).toContain("LocalKey");
    }
  });

  it("マシンの API の関数の許可は、apps/api のテストが触ってよいとするテーブルと操作と同じ（#939）", () => {
    const fn = "acme-test-machine-api";
    const indexes = JSON.stringify(statementsFor(built.template, functionNamed(built.template, fn), "dynamodb:Query"));
    // usage の表は、まだスタックに無い
    const granted = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${purpose}`).id, "Arn"] }, "/index/*"]] };
      return [purpose, [...tableActions(fn, purpose), ...(indexes.includes(JSON.stringify(index)) ? ["QueryIndex"] : [])].sort()];
    });
    const expected = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => [purpose, [...(MACHINE_API_GRANTS[purpose] ?? [])].sort()]);
    expect(Object.fromEntries(granted)).toEqual(Object.fromEntries(expected));
    expect(MACHINE_API_GRANTS).not.toHaveProperty("usage");
  });

  it("PC から転送の値を受ける関数の許可は、apps/api のテストが触ってよいとするテーブルと操作と同じで、起点が読む環境変数だけを受ける（#1505）", () => {
    const fn = "acme-test-secret-intake";
    const indexes = JSON.stringify(statementsFor(built.template, functionNamed(built.template, fn), "dynamodb:Query"));
    const granted = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => {
      const index = { "Fn::Join": ["", [{ "Fn::GetAtt": [tableNamed(built.template, `acme-test-db-${purpose}`).id, "Arn"] }, "/index/*"]] };
      return [purpose, [...tableActions(fn, purpose), ...(indexes.includes(JSON.stringify(index)) ? ["QueryIndex"] : [])].sort()];
    });
    const expected = TABLE_PURPOSES.filter((purpose) => purpose !== "usage").map((purpose) => [purpose, [...(SECRET_INTAKE_GRANTS[purpose] ?? [])].sort()]);
    expect(Object.fromEntries(granted)).toEqual(Object.fromEntries(expected));
    const given = Object.keys(variablesOf(functionNamed(built.template, fn)));
    expect(given.filter((name) => ![...MACHINE_API_ENV.required, ...MACHINE_API_ENV.optional].includes(name))).toEqual([]);
    expect(given).toEqual(expect.arrayContaining(["LOCAL_TABLE", "SECRETS_TABLE", "API_URL", "SECRETS_KEY_ID", "WEB_ORIGIN", "ND_RUNTIME_MIN_VERSION"]));
  });

  it("マシンの API の関数に、起点が読む必須の環境変数をすべて渡し、使わないものを渡さない（#943）", () => {
    const given = Object.keys(variablesOf(functionNamed(built.template, "acme-test-machine-api")));
    expect(MACHINE_API_ENV.required.filter((name) => !given.includes(name))).toEqual([]);
    expect(given.filter((name) => ![...MACHINE_API_ENV.required, ...MACHINE_API_ENV.optional].includes(name))).toEqual([]);
  });

  it("マシンの API の関数に渡す WEB_ORIGIN は、フロントの URL と同じ（#943）", () => {
    const webUrl = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] };
    expect(variablesOf(functionNamed(built.template, "acme-test-machine-api"))["WEB_ORIGIN"]).toEqual(webUrl);
  });

  it("ストリームを読む許可は、通知を送る関数だけが持つ", () => {
    const readers = policies.filter((p) => JSON.stringify(p.document).includes("dynamodb:GetRecords")).map((p) => p.id);
    expect(readers).toEqual([expect.stringMatching(/^NotifyFunction/)]);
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

// 手元のマシンと手元の会話（#399 の Task 15）
type Variables = Record<string, unknown>;

function functionNamed(template: Template, name: string): FoundResource {
  return soleResource(template, name, (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === name);
}

function variablesOf(fn: FoundResource): Variables {
  return ((fn.props["Environment"] as { Variables: Variables }).Variables) ?? {};
}

// 関数のロールに付く IAM の方針の文のうち、Action に action を含むもの
function statementsFor(template: Template, fn: FoundResource, action: string): Record<string, unknown>[] {
  const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  const out: Record<string, unknown>[] = [];
  for (const r of Object.values(resources(template))) {
    if (r.Type !== "AWS::IAM::Policy") continue;
    const roles = (r.Properties?.["Roles"] ?? []) as { Ref?: string }[];
    if (!roles.some((x) => x.Ref === role)) continue;
    const doc = r.Properties?.["PolicyDocument"] as { Statement: { Action: string | string[] }[] };
    for (const st of doc.Statement) {
      if ([st.Action].flat().includes(action)) out.push(st as unknown as Record<string, unknown>);
    }
  }
  return out;
}

function buildLocal(s: Settings = BASE_SETTINGS, bundle: string = tempNdRuntimeBundle()): Built {
  const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist(), ndRuntimeBundlePath: bundle });
  return { stack, template: Template.fromStack(stack), missing: [] };
}

describe("AppStack の手元のマシンと手元の会話の資源", () => {
  const built = buildLocal();

  it("表 local は TTL と索引 purge-pending を持ち、専用のカスタマーマネージドキーで暗号化し、残る", () => {
    const { id, resource } = tableNamed(built.template, "acme-test-db-local");
    expect(id.startsWith("DbLocal")).toBe(true);
    expect(resource.DeletionPolicy).toBe("Retain");
    const props = resource.Properties as Record<string, unknown>;
    expect(props["TimeToLiveSpecification"]).toEqual({ AttributeName: "expire_at", Enabled: true });
    const indexes = props["GlobalSecondaryIndexes"] as { IndexName: string }[];
    expect(indexes.map((i) => i.IndexName)).toEqual(["purge-pending"]);
    const replica = (props["Replicas"] as { SSESpecification?: { KMSMasterKeyId: unknown } }[])[0]!;
    expect(JSON.stringify(replica.SSESpecification?.KMSMasterKeyId)).toContain("LocalKey");
    expect(props["SSESpecification"]).toEqual({ SSEEnabled: true, SSEType: "KMS" });
  });

  it("キーは自動の入れ替えを有効にし、スタックを消しても残る。ほかの表は暗号化のキーを持たない", () => {
    const key = soleResource(built.template, "LocalKey", (r) => r.Type === "AWS::KMS::Key" && JSON.stringify(r.Properties).includes("手元のマシン"));
    expect(key.props["EnableKeyRotation"]).toBe(true);
    const r = Object.values(resources(built.template)).find((x) => x.Type === "AWS::KMS::Key" && JSON.stringify(x.Properties).includes("手元のマシン"))!;
    expect(r.DeletionPolicy).toBe("Retain");
    expect(r.UpdateReplacePolicy).toBe("Retain");
    const users = tableNamed(built.template, "acme-test-db-users").resource.Properties as Record<string, unknown>;
    expect(JSON.stringify(users["Replicas"])).not.toContain("KMSMasterKeyId");
  });

  it("API の関数と WebSocket の関数は、照合と同じトランザクションで書く操作の記録の行を、表 audit へ追加できる（定期ジョブの関数は記録を書かない）", () => {
    const { id } = tableNamed(built.template, "acme-test-db-audit");
    expect(id.startsWith("DbAudit")).toBe(true);
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket"]) {
      const puts = statementsFor(built.template, functionNamed(built.template, name), "dynamodb:PutItem");
      expect(puts.some((st) => JSON.stringify(st["Resource"]).includes(id)), name).toBe(true);
    }
    const purge = statementsFor(built.template, functionNamed(built.template, "acme-test-local-purge"), "dynamodb:PutItem");
    expect(purge.some((st) => JSON.stringify(st["Resource"]).includes(id))).toBe(false);
  });

  it("API の関数と定期ジョブの関数は、承認の表（と、使わなくなった sprints・events の表）を読み書きでき、チームの表は読むだけ、プロジェクトの表は行の更新まで（#6）。移しを片づける定期ジョブだけが、プロジェクトの行を置き換え、移しの索引を引ける（#285）。退会とチームの削除の残りを消す定期ジョブだけが、チームの行を消せる（#131）", () => {
    for (const name of ["acme-test-machine-api", "acme-test-local-purge"]) {
      const can = (action: string, table: string) =>
        statementsFor(built.template, functionNamed(built.template, name), `dynamodb:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${tableNamed(built.template, `acme-test-db-${table}`).id}"`));
      for (const table of ["sprints", "events", "decisions"]) for (const action of ["GetItem", "Query", "PutItem", "UpdateItem", "DeleteItem"]) expect(can(action, table), `${name} ${action} ${table}`).toBe(true);
      expect(["GetItem", "PutItem", "UpdateItem", "DeleteItem"].map((a) => can(a, "teams"))).toEqual([true, false, false, name.endsWith("local-purge")]);
      expect(["GetItem", "UpdateItem", "ConditionCheckItem", "PutItem", "DeleteItem"].map((a) => can(a, "projects"))).toEqual([true, true, true, name.endsWith("local-purge"), false]);
      const queries = statementsFor(built.template, functionNamed(built.template, name), "dynamodb:Query").some((st) => JSON.stringify(st["Resource"]).includes("/index/transfers"));
      expect(queries, name).toBe(name.endsWith("local-purge"));
    }
  });

  it("定期ジョブの関数は、退会とチームの削除の残りを消すために、表 users・notices・teams・secrets を引いて行を消せるが、行を書けない（#131）", () => {
    const purge = functionNamed(built.template, "acme-test-local-purge");
    const can = (action: string, table: string) => statementsFor(built.template, purge, `dynamodb:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${tableNamed(built.template, `acme-test-db-${table}`).id}"`));
    for (const table of ["users", "notices", "teams", "secrets"]) expect(["Query", "DeleteItem", "UpdateItem"].map((a) => can(a, table)), table).toEqual([true, true, false]);
    expect(["Query", "DeleteItem"].map((a) => can(a, "users")).concat(can("PutItem", "users"))).toEqual([true, true, false]);
  });

  it("本文の S3 の保存先を作らない（置き場はフロントの配信と、画像の一時置き場と、エディターのページだけ）", () => {
    built.template.resourceCountIs("AWS::S3::Bucket", 3);
  });

  // 会話の文に添える画像（#1045）。docs/nd-factory/detail/machine-inputs.md の「画像で守ること」
  const imagesBucket = () => soleResource(built.template, "InputImagesBucket", (r) => r.Type === "AWS::S3::Bucket" && JSON.stringify(r.Properties).includes("expire-input-images"));

  it("画像の一時置き場は公開せず SSE-S3 で暗号化し、バージョニングを使わず、1 日の後に画像と途中の送信を消す", () => {
    const { props } = imagesBucket();
    expect(props["PublicAccessBlockConfiguration"]).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(props["BucketEncryption"]).toEqual({ ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] });
    expect(props["VersioningConfiguration"]).toBeUndefined();
    expect(props["LifecycleConfiguration"]).toEqual({ Rules: [{ Id: "expire-input-images", Status: "Enabled", ExpirationInDays: 1, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } }] });
  });

  it("画像の一時置き場の CORS は、フロントのオリジンからの POST だけを許す", () => {
    const webOrigin = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] };
    expect(imagesBucket().props["CorsConfiguration"]).toEqual({ CorsRules: [{ AllowedOrigins: [webOrigin], AllowedMethods: ["POST"], MaxAge: 3600 }] });
  });

  it("画像の一時置き場は HTTPS でない要求を拒む", () => {
    const { id } = imagesBucket();
    const policy = Object.values(resources(built.template)).find((r) => r.Type === "AWS::S3::BucketPolicy" && JSON.stringify(r.Properties?.["Bucket"]).includes(id));
    expect(JSON.stringify(policy?.Properties?.["PolicyDocument"])).toContain('"aws:SecureTransport":"false"');
  });

  it("画像の一時置き場へ、api-fn は置く・読む・消す、マシンの API の関数は読む・消すだけができ、ほかの関数は触れない", () => {
    const { id } = imagesBucket();
    const can = (fn: FoundResource, action: string) => statementsFor(built.template, fn, `s3:${action}`).some((st) => JSON.stringify(st["Resource"]).includes(`"${id}"`));
    const actions = ["PutObject", "GetObject", "DeleteObject", "ListBucket"];
    expect(actions.map((a) => can(apiFunction(built.template), a))).toEqual([true, true, true, false]);
    expect(actions.map((a) => can(functionNamed(built.template, "acme-test-machine-api"), a))).toEqual([false, true, true, false]);
    for (const name of ["acme-test-machine-socket", "acme-test-local-purge"]) expect(actions.map((a) => can(functionNamed(built.template, name), a)), name).toEqual([false, false, false, false]);
  });

  it("WebSocket API は $connect と $default を machine-socket-fn の関数へつなぎ、認可を付けない", () => {
    const api = soleResource(built.template, "WebSocket API", (r) => r.Type === "AWS::ApiGatewayV2::Api" && r.Properties?.ProtocolType === "WEBSOCKET" && r.Properties?.["Name"] === "acme-test-machine-socket");
    const ofApi = (r: TemplateResource) => JSON.stringify(r.Properties?.["ApiId"]) === JSON.stringify({ Ref: api.id });
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route" && ofApi(r) && String(r.Properties?.["RouteKey"]).startsWith("$"));
    expect(routes.map((r) => r.Properties?.["RouteKey"]).sort()).toEqual(["$connect", "$default"]);
    for (const route of routes) expect(route.Properties?.["AuthorizationType"]).toBe("NONE");
    const stage = Object.values(resources(built.template)).find((r) => r.Type === "AWS::ApiGatewayV2::Stage" && ofApi(r) && r.Properties?.["StageName"] === "acme-test-ws");
    expect(stage?.Properties?.["AutoDeploy"]).toBe(true);
  });

  it("エンドポイント machine の経路は JWT の認可を持たず、api-fn でなく machine の関数へつながる。PC から転送の値の受け取りだけは受け取りの関数へつながる", () => {
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route");
    const machine = routes.filter((r) => String(r.Properties?.["RouteKey"]).startsWith("POST /v1/machine/"));
    expect(machine.length).toBeGreaterThan(0);
    const targets = machine.map((route) => {
      expect(route.Properties?.["AuthorizationType"]).toBe("NONE");
      expect(route.Properties?.["AuthorizerId"]).toBeUndefined();
      const integrationId = JSON.stringify(route.Properties?.["Target"]).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      const uri = JSON.stringify(resources(built.template)[integrationId]?.Properties?.["IntegrationUri"]);
      return [String(route.Properties?.["RouteKey"]), uri.includes("SecretIntakeFunction") ? "intake" : uri.includes("MachineApiFunction") ? "machine" : "other"];
    });
    expect(targets.filter(([, to]) => to !== "machine")).toEqual([["POST /v1/machine/secret_transfers/deliver", "intake"]]);
  });

  it("人が呼ぶ操作を受ける api-fn は、表 local の読み書き・キーの使用・接続の管理の権限を持つ", () => {
    const fn = functionNamed(built.template, "acme-test-api-fn");
    const { id } = tableNamed(built.template, "acme-test-db-local");
    expect(statementsFor(built.template, fn, "dynamodb:PutItem").some((st) => JSON.stringify(st["Resource"]).includes(id))).toBe(true);
    expect(JSON.stringify(statementsFor(built.template, fn, "kms:Decrypt"))).toContain("LocalKey");
    expect(JSON.stringify(statementsFor(built.template, fn, "execute-api:ManageConnections")[0]?.["Resource"])).toContain("MachineSocketApi");
  });

  it("API の関数は接続を管理する権限と、表・WebSocket・配布物の環境変数を持つ", () => {
    const fn = functionNamed(built.template, "acme-test-machine-api");
    const variables = variablesOf(fn);
    expect(Object.keys(variables)).toEqual(
      expect.arrayContaining(["LOCAL_TABLE", "MACHINE_SOCKET_URL", "MACHINE_SOCKET_ENDPOINT", "ND_RUNTIME_DOWNLOAD_URL", "ND_RUNTIME_SHA256", "API_URL"]),
    );
    expect(variables["LOCAL_TABLE"]).toBe("acme-test-db-local");
    const manage = statementsFor(built.template, fn, "execute-api:ManageConnections");
    // 起こす合図の API と、セッションのエディターの中継の API（チケットを渡し、切る）
    expect(manage).toHaveLength(2);
    expect(JSON.stringify(manage.map((st) => st["Resource"]))).toContain("MachineSocketApi");
    expect(JSON.stringify(manage.map((st) => st["Resource"]))).toContain("EditorRelayApi");
  });

  it("WebSocket の関数は表 local を読み書きでき、表の名前の環境変数を持つ（URL は循環を避けて持たない）", () => {
    const fn = functionNamed(built.template, "acme-test-machine-socket");
    const variables = variablesOf(fn);
    expect(variables["LOCAL_TABLE"]).toBe("acme-test-db-local");
    expect(variables["MACHINE_SOCKET_URL"]).toBeUndefined();
    expect(statementsFor(built.template, fn, "dynamodb:PutItem").length).toBeGreaterThan(0);
    expect(statementsFor(built.template, fn, "kms:Decrypt").length).toBeGreaterThan(0);
  });

  it("配布物は /downloads/ に、名前へ SHA-256 の先頭 12 字を入れて置き、URL と値を API の関数へ渡す", () => {
    const content = "// nd-runtime 2026.1216.2230\nexport const main = () => 7;\n";
    const sha = createHash("sha256").update(content).digest("hex");
    const withBundle = buildLocal(BASE_SETTINGS, tempNdRuntimeBundle(content));
    const variables = variablesOf(functionNamed(withBundle.template, "acme-test-machine-api"));
    expect(variables["ND_RUNTIME_SHA256"]).toBe(sha);
    expect(JSON.stringify(variables["ND_RUNTIME_DOWNLOAD_URL"])).toContain(`/downloads/nd-runtime-${sha.slice(0, 12)}.mjs`);
    // 置く名前は、アセットのディレクトリの中の相対パスに現れる（テンプレートにはアセットの ID だけが入る）。
    // アセットの写しを見るので、写しを飛ばす newApp は使わない
    const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    new AppStack(app, "acme-test-app", { env: TEST_ENV, settings: BASE_SETTINGS, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle(content) });
    const out = app.synth().directory;
    const file = join(out, readdirSync(out).find((d) => d.startsWith("asset.") && existsSync(join(out, d, "downloads", `nd-runtime-${sha.slice(0, 12)}.mjs`)))!, "downloads", `nd-runtime-${sha.slice(0, 12)}.mjs`);
    expect(readFileSync(file, "utf8")).toBe(content);
    // 登録のスクリプト nd-setup.sh も同じ決まりで置き、URL と値を渡す（#1718）
    const setup = readFileSync(join(dirname(tempNdRuntimeBundle(content)), "nd-setup.sh"));
    const setupSha = createHash("sha256").update(setup).digest("hex");
    expect(variables["ND_SETUP_SHA256"]).toBe(setupSha);
    expect(JSON.stringify(variables["ND_SETUP_URL"])).toContain(`/downloads/nd-setup-${setupSha.slice(0, 12)}.sh`);
    const setupFile = join(out, readdirSync(out).find((d) => existsSync(join(out, d, "downloads", `nd-setup-${setupSha.slice(0, 12)}.sh`)))!, "downloads", `nd-setup-${setupSha.slice(0, 12)}.sh`);
    expect(readFileSync(setupFile)).toEqual(setup);
    // コンテナの部分も同じ決まりで置く（#1765）
    const containerSha = createHash("sha256").update(readFileSync(join(dirname(tempNdRuntimeBundle(content)), "nd-runtime-container.mjs"))).digest("hex");
    expect(readdirSync(out).some((d) => existsSync(join(out, d, "downloads", `nd-runtime-container-${containerSha.slice(0, 12)}.mjs`)))).toBe(true);
    // フロント・nd ランタイムの配布物・エディターのページの 3 つ
    const deployments = Object.values(resources(withBundle.template)).filter((r) => r.Type === "Custom::CDKBucketDeployment");
    expect(deployments).toHaveLength(3);
    // 古い版のファイルを消さない
    expect(deployments.every((d) => d.Properties?.["Prune"] === false)).toBe(true);
  });

  it("束ねた nd ランタイムが無いと合成で投げる", () => {
    expect(() => buildLocal(BASE_SETTINGS, "/nonexistent-dir/nd-runtime.mjs")).toThrow(/npm run build:web/);
  });

  it("名前・タグ・費用・スタックの決まりを守る", () => {
    expect(nameViolations(built.template, BASE_SETTINGS)).toEqual([]);
    expect(untaggedResources(built.stack, BASE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});

// セッションのエディター（#681。docs/nd-factory/detail/session-editor.md の「要る権限と月額」）
describe("AppStack のセッションのエディターの中継", () => {
  const built = buildLocal();
  const relay = () => functionNamed(built.template, "acme-test-editor-relay");
  const relayApi = () => soleResource(built.template, "中継の API", (r) => r.Type === "AWS::ApiGatewayV2::Api" && r.Properties?.["Name"] === "acme-test-editor-relay");

  it("足したロールの許可は、中継の API の接続の管理とチケットの表の読み書きだけである", () => {
    const fn = relay();
    const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const roleResource = resources(built.template)[role]!;
    // 管理の方針はログを書く基本の方針だけ
    expect(JSON.stringify(roleResource.Properties?.["ManagedPolicyArns"])).toContain("AWSLambdaBasicExecutionRole");
    expect((roleResource.Properties?.["ManagedPolicyArns"] as unknown[]).length).toBe(1);
    expect(roleResource.Properties?.["Policies"]).toBeUndefined();
    const statements = Object.values(resources(built.template))
      .filter((r) => r.Type === "AWS::IAM::Policy" && ((r.Properties?.["Roles"] ?? []) as { Ref?: string }[]).some((x) => x.Ref === role))
      .flatMap((r) => (r.Properties?.["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown; Effect: string }[] }).Statement);
    const { id: tableId } = tableNamed(built.template, "acme-test-editor-tickets");
    const actions = statements.flatMap((st) => [st.Action].flat()).sort();
    expect(actions).toEqual(["dynamodb:ConditionCheckItem", "dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "execute-api:ManageConnections"]);
    for (const st of statements) {
      expect(st.Effect).toBe("Allow");
      const resource = JSON.stringify(st.Resource);
      if ([st.Action].flat().includes("execute-api:ManageConnections")) {
        expect(resource).toContain(relayApi().id);
        expect(resource).not.toContain("MachineSocketApi");
      } else {
        expect(st.Resource).toEqual({ "Fn::GetAtt": [tableId, "Arn"] });
      }
    }
  });

  it("チケットを出し切る api-fn・マシンの API の関数・定期ジョブの関数に、チケットの表の読み書きと中継の API の接続の管理と、中継の値の環境変数を足す", () => {
    const { id: tableId } = tableNamed(built.template, "acme-test-editor-tickets");
    for (const name of ["acme-test-api-fn", "acme-test-machine-api", "acme-test-local-purge"]) {
      const fn = functionNamed(built.template, name);
      const table = statementsFor(built.template, fn, "dynamodb:ConditionCheckItem").filter((st) => JSON.stringify(st["Resource"]) === JSON.stringify({ "Fn::GetAtt": [tableId, "Arn"] }));
      expect([name, [table[0]?.["Action"]].flat().sort()]).toEqual([name, ["dynamodb:ConditionCheckItem", "dynamodb:DeleteItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]]);
      const manage = statementsFor(built.template, fn, "execute-api:ManageConnections").filter((st) => JSON.stringify(st["Resource"]).includes(relayApi().id));
      expect([name, manage.length]).toEqual([name, 1]);
      const variables = variablesOf(fn);
      expect([name, Object.keys(variables).filter((key) => key.startsWith("EDITOR_")).sort()]).toEqual([name, ["EDITOR_ORIGIN", "EDITOR_RELAY_ENDPOINT", "EDITOR_RELAY_URL", "EDITOR_TABLE"]]);
      expect(variables["EDITOR_TABLE"]).toEqual({ Ref: tableId });
    }
  });

  it("中継の API は $connect・$disconnect・$default を中継の関数へつなぎ、ステージの名前は起こす合図の API と同じ形にする", () => {
    const api = relayApi();
    expect(api.props["ProtocolType"]).toBe("WEBSOCKET");
    const ofApi = (r: TemplateResource) => JSON.stringify(r.Properties?.["ApiId"]) === JSON.stringify({ Ref: api.id });
    const routes = Object.values(resources(built.template)).filter((r) => r.Type === "AWS::ApiGatewayV2::Route" && ofApi(r));
    expect(routes.map((r) => r.Properties?.["RouteKey"]).sort()).toEqual(["$connect", "$default", "$disconnect"]);
    for (const route of routes) {
      expect(route.Properties?.["AuthorizationType"]).toBe("NONE");
      const integrationId = JSON.stringify(route.Properties?.["Target"]).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      expect(JSON.stringify(resources(built.template)[integrationId]?.Properties?.["IntegrationUri"])).toContain("EditorRelayFunction");
    }
    const stage = Object.values(resources(built.template)).find((r) => r.Type === "AWS::ApiGatewayV2::Stage" && ofApi(r));
    expect(stage?.Properties?.["StageName"]).toBe("acme-test-ws");
  });

  it("チケットの表はオンデマンドで TTL を持ち、索引を持たない", () => {
    const { resource } = tableNamed(built.template, "acme-test-editor-tickets");
    const props = resource.Properties as Record<string, unknown>;
    expect(props["BillingMode"]).toBe("PAY_PER_REQUEST");
    expect(props["TimeToLiveSpecification"]).toEqual({ AttributeName: "expire_at", Enabled: true });
    expect(props["GlobalSecondaryIndexes"]).toBeUndefined();
    expect(props["KeySchema"]).toEqual([{ AttributeName: "pk", KeyType: "HASH" }]);
  });

  it("エディターのオリジンは既定のドメインの別の配信で、フロントの置き場と別の置き場を読み、中継の関数はフロントのオリジンを受ける", () => {
    const editor = soleResource(built.template, "エディターの配信", (r) => r.Type === "AWS::CloudFront::Distribution" && (r.Properties?.["DistributionConfig"] as { Comment?: unknown }).Comment === "acme-test-editor");
    const config = editor.props["DistributionConfig"] as { Aliases?: unknown; Origins: { DomainName: unknown }[]; DefaultCacheBehavior: { ViewerProtocolPolicy: string } };
    expect(config.Aliases).toBeUndefined();
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe("redirect-to-https");
    const web = webDistribution(built.template).props["DistributionConfig"] as { Origins: { DomainName: unknown }[] };
    expect(JSON.stringify(config.Origins[0]?.DomainName)).not.toBe(JSON.stringify(web.Origins[0]?.DomainName));
    // エディターのパネルはフロントのオリジンから中継へつなぐ（session-editor.md の「決めたこと」のオリジン）
    expect(variablesOf(relay())["WEB_ORIGIN"]).toEqual({ "Fn::Join": ["", ["https://", { "Fn::GetAtt": [webDistribution(built.template).id, "DomainName"] }]] });
    expect(variablesOf(relay())["EDITOR_ORIGIN"]).toBeUndefined();
  });

  it("エディターのオリジンの応答には、viewer response の関数がフロントのオリジンと中継の URL を入れた CSP を付ける", () => {
    const editor = soleResource(built.template, "エディターの配信", (r) => r.Type === "AWS::CloudFront::Distribution" && (r.Properties?.["DistributionConfig"] as { Comment?: unknown }).Comment === "acme-test-editor");
    const associations = (editor.props["DistributionConfig"] as { DefaultCacheBehavior: { FunctionAssociations?: { EventType: string; FunctionARN: unknown }[] } }).DefaultCacheBehavior.FunctionAssociations ?? [];
    const fn = soleResource(built.template, "ヘッダーの関数", (r) => r.Type === "AWS::CloudFront::Function" && r.Properties?.["Name"] === "acme-test-editor-headers");
    expect(associations).toEqual([{ EventType: "viewer-response", FunctionARN: { "Fn::GetAtt": [fn.id, "FunctionARN"] } }]);
    const code = JSON.stringify(fn.props["FunctionCode"]);
    expect(code).toContain("frame-ancestors https://");
    expect(code).toContain(webDistribution(built.template).id);
    expect(code).toContain(relayApi().id);
    expect(code).toContain("https://open-vsx.org");
  });

  it("エディターのページはフロントの置き場に載せず、エディターの置き場へ設定の値（フロントのオリジンと中継の URL）とともに載せる", () => {
    const deployments = Object.values(resources(built.template)).filter((r) => r.Type === "Custom::CDKBucketDeployment");
    const editor = deployments.filter((r) => JSON.stringify(r.Properties?.["DestinationBucketName"]).includes("EditorBucket"));
    expect(editor).toHaveLength(1);
    const props = editor[0]!.Properties!;
    expect(JSON.stringify(props["DistributionId"])).toContain("EditorDistribution");
    const markers = JSON.stringify(props["SourceMarkers"]);
    expect(markers).toContain(webDistribution(built.template).id);
    expect(markers).toContain(relayApi().id);
    expect(props["SystemMetadata"]).toEqual({ "cache-control": "no-cache" });
    expect(props["DistributionPaths"]).toEqual(["/*"]);
    expect(props["WaitForDistributionInvalidation"]).toBe(false);
  });

  it("フロントのアセットには editor/ を入れず、エディターのアセットはそのページだけを持つ", () => {
    // アセットの写しを見るので、写しを飛ばす newApp は使わない
    const app = new App({ context: { "aws:cdk:bundling-stacks": [] } });
    new AppStack(app, "acme-test-app", { env: TEST_ENV, settings: BASE_SETTINGS, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
    const out = app.synth().directory;
    const assets = readdirSync(out).filter((d) => d.startsWith("asset.")).map((d) => join(out, d));
    const web = assets.filter((dir) => existsSync(join(dir, "index.html")) && readFileSync(join(dir, "index.html"), "utf8").includes("<title>test</title>"));
    expect(web).toHaveLength(1);
    expect(existsSync(join(web[0]!, "editor"))).toBe(false);
    const editor = assets.filter((dir) => existsSync(join(dir, "index.html")) && readFileSync(join(dir, "index.html"), "utf8").includes("<title>editor</title>"));
    expect(editor).toHaveLength(1);
  });

  it("中継の関数は VPC の外で動き、決まりと費用の検査に当たらない", () => {
    expect(relay().props["VpcConfig"]).toBeUndefined();
    expect(hourlyCostResources(built.template)).toEqual([]);
    expect(stackRuleViolations(built.template)).toEqual([]);
  });
});

describe("AppStack の量の上限と最小の版", () => {
  const FIELDS = ["LOCAL_MAX_STORED_BYTES", "LOCAL_MAX_REQUESTS_PER_MINUTE", "LOCAL_MAX_MACHINES_PER_USER", "ND_RUNTIME_MIN_VERSION"] as const;

  it("設置の設定に local が無ければ、API の関数と WebSocket の関数の環境変数が既定の値になる", () => {
    const built = buildLocal();
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket"]) {
      const variables = variablesOf(functionNamed(built.template, name));
      expect(variables["LOCAL_MAX_STORED_BYTES"], name).toBe(String(localValues(BASE_SETTINGS).maxStoredBytes));
      expect(variables["LOCAL_MAX_REQUESTS_PER_MINUTE"], name).toBe(String(localValues(BASE_SETTINGS).maxRequestsPerMinute));
      expect(variables["LOCAL_MAX_MACHINES_PER_USER"], name).toBe(String(localValues(BASE_SETTINGS).maxMachinesPerUser));
      expect(variables["ND_RUNTIME_MIN_VERSION"], name).toBe(ND_RUNTIME_MIN_VERSION);
    }
  });

  it.each([
    { max_stored_mb_per_machine: 1, max_requests_per_minute: 30, max_machines_per_user: 1 },
    { max_stored_mb_per_machine: 102_400, max_requests_per_minute: 6_000, max_machines_per_user: 100, min_runtime_version: "9.9.9" },
  ])("local の値（%j）を 2 つの関数の環境変数へ入れる", (local) => {
    const settings: Settings = { ...BASE_SETTINGS, local };
    const expected = localValues(settings);
    const built = buildLocal(settings);
    for (const name of ["acme-test-machine-api", "acme-test-machine-socket"]) {
      const variables = variablesOf(functionNamed(built.template, name));
      expect(FIELDS.map((f) => variables[f]), name).toEqual([
        String(expected.maxStoredBytes),
        String(expected.maxRequestsPerMinute),
        String(expected.maxMachinesPerUser),
        expected.minRuntimeVersion,
      ]);
    }
  });
});

// NOTE: 現状固定。#1092 で、利用者とチームの操作の一覧を手で書く形から、形の正本の操作の表（#4 が持つ操作）から引く形へ寄せる前の一覧を固定する
describe("SIGNIN_TEAM_OPERATIONS", () => {
  it("利用者とログインの 8 つと、チーム・席・招待の 13 の操作である", () => {
    expect([...SIGNIN_TEAM_OPERATIONS].sort()).toEqual(
      [
        "sessions.create",
        "sessions.delete",
        "users.get",
        "users.update",
        "login_links.create",
        "logins.create",
        "logins.delete",
        "users.delete",
        "teams.list",
        "teams.get",
        "teams.create",
        "teams.update",
        "seats.list",
        "seats.update",
        "seats.delete",
        "seats.leave",
        "teams.delete",
        "invitations.list",
        "invitations.create",
        "invitations.accept",
        "invitations.delete",
      ].sort(),
    );
  });
});

// 人の確定の段階（docs/nd-factory/detail/api.md の「人の確定の段階」）。合成は設定から段階を決めて関数の環境変数へ入れ、
// 反映の直前の検査が設定から決め直した段階と照らして通る
describe("AppStack の人の確定の段階", () => {
  it.each([
    ["2 つのキーが無い", BASE_SETTINGS, "human"],
    ["開発", { ...BASE_SETTINGS, launch_declared: false, environment_kind: "development" }, "ai"],
    ["宣言していない本番", { ...BASE_SETTINGS, launch_declared: false, environment_kind: "production" }, "ai"],
    ["商用利用を宣言した本番", { ...BASE_SETTINGS, launch_declared: true, environment_kind: "production" }, "human"],
  ] as Array<[string, Settings, "ai" | "human"]>)("%sの設定は、API の関数に段階 %s を入れ、反映の側の照合を通る", (_name, settings, stage) => {
    const template = build(settings).template.toJSON();
    expect(confirmationStage(settings)).toBe(stage);
    const api = Object.values(template.Resources as Record<string, { Type: string; Properties: Record<string, unknown> }>).find(
      (r) => r.Type === "AWS::Lambda::Function" && r.Properties["FunctionName"] === "acme-test-api-fn",
    );
    expect((api?.Properties["Environment"] as { Variables: Record<string, unknown> }).Variables["ND_CONFIRMATION_STAGE"]).toBe(stage);
    expect(checkTemplateStage(template, confirmationStage(settings))).toEqual([]);
    // 違う段階を期待すると止まる
    expect(checkTemplateStage(template, stage === "ai" ? "human" : "ai")).not.toEqual([]);
  });
});
