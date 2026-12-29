import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { CloudWatchClient, type GetMetricDataCommandInput } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, type LogGroup, type StartQueryCommandInput } from "@aws-sdk/client-cloudwatch-logs";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, type UpdateCommandInput } from "@aws-sdk/lib-dynamodb";
import { OPERATIONS, operationByName } from "@nd-factory/contracts/operations";
import { DIAGNOSIS_HEARTBEAT_OPERATION, DIAGNOSIS_LOG_FIELDS as F } from "@nd-factory/contracts/server-diagnosis";
import { SERVED_TABLE_PURPOSES } from "@nd-factory/contracts/tables";
import { describe, expect, it } from "vitest";
import type { DiagnosisConfig } from "../lib/diagnosis/config.ts";
import { DAILY_LIMIT, MAX_ROWS, diagnose } from "../lib/diagnosis/diagnose.ts";
import { createSource } from "../lib/diagnosis/source.ts";

// 診断の関数の中身（docs/nd-factory/server-diagnosis.md）。AWS のクライアントの send だけを作り物にする

const NOW = Date.parse("2026-12-27T12:34:56Z");
const ACCOUNT = "123456789012";
const UUID = "01890000-0000-7000-8000-000000000001";
const IDS = [`team_${UUID}`, `usr_${UUID}`, `prj_${UUID}`, `mch_${UUID}`, `ses_${UUID}`];
const BODY = "利用者 acme の会話の本文";
const AWS_MESSAGE = `User: arn:aws:sts::${ACCOUNT}:assumed-role/example is not authorized`;

const CONFIG: DiagnosisConfig = {
  namePrefix: "acme-test-",
  functionGroups: ["acme-test-api-fn", "acme-test-machine-api", "acme-test-secret-intake", "acme-test-notify-fn"],
  requestGroups: ["acme-test-api-fn", "acme-test-machine-api", "acme-test-secret-intake"],
  groupPrefixes: ["acme-test-", "/aws/lambda/acme-test-"],
  appStack: "acme-test-app",
  webBucketId: "WebBucket",
  callsTable: "acme_test_check-read",
};

type Command = { readonly constructor: { readonly name: string }; readonly input: unknown };
type World = {
  groups?: LogGroup[];
  // クエリの返す行と、終わるまでの状態の並び
  rows?: Record<string, string | undefined>[];
  statuses?: string[];
  metrics?: (input: GetMetricDataCommandInput) => object[];
  fail?: (command: string) => Error | null;
};

const GROUPS: LogGroup[] = CONFIG.functionGroups.map((logGroupName) => ({ logGroupName, retentionInDays: 30, storedBytes: 100 }));

