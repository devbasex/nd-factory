import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { guideMode, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";

// 変化の印の行（docs/nd-factory/detail/database.md の「変化の印の行」）。中身が変わるたびに番号が進む小さい行で、名前や中身は持たない。
// 書くのは packages/core の change-marks.ts だけで、変化の行と同じトランザクションで進める

const changeNumber = z.int().min(1);
const numbers = <const K extends string>(names: readonly K[]) => Object.fromEntries(names.map((name) => [name, changeNumber.optional()])) as Record<K, z.ZodOptional<typeof changeNumber>>;

/** PC の印が持つ番号。どれがいつ進むかは、packages/core の change-marks.ts の表が決める */
export const MACHINE_NUMBERS = ["machines", "containers", "status", "queues", "approvals", "asks"] as const;
export type MachineNumber = (typeof MACHINE_NUMBERS)[number];

/** セッションの印が持つ番号 */
export const SESSION_NUMBERS = ["talk", "usage", "inputs", "cards"] as const;
export type SessionNumber = (typeof SESSION_NUMBERS)[number];

// 持ち主の ID は、マシンの行か照合の行と一緒に進めたときに入る。まだ入っていない印は、持ち主を確かめられないので、読む側は印が無いのと同じに扱う
const owned = { user_id: idOf("usr").optional(), machine_id: idOf("mch") };

/**
 * ハートビートの短い道の控え。受け取るものの残っていない回だけが書き、短い道でない回の確定が消す。
 * この控えから報告も asks も変わらなければ、PC が受け取るものも書くものも無い
 */
export const settledBeat = z.strictObject({
  // 最後に受けた報告の要約値
  report_sha256: sha256Hex,
  // PC への頼みの行を全部読む前の asks。まだ進んでいなければ 0
  asks: z.int().min(0),
  // 最後に全部を読んだ時刻
  read_at: utcDateTime,
  // どの応答にも載せる値の写し
  guide_mode: guideMode.optional(),
  concurrency: z.strictObject({ container: z.int().min(1).nullable(), machine: z.int().min(1).nullable() }),
});
export type SettledBeat = z.infer<typeof settledBeat>;

/**
 * PC の印（MACHINE#<PC> / MARK）。上書き。動いているセッションの会話の番号は、セッションごとの列 `s#<コンテナ>`（conversationColumn）に持つ。
 * 列の名前が決まっていないので、この形には無い。DynamoDB は無い写像の中を更新できず、1 つの列にまとめられない
 */
export const machineMarkRow = overwriteRow(1, {
  ...owned,
  ...numbers(MACHINE_NUMBERS),
  last_heartbeat_at: utcDateTime.optional(),
  // 動いているセッションのチーム。ハートビートの短い道が席を確かめる。利用者には返さない
  running_team_ids: z.array(idOf("team")).optional(),
  // オーガナイザーかバトラーが捌く期限のうち、最も早いもの。過ぎると依頼が人へ出る。捌く者を待つ依頼が無ければ null
  next_triage_due_at: utcDateTime.nullable().optional(),
  // 利用者には返さない
  settled_beat: settledBeat.optional(),
  // 照らし（front-check.ts）を、5 分ごとの対象で最後に行った時刻。照らす回かを決めるのに読む行を増やさないよう、見張りの行でなくここに置く。利用者には返さない
  front_checked_at: utcDateTime.optional(),
  // 同じく、15 分ごとの対象（front-states.ts）で最後に行った時刻
  front_states_checked_at: utcDateTime.optional(),
});
export type MachineMarkRow = z.infer<typeof machineMarkRow>;
export const machineMarkKey = (row: Pick<MachineMarkRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "MARK" });

// セッションの印（MACHINE#<PC> / MARK#<コンテナ>）。上書き。会話の行と同じ期限で消える
export const sessionMarkRow = overwriteRow(1, { ...owned, container_id: z.string().min(1).max(64), ...numbers(SESSION_NUMBERS), expire_at: expireAt.optional() });
export type SessionMarkRow = z.infer<typeof sessionMarkRow>;
export const sessionMarkKey = (row: Pick<SessionMarkRow, "machine_id" | "container_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `MARK#${row.container_id}` });

/** PC の印の、セッション 1 つの会話の番号の列 */
export const conversationColumn = (containerId: string): string => `s#${containerId}`;

export const machineMarkCodec = rowCodec({ latest: { version: 1, schema: machineMarkRow }, writeVersion: 1, keyOf: machineMarkKey });
export const sessionMarkCodec = rowCodec({ latest: { version: 1, schema: sessionMarkRow }, writeVersion: 1, keyOf: sessionMarkKey });
