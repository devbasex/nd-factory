import { z } from "zod";
import { idOf } from "../../ids.ts";
import { machineStatus } from "../../machine-status.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, uuid } from "../common.ts";

// API と MCP から頼まれた、所有PC の測定 1 回分の受付と結果の行（MACHINE#<マシン> / MACHINE_STATUS_READ#<受付の ID>。
// docs/nd-factory/detail/machine-status.md の「1 回分を読む」）。requester は頼んだ主体で、同じ主体だけが読み直せる。
// status は測った値のまま持ち、測り終えるまで null。見せないセッションの分は、読み直すたびに今の委任の範囲で除く
export const machineStatusReadRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  read_id: uuid,
  requester: z.string().min(1),
  asked_at: utcDateTime,
  status: machineStatus.nullable(),
  expire_at: expireAt,
});
export type MachineStatusReadRow = z.infer<typeof machineStatusReadRow>;
export const MACHINE_STATUS_READ_PREFIX = "MACHINE_STATUS_READ#";
export const machineStatusReadKey = (row: Pick<MachineStatusReadRow, "machine_id" | "read_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${MACHINE_STATUS_READ_PREFIX}${row.read_id}` });
export const machineStatusReadCodec = rowCodec({ latest: { version: 1, schema: machineStatusReadRow }, writeVersion: 1, keyOf: machineStatusReadKey });
