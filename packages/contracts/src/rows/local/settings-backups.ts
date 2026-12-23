import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { commitSha, utcDateTime } from "../../values.ts";
import { overwriteRow, type RowKey, sha256Hex, uuid } from "../common.ts";

// 設定の控えの状態の行（docs/nd-factory/detail/settings-backup.md の「控えの状態」）。控えの中身は持たない

// pending まだ書いていない・written 書いた・stopped ほかで変わっていたので、Pull Request を開いたまま止めた
export const settingsBackupState = z.enum(["pending", "written", "stopped"]);

// 利用者 1 人に 1 行（USER#<利用者> / SETTINGS_BACKUP）。上書き
export const settingsBackupRow = overwriteRow(1, {
  user_id: idOf("usr"),
  // 控えを書く ndf-home のプロジェクト。別のリポジトリへ差し替えると変わり、控えは書いていないところからやり直す
  project_id: idOf("prj"),
  // 控えのファイルに書く、このサーバーのランダムな ID。利用者ごとに作り、作った後は変えない
  server_id: uuid,
  state: settingsBackupState,
  // 前に書いた控えの、書いた時刻を除いた中身の要約値とコミット。1 度も書いていなければ null。
  // 止めた控えを書き直すと本人が選んだ後の commit は、本人が見た控えのコミット。どちらも、控えがここから変わっていなければ書いてよい
  digest: sha256Hex.nullable(),
  commit: commitSha.nullable(),
  // 最後に書いたか止めた Pull Request の番号。無ければ null
  pull_number: z.int().min(1).nullable(),
  // digest の控えの、ファイルに書いた時刻。1 度も書いていなければ null。この列を足す前（#2121）に書いた行には無い
  written_at: utcDateTime.nullable().optional(),
  // 今の設定を digest と最後に比べた時刻
  checked_at: utcDateTime,
  // 中身を渡し、結果を待っているマシンと、渡した中身の要約値。待っていなければ null
  handed: z.looseObject({ machine_id: idOf("mch"), digest: sha256Hex, handed_at: utcDateTime }).nullable(),
  updated_at: utcDateTime,
});
export type SettingsBackupRow = z.infer<typeof settingsBackupRow>;
export const settingsBackupKey = (row: Pick<SettingsBackupRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "SETTINGS_BACKUP" });
export const settingsBackupCodec = rowCodec({ latest: { version: 1, schema: settingsBackupRow }, writeVersion: 1, keyOf: settingsBackupKey });
