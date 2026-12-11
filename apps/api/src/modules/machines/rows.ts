import { readRow } from "@nd-factory/contracts/row-codec";
import {
  type MachineCountRow,
  type MachineRow,
  machineCodec,
  machineCountCodec,
  machineKey,
  PURGE_PENDING,
  purgeMarkCodec,
  type PurgeMarkRow,
} from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";

// 手元のマシンの行の読み書き。マシンの行は持ち主のパーティション（USER#<持ち主>）に置き、チームの席も役割も見ない（remote.md の決定 218）

// 持ち主のマシンの数の行の鍵（USER#<持ち主> / MACHINE_COUNT）
const countKeyOf = (userId: string): RowKey => ({ pk: `USER#${userId}`, sk: "MACHINE_COUNT" });

// 作る登録待ちの行の列（schema_version と incarnation は書き手が入れる）
type NewMachine = Omit<MachineRow, "incarnation" | "schema_version">;

// マシンの行を強整合で 1 回読む。無い行と、読めない行（形が合わない版）は null（無いものとして扱う）
export async function readMachine(db: Db, userId: Id<"usr">, machineId: Id<"mch">): Promise<MachineRow | null> {
  const raw = await db.get("local", { pk: `USER#${userId}`, sk: `MACHINE#${machineId}` }, true);
  if (raw === null) return null;
  const read = readRow(machineCodec, raw);
  return read.ok ? read.row : null;
}

// 持ち主の登録を解除していないマシンの行を、強整合ですべて読む。読めない行は見せない（迷うときは見せない）
export async function readOwnerMachines(db: Db, userId: Id<"usr">): Promise<MachineRow[]> {
  const rows: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: `USER#${userId}` }, sort: { column: "sk", op: "begins_with", value: "MACHINE#" } }, { consistent: true, startKey });
    rows.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  return rows.flatMap((raw) => {
    const read = readRow(machineCodec, raw);
    return read.ok && read.row.state !== "deleted" ? [read.row] : [];
  });
}

// 持ち主のマシンの数の行を強整合で読む。無ければ null（最初の登録の前）。読めない行は投げる（数を 0 とみなして上限を抜けない）
export async function readMachineCount(db: Db, userId: Id<"usr">): Promise<MachineCountRow | null> {
  const raw = await db.get("local", countKeyOf(userId), true);
  if (raw === null) return null;
  const read = readRow(machineCountCodec, raw);
  if (!read.ok) throw new Error(`マシンの数の行を読めない（${read.reason}）`);
  return read.row;
}

export type RegisterInput = {
  readonly row: NewMachine;
  // 持ち主のマシンの数の行（読んだ値。無ければ null）
  readonly count: MachineCountRow | null;
  readonly maxMachines: number;
};

// 登録の書き込み: [マシンの行（登録待ち）を無いときだけ作る, マシンの数の行の active を 1 足す]。1 回のトランザクションで確定する。
// 数の行が無ければ active 1 の行を無いときだけ作る（外れたら、数の行を読み直して組み直す rebuild）。あれば active が上限より小さいことを条件に 1 足す
export function buildRegister(input: RegisterInput): readonly [TransactItem, TransactItem] {
  const machine = putIfAbsent({ table: "local", item: rowToCreate(machineCodec, input.row), onConflict: "fail" });
  const countKey = countKeyOf(input.row.user_id);
  const count: TransactItem =
    input.count === null
      ? putIfAbsent({ table: "local", item: rowToCreate(machineCountCodec, { version: 1, user_id: input.row.user_id, active: 1 }), onConflict: "rebuild" })
      : { table: "local", op: "update", key: countKey, update: [{ kind: "increment", path: "active", by: 1 }], condition: cond.and(cond.exists("pk"), cond.lt("active", input.maxMachines)), onConflict: "fail" };
  return [machine, count];
}

// 登録の解除の理由の種類（machines.delete の入力の 2 つに、利用者を消したときの owner_deleted を足す）
export type RemovalKind = NonNullable<MachineRow["removal_kind"]>;

// 値の有無によらず通る条件（接続の行の削除に使う。行が無くても通る）
const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

// 登録を解除する書き込み: [マシンの行を deleted にする（行の版と、解除していないことを条件にする）, 削除待ちのフラグを作る,
// 接続の行を消す, 持ち主のマシンの数を 1 引く]。1 回のトランザクションで確定する。
// フラグを作る書き込みと接続の行を消す書き込みを同じトランザクションにするので、フラグが立った後に接続の行が残らない
export function buildRetire(row: MachineRow, kind: RemovalKind, nowMs: number): readonly TransactItem[] {
  const at = new Date(nowMs).toISOString();
  const mark: Omit<PurgeMarkRow, "incarnation" | "schema_version"> = { machine_id: row.machine_id, user_id: row.user_id, deleted_at: at, purge_pending: PURGE_PENDING };
  return [
    {
      table: "local",
      op: "update",
      key: machineKey(row),
      update: [
        { kind: "set", path: "state", value: "deleted" },
        { kind: "set", path: "deleted_at", value: at },
        { kind: "set", path: "removal_kind", value: kind },
        { kind: "increment", path: "version", by: 1 },
      ],
      condition: cond.and(cond.exists("pk"), cond.eq("version", row.version), cond.ne("state", "deleted")),
      onConflict: "state_mismatch",
    },
    putIfAbsent({ table: "local", item: rowToCreate(purgeMarkCodec, mark), onConflict: "fail" }),
    { table: "local", op: "delete", key: { pk: `USER#${row.user_id}`, sk: `CONNECTION#${row.machine_id}` }, condition: ANY, onConflict: "fail" },
    // 数の行は、登録したマシンの分があるので 0 より大きい。足りなければ（行が壊れている）確定せず 503 にする
    { table: "local", op: "update", key: countKeyOf(row.user_id), update: [{ kind: "increment", path: "active", by: -1 }], condition: cond.and(cond.exists("pk"), cond.gt("active", 0)), onConflict: "fail" },
  ];
}