function world({ groups = GROUPS, rows = [], statuses = ["Complete"], metrics = () => [], fail = () => null }: World = {}) {
  const queries: StartQueryCommandInput[] = [];
  const lines: object[] = [];
  const calls = new Map<string, number>();
  let now = NOW;
  const pending = [...statuses];
  const answers: Record<string, (input: never) => object> = {
    DescribeLogGroupsCommand: ({ logGroupNamePrefix: prefix }: { logGroupNamePrefix: string }) => ({ logGroups: groups.filter((g) => g.logGroupName!.startsWith(prefix)) }),
    StartQueryCommand: (input: StartQueryCommandInput) => {
      queries.push(input);
      return { queryId: "q-1" };
    },
    GetQueryResultsCommand: () => ({
      status: pending.length > 1 ? pending.shift() : pending[0],
      results: rows.map((row) => Object.entries(row).map(([field, value]) => ({ field, value }))),
      statistics: { bytesScanned: 4096 },
    }),
    ListStackResourcesCommand: () => ({
      StackResourceSummaries: [
        { ResourceType: "AWS::S3::Bucket", LogicalResourceId: "SessionCarriesBucket1", PhysicalResourceId: "amzn-s3-demo-bucket-carries" },
        { ResourceType: "AWS::S3::Bucket", LogicalResourceId: "WebBucket1", PhysicalResourceId: "amzn-s3-demo-bucket-web" },
      ],
    }),
    GetMetricDataCommand: (input: GetMetricDataCommandInput) => ({ MetricDataResults: metrics(input) }),
    // DynamoDB と同じく、条件を照らすことと足すことを 1 回で行う
    UpdateCommand: ({ Key, ConditionExpression, ExpressionAttributeValues: values }: UpdateCommandInput) => {
      const day = String(Key!["day"]);
      const count = calls.get(day);
      const holds = ConditionExpression === "attribute_not_exists(#calls) OR #calls < :limit" && (count === undefined || count < Number(values![":limit"]));
      if (!holds) throw new ConditionalCheckFailedException({ message: AWS_MESSAGE, $metadata: {} });
      calls.set(day, (count ?? 0) + 1);
      return { Attributes: { calls: calls.get(day) } };
    },
  };
  const send = async (command: Command): Promise<object> => {
    const error = fail(command.constructor.name);
    if (error !== null) throw error;
    return answers[command.constructor.name]!(command.input as never);
  };
  const fake = <T extends object>(client: T): T => Object.assign(client, { send });
  const region = { region: "us-west-2" };
  const clients = {
    logs: fake(new CloudWatchLogsClient(region)),
    metrics: fake(new CloudWatchClient(region)),
    stacks: fake(new CloudFormationClient(region)),
    db: fake(DynamoDBDocumentClient.from(new DynamoDBClient(region))),
  };
  const timer = { now: () => now, wait: async (ms: number) => void (now += ms) };
  const deps = { source: createSource(clients, CONFIG, timer), config: CONFIG, now: () => NOW, log: (line: object) => void lines.push(line) };
  return { ask: (event: unknown) => diagnose(event, deps) as Promise<Record<string, unknown>>, queries, lines, calls };
}

const HOURS_2 = { from: "2026-12-27T01:00:00Z", to: "2026-12-27T03:00:00Z" };
const at = (time: string) => String(Date.parse(`2026-12-27T${time}Z`));
const row = (fields: Record<string, string>, group = "acme-test-machine-api") => ({ "bin(1m)": "2026-12-27 01:51:00.000", "@log": `${ACCOUNT}:${group}`, first_at: at("01:51:04.500"), last_at: at("01:51:58"), events: "2", ...fields });

describe("失敗（failures）", () => {
  it("権限の不足で失敗した操作の名前とエラーの種類を返す", async () => {
    const w = world({ rows: [row({ [F.operation]: "machine.session_instructions.list", [F.level]: "error", [F.error]: "AccessDeniedException" })] });
    expect(await w.ask({ kind: "failures", ...HOURS_2 })).toEqual({
      kind: "failures",
      rows: [{ first: "2026-12-27T01:51:04Z", last: "2026-12-27T01:51:58Z", function: "machine-api", operation: "machine.session_instructions.list", level: "error", error: "AccessDeniedException", status: null, count: 2 }],
      truncated: false,
      remaining_today: DAILY_LIMIT - 1,
    });
  });

  it("時間切れの手前の行から操作の名前を、Lambda の時間切れの行から Timeout を返す", async () => {
    const w = world({ rows: [row({ [F.operation]: "teams.get", [F.level]: "warn", [F.error]: "DeadlineNearError" }), row({})] });
    expect((await w.ask({ kind: "failures", ...HOURS_2 }))["rows"]).toMatchObject([
      { operation: "teams.get", level: "warn", error: "DeadlineNearError" },
      { operation: null, level: "error", error: "Timeout", status: null },
    ]);
  });

  it("cause があればそちらを、操作の無い定期ジョブはジョブの名前を、5xx の終わりの行は status を返す", async () => {
    const w = world({
      rows: [
        row({ [F.operation]: "teams.get", [F.level]: "error", [F.error]: "WriteUnavailableError", [F.cause]: "ThrottlingException" }),
        row({ [F.job]: "settle_transfers", [F.level]: "error", [F.error]: "TypeError" }),
        row({ [F.operation]: "teams.get", [F.level]: "error", [F.status]: "503" }),
      ],
    });
    expect((await w.ask({ kind: "failures", ...HOURS_2 }))["rows"]).toMatchObject([
      { operation: "teams.get", error: "ThrottlingException", status: null },
      { operation: "settle_transfers", error: "TypeError", status: null },
      { operation: "teams.get", error: null, status: 503 },
    ]);
  });

  it.each(["MergeCheckUnregisteredError", "MergeCheckPullUnreadableError", "MergeCheckStatus403Error", "MergeCheckToken422Error", "MergeCheckToken422OutsideInstallationError", "MergeCheckToken422PermissionError"])("承認のチェックを付けられなかった警告は、理由の名前を other にまとめずに返す（%s）", async (error) => {
    const w = world({ rows: [row({ [F.level]: "warn", [F.error]: error })] });
    expect((await w.ask({ kind: "failures", ...HOURS_2 }))["rows"]).toMatchObject([{ level: "warn", error }]);
  });

  it("形に当たらず同じ値になった行は、同じ時間のまとまりの中だけで 1 つにまとめる", async () => {
    const bad = { [F.operation]: "teams.get", [F.level]: "error" };
    const w = world({
      rows: [row({ ...bad, [F.error]: "一つ目" }), row({ ...bad, [F.error]: "二つ目", first_at: at("01:51:01"), events: "3" }), row({ ...bad, [F.error]: "三つ目", "bin(1m)": "2026-12-27 01:52:00.000", first_at: at("01:52:00"), last_at: at("01:52:00") })],
    });
    expect((await w.ask({ kind: "failures", ...HOURS_2 }))["rows"]).toMatchObject([
      { first: "2026-12-27T01:51:01Z", last: "2026-12-27T01:51:58Z", error: "other", count: 5 },
      { first: "2026-12-27T01:52:00Z", error: "other", count: 2 },
    ]);
  });
});

