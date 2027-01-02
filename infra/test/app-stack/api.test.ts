import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import type { Settings } from "@nd-factory/contracts/settings";
import routesData from "@nd-factory/contracts/generated/routes.json" with { type: "json" };
import type { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { checkTemplateStage } from "../../lib/assembly-check.ts";
import { confirmationStage } from "../../lib/confirmation-stage.ts";
import { BASE_SETTINGS, resources } from "../support.ts";
import { type Built, EXPECTED_TABLES, LOGIN_DOMAIN, apiFunction, apiStatements, build, expectedFiles, functionNamed, onlyResource, secretNamed, secretReads, soleResource, tableNamed, webDistribution } from "./support.ts";

// API の関数（api-fn）と、人が呼ぶ経路

let built: Built;
beforeAll(() => {
  built = build(BASE_SETTINGS);
});

// 表の名前のほかに api-fn が受ける環境変数。領域ごとのファイルを集める
const API_FN_ENV = expectedFiles<string[]>("api-fn-env").flat();

describe("AppStack の API の関数", () => {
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
    expect(Object.keys(vars).sort()).toEqual([...API_FN_ENV, ...EXPECTED_TABLES.flatMap((t) => t.apiFnEnv ?? [])].sort());
    for (const { table, apiFnEnv } of EXPECTED_TABLES) if (apiFnEnv !== undefined) expect(vars[apiFnEnv], apiFnEnv).toEqual({ Ref: tableNamed(built.template, table).id });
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

  it("api-fn の権限は 7 つの表の読み書きと、利用者プールの 3 つの管理の操作で、古い表に権限を持たない", () => {
    const statements = apiStatements(built.template);
    const tableIds = ["acme-test-db-users", "acme-test-db-teams", "acme-test-db-projects", "acme-test-db-decisions", "acme-test-db-notices", "acme-test-db-audit", "acme-test-db-idempotency"].map(
      (name) => tableNamed(built.template, name).id,
    );
    const dynamo = JSON.stringify(statements.filter((s) => [s.Action].flat().some((a) => String(a).startsWith("dynamodb:"))));
    for (const id of tableIds) expect(dynamo, id).toContain(`"${id}"`);
    const cognito = statements.filter((s) => [s.Action].flat().some((a) => String(a).startsWith("cognito-idp:")));
    expect(cognito).toHaveLength(1);
    expect([cognito[0]!.Action].flat().sort()).toEqual(["cognito-idp:AdminDeleteUser", "cognito-idp:AdminGetUser", "cognito-idp:AdminUserGlobalSignOut"]);
    expect(cognito[0]!.Resource).toEqual({ "Fn::GetAtt": [onlyResource(built.template, "AWS::Cognito::UserPool").id, "Arn"] });
  });
});

const PROXY_ROUTE = "POST /v1/{proxy+}";
// 登録済みのシークレットの値を返す操作。人の操作のうち、これだけを値の表示の関数へつなぐ（#4175）
const VIEW_OPERATION = "secret_values.get";
const VIEW_ROUTE = "POST /v1/secret_values/get";

// GitHub のサインインとクラウドの連携も使う、経路がいちばん多い設置
const FULL_SETTINGS: Settings = {
  ...BASE_SETTINGS,
  login: { ...BASE_SETTINGS.login, github: { client_id: "example-github-client", signing_keys: ["a"], active_signing_key: "a" } },
  cloud_federation: { signing_keys: ["k1"], active_signing_key: "k1" },
};

// HTTP API の経路の鍵と、つなぐ関数の論理 ID。WebSocket の経路（$connect など）は別の API なので除く
function httpRoutes(template: Template): Map<string, string> {
  const all = resources(template);
  return new Map(
    Object.values(all)
      .filter((r) => r.Type === "AWS::ApiGatewayV2::Route" && !String(r.Properties?.RouteKey).startsWith("$"))
      .map((r) => {
        const integrationId = JSON.stringify(r.Properties?.Target).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
        const uri = JSON.stringify(all[integrationId]?.Properties?.IntegrationUri);
        return [String(r.Properties?.RouteKey), uri.match(/"Fn::GetAtt":\["([^"]+)","Arn"\]/)?.[1] ?? ""];
      }),
  );
}

// AWS が 1 つの HTTP API に置ける経路の数の既定の上限と、CI で落とす数。切り替えでは新しい経路を作ってから古い経路を消すので、上限の手前で止める
const ROUTE_LIMIT = 300;
const ROUTE_ALARM = 240;
const routeCountIssue = (count: number): string | null =>
  count < ROUTE_ALARM ? null : `HTTP API の経路が ${count} 件で、AWS の上限 ${ROUTE_LIMIT} 件に近い（${ROUTE_ALARM} 件で落とす）。関数ごとに 1 件の経路へまとめる`;

describe("AppStack の人が呼ぶ経路", () => {
  it("routes.json のどの操作も、API Gateway が選ぶ経路で受け持つ関数へ届く。人の操作は、シークレットの値を返す 1 つだけが値の表示の関数で、ほかは api-fn。手元のマシンの操作は api-fn でない関数", () => {
    const routes = httpRoutes(built.template);
    const fnId = apiFunction(built.template).id;
    const viewId = functionNamed(built.template, "acme-test-secret-view").id;
    // 完全に同じ経路を先に選び、無ければ {proxy+} の経路を選ぶ
    const reached = (path: string) => routes.get(`POST ${path}`) ?? routes.get(PROXY_ROUTE);
    expect(routesData.filter((r) => r.endpoint === "user" && reached(r.path) !== (r.operation === VIEW_OPERATION ? viewId : fnId))).toEqual([]);
    expect(routesData.filter((r) => r.endpoint === "machine" && (!routes.has(`POST ${r.path}`) || reached(r.path) === fnId))).toEqual([]);
  });

  it("経路の数が上限に近づいていない。いちばん多い設置で数える", () => {
    expect(routeCountIssue(httpRoutes(build(FULL_SETTINGS).template).size)).toBeNull();
  });

  it("経路の数の検査は、240 件から落とし、数と上限を出す", () => {
    expect(routeCountIssue(239)).toBeNull();
    expect(routeCountIssue(240)).toMatch(/240 件.*300 件/);
  });

  it("人が呼ぶ経路は、操作の数によらず api-fn への POST の 1 件と、バージョンを読む GET と、値の表示の関数への POST の 1 件だけで、JWT の認可も骨組みの PUT の経路も無い", () => {
    const routes = Object.values(resources(built.template)).filter(
      // エンドポイント machine の経路と WebSocket の経路は machines.test.ts が照らす
      (r) => r.Type === "AWS::ApiGatewayV2::Route" && !/^(\$|POST \/v1\/machine\/)/.test(String(r.Properties?.RouteKey)),
    );
    expect(routes.map((r) => r.Properties?.RouteKey).sort()).toEqual(["GET /version", VIEW_ROUTE, PROXY_ROUTE].sort());
    const fnId = apiFunction(built.template).id;
    const viewId = functionNamed(built.template, "acme-test-secret-view").id;
    for (const route of routes) {
      expect(route.Properties?.AuthorizationType).toBe("NONE");
      expect(route.Properties?.AuthorizerId).toBeUndefined();
      const integrationId = JSON.stringify(route.Properties?.Target).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      expect(JSON.stringify(resources(built.template)[integrationId]?.Properties?.IntegrationUri)).toContain(route.Properties?.RouteKey === VIEW_ROUTE ? viewId : fnId);
    }
    built.template.resourceCountIs("AWS::ApiGatewayV2::Authorizer", 0);
    // 呼び出しの許可は経路ごとに作らず、この API からの 1 件を共有する（関数のリソースベースポリシーの上限）
    const permissions = Object.values(resources(built.template)).filter(
      (r) => r.Type === "AWS::Lambda::Permission" && JSON.stringify(r.Properties?.FunctionName).includes(fnId),
    );
    expect(permissions).toHaveLength(1);
  });

  it("認証の無いバージョンの経路は、毎秒 5・バースト 10 で絞り、ステージは経路の後に更新する", () => {
    const [routeId] = Object.entries(resources(built.template)).find(([, r]) => r.Properties?.RouteKey === "GET /version")!;
    const stage = Object.values(resources(built.template)).find((r) => r.Type === "AWS::ApiGatewayV2::Stage" && r.Properties?.StageName === "$default")!;
    expect(stage.Properties?.RouteSettings).toEqual({ "GET /version": { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 } });
    expect(stage.DependsOn).toContain(routeId);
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
});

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
    // SaaS 管理ページに出す環境の種類は、設定に書いた設置だけが持つ（#1752）
    expect((api?.Properties["Environment"] as { Variables: Record<string, unknown> }).Variables["ND_ENVIRONMENT_KIND"]).toBe(settings.environment_kind);
    expect(checkTemplateStage(template, confirmationStage(settings))).toEqual([]);
    // 違う段階を期待すると止まる
    expect(checkTemplateStage(template, stage === "ai" ? "human" : "ai")).not.toEqual([]);
  });
});
