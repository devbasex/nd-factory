import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { CostWatch, type CostWatchProps } from "../lib/cost-watch.ts";
import { appResourceNames } from "../lib/naming.ts";
import { BASE_SETTINGS, TEST_ENV, resources } from "./support.ts";

// 予算の部品を、それだけを置いた小さなスタックで照らす。組み合わせは app-stack/ のテストが照らす

const NAMES = appResourceNames(BASE_SETTINGS);

function partsStack(): Stack {
  return new Stack(new App(), "acme-test-parts", { env: TEST_ENV });
}

function ofType(template: Template, type: string): [string, Record<string, unknown>][] {
  return Object.entries(resources(template))
    .filter(([, r]) => r.Type === type)
    .map(([id, r]) => [id, r.Properties ?? {}]);
}

describe("CostWatch", () => {
  function buildWatch(over: Partial<CostWatchProps> = {}): Template {
    const stack = partsStack();
    const base = { budgetUsd: 30, budgetScope: "tags", emails: ["ops@example.com"], tags: { prefix: "acme", env: "test" } } as const;
    new CostWatch(stack, "CostWatch", { ...base, names: NAMES, ...over });
    return Template.fromStack(stack);
  }

  function budgetOf(template: Template): { budget: Record<string, unknown>; notices: unknown[]; dependsOn: unknown } {
    const r = Object.values(resources(template)).find((x) => x.Type === "AWS::Budgets::Budget")!;
    return { budget: r.Properties?.Budget as Record<string, unknown>, notices: r.Properties?.NotificationsWithSubscribers as unknown[], dependsOn: r.DependsOn };
  }

  let template: Template;
  beforeAll(() => {
    template = buildWatch();
  });

  it("月の費用の予算を USD で置き、2 つのタグの両方で絞る", () => {
    const { budget } = budgetOf(template);
    expect(budget).toMatchObject({ BudgetName: "acme-test-budget", BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: 30, Unit: "USD" } });
    expect(budget.FilterExpression).toEqual({
      And: [
        { Tags: { Key: "user:app-prefix", Values: ["acme"], MatchOptions: ["EQUALS"] } },
        { Tags: { Key: "user:app-env", Values: ["test"], MatchOptions: ["EQUALS"] } },
      ],
    });
    expect(budget.CostFilters).toBeUndefined();
  });

  it("実績 80%・100% と見込み 100% の 3 つの知らせをトピックへ送る", () => {
    const { notices } = budgetOf(template);
    const [topicId] = ofType(template, "AWS::SNS::Topic")[0]!;
    const expected: [string, number][] = [["ACTUAL", 80], ["ACTUAL", 100], ["FORECASTED", 100]];
    expect(notices).toEqual(
      expected.map(([type, threshold]) => ({
        Notification: { NotificationType: type, ComparisonOperator: "GREATER_THAN", Threshold: threshold, ThresholdType: "PERCENTAGE" },
        Subscribers: [{ SubscriptionType: "SNS", Address: { Ref: topicId } }],
      })),
    );
  });

  it("予算はトピックの方針の後に作り、方針は予算のサービスにこのアカウントの予算からの発行だけを許す", () => {
    const { dependsOn } = budgetOf(template);
    const [policyId, policy] = ofType(template, "AWS::SNS::TopicPolicy")[0]!;
    expect(dependsOn).toContain(policyId);
    const statements = (policy.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement;
    const budgetArns = { "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":budgets::123456789012:*"]] };
    expect(statements).toEqual([
      expect.objectContaining({
        Effect: "Allow",
        Principal: { Service: "budgets.amazonaws.com" },
        Action: "SNS:Publish",
        Condition: { StringEquals: { "aws:SourceAccount": "123456789012" }, ArnLike: { "aws:SourceArn": budgetArns } },
      }),
    ]);
  });

  it("トピックは KMS で暗号化せず、宛先ごとにメールの購読を作る", () => {
    const [, topic] = ofType(template, "AWS::SNS::Topic")[0]!;
    expect(topic.TopicName).toBe("acme-test-ops");
    expect(topic.KmsMasterKeyId).toBeUndefined();
    template.resourceCountIs("AWS::SNS::Subscription", 1);
    template.hasResourceProperties("AWS::SNS::Subscription", { Protocol: "email", Endpoint: "ops@example.com" });
  });

  it("宛先 0 件では購読を作らない", () => {
    buildWatch({ emails: [] }).resourceCountIs("AWS::SNS::Subscription", 0);
  });

  it("account ではタグで絞らない", () => {
    const { budget } = budgetOf(buildWatch({ budgetScope: "account" }));
    expect(budget.CostFilters).toBeUndefined();
    expect(budget.FilterExpression).toBeUndefined();
  });
});
