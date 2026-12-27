import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";
import { SESSION_CONTAINERS_MAX } from "./session-containers.ts";

// ターミナルパネルのターミナル（docs/nd-factory/terminal-panel.md の「API の操作」）

/** 1 つのセッションで開けるターミナルの数 */
export const TERMINALS_PER_SESSION = 8;
/** 1 台のマシンのターミナルの数の上限 */
export const MACHINE_TERMINALS_MAX = SESSION_CONTAINERS_MAX * TERMINALS_PER_SESSION;

const count = z.int().min(0);
// nd ランタイムが数えた、今動いているシェルの数と、起動してから終えた数・終え損ねた数。終え損ねが溜まっていないかをレフェリーが見る
export const machineTerminals = z.strictObject({ open: count, ended: count, end_failed: count });
export type MachineTerminals = z.infer<typeof machineTerminals>;

// ターミナル 1 つの行（MACHINE#<マシン> / TERMINAL#<ターミナルの ID>）。nd ランタイムへ開かせる・終えさせる指示と、切るときにセッション・チーム・開いたログインから
// ターミナルを引くためだけに持つ。中身・列と行・作業フォルダーは置かない。
// state が open の間だけ開ける。closed は終えさせる指示で、nd ランタイムがその ID を持たないと知らせるまで残す。delivered は、今の state を nd ランタイムへ渡したか。
// cognito_sub と login_session_id は最後に開いた人のサインインで、サインアウトと連携の解除で切る範囲を引く
export const sessionTerminalRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  terminal_id: idOf("trm"),
  session_id: idOf("ses"),
  team_id: idOf("team"),
  cognito_sub: z.string().min(1),
  login_session_id: z.string().min(1),
  state: z.enum(["open", "closed"]),
  delivered: z.boolean(),
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionTerminalRow = z.infer<typeof sessionTerminalRow>;
export const SESSION_TERMINAL_PREFIX = "TERMINAL#";
export const sessionTerminalKey = (row: Pick<SessionTerminalRow, "machine_id" | "terminal_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${SESSION_TERMINAL_PREFIX}${row.terminal_id}` });
export const sessionTerminalCodec = rowCodec({ latest: { version: 1, schema: sessionTerminalRow }, writeVersion: 1, keyOf: sessionTerminalKey });
