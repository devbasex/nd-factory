import type { Settings } from "@nd-factory/contracts/settings";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { BASE_SETTINGS, TEST_ENV, hourlyCostResources, nameViolations, newApp, stackRuleViolations, tempNdRuntimeBundle, tempWebDist, untaggedResources } from "./support.ts";

// 設定のファイルの cloud_federation と、クラウドの 1 時間の証明の発行者の資源（#1018。docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）

type CfnResource = { Type: string; Properties?: Record<string, unknown>; DependsOn?: string[]; DeletionPolicy?: string };
type Statement = { Action: string | string[]; Resource: unknown };
type Built = { stack: AppStack; template: Template; resources: Record<string, CfnResource> };

const CLOUD_ROUTES = ["GET /oidc/cloud/.well-known/openid-configuration", "GET /oidc/cloud/jwks"];
const GITHUB_ROUTES = [
  "GET /idp/github/.well-known/openid-configuration",
  "GET /idp/github/authorize",
  "POST /idp/github/token",
  "GET /idp/github/userinfo",
  "GET /idp/github/jwks",
];
const THROTTLE = { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 };

const json = (value: unknown): string => JSON.stringify(value);

function build(s: Settings): Built {
  const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
  const template = Template.fromStack(stack);
  return { stack, template, resources: template.toJSON().Resources as Record<string, CfnResource> };
}

const withCloud = (s: Settings, cloud_federation: NonNullable<Settings["cloud_federation"]>): Settings => ({ ...s, cloud_federation });
const withGithub = (s: Settings): Settings => ({
  ...s,
  login: { ...s.login, github: { client_id: "acme-github-client", signing_keys: ["a"], active_signing_key: "a" } },
});

function ofType(b: Built, type: string): [string, CfnResource][] {
  return Object.entries(b.resources).filter(([, r]) => r.Type === type);
}

function cloudKeys(b: Built): [string, CfnResource][] {
  return ofType(b, "AWS::KMS::Key").filter(([id]) => id.startsWith("CloudSigningKey"));
}

const cloudKey = (b: Built, slot: string): string => {
  const found = cloudKeys(b).filter(([id]) => id.startsWith(`CloudSigningKey${slot}`));
  expect(found, slot).toHaveLength(1);
  return found[0]![0];
};

function cloudFunction(b: Built): [string, CfnResource] {
  const found = ofType(b, "AWS::Lambda::Function").filter(([, r]) => r.Properties?.FunctionName === "acme-test-cloud-oidc");
  expect(found).toHaveLength(1);
  return found[0]!;
}

const cloudRoutes = (b: Built) => ofType(b, "AWS::ApiGatewayV2::Route").filter(([, r]) => String(r.Properties?.RouteKey).includes("/oidc/cloud/"));

const httpStage = (b: Built): CfnResource => {
  const found = ofType(b, "AWS::ApiGatewayV2::Stage").filter(([, r]) => r.Properties?.StageName === "$default");
  expect(found).toHaveLength(1);
  return found[0]![1];
};

function functionNamed(b: Built, name: string): CfnResource {
  const found = ofType(b, "AWS::Lambda::Function").filter(([, r]) => r.Properties?.FunctionName === name);
  expect(found, name).toHaveLength(1);
  return found[0]![1];
}
const variablesOf = (fn: CfnResource) => (fn.Properties?.Environment as { Variables: Record<string, unknown> }).Variables;

