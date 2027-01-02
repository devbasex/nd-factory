import { settingsBackupGetResponse, type SettingsBackupHanded, type SettingsBackupUpdateRequest, settingsBackupUpdateResponse } from "@nd-factory/contracts/machine-endpoint";
import { type SettingsBackupWritten, writeSettingsBackup } from "../../settings-backups.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/**
 * 設定の控えを ndf-home に書く（docs/nd-factory/detail/settings-backup.md の「控えの書き出し」）。書けなければ何も送らず、サーバーが 10 分の後に出し直す指示で試し直す
 */
export function createArea({ base: { log, signal, waker }, link: { exchange, finish, handleFailure }, collector, sessions }: RunContext): RunArea {
  let isWanted = false;
  let isWriting = false;
  /** まだ送っていない結果 */
  let result: SettingsBackupUpdateRequest | null = null;

  const write = async (argsOf: (command: readonly string[]) => readonly string[], backup: SettingsBackupHanded): Promise<void> => {
    isWriting = true;
    const written = await writeSettingsBackup({ docker: collector.docker, argsOf, signal }, backup).catch((): SettingsBackupWritten => ({ result: null, reason: "error" }));
    isWriting = false;
    result = written.result;
    if (written.result === null) {
      if (signal?.aborted !== true) log("settings_backup_not_written", { reason: written.reason });
      return;
    }
    log("settings_backup_written", { state: written.result.outcome.state });
    waker.wake();
  };

  const doGet = async (): Promise<Step> => {
    isWanted = false;
    // 受け取ると、ほかのマシンは 10 分待つので、コンテナを使えるときだけ受け取る
    const argsOf = await sessions.manager.settingsPullArgs().catch(() => null);
    if (argsOf === null) {
      log("settings_backup_not_written", { reason: "container_unavailable" });
      return {};
    }
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で isWanted に残す
    const { data, failed } = await exchange("settings_backup", "settings_backups/get", {}, settingsBackupGetResponse, [], () => undefined);
    if (failed !== null) {
      isWanted = isUnanswered(failed);
      return handleFailure(failed);
    }
    // 会話の送信を止めないよう、裏で書く
    if (data.backup !== null) void write(argsOf, data.backup);
    return await finish(null);
  };

  const doUpdate = async (): Promise<Step> => {
    if (result === null) return {};
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で結果を片付けて送り直さない
    const { failed } = await exchange("settings_backup_result", "settings_backups/update", result, settingsBackupUpdateResponse, [], () => undefined);
    if (isSettled(failed)) result = null;
    return await finish(failed);
  };

  return {
    steps: { settings_backup: doGet, settings_backup_result: doUpdate },
    due: () => ({ settingsBackupDue: isWanted && !isWriting && result === null, settingsBackupResultDue: result !== null }),
    heard: (response) => {
      isWanted = response.has_settings_backup === true;
    },
  };
}
