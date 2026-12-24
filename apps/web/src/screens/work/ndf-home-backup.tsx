import { useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { FrameState, OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import type { DisplaySettings } from "../me.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { hasRemaining, NdfHomeImport } from "./ndf-home-import.tsx";

// 登録した後の「ndf-home」に出す、設定の控えの状態と、「取り込む」「こちらで上書きする」（docs/nd-factory/detail/settings-backup.md の「フロントの表示」）。
// 呼び手は、トグル settings_backup が On のときだけ描く

type Backup = OneItem<"settings_backups.get">;
type State = Backup["backup"]["state"];

const TONES = { pending: "pending", written: "done", stopped: "waiting" } as const satisfies Record<State, Tone>;

const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "state_mismatch" ? "screens.work.backup.changed" : reasonKey(reason));

const finishRejected = (_status: number, reason: string): MessageKey =>
  reason === "state_mismatch" ? "screens.work.import.changed" : reason === "settings_backup_not_imported" ? "screens.work.import.remaining" : reasonKey(reason);

/**
 * 差分の一覧を、本人が「取り込む」を押さなくても出すか。止まった控えは、押すまで出さない。
 * このサーバーが最後に書いた控えなら、まだ書いていない自分の変更が差分に出るだけなので出さない。書いた後に差分があるのは、人が控えを直したときである
 */
function isListedAtOnce(value: Backup): boolean {
  const { backup, files, differences } = value;
  if (backup.state === "stopped") return false;
  const isOwn = files.every((file) => file.state !== "read" || file.written_at === backup.written_at);
  return isOwn ? backup.state === "written" && differences.length > 0 : hasRemaining(value);
}

type Props = { client: RouteClient<"R14">; io: ScreenIo; frame: FrameState; projectId: string; onSettings?: ((settings: DisplaySettings) => void) | undefined };

export function NdfHomeBackup({ client, io, frame, projectId, onSettings }: Props) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  // 上書きを確かめている控えのコミット。確かめる間に読み直しても、本人が見たものを送る
  const [confirming, setConfirming] = useState<string | null>(null);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.backup.failed", rejectedKey });
  const finishing = useSettingsAction(client, io, { returnTo, failed: "screens.work.import.failed", rejectedKey: finishRejected });
  // 止まった控えで「取り込む」を選んだか
  const [isImporting, setIsImporting] = useState(false);
  // 上書きを選んだ控えのコミット。nd ランタイムが書くまでは同じ控えが読めるので、捨てると決めた差分をまた出さない
  const [discarded, setDiscarded] = useState<string | null>(null);
  const spec = useMemo(
    (): ReadSpec<"R14", Backup | null> => ({
      reads: [{ op: "settings_backups.get", item: { project_id: projectId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["settings_backups.get"] as Backup | undefined) ?? null,
    }),
    [projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const value = valueOf(read);
  // 読む間にトグルが Off になった
  if (read.kind === "notFound") return null;

  const overwrite = (commit: string) => {
    setConfirming(null);
    action.run("settings_backups.overwrite", { commit }, { ids: { project_id: projectId } }, "screens.work.backup.overwritten", () => setDiscarded(commit));
  };
  // 取り込みを終えたことを知らせる。取り込んでいないものが残っていれば、サーバーが断り、控えは止まったままになる
  const finish = (seen: string) => finishing.run("settings_backups.complete_import", { commit: seen }, { ids: { project_id: projectId } }, "screens.work.import.completed", () => setIsImporting(false));
  const { backup, commit } = value ?? { backup: null, commit: null };
  // 止まった控えの差分を出して、選んでもらっている間
  const isChoosing = value !== null && value.backup.state === "stopped" && isImporting && hasRemaining(value);
  return (
    <section data-section="work-backup" aria-label={t("screens.work.backup.title")}>
      <h2>{t("screens.work.backup.title")}</h2>
      {read.kind === "loading" || read.kind === "held" ? <Loading /> : null}
      {read.kind === "offline" && value === null ? <p className="nd-note">{t("state.offlineNotCached")}</p> : null}
      {read.kind === "error" ? <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} /> : null}
      {backup === null ? null : (
        <>
          <p data-backup-state={backup.state}>
            <StatusBadge tone={TONES[backup.state]} labelKey={`screens.work.backup.state.${backup.state}`} />
          </p>
          {backup.written_at === null ? null : (
            <p data-part="backup-written-at">
              {t("screens.work.backup.writtenAt")} <TimeText iso={backup.written_at} mode="absolute" />
            </p>
          )}
          <p className="nd-note">{t(`screens.work.backup.note.${backup.state}`)}</p>
          {backup.state === "stopped" && commit !== null ? (
            <p>
              {isChoosing ? null : (
                <Button
                  variant="primary"
                  needsConnection={!io.online()}
                  disabled={action.busy || finishing.busy || read.reloading}
                  onClick={() => (value !== null && hasRemaining(value) ? setIsImporting(true) : finish(commit))}
                >
                  {t("screens.work.import.action")}
                </Button>
              )}
              <Button needsConnection={!io.online()} disabled={action.busy || finishing.busy || read.reloading} onClick={() => setConfirming(commit)}>
                {t("screens.work.backup.overwrite.action")}
              </Button>
            </p>
          ) : null}
        </>
      )}
      <ActionNotes action={action} online={io.online()} />
      {value === null ? null : (
        <NdfHomeImport
          {...{ client, io, frame, onSettings }}
          backup={value}
          isListed={(value.commit !== discarded && isListedAtOnce(value)) || isChoosing}
          onApplied={() => value.backup.state === "stopped" && value.commit !== null && finish(value.commit)}
        >
          <ActionNotes action={finishing} online={io.online()} part="finish-note" />
        </NdfHomeImport>
      )}
      <ConfirmDialog
        reason="lost"
        open={confirming !== null}
        title={t("screens.work.backup.overwrite.title")}
        body={t("screens.work.backup.overwrite.body")}
        confirmLabel={t("screens.work.backup.overwrite.action")}
        danger
        onConfirm={() => confirming !== null && overwrite(confirming)}
        onClose={() => setConfirming(null)}
      />
      <AskDialog action={action} />
      <AskDialog action={finishing} />
    </section>
  );
}
