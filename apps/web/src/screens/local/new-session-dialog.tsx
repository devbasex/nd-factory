import { createContext, useContext, useMemo, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "../shared/settings-parts.tsx";
import { BLOCK_KEYS, freeGb, machineChoices } from "./new-session.ts";
import type { SessionFeed } from "./session-feed.ts";

// 「新しいセッション」のダイアログ（docs/nd-factory/detail/web-screens.md の「セッションを始めてから指示するまで」）。
// プロジェクト・リポジトリ・ブランチ・マシンを選んで始め、準備の段階を出す会話の場所（R17）へ移る

/** 枠の書き込みの口。枠の一覧と同じ R2 の操作で送る */
export const NewSessionWriterContext = createContext<{ client: RouteClient<"R2">; io: ScreenIo } | null>(null);

/** 準備の段階を出す会話の場所。会話がまだ無いので、置き場と会話の ID の両方にセッションのコンテナの ID を入れる */
export const preparingPath = (machineId: string, sessionId: string): string => generatePath(routePath("R17"), { machineId, containerId: sessionId, sessionId });

export type NewSessionDialogProps = {
  open: boolean;
  onClose: () => void;
  feed: SessionFeed;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  // 持ち主のチーム（プロジェクトを作成できる）
  owned: readonly { team_id: string }[];
};

export function NewSessionDialog(props: NewSessionDialogProps) {
  const writer = useContext(NewSessionWriterContext);
  return props.open && writer !== null ? <OpenNewSession {...props} client={writer.client} io={writer.io} /> : null;
}

function OpenNewSession({ onClose, feed, teamId, owned, client, io }: NewSessionDialogProps & { client: RouteClient<"R2">; io: ScreenIo }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const online = io.online();
  const action = useSettingsAction(client, io, { returnTo: "/", failed: "local.answer.actionFailed", reload: feed.reload });

  const projects = useMemo(() => feed.projects.filter((p) => teamId === null || p.team_id === teamId), [feed.projects, teamId]);
  const [projectId, setProjectId] = useState(projects[0]?.project_id ?? "");
  const project = projects.find((p) => p.project_id === projectId) ?? projects[0];
  // 主のリポジトリを先に出す
  const repositories = feed.repositories.filter((r) => r.project_id === project?.project_id).sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false));
  const [repository, setRepository] = useState("");
  const repo = repositories.find((r) => r.github_repo === repository)?.github_repo ?? repositories[0]?.github_repo ?? "";
  const [branch, setBranch] = useState("");
  const choices = machineChoices(feed.machines, project?.team_id ?? null);
  const [machineId, setMachineId] = useState("");
  // 選んだマシンが選べなくなったら、空きの多いマシンへ戻す
  const machine = choices.find((c) => c.machine.machine_id === machineId && c.block === null) ?? choices.find((c) => c.block === null);
  const createTeam = teamId ?? owned[0]?.team_id ?? null;
  const canCreate = createTeam !== null && owned.some((team) => team.team_id === createTeam);

  const start = () => {
    if (project === undefined || repo === "" || machine === undefined || !online || action.busy) return;
    const values = { machine_id: machine.machine.machine_id, repository: repo, ...(branch.trim() === "" ? {} : { branch: branch.trim() }) };
    action.run("session_containers.create", values, { ids: { project_id: project.project_id } }, "local.start.started", (item) => {
      const sessionId = item["session_id"];
      if (typeof sessionId !== "string") return;
      onClose();
      void navigate(preparingPath(values.machine_id, sessionId));
    });
  };

  return (
    <ConfirmDialog open title={t("local.start.title")} body={t("local.start.lead")} confirmLabel={t("local.start.start")} onConfirm={start} onClose={onClose}>
      <div data-part="new-session">
        {projects.length === 0 ? (
          <p className="nd-note" data-part="no-projects">
            {t("local.start.noProjects")}
          </p>
        ) : (
          <>
            <SelectField
              label={t("local.start.project")}
              value={project?.project_id ?? ""}
              options={projects.map((p) => ({ value: p.project_id, label: p.name ?? p.project_id }))}
              onChange={(value) => {
                setProjectId(value);
                setRepository("");
              }}
            />
            {repositories.length > 1 ? (
              <SelectField label={t("local.start.repository")} value={repo} options={repositories.map((r) => ({ value: r.github_repo, label: r.github_repo }))} onChange={setRepository} />
            ) : (
              <p data-part="repository">
                {t("local.start.repository")}: {repo}
              </p>
            )}
          </>
        )}
        {canCreate ? (
          <p>
            <Link className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId: createTeam })}?item=projects&new=1`} onClick={onClose}>
              {t("local.start.createProject")}
            </Link>
          </p>
        ) : null}
        <TextField label={t("local.start.branch")} value={branch} onChange={setBranch} />
        <p className="nd-note">{t("local.start.branchNote")}</p>
        <SelectField
          label={t("local.start.machine")}
          value={machine?.machine.machine_id ?? ""}
          options={choices.map(({ machine: m, block }) => {
            const gb = freeGb(m);
            const detail = block !== null ? t(BLOCK_KEYS[block]) : gb === null ? t("local.start.freeUnknown") : t("local.start.free", { gb });
            return { value: m.machine_id, label: `${m.name} ・ ${detail}`, disabled: block !== null };
          })}
          onChange={setMachineId}
        />
        <ul className="nd-note" data-part="machine-blocks">
          {choices.flatMap(({ machine: m, block }) =>
            block === null ? [] : [<li key={m.machine_id} data-machine-block={block}>{`${m.name}: ${t(BLOCK_KEYS[block])}`}</li>],
          )}
        </ul>
        {machine === undefined ? (
          <p className="nd-note" data-part="no-machines">
            {t("local.start.noMachines")}{" "}
            <Link to={routePath("R19")} onClick={onClose}>
              {t("local.start.machines")}
            </Link>
          </p>
        ) : null}
        <p className="nd-note" data-part="public-note">
          {t("local.start.publicNote")}
        </p>
        <ActionNotes action={action} online={online} />
        <BlindDialog action={action} />
      </div>
    </ConfirmDialog>
  );
}
