import { expect, it } from "vitest";
import { BASE_SETTINGS, resources } from "../support.ts";
import { build, functionNamed, tableNamed, type PolicyStatementJson } from "./support.ts";

// 機能の使われ方を数える関数（docs/nd-factory/feature-usage.md）

it("1 日 1 回だけ起き、操作の記録は引くだけで、走査・書き込みの権限を持たない（#2580）", () => {
  const { template } = build(BASE_SETTINGS);
  const all = resources(template);
  const fn = functionNamed(template, "acme-test-feature-usage");
  const schedule = Object.values(all).find((r) => r.Type === "AWS::Scheduler::Schedule" && r.Properties?.["Name"] === "acme-test-feature-usage")?.Properties ?? {};
  expect(schedule["ScheduleExpression"]).toBe("cron(0 1 * * ? *)");
  expect((schedule["Target"] as { Arn: { "Fn::GetAtt": [string, string] } }).Arn["Fn::GetAtt"][0]).toBe(fn.id);
  const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
  const statements = Object.values(all)
    .filter((r) => r.Type === "AWS::IAM::Policy" && JSON.stringify(r.Properties?.["Roles"]).includes(`"${role}"`))
    .flatMap((r) => (r.Properties?.["PolicyDocument"] as { Statement: PolicyStatementJson[] }).Statement);
  const actionsOn = (table: string) => statements.filter((s) => JSON.stringify(s.Resource).includes(tableNamed(template, `acme-test-db-${table}`).id)).flatMap((s) => [s.Action].flat());
  expect(Object.fromEntries(["audit", "users", "projects", "saas"].map((t) => [t, actionsOn(t)]))).toEqual({
    audit: ["dynamodb:Query"],
    users: ["dynamodb:Scan"],
    projects: ["dynamodb:Scan"],
    saas: ["dynamodb:Query", "dynamodb:PutItem"],
  });
});
