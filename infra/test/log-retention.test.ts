import { CloudWatchLogsClient, DescribeLogGroupsCommand, PutRetentionPolicyCommand } from "@aws-sdk/client-cloudwatch-logs";
import { afterEach, expect, it, vi } from "vitest";
import { limitLogRetention } from "../setup/log-retention.ts";

afterEach(() => vi.restoreAllMocks());

it("期限の無いロググループだけに 30 日の期限を付け、続きのページも読む（#2710）", async () => {
  const pages = [
    { logGroups: [{ logGroupName: "/aws/lambda/acme-test-api-fn" }, { logGroupName: "/aws/lambda/acme-test-kept", retentionInDays: 90 }], nextToken: "next" },
    { logGroups: [{ logGroupName: "/aws/lambda/acme-test-web-purge" }] },
  ];
  const put: unknown[] = [];
  vi.spyOn(CloudWatchLogsClient.prototype, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof DescribeLogGroupsCommand) {
      expect(command.input.logGroupNamePrefix).toBe("/aws/lambda/acme-test-");
      return pages.shift();
    }
    if (command instanceof PutRetentionPolicyCommand) put.push(command.input);
    return {};
  }) as never);
  const names = ["/aws/lambda/acme-test-api-fn", "/aws/lambda/acme-test-web-purge"];
  expect(await limitLogRetention({ profile: "acme-test", account: "123456789012", region: "us-west-2" }, ["/aws/lambda/acme-test-"])).toEqual(names);
  expect(put).toEqual(names.map((logGroupName) => ({ logGroupName, retentionInDays: 30 })));
});