// 関数の役割のインラインの方針の文。既定は公開の端点の関数
function cloudStatements(b: Built, fn: CfnResource = cloudFunction(b)[1]): Statement[] {
  const role = (fn.Properties?.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  return ofType(b, "AWS::IAM::Policy")
    .filter(([, r]) => json(r.Properties?.Roles).includes(`"${role}"`))
    .flatMap(([, r]) => (r.Properties?.PolicyDocument as { Statement: Statement[] }).Statement);
}

describe("AppStack の cloud_federation の無い設置（#1018 の受け入れ条件 2）", () => {
  it.each([
    ["GitHub なし", BASE_SETTINGS],
    ["GitHub あり", withGithub(BASE_SETTINGS)],
  ])("%s: 発行者の鍵・関数・経路を作らず、ステージの経路の設定はバージョンと GitHub の分だけ", (_name, settings) => {
    const b = build(settings);
    expect(cloudKeys(b)).toEqual([]);
    expect(ofType(b, "AWS::Lambda::Function").map(([, r]) => r.Properties?.FunctionName)).not.toContain("acme-test-cloud-oidc");
    expect(cloudRoutes(b)).toEqual([]);
    // どの関数にも、発行者と署名の環境変数を渡さない
    expect(json(b.resources)).not.toContain("CLOUD_OIDC_ISSUER");
    const github = settings.login.github ? GITHUB_ROUTES : [];
    expect(httpStage(b).Properties?.RouteSettings).toEqual(Object.fromEntries(["GET /version", ...github].map((key) => [key, THROTTLE])));
  });

  it("cloud_federation を足すと、資源は鍵・関数・経路の分だけ増え、それまでの資源の論理 ID と中身は変わらない", () => {
    const before = build(withGithub(BASE_SETTINGS)).resources;
    const after = build(withCloud(withGithub(BASE_SETTINGS), { signing_keys: ["k1"], active_signing_key: "k1" })).resources;
    expect(Object.keys(before).filter((id) => !(id in after))).toEqual([]);
    // 中身が変わるのは、経路の設定を足す API のステージと、環境変数か権限を足す 2 つの API の関数だけ
    const changed = Object.keys(before).filter((id) => json(before[id]) !== json(after[id]));
    expect(changed.map((id) => before[id]!.Type).sort()).toEqual(["AWS::ApiGatewayV2::Stage", "AWS::IAM::Policy", "AWS::Lambda::Function", "AWS::Lambda::Function"]);
  });
});

describe("AppStack の cloud_federation のある設置", () => {
  let b: Built;
  beforeAll(() => {
    b = build(withCloud(withGithub(BASE_SETTINGS), { signing_keys: ["k1"], active_signing_key: "k1" }));
  });

  it("枠の数だけ RSA 2048 の署名の KMS の鍵があり、GitHub の仲介の鍵と別", () => {
    expect(cloudKeys(b)).toHaveLength(1);
    const key = b.resources[cloudKey(b, "k1")]!;
    expect(key.Properties).toMatchObject({ KeySpec: "RSA_2048", KeyUsage: "SIGN_VERIFY" });
    expect(key.DeletionPolicy).toBe("Delete");
    expect(ofType(b, "AWS::KMS::Key").filter(([, r]) => r.Properties?.KeyUsage === "SIGN_VERIFY")).toHaveLength(2);
  });

  it("公開の端点の関数は発行者の URL と枠の鍵の ARN を持ち、権限は全部の枠の kms:GetPublicKey だけ", () => {
    const [, fn] = cloudFunction(b);
    const vars = (fn.Properties?.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(Object.keys(vars).sort()).toEqual(["CLOUD_OIDC_ISSUER", "CLOUD_SIGNING_KEYS", "ND_CONFIRMATION_STAGE"]);
    expect(vars.CLOUD_OIDC_ISSUER).toEqual({ "Fn::Join": ["", [{ "Fn::GetAtt": ["ApiF70053CD", "ApiEndpoint"] }, "/oidc/cloud"]] });
    expect(json(vars.CLOUD_SIGNING_KEYS)).toContain(json({ "Fn::GetAtt": [cloudKey(b, "k1"), "Arn"] }));
    const statements = cloudStatements(b);
    expect(statements.flatMap((s) => [s.Action].flat())).toEqual(["kms:GetPublicKey"]);
    expect(json(statements[0]?.Resource)).toContain(cloudKey(b, "k1"));
  });

  it("証明に署名するのはマシンの API の関数だけで、api-fn には発行者の URL だけを渡す", () => {
    const machine = functionNamed(b, "acme-test-machine-api");
    expect(variablesOf(machine)).toMatchObject({ CLOUD_OIDC_ISSUER: variablesOf(cloudFunction(b)[1]).CLOUD_OIDC_ISSUER, CLOUD_ACTIVE_SIGNING_KEY: "k1" });
    const keyId = cloudKey(b, "k1");
    const onKey = (fn: CfnResource) => cloudStatements(b, fn).filter((s) => json(s.Resource).includes(keyId));
    expect(onKey(machine).flatMap((s) => s.Action)).toEqual(["kms:Sign", "kms:GetPublicKey"]);
    const user = functionNamed(b, "acme-test-api-fn");
    expect(Object.keys(variablesOf(user)).filter((name) => name.startsWith("CLOUD_"))).toEqual(["CLOUD_OIDC_ISSUER"]);
    expect(onKey(user)).toEqual([]);
  });

  it("2 つの経路が公開の端点の関数へつながり、認可が付かない", () => {
    const routes = cloudRoutes(b);
    expect(routes.map(([, r]) => r.Properties?.RouteKey).sort()).toEqual([...CLOUD_ROUTES].sort());
    const [fnId] = cloudFunction(b);
    for (const [, route] of routes) {
      expect(route.Properties?.AuthorizationType).toBe("NONE");
      const integrationId = json(route.Properties?.Target).match(/"Ref":"([^"]+)"/)?.[1] ?? "";
      expect(json(b.resources[integrationId]?.Properties?.IntegrationUri)).toContain(fnId);
    }
  });

  it("経路ごとに毎秒 5・バースト 10 で絞り、GitHub の仲介の経路の設定も残す", () => {
    const stage = httpStage(b);
    expect(stage.Properties?.RouteSettings).toEqual(Object.fromEntries(["GET /version", ...GITHUB_ROUTES, ...CLOUD_ROUTES].map((key) => [key, THROTTLE])));
    expect(stage.DependsOn).toEqual(expect.arrayContaining(cloudRoutes(b).map(([id]) => id)));
  });

  it("名前・タグ・費用・スタックの決まりを守る", () => {
    expect(nameViolations(b.template, BASE_SETTINGS)).toEqual([]);
    expect(untaggedResources(b.stack, BASE_SETTINGS)).toEqual([]);
    expect(hourlyCostResources(b.template)).toEqual([]);
    expect(stackRuleViolations(b.template)).toEqual([]);
  });
});

describe("AppStack の cloud_federation の枠が 2 つ", () => {
  it("鍵は枠ごとに 1 本で、どちらも公開鍵を読め、同じ名前の枠は同じ鍵（論理 ID）", () => {
    const two = build(withCloud(BASE_SETTINGS, { signing_keys: ["k1", "k2"], active_signing_key: "k2" }));
    expect(cloudKeys(two)).toHaveLength(2);
    const resources = json(cloudStatements(two).map((s) => s.Resource));
    expect(resources).toContain(cloudKey(two, "k1"));
    expect(resources).toContain(cloudKey(two, "k2"));
    // マシンの API の関数が署名できるのは、今の枠のキーだけ
    const machine = json(cloudStatements(two, functionNamed(two, "acme-test-machine-api")).map((s) => s.Resource));
    expect(machine).toContain(cloudKey(two, "k2"));
    expect(machine).not.toContain(cloudKey(two, "k1"));
    const one = build(withCloud(BASE_SETTINGS, { signing_keys: ["k1"], active_signing_key: "k1" }));
    expect(cloudKey(one, "k1")).toBe(cloudKey(two, "k1"));
  });
});