it("状態を変える操作（changes）は、結果と、セッションの状態の変わる前と後を返す", async () => {
  const w = world({
    rows: [row({ [F.operation]: "session_containers.stop", [F.outcome]: "ok" }, "acme-test-api-fn"), row({ [F.operation]: "machine.session_reports.create", [F.stateFrom]: "stopping", [F.stateTo]: "stopped" })],
  });
  expect((await w.ask({ kind: "changes", ...HOURS_2 }))["rows"]).toMatchObject([
    { function: "api-fn", operation: "session_containers.stop", outcome: "ok", state_from: null, state_to: null, count: 2 },
    { function: "machine-api", operation: "machine.session_reports.create", outcome: null, state_from: "stopping", state_to: "stopped" },
  ]);
  expect(w.queries[0]!.queryString).toContain(`${F.operation} != "${DIAGNOSIS_HEARTBEAT_OPERATION}"`);
  expect(operationByName(DIAGNOSIS_HEARTBEAT_OPERATION)?.access).toBe("write");
});

it("読み取りの量（reads）は、操作ごとの合計・1 回あたり・要求の数と、全操作の合計を、要求を受ける関数だけから返す", async () => {
  const w = world({ rows: [{ [F.operation]: "teams.get", total: "30", requests: "4" }, { [F.operation]: "machine.heartbeats.create", total: "10", requests: "10" }] });
  expect(await w.ask({ kind: "reads", from: "2026-12-26T00:00:00Z", to: "2026-12-27T00:00:00Z" })).toMatchObject({
    rows: [
      { operation: "teams.get", read_units: 30, per_request: 7.5, requests: 4 },
      { operation: "machine.heartbeats.create", read_units: 10, per_request: 1, requests: 10 },
    ],
    total: { read_units: 40, requests: 14 },
  });
  expect(w.queries[0]!.logGroupNames).toEqual(CONFIG.requestGroups);
  // docs/nd-factory/detail/cost.md の「読み取りの量の見張り」のクエリと、拾う行・合計・まとめる単位が同じ
  expect(w.queries[0]!.queryString).toMatch(/^filter ispresent\(read_units\)\n\| stats sum\(read_units\) as total, .*count\(\*\) as requests by operation, reading\n/);
});

