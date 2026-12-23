import { useContext, useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { BlockingSessions, HomeSessionList, homeSessions } from "./ndf-home-sessions.tsx";

// 登録した後の「ndf-home」に出す、今のリポジトリと「登録を解除」（docs/nd-factory/detail/ndf-home-removal.md の「登録の解除」）。
// 登録し直せば元に戻るので、戻らないもの（止めてあるセッションの再開・この ndf-home のシークレット）があるときだけ確かめる

type Registered = { repository: ListRow<"repositories.list"> | null; secrets: readonly string[] };

const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "sessions_not_stopped" ? "screens.work.sessions.active" : reasonKey(reason));

type Props = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  projectId: string;
  // テーマの一覧と一緒に読んだ、GitHub の今の名前。まだ読めていなければ null で、登録したときの名前を出す
  currentName: string | null;
  onRemoved: () => void;
};

export function NdfHomeNow({ client, io, projectId, currentName, onRemoved }: Props) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const feed = useContext(SessionFeedContext);
  const [pressed, setPressed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.failed", reload: feed.reload, rejectedKey });
  const spec = useMemo(
    (): ReadSpec<"R14", Registered> => ({
      reads: [
        { op: "repositories.list", item: { project_id: projectId }, pages: "all" },
        { op: "secrets.list", item: { holder: "project", project_id: projectId }, pages: "all" },
      ],
      projectId,
      offline: "unreadable",
      returnTo,
      select: (parts) => ({
        repository: ((parts["repositories.list"] ?? []) as ListRow<"repositories.list">[]).find((r) => r.project_id === projectId && r.primary) ?? null,
        secrets: ((parts["secrets.list"] ?? []) as ListRow<"secrets.list">[]).map((secret) => secret.name),
      }),
    }),
    [projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const { repository = null, secrets = [] } = valueOf(read) ?? {};
  const { active, stopped } = homeSessions(feed.containers, projectId);
  const name = currentName ?? repository?.github_repo ?? null;

  const remove = () => {
    setConfirming(false);
    if (repository !== null) action.run("work_repositories.delete", {}, { ids: { project_id: projectId, repo_id: repository.repo_id } }, "screens.work.remove.done", onRemoved);
  };
  const press = () => {
    setPressed(true);
    if (active.length > 0) return;
    if (stopped.length + secrets.length > 0) setConfirming(true);
    else remove();
  };
  return (
    <section data-section="work-now" aria-label={t("screens.work.now")}>
      <h2>{t("screens.work.now")}</h2>
      {name === null ? null : (
        <p>
          <a href={`https://github.com/${name}`} target="_blank" rel="noopener noreferrer">
            {name}
          </a>
        </p>
      )}
      {read.kind === "error" || feed.kind === "error" ? (
        <ErrorNotice
          code="unavailable"
          onRetry={() => {
            read.reload();
            feed.reload();
          }}
        />
      ) : null}
      <p>
        <Button needsConnection={!io.online()} disabled={action.busy || repository === null || feed.kind !== "ready"} onClick={press}>
          {t("screens.work.remove.action")}
        </Button>
      </p>
      <p className="nd-note">{t("screens.work.remove.note")}</p>
      {pressed ? <BlockingSessions {...{ client, io, projectId }} /> : null}
      {/* 動いているセッションで断られた理由は、セッションの一覧と一緒に出す */}
      {action.rejected === "sessions_not_stopped" && active.length > 0 ? null : <ActionNotes action={action} online={io.online()} />}
      <ConfirmDialog
        reason="lost"
        open={confirming}
        title={t("screens.work.remove.title")}
        body={t("screens.work.remove.body")}
        confirmLabel={t("screens.work.remove.action")}
        danger
        onConfirm={remove}
        onClose={() => setConfirming(false)}
      >
        <HomeSessionList part="lost-sessions" lead="screens.work.remove.sessions" sessions={stopped} />
        {secrets.length === 0 ? null : (
          <div data-part="lost-secrets">
            <p>{t("screens.work.remove.secrets")}</p>
            <ul>
              {secrets.map((secret) => (
                <li key={secret}>{secret}</li>
              ))}
            </ul>
          </div>
        )}
      </ConfirmDialog>
      <AskDialog action={action} />
    </section>
  );
}
