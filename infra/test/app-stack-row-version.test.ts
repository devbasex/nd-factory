import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { BASE_SETTINGS, TEST_ENV, newApp, resources, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

// 行の版を上げるときの表の移しと版の数えの関数（docs/nd-factory/detail/database.md の「行の版を上げる」、#88）。
// どちらも時間切れの前に自分を起こし直すので、実行のロールは自分の関数の ARN にだけ lambda:InvokeFunction を持つ

type Statement = { Action: string | string[]; Resource: unknown };

const SELF_FUNCTIONS = ["acme-test-row-migrate", "acme-test-row-census"] as const;

const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

// 方針の文の資源の 1 つを、合成の値（Fn::Join と擬似の参照）を解いた文字列にする
function arnText(resource: unknown): string {
  const join = (resource as { "Fn::Join"?: [string, unknown[]] })["Fn::Join"];
  if (join === undefined) return JSON.stringify(resource);
  return join[1].map((part) => (typeof part === "string" ? part : (part as { Ref?: string }).Ref === "AWS::Partition" ? "aws" : JSON.stringify(part))).join(join[0]);
}

describe("AppStack の表の移しと版の数えの関数（#88）", () => {
  let template: Template;
  beforeAll(() => {
    const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: BASE_SETTINGS, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
    template = Template.fromStack(stack);
  });

  // 関数の名前から、その実行のロールに付いた方針の文を引く
  function statementsOf(functionName: string): Statement[] {
    const all = resources(template);
    const fn = Object.values(all).find((r) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] === functionName);
    expect(fn, functionName).toBeDefined();
    const role = (fn!.Properties?.["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    return Object.values(all)
      .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.["Roles"]).includes(`"${role}"`))
      .flatMap((r) => (r.Properties?.["PolicyDocument"] as { Statement: Statement[] }).Statement);
  }

  it.each(SELF_FUNCTIONS)("%s の lambda:InvokeFunction の対象は、自分の関数の ARN だけ", (name) => {
    const invoke = statementsOf(name).filter((s) => list(s.Action).some((a) => a === "lambda:InvokeFunction" || a === "lambda:*" || a === "*"));
    const targets = invoke.flatMap((s) => list(s.Resource).map(arnText));
    expect(targets).toEqual([`arn:aws:lambda:${TEST_ENV.region}:${TEST_ENV.account}:function:${name}`]);
  });

  it.each(SELF_FUNCTIONS)("%s の続きの起動は、失敗しても Lambda が繰り返さない", (name) => {
    const all = resources(template);
    const fnId = Object.entries(all).find(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] === name)?.[0];
    expect(fnId, name).toBeDefined();
    const own = Object.values(all).filter((r) => r.Type === "AWS::Lambda::EventInvokeConfig" && JSON.stringify(r.Properties?.["FunctionName"]) === JSON.stringify({ Ref: fnId }));
    expect(own.map((r) => r.Properties?.["MaximumRetryAttempts"])).toEqual([0]);
  });

  // 導入の時の移行（最初の SaaS オーナー）の記録を足すため（#1751）。書き直しは migrate.ts が append_only で拒み、足す行は無いことを条件に書く
  it("移しの関数は、記録の表（audit）へは PutItem だけを持ち、消す・更新することはできない", () => {
    const onAudit = statementsOf("acme-test-row-migrate").filter((s) => JSON.stringify(s.Resource).includes("DbAudit"));
    expect(onAudit.flatMap((s) => list(s.Action)).filter((a) => a !== "dynamodb:Scan" && a !== "dynamodb:GetItem")).toEqual(["dynamodb:PutItem"]);
  });

  it("導入の時の移行のスケジュールが、1 時間ごとに移しの関数だけを起こす（#2127）", () => {
    const all = resources(template);
    const schedule = Object.values(all).find((r) => r.Type === "AWS::Scheduler::Schedule" && r.Properties?.["Name"] === "acme-test-saas-migrate")?.Properties ?? {};
    expect(schedule["ScheduleExpression"]).toBe("rate(1 hour)");
    expect(schedule["State"]).toBe("ENABLED");
    const target = schedule["Target"] as { Arn: { "Fn::GetAtt": [string, string] }; Input: string };
    expect(all[target.Arn["Fn::GetAtt"][0]]?.Properties?.["FunctionName"]).toBe("acme-test-row-migrate");
    expect(JSON.parse(target.Input)).toEqual({ scheduled: "saas" });
  });

  it("数えの関数は、表を読むだけで書けない", () => {
    const actions = statementsOf("acme-test-row-census").flatMap((s) => list(s.Action)).filter((a) => a.startsWith("dynamodb:"));
    expect(actions).toEqual(["dynamodb:Scan"]);
  });
});
