import { CloudWatchLogsClient, paginateDescribeLogGroups, PutRetentionPolicyCommand } from "@aws-sdk/client-cloudwatch-logs";
import { fromIni } from "@aws-sdk/credential-providers";
import { LOG_RETENTION_DAYS } from "../lib/log-retention.ts";
import type { Target } from "./aws-reader.ts";

// 名前の頭が当たるロググループのうち、保持の期限の無いものに期限を付け、付けたものの名前を返す。
// 既に期限のあるものは、設置した人が決めた長さかもしれないので変えない
export async function limitLogRetention(target: Target, prefixes: readonly string[]): Promise<string[]> {
  const client = new CloudWatchLogsClient({ region: target.region, credentials: fromIni({ profile: target.profile }) });
  const limited: string[] = [];
  for (const logGroupNamePrefix of prefixes) {
    for await (const page of paginateDescribeLogGroups({ client }, { logGroupNamePrefix })) {
      for (const { logGroupName, retentionInDays } of page.logGroups ?? []) {
        if (logGroupName === undefined || retentionInDays !== undefined) continue;
        await client.send(new PutRetentionPolicyCommand({ logGroupName, retentionInDays: LOG_RETENTION_DAYS }));
        limited.push(logGroupName);
      }
    }
  }
  return limited;
}
