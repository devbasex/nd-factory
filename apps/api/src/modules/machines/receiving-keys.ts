import type { ReceivingKeysListResponse } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, receivingKeyCodec, receivingKeyKey, type ReceivingKeyRow } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { verifyReceivingKey } from "@nd-factory/core/receiving-key";
import { load } from "../projects/rows.ts";
import { makesCarries, readOwnerMachines } from "./rows.ts";

// 受け取りキーの公開鍵の登録と、同じ持ち主のほかの所有PC の公開鍵の読み出し（docs/nd-factory/detail/machine-security.md の「受け取りキー」）

const readKey = (db: Db, machineId: string) => load<ReceivingKeyRow>(db, receivingKeyCodec, receivingKeyKey({ machine_id: machineId }), "local");

/** 公開鍵を登録する書き込み。このマシンの端末キーの署名でなければ null。同じマシンの要求は、マシンの行の版で 1 つずつ確定する */
export async function receivingKeyWrite(db: Db, machine: MachineRow, signedKey: string, nowIso: string): Promise<TransactItem | null> {
  if ((await verifyReceivingKey(signedKey, { machineId: machine.machine_id, fingerprint: machine.fingerprint })) === null) return null;
  const read = await readKey(db, machine.machine_id);
  const next = { machine_id: machine.machine_id, signed_key: signedKey, updated_at: nowIso };
  return read === null
    ? putIfAbsent({ table: "local", item: rowToCreate(receivingKeyCodec, { ...next, version: 1 }), onConflict: "fail" })
    : replaceRead({ table: "local", codec: receivingKeyCodec, read, next: { ...read.row, ...next }, onConflict: "fail" });
}

/** 同じ持ち主のほかの所有PC の公開鍵。登録待ち・止めた・登録を解除した PC と、まだ登録していない PC は載せない。コピーを作らないと決めた PC には、宛先を返さない */
export async function otherReceivingKeys(db: Db, machine: MachineRow): Promise<ReceivingKeysListResponse["keys"]> {
  if (!makesCarries(machine)) return [];
  const others = (await readOwnerMachines(db, machine.user_id as Id<"usr">)).filter((other) => other.state === "online" && other.machine_id !== machine.machine_id);
  const keys = await Promise.all(others.map(async ({ machine_id, fingerprint }) => ({ machine_id, fingerprint, signed_key: (await readKey(db, machine_id))?.row.signed_key })));
  return keys.flatMap(({ signed_key, ...key }) => (signed_key === undefined ? [] : [{ ...key, signed_key }]));
}
