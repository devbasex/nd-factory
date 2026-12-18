import { SESSION_NAME_MAX } from "@nd-factory/contracts/rows/local";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { readNdfAuths } from "../setup/setup-feed.ts";
import { authsReady } from "../setup/setup-steps.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { BLOCK_KEYS, existingSession, freeGb, knownRepository, type MachineAuth, type MachineChoice, machineChoices } from "./new-session.ts";
import type { SessionFeed } from "./session-feed.ts";
import { containerPath, useSessionName } from "./session-nav.tsx";
import { useHandoffChoice } from "./session-handoffs.tsx";
import { useSecretChoice } from "./session-secrets.tsx";

// 「新しいセッション」のダイアログ（docs/nd-factory/detail/web-screens.md の「セッションを始めてから指示するまで」）。
// プロジェクト・リポジトリ・ブランチ・マシンを選んで始め、準備の段階を出す会話の場所（R17）へ移る

/** 枠の書き込みの口。枠の一覧と同じ R2 の操作で送る */
export const NewSessionWriterContext = createContext<{ client: RouteClient<"R2">; io: ScreenIo } | null>(null);

/** 準備の段階を出す会話の場所。会話がまだ無いので、置き場と会話の ID の両方にセッションのコンテナの ID を入れる */
export const preparingPath = (machineId: string, sessionId: string): string => generatePath(routePath("R17"), { machineId, containerId: sessionId, sessionId });

// ダイアログを開いている間に 1 回、自分のマシンの NDF の認証を読む
function useMachineAuths(client: RouteClient<"R2">, machineIds: readonly string[], online: boolean): (machineId: string) => MachineAuth {
  const [read, setRead] = useState<{ key: string; auths: ReadonlyMap<string, MachineAuth> } | null>(null);
  // 一覧は 5 秒ごとに新しい配列で届くので、ID が変わったときだけ読み直す
  const key = machineIds.join(",");
  useEffect(() => {
    if (!online || key === "") return;
    return untilCleanup(
      readNdfAuths(client, key.split(",")),
      (found) => setRead({ key, auths: new Map([...found].map(([id, value]) => [id, authsReady(value) ? "ready" : "missing"])) }),
      () => setRead({ key, auths: new Map() }),
    );
  }, [client, key, online]);
  if (!online) return () => "unknown";
  return (machineId) => (read?.key === key ? (read.auths.get(machineId) ?? "unknown") : "reading");
}

// 選んだリポジトリを公開とみなすか。読んでいる間だけ null で、読めなければ公開とみなす
function usePublicRepository(client: RouteClient<"R2">, projectId: string | undefined, repository: string, online: boolean): boolean | null {
  const [read, setRead] = useState<{ projectId: string; repository: string; isPrivate: boolean } | null>(null);
  const asks = online && projectId !== undefined && repository !== "";
  useEffect(() => {
    if (!asks) return;
    const settle = (isPrivate: boolean) => setRead({ projectId, repository, isPrivate });
    return untilCleanup(
      client.call("repositories.get", [{ project_id: projectId, repository }]),
      (reply) => {
        const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        settle(first?.ok === true && first.item.private);
      },
      () => settle(false),
    );
  }, [client, asks, projectId, repository]);
  if (!asks) return true;
  return read?.projectId === projectId && read.repository === repository ? !read.isPrivate : null;
}

/** 書いた欄の値。前後の空白を除いて空なら送らない */
function filled<K extends string>(key: K, value: string): Partial<Record<K, string>> {
  const trimmed = value.trim();
  return trimmed === "" ? {} : ({ [key]: trimmed } as Record<K, string>);
}

type MachineFieldProps = { choices: readonly MachineChoice[]; machine: MachineChoice | undefined; onChange: (machineId: string) => void; onClose: () => void };