it("読み方を残す操作（local_sessions.list）には読み方ごとの内訳を添え、その合計は操作の全体と一致する（#3324）", async () => {
  const read = (reading: string | undefined, total: string, requests: string) => ({ [F.operation]: "local_sessions.list", ...(reading === undefined ? {} : { [F.reading]: reading }), total, requests });
  const rows = [read("ended", "9000", "1"), { [F.operation]: "teams.get", total: "400", requests: "4" }, read("active", "300.5", "5"), read("conversation", "60", "3"), read("all", "8000", "1"), read("mixed", "90", "1"), read(undefined, "2", "1")];
  const out = (await world({ rows }).ask({ kind: "reads", from: "2026-12-26T00:00:00Z", to: "2026-12-27T00:00:00Z" })) as { rows: { operation: string; read_units: number; requests: number; readings?: { reading: string | null; read_units: number; per_request: number; requests: number }[] }[] };
  const [sessions, teams] = out.rows;
  expect(sessions).toMatchObject({ operation: "local_sessions.list", read_units: 17452.5, requests: 12 });
  expect(sessions!.readings).toEqual([
    { reading: "ended", read_units: 9000, per_request: 9000, requests: 1 },
    { reading: "active", read_units: 300.5, per_request: 60.1, requests: 5 },
    { reading: "conversation", read_units: 60, per_request: 20, requests: 3 },
    { reading: "all", read_units: 8000, per_request: 8000, requests: 1 },
    { reading: "mixed", read_units: 90, per_request: 90, requests: 1 },
    { reading: null, read_units: 2, per_request: 2, requests: 1 },
  ]);
  const sumOf = (pick: "read_units" | "requests") => sessions!.readings!.reduce((sum, part) => sum + part[pick], 0);
  expect([sumOf("read_units"), sumOf("requests")]).toEqual([sessions!.read_units, sessions!.requests]);
  expect(teams).not.toHaveProperty("readings");
});

it("書き込みの量（writes）は、操作ごとの合計とテーブルごとの内訳と、その全体の合計を、要求を受ける関数だけから返す（#3522）", async () => {
  const rows = [
    { [F.operation]: "machine.heartbeats.create", total: "780", requests: "10", local_units: "770", audit_units: "10" },
    { [F.operation]: "teams.create", total: "8", requests: "2", teams_units: "4", audit_units: "4" },
    { [F.operation]: "teams.get", total: "0", requests: "5" },
  ];
  const w = world({ rows });
  expect(await w.ask({ kind: "writes", from: "2026-12-26T00:00:00Z", to: "2026-12-27T00:00:00Z" })).toMatchObject({
    rows: [
      { operation: "machine.heartbeats.create", write_units: 780, per_request: 78, requests: 10, tables: { local: 770, audit: 10 } },
      { operation: "teams.create", write_units: 8, per_request: 4, requests: 2, tables: { teams: 4, audit: 4 } },
      { operation: "teams.get", write_units: 0, per_request: 0, requests: 5, tables: {} },
    ],
    total: { write_units: 788, requests: 17, tables: { local: 770, audit: 14, teams: 4 } },
  });
  expect(w.queries[0]!.logGroupNames).toEqual(CONFIG.requestGroups);
  // 要求の終わりのログの項目の名前で集計する
  expect(w.queries[0]!.queryString).toContain(`filter ispresent(${F.writeUnits})`);
  for (const table of SERVED_TABLE_PURPOSES) expect(w.queries[0]!.queryString).toContain(`sum(${F.writeTables}.${table}) as ${table}_units`);
});

