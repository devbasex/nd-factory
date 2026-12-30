import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";
import { machineKey, machineRow, PLACES_MAX, placeEntry, tokenDigests } from "./machines.ts";
import { machineStorage } from "./storage.ts";

// マシンの行の版 2 と、そこから分けた行（issues/3522/design.md の決定 1・2）。よく変わる値を小さい行に置き、どの要求でも大きい行を書き直さない。
// 読み書きは apps/api の modules/machines/machine-form.ts だけが行い、ほかは版 1 と同じ形にそろえた値を使う

const { schema_version: _version1, version: _version, incarnation: _incarnation, ...machineColumns } = machineRow.shape;

// マシンの行の版 2。照合の行・様子の行・保存した量の行が持つ列は、版 2 で保存した行には無い。
// 版 1 の行をこの形へ上げても値を失わないよう、形の上では省ける列として残す
export const machineRowV2 = overwriteRow(2, {
  ...machineColumns,
  token_sha256: tokenDigests.optional(),
  recent_jtis: machineColumns.recent_jtis.optional(),
  // 動いている置き場の最後に見た時刻は、様子の行の places_seen_at にある
  places: z.array(placeEntry.partial({ last_seen_at: true })).max(PLACES_MAX).optional(),
});
export type MachineRowV2 = z.infer<typeof machineRowV2>;

// 600 秒にかかる分の数。分の頭がずれるので、600 秒は 11 個の分にまたがる
export const REQUEST_MINUTES_MAX = 11;

const ownedByMachine = { user_id: idOf("usr"), machine_id: idOf("mch") };
type Owned = { readonly user_id: string; readonly machine_id: string };

// 照合の行（USER#<持ち主> / MACHINE_AUTH#<マシン>）。上書き。どの要求でも書く。
// マシンの行の state を変える書き込みも、同じトランザクションでこの行の version を上げる
export const machineAuthRow = overwriteRow(1, {
  ...ownedByMachine,
  token_sha256: tokenDigests,
  server_nonce: z.string().min(1).max(64).optional(),
  // 分の頭（UTC のミリ秒）と、その分に受けた要求の数。古い順
  request_counts: z.array(z.strictObject({ minute_start: z.int().min(0), count: z.int().min(1) })).max(REQUEST_MINUTES_MAX),
  // online のマシンの、要求の照合に要る値の写し。照合を通った要求が書く。at_version がこの行の version と同じ間だけ使う（state を変える書き込みは version だけを上げるので、写しは自然に無効になる）
  checked: z
    .strictObject({
      at_version: z.int().min(1),
      fingerprint: machineColumns.fingerprint,
      // token の期限の起点（最後のハートビートか、無ければ作った時刻）
      alive_ms: z.int().min(0),
      // 移す前の proof の行を、この時刻まで照らす。過ぎたら持たない
      proofs_before_until_ms: z.int().min(0).optional(),
    })
    .optional(),
});
export type MachineAuthRow = z.infer<typeof machineAuthRow>;
export const machineAuthKey = (row: Owned): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MACHINE_AUTH#${row.machine_id}` });

// 様子の行（USER#<持ち主> / MACHINE_PULSE#<マシン>）。上書き。ハートビートで書く
export const machinePulseRow = overwriteRow(1, {
  ...ownedByMachine,
  last_heartbeat_at: utcDateTime.optional(),
  clock_skew_seconds: z.int().optional(),
  free_memory_bytes: z.int().min(0).optional(),
  storage: machineStorage.optional(),
  // 動いている置き場を最後に見た時刻
  places_seen_at: utcDateTime.optional(),
});
export type MachinePulseRow = z.infer<typeof machinePulseRow>;
export const machinePulseKey = (row: Owned): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MACHINE_PULSE#${row.machine_id}` });

// 保存した量の行（USER#<持ち主> / MACHINE_BYTES#<マシン>）。上書き。会話の本文を受けたときに書く
export const machineBytesRow = overwriteRow(1, { ...ownedByMachine, stored_bytes_by_day: machineColumns.stored_bytes_by_day.unwrap() });
export type MachineBytesRow = z.infer<typeof machineBytesRow>;
export const machineBytesKey = (row: Owned): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MACHINE_BYTES#${row.machine_id}` });

// proof の行（PROOF#<マシン> / <proof の ID の SHA-256>）。受けた proof の 1 件で、600 秒の間の同じ proof を断る。
// TTL の削除は遅れるので、期限が過ぎたかは received_ms で見る。過ぎた行は、同じ ID の proof が上書きする
export const machineProofRow = overwriteRow(1, { machine_id: idOf("mch"), proof_sha256: sha256Hex, received_ms: z.int().min(0), expire_at: expireAt });
export type MachineProofRow = z.infer<typeof machineProofRow>;
export const machineProofKey = (row: Pick<MachineProofRow, "machine_id" | "proof_sha256">): RowKey => ({ pk: `PROOF#${row.machine_id}`, sk: row.proof_sha256 });

// 移す前の proof の行（PROOF#<マシン> / BEFORE）。版 2 へ移すときに、版 1 の recent_jtis をそのまま写す。期限までは proof の行と一緒に照らす
export const machineProofsBeforeRow = overwriteRow(1, { machine_id: idOf("mch"), recent_jtis: machineColumns.recent_jtis, expire_at: expireAt });
export type MachineProofsBeforeRow = z.infer<typeof machineProofsBeforeRow>;
export const machineProofsBeforeKey = (row: Pick<MachineProofsBeforeRow, "machine_id">): RowKey => ({ pk: `PROOF#${row.machine_id}`, sk: "BEFORE" });

// マシンの行。版 1 と版 2 の両方を読み、版 2 で作る。版 1 の行は、次の書き込みで分けた行と一緒に版 2 へ移す
const machineForms = {
  latest: { version: 2, schema: machineRowV2 },
  previous: {
    version: 1,
    schema: machineRow,
    upgrade: (row: z.infer<typeof machineRow>): MachineRowV2 => ({ ...row, schema_version: 2 }),
    // 版 2 で保存した行は、分けた値を持たないので版 1 へ下げられない（downgradable を false にし、書き手は呼ばない）
    downgrade: (row: MachineRowV2) => ({ ...row, schema_version: 1 }) as z.infer<typeof machineRow>,
  },
  keyOf: (row: MachineRowV2) => machineKey(row),
};
export const machineFormsCodec = rowCodec({ ...machineForms, writeVersion: 2, downgradable: false });
/** 前の形のマシンの行を、PC の要求が分けた形（版 2）へ移してよいかを選ぶための組。form は、分けた形で書き始めたデータの形の番号 */
export const MACHINE_SPLIT = { form: 44, next: machineFormsCodec, stable: rowCodec({ ...machineForms, writeVersion: 1 }) } as const;
export const machineAuthCodec = rowCodec({ latest: { version: 1, schema: machineAuthRow }, writeVersion: 1, keyOf: machineAuthKey });
export const machinePulseCodec = rowCodec({ latest: { version: 1, schema: machinePulseRow }, writeVersion: 1, keyOf: machinePulseKey });
export const machineBytesCodec = rowCodec({ latest: { version: 1, schema: machineBytesRow }, writeVersion: 1, keyOf: machineBytesKey });
export const machineProofCodec = rowCodec({ latest: { version: 1, schema: machineProofRow }, writeVersion: 1, keyOf: machineProofKey });
export const machineProofsBeforeCodec = rowCodec({ latest: { version: 1, schema: machineProofsBeforeRow }, writeVersion: 1, keyOf: machineProofsBeforeKey });
