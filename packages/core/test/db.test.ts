import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { BatchGetCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { cond, deleteIfVersion, putIfAbsent, replaceIfVersion, type TransactItem, writeAtomically, WriteConversionError, writeOne, WriteSpecError, WriteUnavailableError } from "../src/conditional-write.ts";
import { createLogger } from "../src/log.ts";
import { meterReads, readWarningOf, writtenOf } from "../src/read-meter.ts";
import { createDb, dynamoDocumentClient, TABLE_PURPOSES, type TableNames } from "../src/db.ts";

// 偽の文書のクライアントへ渡る命令の形を照らす。DynamoDB は呼ばない

const NAMES = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, `acme-dev-db-${purpose}`])) as unknown as TableNames;

function fakeClient(answer: (command: unknown) => unknown = () => ({})) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      const out = answer(command);
      if (out instanceof Error) throw out;
      return out;
    },
  } as unknown as DynamoDBDocumentClient;
  return { sent, client };
}

function inputOf<T>(command: unknown, type: new (...args: never[]) => T): Record<string, unknown> {
  expect(command).toBeInstanceOf(type);
  return (command as { input: Record<string, unknown> }).input;
}

describe("createDb", () => {
  it("get は表の名前・鍵・強い整合を渡し、無い行を null で返す", async () => {
    const { sent, client } = fakeClient(() => ({}));
    const db = createDb(client, NAMES);
    expect(await db.get("idempotency", { pk: "usr_x#op#k", sk: null }, true)).toBeNull();
    expect(inputOf(sent[0], GetCommand)).toEqual({ TableName: "acme-dev-db-idempotency", Key: { pk: "usr_x#op#k" }, ConsistentRead: true, ReturnConsumedCapacity: "TOTAL" });
  });

  it("getMany は 100 件ずつに分け、読む列だけを求め、表が返しきれなかった鍵を読み直す", async () => {
    const table = "acme-dev-db-local";
    let left = true;
    const { sent, client } = fakeClient((command) => {
      const { Keys, ...rest } = (command as BatchGetCommand).input.RequestItems![table]!;
      const cut = left ? 1 : 0;
      left = false;
      const rest1 = Keys!.slice(Keys!.length - cut);
      return { Responses: { [table]: Keys!.slice(0, Keys!.length - cut) }, UnprocessedKeys: cut === 0 ? {} : { [table]: { ...rest, Keys: rest1 } } };
    });
    const keys = Array.from({ length: 150 }, (_, i) => ({ pk: "MACHINE#m", sk: `SESSION#${i}` }));
    const rows = await createDb(client, NAMES).getMany("local", keys, true, ["sk", "name"]);
    expect(rows.map((row) => row["sk"]).sort()).toEqual(keys.map((key) => key.sk).sort());
    const requests = sent.map((command) => (inputOf(command, BatchGetCommand)["RequestItems"] as Record<string, { Keys: unknown[] }>)[table]!);
    expect(requests.map((r) => r.Keys.length).sort((a, b) => a - b)).toEqual([1, 50, 100]);
    for (const request of requests) expect(request).toMatchObject({ ConsistentRead: true, ProjectionExpression: "#c0, #c1", ExpressionAttributeNames: { "#c0": "sk", "#c1": "name" } });
  });

  it("get・getMany・query・queryIndex は使った読み取り単位を求め、要求の間の合計に足す。要求の外の読みは数えない", async () => {
    const { sent, client } = fakeClient((command) => ({ ConsumedCapacity: command instanceof BatchGetCommand ? [{ CapacityUnits: 4 }] : { CapacityUnits: 1.5 } }));
    const db = createDb(client, NAMES);
    const key = { pk: "MACHINE#m", sk: "SESSION#1" };
    const partition = { partition: { column: "pk", value: "MACHINE#m" } };
    await db.get("local", key, true);
    const units = await meterReads(async (readUnits) => {
      await Promise.all([db.get("local", key, true), db.getMany("local", [key], true, ["sk"]), db.query("local", partition, { consistent: true }), db.queryIndex("local", "local-sessions", partition, {})]);
      return readUnits();
    });
    expect(units).toBe(8.5);
    for (const command of sent as { input: unknown }[]) expect(command.input).toMatchObject({ ReturnConsumedCapacity: "TOTAL" });
  });

  it("getMany は鍵が無ければ何も送らない", async () => {
    const { sent, client } = fakeClient();
    expect(await createDb(client, NAMES).getMany("local", [], true, ["sk"])).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("query は鍵の条件と強い整合と上限を渡す", async () => {
    const { sent, client } = fakeClient(() => ({ Items: [{ pk: "TEAM#t", sk: "SEAT#u" }] }));
    const db = createDb(client, NAMES);
    const page = await db.query("teams", { partition: { column: "pk", value: "TEAM#t" }, sort: { column: "sk", op: "begins_with", value: "SEAT#" } }, { consistent: true, limit: 50 });
    expect(page).toEqual({ items: [{ pk: "TEAM#t", sk: "SEAT#u" }], lastKey: null });
    expect(inputOf(sent[0], QueryCommand)).toEqual({
      TableName: "acme-dev-db-teams",
      KeyConditionExpression: "#kp = :kp AND begins_with(#ks, :ks)",
      ExpressionAttributeNames: { "#kp": "pk", "#ks": "sk" },
      ExpressionAttributeValues: { ":kp": "TEAM#t", ":ks": "SEAT#" },
      ConsistentRead: true,
      ReturnConsumedCapacity: "TOTAL",
      Limit: 50,
    });
  });

  it("queryIndex は索引の名前と索引の鍵の列を渡し、強い整合の読みを持たない", async () => {
    const { sent, client } = fakeClient(() => ({ Items: [] }));
    const db = createDb(client, NAMES);
    await db.queryIndex("teams", "user-seats", { partition: { column: "user_id", value: "usr_x" } }, {});
    const input = inputOf(sent[0], QueryCommand);
    expect(input).toMatchObject({ TableName: "acme-dev-db-teams", IndexName: "user-seats", KeyConditionExpression: "#kp = :kp", ExpressionAttributeNames: { "#kp": "user_id" } });
    expect(input).not.toHaveProperty("ConsistentRead");
  });

  const NEW_INDEX = ["local", "container-sessions", { partition: { column: "container_id", value: "dev-0" } }, {}] as const;

  it("queryNewIndex は、読める索引なら queryIndex と同じ頁を返す", async () => {
    const { sent, client } = fakeClient(() => ({ Items: [{ pk: "p" }] }));
    expect(await createDb(client, NAMES).queryNewIndex(...NEW_INDEX)).toEqual({ items: [{ pk: "p" }], lastKey: null });
    expect(inputOf(sent[0], QueryCommand)).toMatchObject({ TableName: "acme-dev-db-local", IndexName: "container-sessions" });
  });

  it("queryNewIndex は、埋めている途中の索引を断る応答（ValidationException）で null を返し、ログに出す索引の名前を残す", async () => {
    const { client } = fakeClient(() => Object.assign(new Error("filling"), { name: "ValidationException" }));
    const read = await meterReads(async () => ({ page: await createDb(client, NAMES).queryNewIndex(...NEW_INDEX), warning: readWarningOf(0) }));
    expect(read).toEqual({ page: null, warning: { unreadable_indexes: ["container-sessions"] } });
  });

  it("後から足した索引を queryIndex で読むコードは、型の検査で落ちる", () => {
    const db = createDb(fakeClient().client, NAMES);
    // @ts-expect-error 埋めている間の読み方を持たない読みなので、受けない
    const read = () => db.queryIndex(...NEW_INDEX);
    expect(read).toBeTypeOf("function");
  });

  it("queryNewIndex は、ほかの失敗をそのまま投げる", async () => {
    const { client } = fakeClient(() => Object.assign(new Error("slow down"), { name: "ThrottlingException" }));
    await expect(createDb(client, NAMES).queryNewIndex(...NEW_INDEX)).rejects.toMatchObject({ name: "ThrottlingException" });
  });

  it("scan は Limit・ExclusiveStartKey・ConsistentRead を渡し、続きの鍵を RowKey で返す", async () => {
    const { sent, client } = fakeClient(() => ({ Items: [], LastEvaluatedKey: { pk: "USER#u", sk: "USER" } }));
    const db = createDb(client, NAMES);
    const page = await db.scan("users", { limit: 100, startKey: { pk: "USER#a", sk: "USER" }, consistent: true });
    expect(page.lastKey).toEqual({ pk: "USER#u", sk: "USER" });
    expect(inputOf(sent[0], ScanCommand)).toEqual({ TableName: "acme-dev-db-users", Limit: 100, ConsistentRead: true, ExclusiveStartKey: { pk: "USER#a", sk: "USER" } });
  });

  it("scan の startKey が null なら ExclusiveStartKey を渡さず、終わりは null", async () => {
    const { sent, client } = fakeClient(() => ({ Items: [] }));
    const db = createDb(client, NAMES);
    expect((await db.scan("idempotency", { limit: 10, startKey: null, consistent: false })).lastKey).toBeNull();
    expect(inputOf(sent[0], ScanCommand)).not.toHaveProperty("ExclusiveStartKey");
  });

  it("transactWrite は件ごとに表の名前と条件式を持った TransactWriteCommand を送る", async () => {
    const { sent, client } = fakeClient();
    const db = createDb(client, NAMES);
    const put = putIfAbsent({ table: "events", item: { pk: "PROJECT#p#LANE#l", sk: "SEQ#1", schema_version: 1, kind: "x" }, onConflict: "return_existing" });
    const incarnation = "3f2b6c1e-8a4d-4f7b-9c2e-1d5a7b9e0f13";
    await db.transactWrite([
      put,
      replaceIfVersion({
        table: "projects",
        item: { pk: "PROJECT#p", sk: "MESSAGE#s", schema_version: 1, state: "stopped" },
        version: 2,
        incarnation,
        expect: { version: { kind: "value", value: 2 }, incarnation: { kind: "value", value: incarnation } },
        onConflict: "version_mismatch",
      }),
      deleteIfVersion({ table: "users", key: { pk: "USER#u", sk: "LOGIN#google#s" }, expect: { version: { kind: "value", value: 1 }, incarnation: { kind: "absent" } }, onConflict: "version_mismatch" }),
    ]);
    expect(inputOf(sent[0], TransactWriteCommand)).toEqual({
      TransactItems: [
        {
          Put: {
            TableName: "acme-dev-db-events",
            Item: { pk: "PROJECT#p#LANE#l", sk: "SEQ#1", schema_version: 1, kind: "x", incarnation: put.item?.["incarnation"] },
            ConditionExpression: "attribute_not_exists(#n0)",
            ExpressionAttributeNames: { "#n0": "pk" },
          },
        },
        {
          Put: {
            TableName: "acme-dev-db-projects",
            Item: { pk: "PROJECT#p", sk: "MESSAGE#s", schema_version: 1, state: "stopped", version: 3, incarnation },
            ConditionExpression: "(attribute_exists(#n0) AND #n1 = :v0 AND #n2 = :v1)",
            ExpressionAttributeNames: { "#n0": "pk", "#n1": "version", "#n2": "incarnation" },
            ExpressionAttributeValues: { ":v0": 2, ":v1": incarnation },
          },
        },
        {
          Delete: {
            TableName: "acme-dev-db-users",
            Key: { pk: "USER#u", sk: "LOGIN#google#s" },
            ConditionExpression: "(attribute_exists(#n0) AND #n1 = :v0 AND attribute_not_exists(#n2))",
            ExpressionAttributeNames: { "#n0": "pk", "#n1": "version", "#n2": "incarnation" },
            ExpressionAttributeValues: { ":v0": 1 },
          },
        },
      ],
      ReturnConsumedCapacity: "TOTAL",
    });
  });

  const auditPut = () => putIfAbsent({ table: "audit", item: { pk: "AUDIT#2026-11-21", sk: "2026-11-21T00:00:00.000Z#aud_1", schema_version: 1 }, onConflict: "fail" });
  const markRead = (): TransactItem => ({ table: "local", op: "update", key: { pk: "USER#u", sk: "LOCAL_READ" }, update: [{ kind: "set", path: "read_at", value: "t2" }], condition: cond.eq("read_at", "t1"), onConflict: "fail" });
  const checkFailed = (attempts: number) => new ConditionalCheckFailedException({ message: "failed", $metadata: { attempts } });

  it("writeOne は 1 行の命令で、transactWrite と同じ条件と値を送る", async () => {
    const { sent, client } = fakeClient();
    const db = createDb(client, NAMES);
    await db.writeOne(auditPut());
    await db.writeOne(markRead());
    await db.writeOne({ table: "local", op: "delete", key: { pk: "MACHINE#m", sk: "HANDOFF#h" }, condition: cond.exists("pk"), onConflict: "fail" });
    const single = { ReturnConsumedCapacity: "TOTAL" };
    expect(inputOf(sent[0], PutCommand)).toEqual({ ...single, TableName: "acme-dev-db-audit", Item: auditPut().item, ConditionExpression: "attribute_not_exists(#n0)", ExpressionAttributeNames: { "#n0": "pk" } });
    expect(inputOf(sent[1], UpdateCommand)).toEqual({
      ...single,
      TableName: "acme-dev-db-local",
      Key: { pk: "USER#u", sk: "LOCAL_READ" },
      UpdateExpression: "SET #n0 = :v1",
      ConditionExpression: "#n0 = :v0",
      ExpressionAttributeNames: { "#n0": "read_at" },
      ExpressionAttributeValues: { ":v0": "t1", ":v1": "t2" },
    });
    expect(inputOf(sent[2], DeleteCommand)).toEqual({ ...single, TableName: "acme-dev-db-local", Key: { pk: "MACHINE#m", sk: "HANDOFF#h" }, ConditionExpression: "attribute_exists(#n0)", ExpressionAttributeNames: { "#n0": "pk" } });
  });

  it("writeOne は照らしだけの件を送らない", async () => {
    const { sent, client } = fakeClient();
    await expect(createDb(client, NAMES).writeOne({ ...markRead(), op: "check" })).rejects.toBeInstanceOf(WriteSpecError);
    expect(sent).toEqual([]);
  });

  it("SDK が送り直した後に操作の記録の条件が外れたら、前の送りで書けていたとみなす。ほかの行と、1 回目の外れは、外れのまま返す", async () => {
    const outcomeOf = (item: TransactItem, attempts: number) => writeOne(createDb(fakeClient(() => checkFailed(attempts)).client, NAMES), item);
    expect(await outcomeOf(auditPut(), 2)).toEqual({ ok: true });
    expect(await outcomeOf(auditPut(), 1)).toEqual({ ok: false, failed: [{ index: 0, onConflict: "fail" }] });
    expect(await outcomeOf(markRead(), 2)).toEqual({ ok: false, failed: [{ index: 0, onConflict: "fail" }] });
  });

  it("書いた量をテーブルごとに足し、行の種類ごとの見積もりを添える。大きさの分からない更新は、応答の量の残りを受け持つ", async () => {
    const { client } = fakeClient((command) =>
      command instanceof TransactWriteCommand
        ? { ConsumedCapacity: [{ TableName: "acme-dev-db-local", CapacityUnits: 66 }, { TableName: "acme-dev-db-audit", CapacityUnits: 2 }] }
        : { ConsumedCapacity: { TableName: "acme-dev-db-local", CapacityUnits: 1 } },
    );
    const db = createDb(client, NAMES);
    const chunk = putIfAbsent({ table: "local", item: { pk: "MACHINE#mch_1", sk: "CHUNK#ses_1", schema_version: 1, text: "x".repeat(3 * 1024) }, onConflict: "fail" });
    const machine: TransactItem = { ...markRead(), key: { pk: "USER#u", sk: "MACHINE#mch_1" }, marks: [] };
    await db.writeOne(markRead());
    const written = await meterReads(async () => {
      await db.transactWrite([chunk, machine, auditPut()]);
      await db.writeOne(markRead());
      return writtenOf();
    });
    expect(written).toEqual({ write_units: 69, write_tables: { local: 67, audit: 2 }, write_rows: { local: { CHUNK: 8, MACHINE: 58, LOCAL_READ: 1 }, audit: { AUDIT: 2 } } });
  });

  it("JSON にできない大きい整数を書いても、済んだ書き込みを失敗にしない", async () => {
    const { client } = fakeClient(() => ({ ConsumedCapacity: { CapacityUnits: 1 } }));
    const item: TransactItem = { ...markRead(), update: [{ kind: "set", path: "read_at", value: 1n }] };
    await expect(meterReads(() => createDb(client, NAMES).writeOne(item))).resolves.toBeUndefined();
  });
});

// 表は課題ごとにスタックへ足すので、まだ無い表の名前は空で渡る。触れた操作だけが失敗し、ほかの表は使える
describe("createDb の名前の無い表", () => {
  const PARTIAL = { ...NAMES, projects: "", notices: "" } as TableNames;

  it("名前の無い表の get・query・queryIndex・scan・writeOne は TableNamesMissing を投げ、クライアントへ送らない", async () => {
    const { sent, client } = fakeClient();
    const db = createDb(client, PARTIAL);
    const calls = [
      () => db.get("projects", { pk: "p", sk: "s" }, true),
      () => db.query("projects", { partition: { column: "pk", value: "p" } }, { consistent: true }),
      () => db.queryIndex("notices", "digest-pending", { partition: { column: "digest_pending", value: "1" } }, {}),
      () => db.scan("projects", { limit: 1, consistent: false, startKey: null }),
      () => db.writeOne(putIfAbsent({ table: "projects", item: { pk: "p", sk: "s", schema_version: 1 }, onConflict: "fail" })),
    ];
    for (const call of calls) await expect(call()).rejects.toMatchObject({ name: "TableNamesMissing" });
    expect(sent).toEqual([]);
  });

  it("transactWrite は名前の無い表を 1 件でも含めば TableNamesMissing を投げ、何も送らない", async () => {
    const { sent, client } = fakeClient();
    const db = createDb(client, PARTIAL);
    const put = (table: "users" | "projects") => putIfAbsent({ table, item: { pk: "p", sk: "s", schema_version: 1 }, onConflict: "return_existing" });
    await expect(db.transactWrite([put("users"), put("projects")])).rejects.toMatchObject({ name: "TableNamesMissing" });
    expect(sent).toEqual([]);
  });

  it("名前のある表はそのまま使える", async () => {
    const { sent, client } = fakeClient(() => ({}));
    const db = createDb(client, PARTIAL);
    expect(await db.get("users", { pk: "u", sk: "USER" }, true)).toBeNull();
    expect(inputOf(sent[0], GetCommand)).toMatchObject({ TableName: "acme-dev-db-users" });
  });
});

describe("dynamoDocumentClient", () => {
  it("実行環境ごとに 1 つのクライアントを返す", () => {
    expect(dynamoDocumentClient()).toBe(dynamoDocumentClient());
  });
});

// query と queryIndex の Limit・ExclusiveStartKey・ScanIndexForward の組み立て（I-003 の共通化の前に振る舞いを固定する）
describe("createDb の query・queryIndex の頁の選択肢", () => {
  const KEY_COND = { partition: { column: "pk", value: "PROJECT#p" } } as const;
  const variants = [
    {
      name: "query",
      run: (db: ReturnType<typeof createDb>, opts: Parameters<ReturnType<typeof createDb>["queryIndex"]>[3]) => db.query("events", KEY_COND, { ...opts, consistent: false }),
      base: { TableName: "acme-dev-db-events", KeyConditionExpression: "#kp = :kp", ExpressionAttributeNames: { "#kp": "pk" }, ExpressionAttributeValues: { ":kp": "PROJECT#p" }, ConsistentRead: false, ReturnConsumedCapacity: "TOTAL" },
    },
    {
      name: "queryIndex",
      run: (db: ReturnType<typeof createDb>, opts: Parameters<ReturnType<typeof createDb>["queryIndex"]>[3]) => db.queryIndex("events", "waiting", KEY_COND, opts),
      base: { TableName: "acme-dev-db-events", IndexName: "waiting", KeyConditionExpression: "#kp = :kp", ExpressionAttributeNames: { "#kp": "pk" }, ExpressionAttributeValues: { ":kp": "PROJECT#p" }, ReturnConsumedCapacity: "TOTAL" },
    },
  ] as const;

  for (const variant of variants) {
    describe(variant.name, () => {
      it("選択肢が空なら Limit・ExclusiveStartKey・ScanIndexForward を渡さない", async () => {
        const { sent, client } = fakeClient(() => ({}));
        await variant.run(createDb(client, NAMES), {});
        expect(inputOf(sent[0], QueryCommand)).toEqual(variant.base);
      });

      it("limit・startKey・descending をそろえて渡す", async () => {
        const { sent, client } = fakeClient(() => ({ Items: [] }));
        await variant.run(createDb(client, NAMES), { limit: 25, startKey: { pk: "PROJECT#p", sk: "SEQ#9" }, descending: true });
        expect(inputOf(sent[0], QueryCommand)).toEqual({ ...variant.base, Limit: 25, ExclusiveStartKey: { pk: "PROJECT#p", sk: "SEQ#9" }, ScanIndexForward: false });
      });

      it("limit が 0 でも Limit を渡す", async () => {
        const { sent, client } = fakeClient(() => ({ Items: [] }));
        await variant.run(createDb(client, NAMES), { limit: 0 });
        expect(inputOf(sent[0], QueryCommand)).toEqual({ ...variant.base, Limit: 0 });
      });

      it("startKey が null なら ExclusiveStartKey を渡さない", async () => {
        const { sent, client } = fakeClient(() => ({ Items: [] }));
        await variant.run(createDb(client, NAMES), { startKey: null });
        expect(inputOf(sent[0], QueryCommand)).not.toHaveProperty("ExclusiveStartKey");
      });

      it("startKey は写しを渡し、呼び手の物をそのまま渡さない", async () => {
        const { sent, client } = fakeClient(() => ({ Items: [] }));
        const startKey = { pk: "PROJECT#p", sk: "SEQ#3", kind: "x" };
        await variant.run(createDb(client, NAMES), { startKey });
        const passed = inputOf(sent[0], QueryCommand)["ExclusiveStartKey"];
        expect(passed).toEqual(startKey);
        expect(passed).not.toBe(startKey);
      });

      it("descending が false なら ScanIndexForward を渡さない", async () => {
        const { sent, client } = fakeClient(() => ({ Items: [] }));
        await variant.run(createDb(client, NAMES), { descending: false });
        expect(inputOf(sent[0], QueryCommand)).not.toHaveProperty("ScanIndexForward");
      });

      it("Items と LastEvaluatedKey をそのまま返し、無ければ空と null", async () => {
        const lastKey = { pk: "PROJECT#p", sk: "SEQ#2", kind: "x" };
        const { client } = fakeClient(() => ({ Items: [{ pk: "PROJECT#p", sk: "SEQ#1" }], LastEvaluatedKey: lastKey }));
        expect(await variant.run(createDb(client, NAMES), { limit: 1 })).toEqual({ items: [{ pk: "PROJECT#p", sk: "SEQ#1" }], lastKey });
        const empty = fakeClient(() => ({}));
        expect(await variant.run(createDb(empty.client, NAMES), {})).toEqual({ items: [], lastKey: null });
      });
    });
  }
});

// 本物の文書のクライアントで、値の変換から送る手前までを通す。通信の代わりに、つながらない誤りを返す
describe("書く値の変換の失敗", () => {
  const setup = () => {
    let requests = 0;
    const handle = async () => {
      requests += 1;
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    };
    const raw = new DynamoDBClient({ region: "us-west-2", credentials: { accessKeyId: "acme", secretAccessKey: "acme" }, maxAttempts: 1, requestHandler: { handle } as never });
    const lines: string[] = [];
    const log = createLogger({ request_id: "req-1", fn: "x", endpoint: "x" }, (line) => lines.push(line));
    return { db: createDb(DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } }), NAMES), log, lines, requests: () => requests };
  };
  const row = (value: unknown) => putIfAbsent({ table: "events", item: { pk: "EVENT#1", sk: "EVENT", schema_version: 1, value }, onConflict: "fail" });

  it("扱えない大きさの数は、送らずに WriteConversionError にし、値をログに出さない", async () => {
    const at = setup();
    const error = await writeAtomically(at.db, [row(2 ** 60)], at.log).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WriteConversionError);
    expect(at.requests()).toBe(0);
    expect(JSON.parse(at.lines.at(-1) ?? "")).toMatchObject({ level: "error", msg: "書き込む値を変換できない", class: "rejected", error: "WriteConversionError" });
    expect(at.lines.join("")).not.toContain(String(2 ** 60));
    await expect(at.db.writeOne(row(2 ** 60))).rejects.toBeInstanceOf(WriteConversionError);
  });

  it("変換を終えて送った後の失敗は、届かない失敗のままにする", async () => {
    const at = setup();
    await expect(writeAtomically(at.db, [row(1)], at.log)).rejects.toBeInstanceOf(WriteUnavailableError);
    expect(at.requests()).toBe(1);
  });
});