describe("ログとフロントの置き場の量（storage）", () => {
  const day = (text: string) => new Date(`${text}T00:00:00Z`);
  const metrics = ({ MetricDataQueries: queries }: GetMetricDataCommandInput) =>
    queries!.map(({ Id, MetricStat }) => {
      const { MetricName, Dimensions } = MetricStat!.Metric!;
      const values: Record<string, [Date, number][]> = {
        BucketSizeBytes: [[day("2026-12-26"), 5000], [day("2026-12-25"), 4000]],
        NumberOfObjects: [[day("2026-12-25"), 12]],
        IncomingBytes: Dimensions![0]!.Value === "acme-test-api-fn" ? [[day("2026-12-26"), 500], [day("2026-12-25"), 200]] : [],
      };
      const found = values[MetricName!]!;
      return { Id, Timestamps: found.map(([time]) => time), Values: found.map(([, value]) => value) };
    });

  it("保持の期限（無ければ null）・残る量・済んだ 7 日の 1 日の平均と、フロントの置き場の量と測った日を返す", async () => {
    const groups = [
      { logGroupName: "acme-test-api-fn", retentionInDays: 30, storedBytes: 900 },
      { logGroupName: "/aws/lambda/acme-test-api-fn", storedBytes: 700 },
      { logGroupName: "another-service", storedBytes: 1 },
    ];
    expect(await world({ groups, metrics }).ask({ kind: "storage" })).toEqual({
      kind: "storage",
      rows: [
        { log_group: "api-fn", retention_days: 30, stored_bytes: 900, bytes_per_day: 100 },
        { log_group: "/aws/lambda/api-fn", retention_days: null, stored_bytes: 700, bytes_per_day: 0 },
      ],
      web_bucket: { bytes: { value: 5000, measured_on: "2026-12-26" }, objects: { value: 12, measured_on: "2026-12-25" } },
      truncated: false,
      remaining_today: DAILY_LIMIT - 1,
    });
  });

  it("ID とアカウントの番号を含むロググループの名前を返さない", async () => {
    const groups = [...IDS, UUID, ACCOUNT].map((id) => ({ logGroupName: `acme-test-${id}`, storedBytes: 1 }));
    const out = await world({ groups }).ask({ kind: "storage" });
    expect(out["rows"]).toHaveLength(groups.length);
    expect(new Set((out["rows"] as { log_group: string }[]).map((r) => r.log_group))).toEqual(new Set(["other"]));
  });
});

