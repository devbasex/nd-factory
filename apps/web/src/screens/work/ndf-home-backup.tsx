import { useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// 登録した後の「ndf-home」に出す、設定の控えの状態と「こちらで上書きする」（docs/nd-factory/detail/settings-backup.md の「フロントの表示」）。
// 呼び手は、トグル settings_backup が On のときだけ描く

type Backup = OneItem<"settings_backups.get">;
type State = Backup["backup"]["state"];

const TONES = { pending: "pending", written: "done", stopped: "waiting" } as const satisfies Record<State, Tone>;

const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "state_mismatch" ? "screens.work.backup.changed" : reasonKey(reason));

type Props = { client: RouteClient<"R14">; io: ScreenIo; projectId: string };

export function NdfHomeBackup({ client, io, projectId }: Props) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  // 上書きを確かめている控えのコミット。確かめる間に読み直しても、本人が見たものを送る
  const [confirming, setConfirming] = useState<string | null>(null);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.backup.failed", rejectedKey });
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
    action.run("settings_backups.overwrite", { commit }, { ids: { project_id: projectId } }, "screens.work.backup.overwritten");
  };
  const { backup, commit } = value ?? { backup: null, commit: null };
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
              <Button needsConnection={!io.online()} disabled={action.busy || read.reloading} onClick={() => setConfirming(commit)}>
                {t("screens.work.backup.overwrite.action")}
              </Button>
            </p>
          ) : null}
        </>
      )}
      <ActionNotes action={action} online={io.online()} />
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
    </section>
  );
}
