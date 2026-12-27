import type { CloudFormationClient} from "@aws-sdk/client-cloudformation";
import { paginateListStackResources } from "@aws-sdk/client-cloudformation";
import type { CloudWatchClient} from "@aws-sdk/client-cloudwatch";
import { type MetricDataQuery, paginateGetMetricData } from "@aws-sdk/client-cloudwatch";
import type { CloudWatchLogsClient} from "@aws-sdk/client-cloudwatch-logs";
import { GetQueryResultsCommand, paginateDescribeLogGroups, StartQueryCommand } from "@aws-sdk/client-cloudwatch-logs";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { type DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { DiagnosisConfig } from "./config.ts";

// 診断の関数が AWS から読む口。読めなければ投げる。失敗の文を返す・残すかは決めない（diagnose.ts が決める）

/** クエリの結果の 1 行。値の無い項目は持たない */
export type QueryRow = Readonly<Record<string, string>>;
export type QueryResult = { readonly rows: readonly QueryRow[]; readonly bytesScanned: number };
export type LogGroupSize = { readonly name: string; readonly retentionDays: number | null; readonly storedBytes: number };
/** 1 日ごとの値。新しい順 */
export type DailyValue = { readonly at: Date; readonly value: number };

export type AwsClients = {
  readonly logs: CloudWatchLogsClient;
  readonly metrics: CloudWatchClient;
  readonly stacks: CloudFormationClient;
  readonly db: DynamoDBDocumentClient;
};
export type Timer = { readonly now: () => number; readonly wait: (ms: number) => Promise<void> };

// クエリの終わりを待つ長さと、見に行く間隔。関数の期限（diagnosis-function.ts）より先に諦め、理由を返せるようにする
const QUERY_DEADLINE_MS = 40_000;
const QUERY_POLL_MS = 500;
const RUNNING: readonly (string | undefined)[] = ["Scheduled", "Running"];

const DAY_SECONDS = 86_400;

export type DiagnosisSource = ReturnType<typeof createSource>;

export function createSource(clients: AwsClients, config: DiagnosisConfig, timer: Timer) {
  return {
    /** その日の回数に 1 を足し、足した後の回数を返す。上限に届いていれば足さずに null。同時に呼んでも、足すことと照らすことが 1 回の書き込みなので超えない */
    async countCall(day: string, limit: number, expiresAt: number): Promise<number | null> {
      try {
        const { Attributes } = await clients.db.send(
          new UpdateCommand({
            TableName: config.callsTable,
            Key: { day },
            UpdateExpression: "ADD #calls :one SET #expires = :expires",
            ConditionExpression: "attribute_not_exists(#calls) OR #calls < :limit",
            ExpressionAttributeNames: { "#calls": "calls", "#expires": "expires_at" },
            ExpressionAttributeValues: { ":one": 1, ":limit": limit, ":expires": expiresAt },
            ReturnValues: "UPDATED_NEW",
          }),
        );
        return Number(Attributes?.["calls"]);
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return null;
        throw error;
      }
    },

    async logGroups(): Promise<LogGroupSize[]> {
      const found: LogGroupSize[] = [];
      for (const logGroupNamePrefix of config.groupPrefixes) {
        for await (const page of paginateDescribeLogGroups({ client: clients.logs }, { logGroupNamePrefix })) {
          for (const { logGroupName, retentionInDays, storedBytes } of page.logGroups ?? []) {
            if (logGroupName !== undefined) found.push({ name: logGroupName, retentionDays: retentionInDays ?? null, storedBytes: storedBytes ?? 0 });
          }
        }
      }
      return found;
    },

    async query(logGroupNames: string[], queryString: string, fromMs: number, toMs: number): Promise<QueryResult> {
      const deadline = timer.now() + QUERY_DEADLINE_MS;
      const { queryId } = await clients.logs.send(
        new StartQueryCommand({ logGroupNames, queryString, startTime: Math.floor(fromMs / 1000), endTime: Math.floor(toMs / 1000) }),
      );
      for (;;) {
        const { status, results, statistics } = await clients.logs.send(new GetQueryResultsCommand({ queryId }));
        if (status === "Complete") {
          const rows = (results ?? []).map((cells) => Object.fromEntries(cells.flatMap(({ field, value }) => (field === undefined || value === undefined ? [] : [[field, value]]))));
          return { rows, bytesScanned: statistics?.bytesScanned ?? 0 };
        }
        if (!RUNNING.includes(status)) throw new Error("クエリが失敗した");
        if (timer.now() >= deadline) throw new Error("クエリが時間内に終わらない");
        await timer.wait(QUERY_POLL_MS);
      }
    },

    async webBucket(): Promise<string> {
      for await (const page of paginateListStackResources({ client: clients.stacks }, { StackName: config.appStack })) {
        const found = page.StackResourceSummaries?.find((r) => r.ResourceType === "AWS::S3::Bucket" && r.LogicalResourceId?.startsWith(config.webBucketId));
        if (found?.PhysicalResourceId !== undefined) return found.PhysicalResourceId;
      }
      throw new Error("フロントの置き場が無い");
    },

    /** 指標ごとの 1 日の値。値の無い日は並びに無い */
    async daily(metrics: readonly DailyMetric[], from: Date, to: Date): Promise<DailyValue[][]> {
      const values = metrics.map((): DailyValue[] => []);
      const queries = metrics.map(
        ({ namespace, name, dimensions, stat }, i): MetricDataQuery => ({
          Id: `m${i}`,
          MetricStat: {
            Metric: { Namespace: namespace, MetricName: name, Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })) },
            Period: DAY_SECONDS,
            Stat: stat,
          },
        }),
      );
      const input = { MetricDataQueries: queries, StartTime: from, EndTime: to, ScanBy: "TimestampDescending" as const };
      for await (const page of paginateGetMetricData({ client: clients.metrics }, input)) {
        for (const { Id, Timestamps, Values } of page.MetricDataResults ?? []) {
          const into = values[Number(Id?.slice(1))];
          Timestamps?.forEach((at, i) => into?.push({ at, value: Values?.[i] ?? 0 }));
        }
      }
      return values;
    },
  };
}

export type DailyMetric = {
  readonly namespace: string;
  readonly name: string;
  readonly dimensions: Readonly<Record<string, string>>;
  readonly stat: "Sum" | "Average";
};
