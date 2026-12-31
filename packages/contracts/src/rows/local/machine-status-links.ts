import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";

// 「ステータス」パネルのために開いた中継の行（MACHINE#<マシン> / MACHINE_STATUS#<中継の ID>。docs/nd-factory/detail/machine-status.md の「中継の行」）。
// セッションに付かないので、セッションのエディターの行（session-editors.ts）と分けて持つ。セッションの停止や席の変化では切らない。
// 接続チケットと結んだ接続は、エディターと同じチケットの表が持つ。この行には、チケットも接続の ID も測った値も置かない。
// cognito_sub と login_session_id は開いた人のサインインで、サインアウトと連携の解除で切る範囲を引く
export const machineStatusLinkRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  editor_id: idOf("edt"),
  cognito_sub: z.string().min(1),
  login_session_id: z.string().min(1),
  runtime_ticket: z.enum(["pending", "issued"]),
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type MachineStatusLinkRow = z.infer<typeof machineStatusLinkRow>;
export const MACHINE_STATUS_LINK_PREFIX = "MACHINE_STATUS#";
export const machineStatusLinkKey = (row: Pick<MachineStatusLinkRow, "machine_id" | "editor_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${MACHINE_STATUS_LINK_PREFIX}${row.editor_id}` });
export const machineStatusLinkCodec = rowCodec({ latest: { version: 1, schema: machineStatusLinkRow }, writeVersion: 1, keyOf: machineStatusLinkKey });
