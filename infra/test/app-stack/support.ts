import { readdirSync, readFileSync } from "node:fs";
import type { Settings } from "@nd-factory/contracts/settings";
import { Template } from "aws-cdk-lib/assertions";
import { expect } from "vitest";
import { AppStack } from "../../lib/app-stack.ts";
import { BASE_SETTINGS, TEST_ENV, resources, newApp, tempNdRuntimeBundle, tempWebDist } from "../support.ts";

// アプリのスタックのテスト（infra/test/app-stack/ の領域ごとのファイル）が共有する、合成とテンプレートを読む道具

// 期待の一覧。fixtures/app-stack/<種類>/ に置いたファイルをすべて集める。表・環境変数を足すときはファイルを置くか領域のファイルを変え、テストを変えない（#1915）
export function expectedFiles<T>(kind: string): T[] {
  const dir = new URL(`../fixtures/app-stack/${kind}/`, import.meta.url);
  return readdirSync(dir).map((file) => JSON.parse(readFileSync(new URL(file, dir), "utf8")) as T);
}

// スタックが持つ表。logicalId は論理 ID の頭、apiFnEnv は api-fn が表の名前を受ける環境変数
export const EXPECTED_TABLES = expectedFiles<{ table: string; logicalId: string; apiFnEnv: string }>("tables");

// 利用者プールのドメインの名前。端点の URL はこの名前から組み立てる（ソースに端点の文字列を書くと漏れの検査に当たる。#98）
export const LOGIN_DOMAIN = "acme-test-login";

export type Built = { stack: AppStack; template: Template; missing: unknown[] };

export function build(s: Settings): Built {
  const app = newApp();
  const stack = new AppStack(app, "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
  const template = Template.fromStack(stack);
  // 合成が求めた context の値（lookup）。1 つでもあれば CLI が cdk.context.json を作る
  const missing = app.synth().manifest.missing ?? [];
  return { stack, template, missing };
}

export function buildLocal(s: Settings = BASE_SETTINGS, bundle: string = tempNdRuntimeBundle()): Built {
  const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: s, webDistPath: tempWebDist(), ndRuntimeBundlePath: bundle });
  return { stack, template: Template.fromStack(stack), missing: [] };
}

export type FoundResource = { id: string; props: Record<string, unknown> };
export type TemplateResource = ReturnType<typeof resources>[string];

// 条件に合う資源がちょうど 1 つあることを確かめ、その論理 ID と Properties を返す
export function soleResource(template: Template, label: string, matches: (r: TemplateResource) => boolean): FoundResource {
  const found = Object.entries(resources(template)).filter(([, r]) => matches(r));
  expect(found, label).toHaveLength(1);
  const [id, r] = found[0]!;
  return { id, props: r.Properties ?? {} };
}

export function secretNamed(template: Template, name: string): FoundResource {
  return soleResource(template, name, (r) => r.Type === "AWS::SecretsManager::Secret" && r.Properties?.Name === name);
}

export function onlyResource(template: Template, type: string): FoundResource {
  return soleResource(template, type, (r) => r.Type === type);
}

// フロントの配信（説明が <prefix>-<environment>-web）。エディターのオリジンの配信（#681）と分ける
export function webDistribution(template: Template): FoundResource {
  return soleResource(template, "フロントの配信", (r) => r.Type === "AWS::CloudFront::Distribution" && (r.Properties?.["DistributionConfig"] as { Comment?: unknown } | undefined)?.Comment === "acme-test-web");
}

export function tableNamed(template: Template, name: string) {
  const found = Object.entries(resources(template)).filter(
    ([, r]) => r.Type === "AWS::DynamoDB::GlobalTable" && r.Properties?.TableName === name,
  );
  expect(found, name).toHaveLength(1);
  const [id, resource] = found[0]!;
  return { id, resource };
}

export function apiFunction(template: Template): FoundResource {
  return soleResource(template, "acme-test-api-fn", (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "acme-test-api-fn");
}

export function functionNamed(template: Template, name: string): FoundResource {
  return soleResource(template, name, (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === name);
}

type Variables = Record<string, unknown>;

export function variablesOf(fn: FoundResource): Variables {
  return ((fn.props["Environment"] as { Variables: Variables }).Variables) ?? {};
}

export type PolicyStatementJson = { Action: string | string[]; Resource: unknown };

// api-fn の実行のロールに付いた方針の文
export function apiStatements(template: Template): PolicyStatementJson[] {
  const role = (apiFunction(template).props.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  return Object.values(resources(template))
    .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.Roles).includes(`"${role}"`))
    .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement);
}

// api-fn が読める秘密の器のうち、通知先の値の器（名前の頭で許す）を除くもの
export const secretReads = (b: Built): unknown[] =>
  apiStatements(b.template)
    .filter((s) => [s.Action].flat().includes("secretsmanager:GetSecretValue"))
    .flatMap((s) => [s.Resource].flat())
    .filter((r) => !JSON.stringify(r).includes("secret:acme/test/notify/*"));

// 関数のロールに付く IAM の方針の文のうち、Action に action を含むもの
export function statementsFor(template: Template, fn: FoundResource, action: string): Record<string, unknown>[] {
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
