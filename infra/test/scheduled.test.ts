import type { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { build } from "./app-stack/support.ts";
import { BASE_SETTINGS, resources } from "./support.ts";

// 手元のマシンと手元の会話の定期ジョブ（#399 の Task 15）。10 分ごとのスケジュールが定期ジョブの関数を呼ぶ

const FUNCTION_NAME = "acme-test-local-purge";

function purgeFunction(template: Template): { id: string; props: Record<string, unknown> } {
  const found = Object.entries(resources(template)).filter(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] === FUNCTION_NAME);
  expect(found).toHaveLength(1);
  return { id: found[0]![0], props: found[0]![1].Properties ?? {} };
}

describe("addLocalPurgeSchedule", () => {
  const { template } = build(BASE_SETTINGS);

  it("rate 10 分のスケジュールが、定期ジョブの関数を指す", () => {
    // ほかの 5 つは、まとめて受け取る通知先へ送る関数（app-stack/ のテスト）と、導入の時の移行（app-stack-row-version.test.ts）と、機能の使われ方（app-stack/feature-usage.test.ts）と、フロントの古い版のファイルを消す関数（app-stack/web-purge.test.ts）と、残せないコネクタの接続を消す関数（connector-store.test.ts）のスケジュール
    const schedules = Object.values(resources(template)).filter((r) => r.Type === "AWS::Scheduler::Schedule" && !["acme-test-notify-digest", "acme-test-saas-migrate", "acme-test-feature-usage", "acme-test-web-purge", "acme-test-connector-purge"].includes(String(r.Properties?.["Name"])));
    expect(schedules).toHaveLength(1);
    const schedule = schedules[0]!.Properties ?? {};
    expect(schedule["Name"]).toBe("acme-test-local-purge");
    expect(schedule["ScheduleExpression"]).toBe("rate(10 minutes)");
    expect(schedule["State"]).toBe("ENABLED");
    const target = schedule["Target"] as { Arn: { "Fn::GetAtt": [string, string] } };
    expect(target.Arn["Fn::GetAtt"][0]).toBe(purgeFunction(template).id);
  });

  it("関数は接続を管理する権限と MACHINE_SOCKET_ENDPOINT を持ち、表 local の名前を受ける", () => {
    const fn = purgeFunction(template);
    const variables = (fn.props["Environment"] as { Variables: Record<string, unknown> }).Variables;
    expect(variables["MACHINE_SOCKET_ENDPOINT"]).toBeDefined();
    expect(variables["LOCAL_TABLE"]).toBe("acme-test-db-local");
    const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const actions = Object.values(resources(template))
      .filter((r) => r.Type === "AWS::IAM::Policy" && ((r.Properties?.["Roles"] ?? []) as { Ref?: string }[]).some((x) => x.Ref === role))
      .flatMap((r) => (r.Properties?.["PolicyDocument"] as { Statement: { Action: string | string[] }[] }).Statement.flatMap((s) => [s.Action].flat()));
    expect(actions).toContain("execute-api:ManageConnections");
    expect(actions).toContain("dynamodb:Query");
    expect(actions).toContain("dynamodb:UpdateItem");
    expect(actions).toContain("dynamodb:DeleteItem");
  });

  it("運用のトグルを読めるよう、表 saas の名前と、引く許可を持つ", () => {
    const fn = purgeFunction(template);
    const table = (fn.props["Environment"] as { Variables: Record<string, { Ref?: string }> }).Variables["SAAS_TABLE"]?.Ref;
    const role = (fn.props["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    const policies = Object.values(resources(template)).filter((r) => r.Type === "AWS::IAM::Policy" && ((r.Properties?.["Roles"] ?? []) as { Ref?: string }[]).some((x) => x.Ref === role));
    const statements = policies.flatMap((r) => (r.Properties?.["PolicyDocument"] as { Statement: { Action: string | string[]; Resource: unknown }[] }).Statement);
    expect(table).toBeDefined();
    expect(statements.filter(({ Action }) => [Action].flat().includes("dynamodb:Query")).map(({ Resource }) => JSON.stringify(Resource)).join()).toContain(JSON.stringify({ "Fn::GetAtt": [table, "Arn"] }));
  });
});
