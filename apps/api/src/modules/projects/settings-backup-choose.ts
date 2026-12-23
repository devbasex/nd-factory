import type { Handler } from "@nd-factory/core/dispatch";
import { rewriteStoppedBackup } from "../local/settings-backups.ts";
import { refuse } from "./documents.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { personOf, workProjectOf } from "./rows.ts";
import type { SettingsBackupResult } from "./settings-backup-diff.ts";
import { readingBackup } from "./settings-backup-get.ts";

// ほかで変わって止めた控えを、取り込んだ後に書き直すか、こちらで上書きするかを本人が選ぶ（docs/nd-factory/detail/settings-backup.md の
// 「止めた控えの選び方」）。ここでは書ける状態へ戻すだけで、リポジトリへ書くのは nd ランタイム。控えの中身は、応答にもログにも出さない

/** 書き直すと控えから消えるものが、まだ残っているか。取り込めない項目と、登録し直していないシークレットも数える */
const hasRemaining = ({ files, differences, secrets, refused }: SettingsBackupResult): boolean => differences.length + secrets.length + refused.length > 0 || files.some(({ state }) => state === "refused");

const chooseHandler =
  (deps: ProjectModuleDeps, refusalOf: (backup: SettingsBackupResult) => string | null): Handler =>
  async (raw, ctx) => {
    const { project_id, commit } = raw as { readonly project_id: string; readonly commit: string };
    const userId = personOf(ctx);
    if ((await workProjectOf(ctx.db, userId))?.row.project_id !== project_id) return refuse("not_found", 404);
    const write = await rewriteStoppedBackup(ctx.db, { userId, projectId: project_id, commit }, ctx.clock.iso());
    if (write === null) return refuse("state_mismatch");
    return readingBackup(deps, ctx, { userId, projectId: project_id }, async (backup) => {
      // 本人が見た後に控えが進んでいれば、見ていないものを消すので、読み直してもらう。この後に変わったものは、nd ランタイムが同じコミットと比べて止める
      if (backup.commit !== commit) return refuse("state_mismatch");
      const reason = refusalOf(backup);
      return reason === null ? { result: { ok: true, item: { project_id } }, writes: [write] } : refuse(reason);
    });
  };

export const settingsBackupsCompleteImportHandler = (deps: ProjectModuleDeps): Handler => chooseHandler(deps, (backup) => (hasRemaining(backup) ? "settings_backup_not_imported" : null));
export const settingsBackupsOverwriteHandler = (deps: ProjectModuleDeps): Handler => chooseHandler(deps, () => null);