/** マシンを選ぶ欄。選べないマシンの理由と直す画面、選べるマシンが無いときのマシンの設定への案内を添える */
function MachineField({ choices, machine, onChange, onClose }: MachineFieldProps) {
  const { t } = useI18n();
  return (
    <>
      <SelectField
        label={t("local.start.machine")}
        value={machine?.machine.machine_id ?? ""}
        options={choices.map(({ machine: m, block }) => {
          const gb = freeGb(m);
          const detail = block !== null ? t(BLOCK_KEYS[block]) : gb === null ? t("local.start.freeUnknown") : t("local.start.free", { gb });
          return { value: m.machine_id, label: `${m.name} ・ ${detail}`, disabled: block !== null };
        })}
        onChange={onChange}
      />
      <ul className="nd-note" data-part="machine-blocks">
        {choices.flatMap(({ machine: m, block }) =>
          block === null ? [] : [
                <li key={m.machine_id} data-machine-block={block}>
                  {`${m.name}: ${t(BLOCK_KEYS[block])}`}
                  {block === "authMissing" ? (
                    <>
                      {" "}
                      <Link to={machineSettingsPath(m.machine_id, "auth")} onClick={onClose}>
                        {t("local.start.fixAuth")}
                      </Link>
                    </>
                  ) : null}
                </li>,
              ],
        )}
      </ul>
      {machine === undefined && !choices.some((c) => c.block === "authReading") ? (
        <p className="nd-note" data-part="no-machines">
          {t("local.start.noMachines")}{" "}
          <Link to={routePath("R19")} onClick={onClose}>
            {t("local.start.machines")}
          </Link>
        </p>
      ) : null}
    </>
  );
}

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
  const [name, setName] = useState("");
  const known = knownRepository(feed.containers, repo);
  // 一覧に並ぶのは自分のセッションだけなので、ほかの人のものは当たらない
  const existing = existingSession(feed.containers, repo);
  const nameOf = useSessionName(feed);
  const authOf = useMachineAuths(client, feed.machines.map((m) => m.machine_id), online);
  const choices = machineChoices(feed.machines, project?.team_id ?? null, authOf);
  const [machineId, setMachineId] = useState("");
  // 選んだマシンが選べなくなったら、空きの多いマシンへ戻す
  const machine = choices.find((c) => c.machine.machine_id === machineId && c.block === null) ?? choices.find((c) => c.block === null);
  // 選べるマシンがまだ無く、NDF の認証を読んでいる途中のマシンがあれば、読み終えるまで「開始」を押せなくする（押しても何も起きないため）
  const authsReading = machine === undefined && choices.some((c) => c.block === "authReading");
  const createTeam = teamId ?? owned[0]?.team_id ?? null;
  const canCreate = createTeam !== null && owned.some((team) => team.team_id === createTeam);

  const publicRepository = usePublicRepository(client, project?.project_id, repo, online);
  const secrets = useSecretChoice(client, project?.project_id, repo, online, machine?.machine.cloud_tokens ?? true);
  const handoff = useHandoffChoice(client, project?.project_id, repo, online, machine?.machine, feed.machines);

  const openExisting = ({ kind, container }: NonNullable<typeof existing>) => {
    onClose();
    // 停止中なら、再開のボタンのある準備の画面へ移る
    void navigate(kind === "stopped" ? preparingPath(container.machine_id, container.session_id) : containerPath(feed, container));
  };

  const start = () => {
    if (project === undefined || repo === "" || machine === undefined || !online || action.busy || secrets.reading) return;
    const values = { machine_id: machine.machine.machine_id, repository: repo, ...filled("branch", branch), ...filled("name", name), ...secrets.values, ...handoff.values };
    action.run("session_containers.create", values, { ids: { project_id: project.project_id } }, "local.start.started", (item) => {
      const sessionId = item["session_id"];
      if (typeof sessionId !== "string") return;
      onClose();
      void navigate(preparingPath(values.machine_id, sessionId));
    });
  };

  return (
    <ConfirmDialog open title={t("local.start.title")} body={t("local.start.lead")} confirmLabel={t("local.start.start")} confirmDisabled={secrets.reading || authsReading} onConfirm={start} onClose={onClose}>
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
            {handoff.part}
            {repo !== "" && publicRepository === true ? (
              <p className="nd-note" data-part="public-note">
                {t("local.start.publicNote")}
              </p>
            ) : null}
          </>
        )}
        {known.ndf === false ? (
          <p className="nd-note" data-part="ndf-missing">
            {t("local.start.ndfMissing")}
          </p>
        ) : null}
        {existing === null ? null : (
          <div className="nd-existing" role="status" data-part="existing-session" data-existing={existing.kind}>
            <p>{t(`local.start.existing.${existing.kind}.note`, { name: nameOf(existing.container) })}</p>
            <Button onClick={() => openExisting(existing)}>{t(`local.start.existing.${existing.kind}.action`)}</Button>
          </div>
        )}
        {canCreate ? (
          <p>
            <Link className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId: createTeam })}?item=projects&new=1`} onClick={onClose}>
              {t("local.start.createProject")}
            </Link>
          </p>
        ) : null}
        <TextField label={t("local.start.name")} value={name} onChange={setName} maxLength={SESSION_NAME_MAX} />
        <p className="nd-note">{t("local.start.nameNote")}</p>
        <TextField label={t("local.start.branch")} value={branch} onChange={setBranch} suggestions={known.branches} />
        <p className="nd-note" data-part="branch-note">
          {t("local.start.branchNote")} {known.branches.length === 0 ? t("local.start.branchesUnknown") : null}
        </p>
        <MachineField choices={choices} machine={machine} onChange={setMachineId} onClose={onClose} />
        {secrets.part}
        <ActionNotes action={action} online={online} />
        <AskDialog action={action} />
      </div>
    </ConfirmDialog>
  );
}