describe("守り", () => {
  const FIELDS = [F.operation, F.reading, F.job, F.level, F.error, F.cause, F.outcome, F.stateFrom, F.stateTo, "@log"];

  it.each(["failures", "changes", "reads"])("ID と本文の混ざったログを渡しても、答えと関数のログに出さない（%s）", async (kind) => {
    const rows = [...IDS, UUID, BODY, AWS_MESSAGE].flatMap((secret) =>
      FIELDS.map((field) => ({ ...row({ [F.level]: "error", [F.operation]: "teams.get", total: "1", requests: "1", "@message": BODY, team_id: IDS[0]!, [field]: secret }) })),
    );
    const w = world({ rows });
    const out = await w.ask({ kind, ...HOURS_2 });
    expect((out["rows"] as object[]).length).toBeGreaterThan(0);
    const text = JSON.stringify([out, w.lines]);
    for (const secret of [UUID, BODY, ACCOUNT, "acme-test-"]) expect(text).not.toContain(secret);
    // 行の本文を選ばない
    expect(w.queries[0]!.queryString).not.toMatch(/fields|display|by .*@message/);
  });

  it("どの操作の名前も、形の照らしを通る", async () => {
    const rows = OPERATIONS.map(({ name }) => ({ [F.operation]: name, total: "1", requests: "1" }));
    expect(((await world({ rows }).ask({ kind: "reads", ...HOURS_2 }))["rows"] as { operation: string }[]).map((r) => r.operation)).toEqual(OPERATIONS.map(({ name }) => name));
  });

  it("AWS の読み取りが失敗しても、失敗の文を答えと関数のログに出さず、回数には数える", async () => {
    for (const [kind, command] of [["failures", "StartQueryCommand"], ["reads", "GetQueryResultsCommand"], ["changes", "DescribeLogGroupsCommand"], ["storage", "GetMetricDataCommand"]] as const) {
      const w = world({ fail: (name) => (name === command ? Object.assign(new Error(AWS_MESSAGE), { name: "AccessDeniedException" }) : null) });
      expect(await w.ask(kind === "storage" ? { kind } : { kind, ...HOURS_2 })).toEqual({ refused: "query_failed" });
      expect(w.lines).toEqual([expect.objectContaining({ kind, refused: "query_failed", error: "AccessDeniedException" })]);
      expect(JSON.stringify(w.lines)).not.toContain(ACCOUNT);
      expect(w.calls.get("2026-12-27")).toBe(1);
    }
  });

  it("クエリが失敗したか時間内に終わらなければ query_failed で断り、終わるまでは待つ", async () => {
    expect(await world({ statuses: ["Running", "Failed"] }).ask({ kind: "reads", ...HOURS_2 })).toEqual({ refused: "query_failed" });
    expect(await world({ statuses: ["Running"] }).ask({ kind: "reads", ...HOURS_2 })).toEqual({ refused: "query_failed" });
    expect(await world({ statuses: ["Scheduled", "Running", "Complete"] }).ask({ kind: "reads", ...HOURS_2 })).toMatchObject({ kind: "reads", rows: [] });
  });

  it("関数のログは、種類・期間・行の数・読んだ量だけ", async () => {
    const w = world({ rows: [row({ [F.level]: "error", [F.error]: "TypeError" })] });
    await w.ask({ kind: "failures", ...HOURS_2 });
    expect(w.lines).toEqual([{ kind: "failures", ...HOURS_2, rows: 1, bytes_scanned: 4096 }]);
  });

  it.each([
    ["知らない種類", { kind: "query", ...HOURS_2 }],
    ["クエリを混ぜる", { kind: "failures", ...HOURS_2, query: "fields @message" }],
    ["ロググループを混ぜる", { kind: "reads", ...HOURS_2, log_group: "acme-test-api-fn" }],
    ["コマンドを混ぜる", { kind: "storage", command: "id" }],
    ["期間の無い集計", { kind: "failures" }],
    ["逆の期間", { kind: "failures", from: HOURS_2.to, to: HOURS_2.from }],
    ["24 時間を超える期間", { kind: "failures", from: "2026-12-26T00:00:00Z", to: "2026-12-27T00:00:01Z" }],
    ["30 日より前", { kind: "failures", from: "2026-11-27T12:34:55Z", to: "2026-11-27T13:00:00Z" }],
    ["物でない", "failures"],
  ])("断る（%s）。回数に数えず、頼みの中身をログに写さない", async (_, event) => {
    const w = world();
    expect(await w.ask(event)).toEqual({ refused: "invalid_request" });
    expect(w.lines).toEqual([{ refused: "invalid_request" }]);
    expect(w.calls.size).toBe(0);
  });

  it("同時に呼んでも 1 日 30 回までで、31 回目は次に呼べる時刻を添えて断る", async () => {
    const w = world();
    const out = await Promise.all(Array.from({ length: DAILY_LIMIT + 5 }, () => w.ask({ kind: "reads", ...HOURS_2 })));
    expect(out.filter((o) => o["kind"] === "reads")).toHaveLength(30);
    expect(out.filter((o) => "refused" in o)).toEqual(Array.from({ length: 5 }, () => ({ refused: "daily_limit", resets_at: "2026-12-28T00:00:00Z" })));
    expect(w.queries).toHaveLength(30);
  });

  it("1,000 行を超えたら切り、truncated を真にする", async () => {
    const rows = Array.from({ length: MAX_ROWS + 1 }, (_, i) => row({ [F.level]: "error", [F.error]: `E${i}Error` }));
    const out = await world({ rows }).ask({ kind: "failures", ...HOURS_2 });
    expect([(out["rows"] as object[]).length, out["truncated"]]).toEqual([MAX_ROWS, true]);
  });

  it("期間が 3 時間以内なら 1 分ごと、長ければ 10 分ごとにまとめ、まだ無いロググループには流さない", async () => {
    const w = world({ groups: GROUPS.slice(0, 2) });
    await w.ask({ kind: "failures", from: "2026-12-27T01:00:00Z", to: "2026-12-27T04:00:00Z" });
    await w.ask({ kind: "failures", from: "2026-12-27T01:00:00Z", to: "2026-12-27T04:00:01Z" });
    expect(w.queries.map(({ queryString }) => /bin\(\w+\)/.exec(queryString!)?.[0])).toEqual(["bin(1m)", "bin(10m)"]);
    expect(w.queries[0]).toMatchObject({ logGroupNames: ["acme-test-api-fn", "acme-test-machine-api"], startTime: Number(at("01:00:00")) / 1000, endTime: Number(at("04:00:00")) / 1000 });
  });
});
