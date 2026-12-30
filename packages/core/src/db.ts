import { ConditionalCheckFailedException, DynamoDBClient, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { BatchGetCommand, DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import type { SettledIndex } from "@nd-factory/contracts/tables";
import { withMarks } from "./change-marks.ts";
import { checkAuditAppendOnly, expressionsOf, TRANSACT_MAX_ITEMS, WriteConversionError, WriteSpecError, type TransactItem } from "./conditional-write.ts";
import { awsClient } from "./outbound.ts";
import { addReadUnits, addWrites, noteUnreadableIndex } from "./read-meter.ts";

// Db のポートと、DynamoDB の文書のクライアントで満たす実装。条件式は conditional-write の expressionsOf だけが書き出す

// 表の用途（docs/nd-factory/detail/database.md の「サービスのテーブル」）。実際の名前は起点が環境変数から TableNames で渡す
export const TABLE_PURPOSES = ["users", "teams", "projects", "sprints", "events", "decisions", "notices", "usage", "audit", "idempotency", "local", "secrets", "saas", "connectors"] as const;

export type TableName = (typeof TABLE_PURPOSES)[number];

// 表の名前。表は課題ごとにスタックへ足すので、まだ無い表は空の名前で渡る（createDb がその表へ触れる操作だけを断る）
export type TableNames = Readonly<Record<TableName, string>>;

// 名前の無い（まだスタックに無い）表へ触れた。表へは送らず、振り分けが 503 にする
export class TableNamesMissing extends Error {
  override name = "TableNamesMissing";
  constructor(table: TableName) {
    super(`表 ${table} の名前が無い`);
  }
}

function tableNameOf(names: TableNames, table: TableName): string {
  const name = names[table];
  if (name === "") throw new TableNamesMissing(table);
  return name;
}

// 行の鍵。区切りの鍵だけの表（冪等の鍵）は sk が null
export type RowKey = { readonly pk: string; readonly sk: string | null };

// 書く行。どの行も区切りの鍵と形の版を持つ（docs/nd-factory/detail/database.md の「サービスのテーブル」）
export type Row = { readonly pk: string; readonly sk?: string; readonly schema_version: number; readonly [column: string]: unknown };

// 読んだ行
export type StoredRow = Readonly<Record<string, unknown>>;

export type SortCondition =
  | { readonly op: "=" | "<" | "<=" | ">" | ">="; readonly value: string | number }
  | { readonly op: "begins_with"; readonly value: string }
  | { readonly op: "between"; readonly low: string | number; readonly high: string | number };

// 鍵の条件。表の本体は pk・sk、索引はその索引の鍵の列を名前で渡す
export type KeyCondition = {
  readonly partition: { readonly column: string; readonly value: string | number };
  readonly sort?: { readonly column: string } & SortCondition;
};

export type QueryOptions = {
  readonly limit?: number;
  readonly startKey?: StoredRow | null;
  readonly descending?: boolean;
};

export type Page = { readonly items: StoredRow[]; readonly lastKey: StoredRow | null };

export type ScanOptions = { readonly limit: number; readonly startKey: RowKey | null; readonly consistent: boolean };

export type Db = {
  get(table: TableName, key: RowKey, consistent: boolean): Promise<StoredRow | null>;
  // 重なりの無い鍵の行を、columns の列だけまとめて読む。無い行は返さず、並びは決まらない。1 行ずつの get より、要求の数だけ CPU の時間が減る
  getMany(table: TableName, keys: readonly RowKey[], consistent: boolean, columns: readonly string[]): Promise<StoredRow[]>;
  query(table: TableName, keyCond: KeyCondition, opts: QueryOptions & { readonly consistent: boolean }): Promise<Page>;
  // 索引は結果整合で、候補を出すだけに使う（決定 14）。強い整合の読みを持たない
  queryIndex(table: TableName, index: SettledIndex, keyCond: KeyCondition, opts: QueryOptions): Promise<Page>;
  // 後から足した索引を読む。埋め終わるまで（反映の後の数分）は null を返すので、呼び手は索引を使わない読み方に替える
  queryNewIndex(table: TableName, index: string, keyCond: KeyCondition, opts: QueryOptions): Promise<Page | null>;
  // 表の移しと片付けが使う（API の要求の処理は使わない。api-fn の権限に Scan は無い）
  scan(table: TableName, opts: ScanOptions): Promise<{ readonly items: StoredRow[]; readonly lastKey: RowKey | null }>;
  // 1 つのトランザクションで書く。番号を進める行があれば、変化の印の行も足す（change-marks.ts の withMarks）。足した後の件数が 100 を超えると投げる。条件の外れと衝突は SDK の TransactionCanceledException のまま投げる（訳しは writeAtomically）。
  // 記録の表への追記でない件（更新・削除・照らし・条件の無い上書き）があれば送らずに AuditAppendOnlyError を投げる
  transactWrite(items: readonly TransactItem[]): Promise<void>;
  // 1 行だけを条件つきで書く（足す・更新・削除）。1 行はそれだけで全部か無しかに決まるので、2 倍の費用がかかるトランザクションにしない。
  // 変化の印の番号を進める行だけは、印の行と 1 つのトランザクションで書く。どちらで書いても失敗の名前は同じである。
  // 条件の外れと衝突は SDK の ConditionalCheckFailedException・TransactionConflictException のまま投げる（訳しは conditional-write の writeOne）。
  // 記録の表の扱いは transactWrite と同じ
  writeOne(item: TransactItem): Promise<void>;
};

function keyOf(key: RowKey): Record<string, string> {
  return key.sk === null ? { pk: key.pk } : { pk: key.pk, sk: key.sk };
}

function rowKeyOf(raw: Record<string, unknown> | undefined): RowKey | null {
  if (raw === undefined) return null;
  const pk = raw["pk"];
  const sk = raw["sk"];
  if (typeof pk !== "string") return null;
  return { pk, sk: typeof sk === "string" ? sk : null };
}

function keyConditionOf(keyCond: KeyCondition): { KeyConditionExpression: string; ExpressionAttributeNames: Record<string, string>; ExpressionAttributeValues: Record<string, unknown> } {
  const names: Record<string, string> = { "#kp": keyCond.partition.column };
  const values: Record<string, unknown> = { ":kp": keyCond.partition.value };
  let expression = "#kp = :kp";
  const sort = keyCond.sort;
  if (sort !== undefined) {
    names["#ks"] = sort.column;
    if (sort.op === "begins_with") {
      values[":ks"] = sort.value;
      expression += " AND begins_with(#ks, :ks)";
    } else if (sort.op === "between") {
      values[":kl"] = sort.low;
      values[":kh"] = sort.high;
      expression += " AND #ks BETWEEN :kl AND :kh";
    } else {
      values[":ks"] = sort.value;
      expression += ` AND #ks ${sort.op} :ks`;
    }
  }
  return { KeyConditionExpression: expression, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

// 読みの頁の指定（件数の上限・続きの鍵・逆順）。query と queryIndex で共用する
function pageOptionsOf(opts: QueryOptions): { Limit?: number; ExclusiveStartKey?: Record<string, unknown>; ScanIndexForward?: false } {
  return {
    ...(opts.limit === undefined ? {} : { Limit: opts.limit }),
    ...(opts.startKey == null ? {} : { ExclusiveStartKey: { ...opts.startKey } }),
    ...(opts.descending === true ? { ScanIndexForward: false as const } : {}),
  };
}

type TransactWriteItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

// 条件が外れた件は行を返させない（行の値をログや例外に運ばない）
function transactItemOf(item: TransactItem, names: TableNames): TransactWriteItem {
  const TableName = tableNameOf(names, item.table);
  const Key = keyOf(item.key);
  switch (item.op) {
    case "put": {
      if (item.item === undefined) throw new TypeError("put の書き込みに行が無い");
      return { Put: { TableName, Item: { ...item.item }, ...expressionsOf(item.condition) } };
    }
    case "update": {
      if (item.update === undefined) throw new TypeError("update の書き込みに更新が無い");
      return { Update: { TableName, Key, ...expressionsOf(item.condition, item.update) } };
    }
    case "delete":
      return { Delete: { TableName, Key, ...expressionsOf(item.condition) } };
    case "check":
      return { ConditionCheck: { TableName, Key, ...expressionsOf(item.condition) } };
  }
}

type Handler = (args: unknown) => Promise<unknown>;
type RelativeStack = { addRelativeTo(middleware: (next: Handler) => Handler, options: { name: string; relation: "before" | "after"; toMiddleware: string; override: true }): void };

// 書き込みの命令に、値の変換（SDK の DocumentMarshall）だけの失敗を見分ける段を足す。SDK は変換の失敗を名前の無い Error で投げ、届かない失敗と区別できない
function markConversion<C extends TransactWriteCommand | PutCommand | UpdateCommand | DeleteCommand>(command: C): C {
  let converted = false;
  const stack = command.middlewareStack as unknown as RelativeStack;
  stack.addRelativeTo(
    (next) => async (args) => {
      converted = false;
      try {
        return await next(args);
      } catch (error) {
        throw converted ? error : new WriteConversionError("書く値を変換できない", { cause: error });
      }
    },
    { name: "ConversionGuard", relation: "before", toMiddleware: "DocumentMarshall", override: true },
  );
  stack.addRelativeTo(
    (next) => async (args) => {
      converted = true;
      return next(args);
    },
    { name: "ConversionDone", relation: "after", toMiddleware: "DocumentMarshall", override: true },
  );
  return command;
}

// 応答に、使った読み取り単位か書き込み単位を付けさせる（費用は変わらない）
const METERED = { ReturnConsumedCapacity: "TOTAL" } as const;

// 1 回のまとめての読みで渡せる鍵の数（DynamoDB の上限）
const BATCH_GET_MAX = 100;

/**
 * 後から足した索引の読みで、DynamoDB が要求を断ったら（ValidationException）null にする。埋めている途中の索引の読みは、この名前で断られる。
 * 例外の文は、起きたときに記録に残らず確かめられていないので、見分けに使わない。索引の誤りで断られ続けても気づけるよう、要求の終わりのログに索引の名前を残す
 */
export async function nullWhileFilling(index: string, read: () => Promise<Page>): Promise<Page | null> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "ValidationException") throw error;
    noteUnreadableIndex(index);
    return null;
  }
}

// 操作の記録を SDK が送り直した後の条件の外れか。トランザクションは送り直しても 1 回だけ書かれるが、1 行の書き込みは、応答を失った前の送りで書けた行に当たって外れる。
// 記録の ID は記録ごとに新しいので、当たった行は自分が書いた行である。ほかの行は、並んだ書き手の行と見分けられないので外れのまま返す
function isOwnAudit(item: TransactItem, error: unknown): boolean {
  if (item.table !== "audit" || !(error instanceof ConditionalCheckFailedException)) return false;
  return (error.$metadata.attempts ?? 1) > 1;
}

// 1 件の書き込みを印の行と一緒に送って断られたとき、条件の外れと衝突を、1 行の書き込みと同じ名前の失敗にする。
// ほかの取り消し（呼びすぎなど）は、SDK が繰り返さないトランザクションのまま返し、writeOne に繰り返させる
function singleFailureOf(error: unknown): unknown {
  if (!(error instanceof TransactionCanceledException)) return error;
  const codes = new Set(error.CancellationReasons?.map(({ Code }) => Code ?? "None").filter((code) => code !== "None"));
  if (codes.has("ConditionalCheckFailed")) return new ConditionalCheckFailedException({ message: error.message, $metadata: error.$metadata });
  if (codes.size === 1 && codes.has("TransactionConflict")) return Object.assign(new Error(error.message, { cause: error }), { name: "TransactionConflictException" });
  return error;
}

export function createDb(client: DynamoDBDocumentClient, names: TableNames): Db {
  // 表か索引の 1 頁を読み、読んだ量を数える。only は、読む先ごとに違う指定
  const queryPage = async (table: TableName, keyCond: KeyCondition, opts: QueryOptions, only: { ConsistentRead: boolean } | { IndexName: string }): Promise<Page> => {
    const out = await client.send(new QueryCommand({ TableName: tableNameOf(names, table), ...only, ...keyConditionOf(keyCond), ...pageOptionsOf(opts), ...METERED }));
    addReadUnits(out.ConsumedCapacity?.CapacityUnits);
    return { items: out.Items ?? [], lastKey: out.LastEvaluatedKey ?? null };
  };
  const sendOne = async ({ Put, Update, Delete }: TransactWriteItem) => {
    if (Put !== undefined) return await client.send(markConversion(new PutCommand({ ...Put, ...METERED })));
    if (Update !== undefined) return await client.send(markConversion(new UpdateCommand({ ...Update, ...METERED })));
    if (Delete !== undefined) return await client.send(markConversion(new DeleteCommand({ ...Delete, ...METERED })));
    throw new WriteSpecError("照らしだけの件は 1 行の書き込みにできない");
  };
  const sendAll = async (items: readonly TransactItem[]): Promise<void> => {
    if (items.length > TRANSACT_MAX_ITEMS) throw new WriteSpecError(`変化の印の行を足した書き込みが ${TRANSACT_MAX_ITEMS} 件を越える: ${items.length}`);
    // 件を組み終えてから送る。名前の無い表を 1 件でも含めば、何も送らずに投げる
    const TransactItems = items.map((item) => transactItemOf(item, names));
    const out = await client.send(markConversion(new TransactWriteCommand({ TransactItems, ...METERED })));
    for (const used of out.ConsumedCapacity ?? []) addWrites(items.filter((item) => names[item.table] === used.TableName), used.CapacityUnits, 2);
  };
  return {
    async get(table, key, consistent) {
      const out = await client.send(new GetCommand({ TableName: tableNameOf(names, table), Key: keyOf(key), ConsistentRead: consistent, ...METERED }));
      addReadUnits(out.ConsumedCapacity?.CapacityUnits);
      return out.Item ?? null;
    },
    async getMany(table, keys, consistent, columns) {
      const TableName = tableNameOf(names, table);
      const shared = {
        ConsistentRead: consistent,
        ProjectionExpression: columns.map((_, i) => `#c${i}`).join(", "),
        ExpressionAttributeNames: Object.fromEntries(columns.map((column, i) => [`#c${i}`, column])),
      };
      const read = async (batch: readonly RowKey[]): Promise<StoredRow[]> => {
        const rows: StoredRow[] = [];
        let Keys: Record<string, unknown>[] = batch.map(keyOf);
        // 応答の大きさの上限などで残った鍵を読み直す。1 件も読めない回は DynamoDB が例外にするので、必ず減る
        while (Keys.length > 0) {
          const out = await client.send(new BatchGetCommand({ RequestItems: { [TableName]: { ...shared, Keys } }, ...METERED }));
          for (const used of out.ConsumedCapacity ?? []) addReadUnits(used.CapacityUnits);
          rows.push(...(out.Responses?.[TableName] ?? []));
          Keys = out.UnprocessedKeys?.[TableName]?.Keys ?? [];
        }
        return rows;
      };
      const batches = Array.from({ length: Math.ceil(keys.length / BATCH_GET_MAX) }, (_, i) => keys.slice(i * BATCH_GET_MAX, (i + 1) * BATCH_GET_MAX));
      return (await Promise.all(batches.map(read))).flat();
    },
    query: (table, keyCond, opts) => queryPage(table, keyCond, opts, { ConsistentRead: opts.consistent }),
    // 索引は整合の読みを持たないので、ConsistentRead を送らない
    queryIndex: (table, index, keyCond, opts) => queryPage(table, keyCond, opts, { IndexName: index }),
    queryNewIndex: (table, index, keyCond, opts) => nullWhileFilling(index, () => queryPage(table, keyCond, opts, { IndexName: index })),
    async scan(table, opts) {
      const out = await client.send(
        new ScanCommand({
          TableName: tableNameOf(names, table),
          Limit: opts.limit,
          ConsistentRead: opts.consistent,
          ...(opts.startKey === null ? {} : { ExclusiveStartKey: keyOf(opts.startKey) }),
        }),
      );
      return { items: out.Items ?? [], lastKey: rowKeyOf(out.LastEvaluatedKey) };
    },
    async transactWrite(items) {
      // writeAtomically を通らずに呼ばれても、記録の表の書き換え・消し・上書きを送らない（I9）
      checkAuditAppendOnly(items);
      await sendAll(withMarks(items));
    },
    async writeOne(item) {
      checkAuditAppendOnly([item]);
      const marked = withMarks([item]);
      if (marked.length > 1) {
        try {
          return await sendAll(marked);
        } catch (error) {
          throw singleFailureOf(error);
        }
      }
      try {
        const out = await sendOne(transactItemOf(item, names));
        addWrites([item], out.ConsumedCapacity?.CapacityUnits, 1);
      } catch (error) {
        if (!isOwnAudit(item, error)) throw error;
      }
    },
  };
}

// 文書のクライアントは実行環境ごとに 1 つ。下の DynamoDBClient は awsClient が方針 dynamodb で 1 つだけ作り、文書のクライアントはそれを包んで控える
let documentClient: DynamoDBDocumentClient | undefined;

export function dynamoDocumentClient(): DynamoDBDocumentClient {
  documentClient ??= DynamoDBDocumentClient.from(awsClient(DynamoDBClient, "dynamodb"), { marshallOptions: { removeUndefinedValues: true } });
  return documentClient;
}
