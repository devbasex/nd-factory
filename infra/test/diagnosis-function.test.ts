import type { Settings } from "@nd-factory/contracts/settings";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { appExecutionPolicy, appLocalExecutionPolicy, appPermissionsBoundary } from "../lib/app-bootstrap-template.ts";
import { WEB_BUCKET_ID } from "../lib/diagnosis-function.ts";
import { DIAGNOSIS_CONFIG_ENV, type DiagnosisConfig } from "../lib/diagnosis/config.ts";
import { appFunctionNames, pipelineResourceNames } from "../lib/naming.ts";
import { PipelineStack } from "../lib/pipeline-stack.ts";
import { build as buildApp } from "./app-stack/support.ts";
import { BASE_SETTINGS, PIPELINE_SETTINGS, TEST_ENV, logRetentionViolations, matches, newApp, resources, untaggedResources, withClientId } from "./support.ts";

// 診断の関数の資源と権限（docs/nd-factory/server-diagnosis.md の「守り」）

const UUID = "01890000-0000-7000-8000-000000000001";
const NAME = "acme_test_check-read";
const CHECKED: Settings = {
  ...PIPELINE_SETTINGS,
  pipeline: { ...PIPELINE_SETTINGS.pipeline!, check_role: { issuer_url: "https://api.example.com/oidc/cloud", subject: `team_${UUID}:prj_${UUID}` } },
};
const DEVELOPMENT: Settings = { ...CHECKED, environment_kind: "development" };

function build(settings: Settings) {
  const stack = new PipelineStack(newApp(), "acme-test-pipeline", { env: TEST_ENV, settings, appStackName: "acme-test-app" });
  return { stack, all: resources(Template.fromStack(stack)), template: Template.fromStack(stack) };
}

type Statement = { Action: string | string[]; Effect: string; Resource: unknown; Condition?: unknown };

function statementsOf(all: ReturnType<typeof resources>, roleId: string): Statement[] {
  return Object.values(all)
    .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${roleId}"`))
    .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: Statement[] }).Statement);
}

const checkRoleId = (all: ReturnType<typeof resources>) => Object.entries(all).find(([, r]) => r.Type === "AWS::IAM::Role" && r.Properties?.RoleName === "acme-test-check")![0];

