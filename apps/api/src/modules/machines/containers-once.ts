import { columnsOf, type TransactItem, type Update } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";

// 1 回のハートビートの間、セッションのコンテナの行を 1 度だけ読む Db（docs/nd-factory/detail/machine-sending.md の「短い道」）

const PREFIX = "CONTAINER#";
type Rows = Map<string, StoredRow>;
type Nested = Record<string, unknown>;

/** 更新を当てた後の行。DynamoDB と同じく、足す元の値は更新の前の行から読む */
function updated(before: StoredRow, update: Update): StoredRow {
  const row = structuredClone(before) as Nested;
  const valueAt = (path: string): unknown => columnsOf(path).reduce<unknown>((value, column) => (value as Nested | undefined)?.[column], before);
  for (const action of update) {
    const columns = columnsOf(action.path);
    const leaf = columns.at(-1) ?? "";
    const parent = columns.slice(0, -1).reduce<Nested>((value, column) => value[column] as Nested, row);
    if (action.kind === "remove") delete parent[leaf];
    else if (action.kind === "increment") parent[leaf] = Number(valueAt(action.base ?? action.path) ?? action.from) + action.by;
    else if (action.ifAbsent !== true || parent[leaf] === undefined) parent[leaf] = action.value;
  }
  return row as StoredRow;
}

/** 確定した書き込みを、読んである行に当てる */
function apply(rows: Rows, { op, key, item, update }: TransactItem): void {
  const sk = key.sk ?? "";
  const before = rows.get(sk);
  if (op === "delete") rows.delete(sk);
  else if (op === "put" && item !== undefined) rows.set(sk, { ...item });
  else if (op === "update" && update !== undefined && before !== undefined) rows.set(sk, updated(before, update));
}

const isContainer = (table: string, { sk }: RowKey): boolean => table === "local" && sk?.startsWith(PREFIX) === true;

/**
 * セッションのコンテナの行を、PC の区切りごとに最初の 1 度だけ強整合で読み、後の読みへ渡す Db。
 * この Db を通した書き込みは、読んである行にも当てる。書き込みが通らなければ、ほかの書き手が変えたかもしれないので、次の読みで読み直す
 */
export function containersOnce(db: Db): Db {
  const partitions = new Map<string, Promise<Rows>>();
  const readAll = async (pk: string): Promise<Rows> => {
    const rows: Rows = new Map();
    let startKey: StoredRow | null = null;
    do {
      const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: PREFIX } }, { consistent: true, startKey });
      for (const row of page.items) rows.set(String(row["sk"]), row);
      startKey = page.lastKey;
    } while (startKey !== null);
    return rows;
  };
  const rowsOf = (pk: string): Promise<Rows> => {
    const held = partitions.get(pk) ?? readAll(pk);
    partitions.set(pk, held);
    // 読めなかった回は残さず、次の読みで読み直す
    held.catch(() => partitions.delete(pk));
    return held;
  };
  const written = async (items: readonly TransactItem[], send: () => Promise<void>): Promise<void> => {
    const touched = items.filter(({ table, op, key }) => op !== "check" && isContainer(table, key));
    try {
      await send();
    } catch (error) {
      for (const { table, key } of items) if (isContainer(table, key)) partitions.delete(key.pk);
      throw error;
    }
    for (const item of touched) {
      const rows = partitions.get(item.key.pk);
      if (rows !== undefined) apply(await rows, item);
    }
  };
  return {
    ...db,
    get: async (table, key, consistent) => (isContainer(table, key) ? ((await rowsOf(key.pk)).get(key.sk ?? "") ?? null) : db.get(table, key, consistent)),
    query: async (table, keyCond, opts) => {
      const { partition, sort } = keyCond;
      if (table !== "local" || partition.column !== "pk" || sort?.op !== "begins_with" || sort.value !== PREFIX || opts.limit !== undefined || opts.descending === true) return db.query(table, keyCond, opts);
      const rows = await rowsOf(String(partition.value));
      return { items: [...rows].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row), lastKey: null };
    },
    transactWrite: (items) => written(items, () => db.transactWrite(items)),
    writeOne: (item) => written([item], () => db.writeOne(item)),
  };
}
