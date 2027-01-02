import type { Settings } from "@nd-factory/contracts/settings";
import { ACCESS_TOKEN_LIFETIME_MS, REFRESH_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { CfnElement, Resource } from "aws-cdk-lib";
import type { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import type { AppStack } from "../lib/app-stack.ts";
import { build as buildShared } from "./app-stack/support.ts";
import { BASE_SETTINGS, GOOGLE_CLIENT_ID, hourlyCostResources, nameViolations, stackRuleViolations, untaggedResources, withClientId } from "./support.ts";

// Google と Cognito のログインの資源の今の形を固定する。
// 構築の置き場を変えても、論理 ID・プロパティ・資源の間の参照が変わらないことを確かめる
// （論理 ID が変わると、反映で利用者プールや秘密の器が作り直され、利用者や人が入れた値を失う）

type CfnResource = {
  Type: string;
  Properties?: Record<string, unknown>;
  DependsOn?: string[];
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
};
type Built = { stack: AppStack; template: Template; resources: Record<string, CfnResource> };

function build(s: Settings): Built {
  const { stack, template } = buildShared(s);
  return { stack, template, resources: template.toJSON().Resources as Record<string, CfnResource> };
}

const LOGIN_TYPES = [
  "AWS::Cognito::UserPool",
  "AWS::Cognito::UserPoolDomain",
  "AWS::Cognito::UserPoolClient",
  "AWS::Cognito::UserPoolIdentityProvider",
  "AWS::SecretsManager::Secret",
];

// スタックの直の子の L2 の資源（addLogin が作る）の中の論理 ID。サービスの表などの合成の部品
// （Resource でない Construct）の中の秘密の器は、ログインの資源に数えない
function directResourceIds(stack: AppStack): Set<string> {
  const ids = new Set<string>();
  for (const child of stack.node.children) {
    if (!Resource.isResource(child)) continue;
    for (const c of child.node.findAll()) if (CfnElement.isCfnElement(c)) ids.add(stack.getLogicalId(c));
  }
  return ids;
}

function loginIds(b: Built): Record<string, string> {
  const direct = directResourceIds(b.stack);
  return Object.fromEntries(
    Object.entries(b.resources)
      .filter(([id, r]) => LOGIN_TYPES.includes(r.Type) && direct.has(id))
      .map(([id, r]) => [id, r.Type]),
  );
}

const SECRET = {
  Type: "AWS::SecretsManager::Secret",
  Properties: {
    Description: "Google の OAuth クライアントの secret。人が本物の値を入れる",
    GenerateSecretString: { ExcludePunctuation: true, PasswordLength: 32 },
    Name: "acme/test/google-oauth",
    Tags: [
      { Key: "app-env", Value: "test" },
      { Key: "app-prefix", Value: "acme" },
    ],
  },
  UpdateReplacePolicy: "Delete",
  DeletionPolicy: "Delete",
};

// 利用者プールのドメインの名前。端点の URL はこの名前から組み立てる（ソースに端点の文字列を書くと漏れの検査に当たる。#98）
const LOGIN_DOMAIN = "acme-test-login";
const LOGIN_URL = `https://${LOGIN_DOMAIN}.auth.us-west-2.amazoncognito.com`;
const DOMAIN = {
  Type: "AWS::Cognito::UserPoolDomain",
  Properties: { Domain: LOGIN_DOMAIN, ManagedLoginVersion: 2, UserPoolId: { Ref: "UserPool6BA7E5F2" } },
};

const WEB_ROOT = { "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }, "/"]] };
const WEB_LINK_RETURN = {
  "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }, "/me/logins/return"]],
};
const WEB_SIGNED_OUT = {
  "Fn::Join": ["", ["https://", { "Fn::GetAtt": ["WebDistribution59C46482", "DomainName"] }, "/signed-out"]],
};

function clientProps(provider: string): Record<string, unknown> {
  return {
    AllowedOAuthFlows: ["code"],
    AllowedOAuthFlowsUserPoolClient: true,
    AllowedOAuthScopes: ["openid", "email", "profile"],
    CallbackURLs: [WEB_ROOT, WEB_LINK_RETURN, WEB_SIGNED_OUT],
    ClientName: "acme-test-web",
    GenerateSecret: false,
    LogoutURLs: [WEB_SIGNED_OUT],
    PreventUserExistenceErrors: "ENABLED",
    SupportedIdentityProviders: [provider],
    UserPoolId: { Ref: "UserPool6BA7E5F2" },
    AccessTokenValidity: 15,
    RefreshTokenValidity: 43_200,
    TokenValidityUnits: { AccessToken: "minutes", RefreshToken: "minutes" },
    // 既定の標準の属性と、IdP から写す custom:hd
    WriteAttributes: [
      "address",
      "birthdate",
      "custom:hd",
      "email",
      "family_name",
      "gender",
      "given_name",
      "locale",
      "middle_name",
      "name",
      "nickname",
      "phone_number",
      "picture",
      "preferred_username",
      "profile",
      "updated_at",
      "website",
      "zoneinfo",
    ],
  };
}

function expectUserPool(b: Built): void {
  const pool = b.resources.UserPool6BA7E5F2;
  expect(pool?.Type).toBe("AWS::Cognito::UserPool");
  expect(pool?.DeletionPolicy).toBe("Retain");
  expect(pool?.UpdateReplacePolicy).toBe("Retain");
  expect(pool?.Properties).toMatchObject({
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    AutoVerifiedAttributes: ["email"],
    UserPoolName: "acme-test-users",
    UserPoolTags: { "app-env": "test", "app-prefix": "acme" },
    UsernameAttributes: ["email"],
    // IdP の値で書き換わるので、変えられる属性にする（変えられないと、次のサインインが失敗する）
    Schema: [{ Name: "hd", AttributeDataType: "String", Mutable: true }],
  });
}

function apiFunctionVars(b: Built): Record<string, unknown> {
  const fns = Object.values(b.resources).filter((r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-api-fn");
  expect(fns).toHaveLength(1);
  return (fns[0]!.Properties?.Environment as { Variables: Record<string, unknown> }).Variables;
}

function expectApiRefs(b: Built): void {
  // 認証は api-fn の中の 1 か所で行う。HTTP API の JWT の認可は持たず、api-fn が利用者プールとアプリのクライアントを指す
  expect(Object.values(b.resources).filter((r) => r.Type === "AWS::ApiGatewayV2::Authorizer")).toEqual([]);
  const vars = apiFunctionVars(b);
  expect(vars.COGNITO_USER_POOL_ID).toEqual({ Ref: "UserPool6BA7E5F2" });
  expect(vars.COGNITO_APP_CLIENT_ID).toEqual({ Ref: "UserPoolWebClient4C9370B0" });
}

describe("AppStack のログインの資源（client_id なし）", () => {
  let b: Built;
  beforeAll(() => {
    b = build(BASE_SETTINGS);
  });

  it("ログインの資源は利用者プール・ドメイン・クライアント・秘密の器の 4 つで、論理 ID が決まっている", () => {
    expect(loginIds(b)).toEqual({
      GoogleOAuthSecret963EF6DE: "AWS::SecretsManager::Secret",
      UserPool6BA7E5F2: "AWS::Cognito::UserPool",
      UserPoolLoginDomain7848D1BF: "AWS::Cognito::UserPoolDomain",
      UserPoolWebClient4C9370B0: "AWS::Cognito::UserPoolClient",
    });
  });

  it("秘密の器・利用者プール・ドメインのプロパティと消すときの扱い", () => {
    expect(b.resources.GoogleOAuthSecret963EF6DE).toEqual(SECRET);
    expectUserPool(b);
    expect(b.resources.UserPoolLoginDomain7848D1BF).toEqual(DOMAIN);
  });

  it("アプリのクライアントは利用者プールの直のログインを受け、何にも依らない", () => {
    expect(b.resources.UserPoolWebClient4C9370B0).toEqual({
      Type: "AWS::Cognito::UserPoolClient",
      Properties: clientProps("COGNITO"),
    });
  });

  it("API の認可とフロントの設定の値は利用者プールとクライアントを指す", () => {
    expectApiRefs(b);
    expect(b.stack.resolve(b.stack.webConfig)).toEqual({
      api_url: { "Fn::GetAtt": ["ApiF70053CD", "ApiEndpoint"] },
      authority: LOGIN_URL,
      client_id: { Ref: "UserPoolWebClient4C9370B0" },
      login_ready: false,
      idps: ["google"],
    });
  });
});

// GitHub の設定（login.github）を入れない設置は Google だけを合成する（#86 の受け入れ条件 18・19）。
// ログインの資源の一覧は直の子の L2 だけを見るので、ここは合成の結果のすべての資源を照合する
describe.each([
  ["client_id なし", BASE_SETTINGS, []],
  ["client_id あり", withClientId(BASE_SETTINGS), ["Google"]],
])("AppStack の login.github の無い設定（%s）", (_name, settings, providers) => {
  let all: CfnResource[];
  beforeAll(() => {
    all = Object.values(build(settings).resources);
  });

  const ofType = (type: string) => all.filter((r) => r.Type === type);

  it("利用者プールの IdP は Google のほかに無い", () => {
    expect(ofType("AWS::Cognito::UserPoolIdentityProvider").map((r) => r.Properties?.ProviderName)).toEqual(providers);
  });

  it("GitHub の秘密の値の入れ物・署名の KMS の鍵・仲介の関数・仲介の経路を持たない", () => {
    expect(ofType("AWS::SecretsManager::Secret").map((r) => r.Properties?.Name)).not.toContain("acme/test/github-oauth");
    // 表 local を暗号化するキー（ENCRYPT_DECRYPT）は数えない
    expect(ofType("AWS::KMS::Key").filter((r) => r.Properties?.KeyUsage === "SIGN_VERIFY")).toEqual([]);
    expect(ofType("AWS::Lambda::Function").map((r) => r.Properties?.FunctionName)).not.toContain("acme-test-github-idp");
    expect(ofType("AWS::ApiGatewayV2::Route").filter((r) => String(r.Properties?.RouteKey).includes("/idp/github/"))).toEqual([]);
  });
});

describe("AppStack のログインの資源（client_id あり）", () => {
  let b: Built;
  beforeAll(() => {
    b = build(withClientId(BASE_SETTINGS));
  });

  it("ログインの資源に Google の IdP が加わり、ほかの論理 ID は client_id なしと同じ", () => {
    expect(loginIds(b)).toEqual({
      GoogleIdp206FECA7: "AWS::Cognito::UserPoolIdentityProvider",
      GoogleOAuthSecret963EF6DE: "AWS::SecretsManager::Secret",
      UserPool6BA7E5F2: "AWS::Cognito::UserPool",
      UserPoolLoginDomain7848D1BF: "AWS::Cognito::UserPoolDomain",
      UserPoolWebClient4C9370B0: "AWS::Cognito::UserPoolClient",
    });
  });

  it("秘密の器・利用者プール・ドメインは client_id なしと同じ", () => {
    expect(b.resources.GoogleOAuthSecret963EF6DE).toEqual(SECRET);
    expectUserPool(b);
    expect(b.resources.UserPoolLoginDomain7848D1BF).toEqual(DOMAIN);
  });

  it("Google の IdP は client_id と秘密の器への動的な参照を持ち、email と hd を写す", () => {
    expect(b.resources.GoogleIdp206FECA7).toEqual({
      Type: "AWS::Cognito::UserPoolIdentityProvider",
      Properties: {
        AttributeMapping: { email: "email", "custom:hd": "hd" },
        ProviderDetails: {
          client_id: GOOGLE_CLIENT_ID,
          client_secret: {
            "Fn::Join": ["", ["{{resolve:secretsmanager:", { Ref: "GoogleOAuthSecret963EF6DE" }, ":SecretString:::}}"]],
          },
          authorize_scopes: "openid email profile",
        },
        ProviderName: "Google",
        ProviderType: "Google",
        UserPoolId: { Ref: "UserPool6BA7E5F2" },
      },
    });
  });

  it("アプリのクライアントは Google だけを受け、IdP の後に作る", () => {
    expect(b.resources.UserPoolWebClient4C9370B0).toEqual({
      Type: "AWS::Cognito::UserPoolClient",
      Properties: clientProps("Google"),
      DependsOn: ["GoogleIdp206FECA7"],
    });
  });

  it("API の認可とフロントの設定の値は利用者プールとクライアントを指し、ログインの準備ができている", () => {
    expectApiRefs(b);
    expect(b.stack.resolve(b.stack.webConfig)).toEqual({
      api_url: { "Fn::GetAtt": ["ApiF70053CD", "ApiEndpoint"] },
      authority: LOGIN_URL,
      client_id: { Ref: "UserPoolWebClient4C9370B0" },
      login_ready: true,
      idps: ["google"],
    });
  });
});

const GITHUB_CLIENT_ID = "acme-github-client";
const GITHUB_ROUTES = [
  "GET /idp/github/.well-known/openid-configuration",
  "GET /idp/github/authorize",
  "POST /idp/github/token",
  "GET /idp/github/userinfo",
  "GET /idp/github/jwks",
];

type GithubLogin = NonNullable<Settings["login"]["github"]>;
const ONE_SLOT: GithubLogin = { client_id: GITHUB_CLIENT_ID, signing_keys: ["a"], active_signing_key: "a" };
const TWO_SLOTS: GithubLogin = { client_id: GITHUB_CLIENT_ID, signing_keys: ["a", "b"], active_signing_key: "b" };

const withGithub = (s: Settings, github: GithubLogin): Settings => ({ ...s, login: { ...s.login, github } });

type Statement = { Action: string | string[]; Resource: unknown };

// 組み込み関数を含む値の中の、論理 ID の参照を照合するための文字列
const json = (value: unknown): string => JSON.stringify(value);

function ofType(b: Built, type: string): [string, CfnResource][] {
  return Object.entries(b.resources).filter(([, r]) => r.Type === type);
}

// 署名の鍵だけ。表 local を暗号化するキー（ENCRYPT_DECRYPT）は数えない
function signingKeys(b: Built): [string, CfnResource][] {
  return ofType(b, "AWS::KMS::Key").filter(([, r]) => r.Properties?.KeyUsage === "SIGN_VERIFY");
}

function one(b: Built, type: string, name: (props: Record<string, unknown>) => boolean): [string, CfnResource] {
  const found = ofType(b, type).filter(([, r]) => name(r.Properties ?? {}));
  expect(found, type).toHaveLength(1);
  return found[0]!;
}

const idpFunction = (b: Built) => one(b, "AWS::Lambda::Function", (p) => p.FunctionName === "acme-test-github-idp");
const githubIdp = (b: Built) => one(b, "AWS::Cognito::UserPoolIdentityProvider", (p) => p.ProviderName === "github");
const githubSecret = (b: Built) => one(b, "AWS::SecretsManager::Secret", (p) => p.Name === "acme/test/github-oauth");
const webClient = (b: Built) => one(b, "AWS::Cognito::UserPoolClient", () => true);
const githubRoutes = (b: Built) => ofType(b, "AWS::ApiGatewayV2::Route").filter(([, r]) => String(r.Properties?.RouteKey).includes("/idp/github/"));

function signingKey(b: Built, slot: string): [string, CfnResource] {
  const found = ofType(b, "AWS::KMS::Key").filter(([id]) => id.startsWith(`GithubSigningKey${slot}`));
  expect(found, slot).toHaveLength(1);
  return found[0]!;
}

// 仲介の関数の役割のインラインの方針の文
function idpStatements(b: Built): Statement[] {
  const role = (idpFunction(b)[1].Properties?.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  return ofType(b, "AWS::IAM::Policy")
    .filter(([, r]) => json(r.Properties?.Roles).includes(`"${role}"`))
    .flatMap(([, r]) => (r.Properties?.PolicyDocument as { Statement: Statement[] }).Statement);
}

const actionsOf = (s: Statement): string[] => [s.Action].flat();
const resourcesOfAction = (b: Built, action: string): string =>
  json(idpStatements(b).filter((s) => actionsOf(s).includes(action)).map((s) => s.Resource));

const keyArnOf = (id: string) => ({ "Fn::GetAtt": [id, "Arn"] });

describe("AppStack の GitHub の IdP と仲介（client_id あり）", () => {
  let b: Built;
  beforeAll(() => {
    b = build(withGithub(withClientId(BASE_SETTINGS), ONE_SLOT));
  });

  it("フロントの設定の idps と api-fn の ENABLED_IDPS は google と github を含む（login.github.client_id がある設置。#4 の受け入れ条件 2）", () => {
    expect(b.stack.resolve(b.stack.webConfig)).toMatchObject({ idps: ["google", "github"] });
    expect(apiFunctionVars(b).ENABLED_IDPS).toBe("google,github");
  });

  it("枠の数だけ RSA 2048 の署名の KMS の鍵があり、スタックと一緒に消える", () => {
    expect(signingKeys(b)).toHaveLength(1);
    const [, key] = signingKey(b, "a");
    expect(key.Properties).toMatchObject({ KeySpec: "RSA_2048", KeyUsage: "SIGN_VERIFY" });
    expect(key.DeletionPolicy).toBe("Delete");
  });

  it("仲介の関数は api の関数と別で、256 MB・35 秒、設定の環境変数を持つ", () => {
    const [, fn] = idpFunction(b);
    expect(fn.Properties).toMatchObject({ MemorySize: 256, Timeout: 35, Runtime: "nodejs24.x", Architectures: ["arm64"] });
    const vars = (fn.Properties?.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(Object.keys(vars).sort()).toEqual([
      "GITHUB_ACTIVE_SIGNING_KEY",
      "GITHUB_CLIENT_ID",
      "GITHUB_IDP_ISSUER",
      "GITHUB_IDP_REDIRECT_URI",
      "GITHUB_SIGNING_KEYS",
      "ND_CONFIRMATION_STAGE",
      "USERS_TABLE",
    ]);
    expect(vars.GITHUB_CLIENT_ID).toBe(GITHUB_CLIENT_ID);
    expect(vars.GITHUB_ACTIVE_SIGNING_KEY).toBe("a");
    expect(vars.GITHUB_IDP_REDIRECT_URI).toBe(`${LOGIN_URL}/oauth2/idpresponse`);
    expect(vars.GITHUB_IDP_ISSUER).toEqual({ "Fn::Join": ["", [{ "Fn::GetAtt": ["ApiF70053CD", "ApiEndpoint"] }, "/idp/github"]] });
    expect(json(vars.GITHUB_SIGNING_KEYS)).toContain(json(keyArnOf(signingKey(b, "a")[0])));
    expect(json(vars.GITHUB_SIGNING_KEYS)).toContain("key_arn");
  });

  it("仲介の関数の権限は、鍵の署名と公開鍵の読みと、db-users の PutItem だけで、秘密の値を読まない", () => {
    expect(idpStatements(b).flatMap(actionsOf).sort()).toEqual(["dynamodb:PutItem", "kms:GetPublicKey", "kms:Sign"]);
    const [keyId] = signingKey(b, "a");
    expect(resourcesOfAction(b, "kms:Sign")).toContain(keyId);
    const [tableId] = one(b, "AWS::DynamoDB::GlobalTable", (p) => p.TableName === "acme-test-db-users");
    expect(resourcesOfAction(b, "dynamodb:PutItem")).toContain(tableId);
    const vars = (idpFunction(b)[1].Properties?.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(vars.USERS_TABLE).toEqual({ Ref: tableId });
  });

  it("5 つの経路が仲介の関数へつながり、認可が付かない", () => {
    const routes = githubRoutes(b);
    expect(routes.map(([, r]) => r.Properties?.RouteKey).sort()).toEqual([...GITHUB_ROUTES].sort());
    const [fnId] = idpFunction(b);
    for (const [, route] of routes) {
      expect(route.Properties?.AuthorizationType).toBe("NONE");
      expect(route.Properties?.AuthorizerId).toBeUndefined();
      const integrationId = json(route.Properties?.Target).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      expect(json(b.resources[integrationId]?.Properties?.IntegrationUri)).toContain(fnId);
    }
    // 経路ごとに API Gateway が仲介の関数を呼べる
    const permissions = ofType(b, "AWS::Lambda::Permission").filter(([, r]) => json(r.Properties?.FunctionName).includes(fnId));
    expect(permissions).toHaveLength(GITHUB_ROUTES.length);
  });

  it("5 つの経路のそれぞれに毎秒 5・バースト 10 のスロットルが付き、ステージは経路の後に更新する", () => {
    // HTTP API のステージ。WebSocket API のステージ（手元のマシン）は別にある
    const [, stage] = one(b, "AWS::ApiGatewayV2::Stage", (p) => p.StageName === "$default");
    expect(stage.Properties?.RouteSettings).toEqual(
      Object.fromEntries(["GET /version", ...GITHUB_ROUTES].map((key) => [key, { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 }])),
    );
    expect(stage.DependsOn).toEqual(expect.arrayContaining(githubRoutes(b).map(([id]) => id)));
  });

  it("利用者プールの OIDC の IdP github は、4 つの URL と秘密の入れ物への動的な参照を持つ", () => {
    const [, idp] = githubIdp(b);
    const [secretId] = githubSecret(b);
    const issuer = (path: string) => ({ "Fn::Join": ["", [{ "Fn::GetAtt": ["ApiF70053CD", "ApiEndpoint"] }, `/idp/github${path}`]] });
    expect(idp.Properties).toEqual({
      AttributeMapping: { email: "email", email_verified: "email_verified" },
      ProviderDetails: {
        client_id: GITHUB_CLIENT_ID,
        client_secret: { "Fn::Join": ["", ["{{resolve:secretsmanager:", { Ref: secretId }, ":SecretString:::}}"]] },
        authorize_scopes: "openid",
        attributes_request_method: "GET",
        oidc_issuer: issuer(""),
        authorize_url: issuer("/authorize"),
        token_url: issuer("/token"),
        attributes_url: issuer("/userinfo"),
        jwks_uri: issuer("/jwks"),
      },
      ProviderName: "github",
      ProviderType: "OIDC",
      UserPoolId: { Ref: "UserPool6BA7E5F2" },
    });
  });

  it("IdP は仲介の関数と 5 つの経路の後に、アプリのクライアントは IdP の後に作る", () => {
    const [idpId, idp] = githubIdp(b);
    expect(idp.DependsOn).toEqual(expect.arrayContaining([idpFunction(b)[0], ...githubRoutes(b).map(([id]) => id)]));
    const [, client] = webClient(b);
    expect(client.Properties?.SupportedIdentityProviders).toEqual(["Google", "github"]);
    expect(client.DependsOn).toEqual(expect.arrayContaining(["GoogleIdp206FECA7", idpId]));
  });

  it("Google の IdP の設定は仲介の URL を持たず、client_id だけの設定と同じ", () => {
    expect(b.resources.GoogleIdp206FECA7).toEqual(build(withClientId(BASE_SETTINGS)).resources.GoogleIdp206FECA7);
  });

  it("client secret の値と秘密鍵は合成の出力に無い（受け入れ条件 17）", () => {
    const [, secret] = githubSecret(b);
    expect(secret.Properties?.SecretString).toBeUndefined();
    expect(secret.Properties?.GenerateSecretString).toEqual({ ExcludePunctuation: true, PasswordLength: 32 });
    expect(json(b.resources)).not.toContain('"SecretString"');
    expect(json(b.resources)).not.toContain("PRIVATE KEY");
  });

  it("名前・タグ・費用・スタックの決まりを守る", () => {
    expect(nameViolations(b.template, BASE_SETTINGS)).toEqual([]);
    expect(untaggedResources(b.stack, BASE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(b.template)).toEqual([]);
    expect(stackRuleViolations(b.template)).toEqual([]);
  });
});

describe("AppStack の GitHub の署名の鍵が 2 つの枠", () => {
  let b: Built;
  beforeAll(() => {
    b = build(withGithub(BASE_SETTINGS, TWO_SLOTS));
  });

  it("鍵は枠ごとに 1 本で、kms:Sign は active の枠だけ、kms:GetPublicKey はすべての枠に付く", () => {
    expect(signingKeys(b)).toHaveLength(2);
    const [a] = signingKey(b, "a");
    const [bb] = signingKey(b, "b");
    expect(resourcesOfAction(b, "kms:Sign")).toContain(bb);
    expect(resourcesOfAction(b, "kms:Sign")).not.toContain(a);
    expect(resourcesOfAction(b, "kms:GetPublicKey")).toContain(a);
    expect(resourcesOfAction(b, "kms:GetPublicKey")).toContain(bb);
  });

  it("同じ名前の枠は、枠の数と active が変わっても同じ鍵（論理 ID）", () => {
    expect(signingKey(build(withGithub(BASE_SETTINGS, ONE_SLOT)), "a")[0]).toBe(signingKey(b, "a")[0]);
  });

  it("Google の client_id が無ければ、アプリのクライアントが許すのは github だけで、フロントはログインの準備ができている", () => {
    expect(webClient(b)[1].Properties?.SupportedIdentityProviders).toEqual(["github"]);
    expect(b.stack.webConfig.login_ready).toBe(true);
  });
});

describe("AppStack の login.github があり client_id が無い設定", () => {
  let b: Built;
  beforeAll(() => {
    b = build(withGithub(BASE_SETTINGS, { signing_keys: ["a"], active_signing_key: "a" }));
  });

  it("秘密の値の入れ物だけを作り、鍵・仲介の関数・経路・IdP を作らない", () => {
    githubSecret(b);
    expect(signingKeys(b)).toEqual([]);
    expect(ofType(b, "AWS::Lambda::Function").map(([, r]) => r.Properties?.FunctionName)).not.toContain("acme-test-github-idp");
    expect(githubRoutes(b)).toEqual([]);
    expect(ofType(b, "AWS::Cognito::UserPoolIdentityProvider")).toEqual([]);
    expect(webClient(b)[1].Properties?.SupportedIdentityProviders).toEqual(["COGNITO"]);
    expect(b.stack.webConfig.login_ready).toBe(false);
  });

  it("client ID の無い設置では、フロントの設定の idps と api-fn の ENABLED_IDPS に github を含めない（#4 の受け入れ条件 2）", () => {
    expect(b.stack.webConfig.idps).toEqual(["google"]);
    expect(apiFunctionVars(b).ENABLED_IDPS).toBe("google");
  });
});

// セッションの取り消しの行を残す長さは寿命の定数から作る（#108）。実際の寿命が計算より長くならないよう、
// クライアントを名前で選ばずにすべてを照らし、後から足すクライアントの指定の漏れも落とす
const UNIT_MS: Record<string, number> = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

describe.each([
  ["client_id なし", BASE_SETTINGS],
  ["Google の client_id あり", withClientId(BASE_SETTINGS)],
  ["GitHub の client_id あり", withGithub(withClientId(BASE_SETTINGS), ONE_SLOT)],
])("AppStack のアプリのクライアントの token の寿命（%s）", (_, s) => {
  it("すべてのアプリのクライアントの access token と refresh token の寿命が、単位で換算して定数と同じ", () => {
    const clients = ofType(build(s), "AWS::Cognito::UserPoolClient");
    expect(clients.length).toBeGreaterThan(0);
    for (const [id, r] of clients) {
      const p = (r.Properties ?? {}) as { AccessTokenValidity?: number; RefreshTokenValidity?: number; TokenValidityUnits?: { AccessToken?: string; RefreshToken?: string } };
      const ms = (value: number | undefined, unit: string | undefined) => (value ?? NaN) * (UNIT_MS[unit ?? ""] ?? NaN);
      expect(ms(p.AccessTokenValidity, p.TokenValidityUnits?.AccessToken), `${id} の access token`).toBe(ACCESS_TOKEN_LIFETIME_MS);
      expect(ms(p.RefreshTokenValidity, p.TokenValidityUnits?.RefreshToken), `${id} の refresh token`).toBe(REFRESH_TOKEN_LIFETIME_MS);
    }
  });
});
