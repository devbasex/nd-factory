import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";

// セッションのエディターの行

// セッションのエディター（docs/nd-factory/detail/session-editor.md の「セッションのエディター」）を開いた印（MACHINE#<マシン> / EDITOR#<エディターの ID>）。
// 接続チケットと結んだ接続は、別のチケットの表が持つ。この行は、nd ランタイムへチケットを渡す前か後か（runtime_ticket）と、
// 切るときにマシン・セッション・チーム・開いたログインから開いているエディターを引くためだけに持つ。チケットも接続の ID も置かない。結んだ接続の期限の後に TTL で消える。
// cognito_sub と login_session_id は開いた人のサインイン（Cognito の主体とそのセッション）で、サインアウトと連携の解除で切る範囲を引く。ミッションの証明で開いたものには無い
export const sessionEditorRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  editor_id: idOf("edt"),
  session_id: idOf("ses"),
  team_id: idOf("team"),
  cognito_sub: z.string().min(1).optional(),
  login_session_id: z.string().min(1).optional(),
  runtime_ticket: z.enum(["pending", "issued"]),
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionEditorRow = z.infer<typeof sessionEditorRow>;
export const SESSION_EDITOR_PREFIX = "EDITOR#";
export const sessionEditorKey = (row: Pick<SessionEditorRow, "machine_id" | "editor_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${SESSION_EDITOR_PREFIX}${row.editor_id}` });
export const sessionEditorCodec = rowCodec({ latest: { version: 1, schema: sessionEditorRow }, writeVersion: 1, keyOf: sessionEditorKey });
