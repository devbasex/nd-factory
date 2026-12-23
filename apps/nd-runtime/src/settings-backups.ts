import { type SettingsBackupHanded, settingsBackupUpdateRequest, type SettingsBackupUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import { readSettingsBackup, SETTINGS_BACKUP_PATHS, type SettingsBackupFile } from "@nd-factory/contracts/settings-backup";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";

// 設定の控えを、一時のコンテナの session.sh で ndf-home に書く（docs/nd-factory/detail/settings-backup.md の「控えの書き出し」）

/** clone・push・Pull Request の作成とマージを含めて待つ上限。サーバーが結果を待つ 10 分より短くする */
const WRITE_TIMEOUT_MS = 300_000;

const FILES = Object.keys(SETTINGS_BACKUP_PATHS) as SettingsBackupFile[];
/** 控えのファイルに書く、サーバーのランダムな ID。ブランチの名前に使う */
const stamped = z.looseObject({ server_id: z.uuid() });

/** 書けなかった理由。数字は session.sh の終了コード */
type NotWritten = "content_refused" | "error" | `exit_${number}`;
export type SettingsBackupWritten = { readonly result: SettingsBackupUpdateRequest } | { readonly result: null; readonly reason: NotWritten };

// API が乗っ取られても、秘密の値や PC に固有の値を書かないよう、API と同じ検査をもう一度通す。1 つでも外れる項目があれば、どれも書かない
const isClean = ({ path, text }: SettingsBackupHanded["files"][number]): boolean => {
  const file = FILES.find((name) => SETTINGS_BACKUP_PATHS[name] === path);
  const read = file === undefined ? null : readSettingsBackup(file, text);
  return read?.ok === true && read.refused.length === 0;
};

/** 控えを 1 回書く。書いたか止めたら結果を、書けなければ理由を返す。中身・要約値・リポジトリの名前と、コマンドの出した文は、理由に含めない */
export async function writeSettingsBackup(
  deps: { readonly docker: CommandRunner; readonly argsOf: (command: readonly string[]) => readonly string[]; readonly signal?: AbortSignal | undefined },
  { digest, repository, commit, files }: SettingsBackupHanded,
): Promise<SettingsBackupWritten> {
  if (!files.every(isClean)) return { result: null, reason: "content_refused" };
  const { server_id } = stamped.parse(JSON.parse(files[0]?.text ?? ""));
  const command = ["settings-backup", repository, `nd-factory/settings-backup-${server_id}`, commit ?? ""];
  const { code, stdout } = await deps.docker(deps.argsOf(command), { input: JSON.stringify({ files }), timeoutMs: WRITE_TIMEOUT_MS, ...(deps.signal === undefined ? {} : { signal: deps.signal }) });
  if (code !== 0) return { result: null, reason: `exit_${code}` };
  return { result: settingsBackupUpdateRequest.parse({ digest, outcome: JSON.parse(stdout.trim().split("\n").at(-1) ?? "") }) };
}
