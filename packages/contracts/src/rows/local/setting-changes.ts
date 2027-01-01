import { z } from "zod";
import { docBranch, docPaths } from "../../document-outline.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { expireAt, type RowKey, versionlessRow } from "../common.ts";
import { projectRename } from "./setting-proposals.ts";

// 確認なしで変えた設定の、変更の記録の行（issues/3877/design.md の「データ構造」）。足すだけで書き換えない。元に戻したことは、reverts でそれを指す行があることで分かる

/** 変更の記録を残す日数。操作の記録と同じ長さにする */
export const SETTING_CHANGE_KEEP_DAYS = 90;

const projectName = z.strictObject({ name: projectRename.shape.name });
const documentPlace = z.strictObject({ doc_branch: docBranch, doc_paths: docPaths });

// 変えた設定の種類と対象と、前の値と新しい値。target_id は、名前ではプロジェクト、文書の場所ではリポジトリ
export const changedSetting = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("project_rename"), target_id: idOf("prj"), before: projectName, after: projectName }),
  z.strictObject({ kind: z.literal("repository_documents"), target_id: idOf("repo"), github_repo: githubRepo, before: documentPlace, after: documentPlace }),
]);
export type ChangedSetting = z.infer<typeof changedSetting>;
/** 変えられる設定の、今の値 */
export const changedSettingValue = z.union([projectName, documentPlace]);

export const settingChangeRow = versionlessRow(1, {
  user_id: idOf("usr"),
  change_id: idOf("scg"),
  // 変えたセッションと、その PC。会話の「元に戻す」で戻した行では、元の変更と同じもの
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  // organizer はオーガナイザーの会話、person は本人（会話の「元に戻す」）
  changed_by: z.enum(["organizer", "person"]),
  project_id: idOf("prj"),
  setting: changedSetting,
  // 戻した変更。戻しの行だけが持つ
  reverts: idOf("scg").optional(),
  // 同じ要求の残りの変更を入れた案。同じ要求が 2 回届いたときに、1 回目と同じ結果を返すために持つ
  plan_id: idOf("spl").optional(),
  changed_at: utcDateTime,
  expire_at: expireAt,
});
export type SettingChangeRow = z.infer<typeof settingChangeRow>;
export const settingChangeKey = (row: Pick<SettingChangeRow, "user_id" | "change_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `SETTING_CHANGE#${row.change_id}` });
export const settingChangeCodec = rowCodec({ latest: { version: 1, schema: settingChangeRow }, writeVersion: 1, keyOf: settingChangeKey });