describe("診断の関数", () => {
  const { stack, all, template } = build(DEVELOPMENT);
  const [functionId, fn] = Object.entries(all).find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === NAME)!;
  const [tableId] = Object.entries(all).find(([, r]) => r.Type === "AWS::DynamoDB::GlobalTable")!;
  const [logGroupId] = Object.entries(all).find(([, r]) => r.Type === "AWS::Logs::LogGroup" && r.Properties?.LogGroupName === NAME)!;
  const roleId = (fn.Properties?.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  const config = JSON.parse((fn.Properties?.Environment as { Variables: Record<string, string> }).Variables[DIAGNOSIS_CONFIG_ENV]!) as DiagnosisConfig;
  const arn = (rest: string) => ({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, `:${rest}`]] });

  it("関数の権限は決めた読み取りと、回数の表の更新と、自分のログへの書き込みだけ", () => {
    const role = all[roleId]!;
    expect(role.Properties).not.toHaveProperty("ManagedPolicyArns");
    expect(role.Properties).not.toHaveProperty("Policies");
    expect(statementsOf(all, roleId)).toEqual([
      { Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Effect: "Allow", Resource: { "Fn::GetAtt": [logGroupId, "Arn"] } },
      { Action: "dynamodb:UpdateItem", Effect: "Allow", Resource: { "Fn::GetAtt": [tableId, "Arn"] } },
      { Action: "logs:StartQuery", Effect: "Allow", Resource: appFunctionNames(DEVELOPMENT).map((name) => arn(`logs:us-west-2:123456789012:log-group:${name}:*`)) },
      { Action: "logs:DescribeLogGroups", Effect: "Allow", Resource: arn("logs:us-west-2:123456789012:log-group:*") },
      { Action: "cloudformation:ListStackResources", Effect: "Allow", Resource: arn("cloudformation:us-west-2:123456789012:stack/acme-test-app/*") },
      { Action: "logs:GetQueryResults", Effect: "Allow", Resource: "*" },
      { Action: "cloudwatch:GetMetricData", Effect: "Allow", Resource: "*" },
    ]);
  });

  it("確認のロールに増えるのは、診断の関数とまとめの関数（急ぎの反映）を呼ぶ権限だけ", () => {
    const before = build(CHECKED).all;
    const known = statementsOf(before, checkRoleId(before)).map((s) => JSON.stringify(s));
    const added = statementsOf(all, checkRoleId(all)).filter((s) => !known.includes(JSON.stringify(s)));
    expect(added).toEqual([
      { Action: "lambda:InvokeFunction", Effect: "Allow", Resource: { "Fn::GetAtt": [functionId, "Arn"] } },
      { Action: "lambda:InvokeFunction", Effect: "Allow", Resource: arn("lambda:us-west-2:123456789012:function:acme-test-pipeline-gate") },
    ]);
  });

  it.each([
    ["production", { ...CHECKED, environment_kind: "production" }],
    ["環境の種類が無い", CHECKED],
    ["確認のロールが無い", { ...PIPELINE_SETTINGS, environment_kind: "development" }],
  ] satisfies [string, Settings][])("関数・表・権限のどれも作らない（%s）", (_, settings) => {
    const other = build(settings).all;
    expect(JSON.stringify(other)).not.toContain("check-read");
    expect(Object.keys(other).filter((id) => id.startsWith("Diagnosis"))).toEqual([]);
    expect(Object.values(other).filter((r) => r.Type === "AWS::DynamoDB::GlobalTable")).toEqual([]);
    expect(JSON.stringify(other)).not.toMatch(/lambda:InvokeFunction".{0,40}Diagnosis/);
  });

  it("タグが付き、ログに保持の期限がある", () => {
    expect(untaggedResources(stack, DEVELOPMENT)).toEqual([]);
    expect(logRetentionViolations(template)).toEqual([]);
  });

  it("アプリの反映のロールとアプリの関数は、診断の関数・ログ・表に触れられない", () => {
    const input = { partition: "aws", ...TEST_ENV, settings: DEVELOPMENT, directRoleArns: [] };
    const own = [`lambda:us-west-2:123456789012:function:${NAME}`, `logs:us-west-2:123456789012:log-group:${NAME}:*`, `dynamodb:us-west-2:123456789012:table/${NAME}`].map((rest) => `arn:aws:${rest}`);
    const allowed = [appExecutionPolicy(input), appLocalExecutionPolicy(input), appPermissionsBoundary(input)]
      .flatMap((policy) => (policy as { Statement: Statement[] }).Statement)
      .filter((s) => s.Effect === "Allow" && [s.Resource].flat().some((pattern) => pattern !== "*" && own.some((name) => matches(String(pattern), name))));
    expect(allowed).toEqual([]);
    // 反映のロールが作り直せるロールの名前でもない（名前はスタックの名前で始まる）
    expect(all[roleId]!.Properties).not.toHaveProperty("RoleName");
    expect(pipelineResourceNames(DEVELOPMENT).diagnosis).toBe(NAME);
  });

  it("読むロググループと置き場は、アプリのスタックが作るものと合う", () => {
    const settings: Settings = {
      ...DEVELOPMENT,
      login: { ...withClientId(BASE_SETTINGS).login, github: { client_id: "acme-github-client", signing_keys: ["a"], active_signing_key: "a" } },
      cloud_federation: { signing_keys: ["k1"], active_signing_key: "k1" },
    };
    const app = Object.entries(resources(buildApp(settings).template));
    const named = app.flatMap(([, r]) => (r.Type === "AWS::Lambda::Function" && typeof r.Properties?.FunctionName === "string" ? [r.Properties.FunctionName] : []));
    expect([...config.functionGroups].sort()).toEqual(named.sort());
    expect(app.filter(([id, r]) => r.Type === "AWS::S3::Bucket" && id.startsWith(WEB_BUCKET_ID))).toHaveLength(1);
    expect(config.functionGroups).toEqual(expect.arrayContaining([...config.requestGroups]));
  });
});
