import { NDF_HOME_NAME } from "@nd-factory/contracts/ndf-home";
import { SESSION_NAME_MAX } from "@nd-factory/contracts/rows/local";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath, myWorkPath, projectSettingsPath, projectsPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { FormDialog } from "../../ui/form-dialog.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { readNdfAuths } from "../setup/setup-feed.ts";
import { authsReady } from "../setup/setup-steps.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { NdfHomeCreate } from "../work/ndf-home-create.tsx";
import { BLOCK_KEYS, existingSession, freeGb, knownRepository, type MachineAuth, type MachineChoice, machineChoices } from "./new-session.ts";
import type { SessionFeed } from "./session-feed.ts";
import { containerPath, useSessionName } from "./session-nav.tsx";
import { type HandoffStart, useHandoffChoice } from "./session-handoffs.tsx";
import { type AskedSecrets, useSecretChoice } from "./session-secrets.tsx";

// 「新しいセッション」のダイアログ（docs/nd-factory/detail/web-screens.md の「セッションを始めてから指示するまで」）。
// プロジェクト・リポジトリ・ブランチ・マシンを選んで始め、準備の段階を出す会話の場所（R17）へ移る。
// プロジェクトの欄の上の切り替えで「ミッションモード」を選ぶと、ndf-home のミッションのセッションを始める（docs/nd-factory/mission-work.md の
// 「セッションとしてのミッションモード」）。プロジェクトを含む開発の欄を隠し、マシンと名前だけを選ぶ。いくつでも始められる

/** 始めるセッションの種類。project はリポジトリの開発、mission はリポジトリ外の作業 */
const SESSION_KINDS = ["project", "mission"] as const;
type SessionKind = (typeof SESSION_KINDS)[number];

/** ndf-home のプロジェクト。読んでいる間は undefined、まだ無ければ null */
export function useWorkProject(client: RouteClient<"R2">, io: ScreenIo): string | null | undefined {
  const spec = useMemo(
    (): ReadSpec<"R2", { work_project_id?: string } | null> => ({
      reads: [{ op: "users.get", item: {} }],
      snapshot: { kind: "self", targetId: "self" },
      offline: "readable",
      returnTo: "/",
      select: (parts) => (parts["users.get"] ?? null) as { work_project_id?: string } | null,
    }),
    [],
  );
  const self = valueOf(useScreenRead(spec, client, io));
  return self === null ? undefined : (self.work_project_id ?? null);
}

/** 枠の書き込みの口。枠の一覧と同じ R2 の操作で送る */
export const NewSessionWriterContext = createContext<{ client: RouteClient<"R2">; io: ScreenIo } | null>(null);

/** 「このプロジェクトの設定」を開いて離れたときの書きかけ。teamId は、ダイアログを開いたときに選んでいたチーム */
export type NewSessionDraft = {
  readonly teamId: string | null;
  readonly projectId: string;
  readonly repository: string;
  readonly branch: string;
  readonly name: string;
  readonly machineId: string;
  readonly asked: AskedSecrets;
  readonly from: HandoffStart | undefined;
};

/** 残した書きかけ。ページを移っても残るよう、ログインの間に 1 つだけ置く。端末には保存しない */
export const NewSessionDraftContext = createContext<readonly [NewSessionDraft | null, (next: NewSessionDraft | null) => void]>([null, () => {}]);

/** 準備の段階を出す会話の場所。会話がまだ無いので、置き場と会話の ID の両方にセッションのコンテナの ID を入れる */
export const preparingPath = (machineId: string, sessionId: string): string => generatePath(routePath("R17"), { machineId, containerId: sessionId, sessionId });

/** 自分のマシンの NDF の認証を、選ばせている間に 1 回読む。machineIds が空なら読まない */
export function useMachineAuths(client: RouteClient<"R2"> | null, machineIds: readonly string[], online: boolean): (machineId: string) => MachineAuth {
  const [read, setRead] = useState<{ key: string; auths: ReadonlyMap<string, MachineAuth> } | null>(null);
  // 一覧は 5 秒ごとに新しい配列で届くので、ID が変わったときだけ読み直す
  const key = machineIds.join(",");
  useEffect(() => {
    if (client === null || !online || key === "") return;
    return untilCleanup(
      readNdfAuths(client, key.split(",")),
      (found) => setRead({ key, auths: new Map([...found].map(([id, value]) => [id, authsReady(value) ? "ready" : "missing"])) }),
      () => setRead({ key, auths: new Map() }),
    );
  }, [client, key, online]);
  if (client === null || !online) return () => "unknown";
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

/** マシンを選ぶ欄。選べないマシンの理由と直すページ、選べるマシンが無いときのマシンの設定への案内を添える */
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

/** 始めるセッションの種類の切り替え。見た目はセッションの一覧の並べ方の切り替えと同じ */
function KindSwitch({ kind, onChange }: { kind: SessionKind; onChange: (kind: SessionKind) => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-modes" role="group" aria-label={t("local.start.kind.label")} data-part="session-kind">
      {SESSION_KINDS.map((value) => (
        <button key={value} type="button" aria-pressed={kind === value} onClick={() => onChange(value)}>
          {t(`local.start.kind.${value}`)}
        </button>
      ))}
    </div>
  );
}

/** ミッションモードの説明。ndf-home がまだ無ければ、作る案内を出す */
export function MissionNote({ workProjectId, onClose }: { workProjectId: string | null | undefined; onClose: () => void }) {
  const { t } = useI18n();
  if (workProjectId === undefined) return <p className="nd-note">{t("local.start.missionReading")}</p>;
  if (workProjectId === null) {
    return (
      <div data-part="mission-no-home">
        <p className="nd-note">{t("local.start.missionNoHome")}</p>
        <NdfHomeCreate name={NDF_HOME_NAME} />
        <p>
          <Link className="nd-link-block" to={myWorkPath} onClick={onClose}>
            {t("local.start.missionConnect")}
          </Link>
        </p>
      </div>
    );
  }
  return (
    <p className="nd-note" data-part="mission-note">
      {t("local.start.missionNote")}
    </p>
  );
}

/** 選べるプロジェクトが無いときの知らせ。一覧を読み終えるまでは、無いと書かない */
function ProjectsNote({ read }: { read: SessionFeed["projectsRead"] }) {
  const { t } = useI18n();
  if (read === "reading") return <p className="nd-note" role="status" data-part="projects-reading">{t("local.start.projectsReading")}</p>;
  if (read === "failed") return <p className="nd-note" role="alert" data-part="projects-unread">{t("local.start.projectsUnread")}</p>;
  return <p className="nd-note" data-part="no-projects">{t("local.start.noProjects")}</p>;
}

export type NewSessionDialogProps = {
  open: boolean;
  onClose: () => void;
  feed: SessionFeed;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  // 持ち主のチーム（プロジェクトを作成できる）
  owned: readonly { team_id: string }[];
  // 「前のセッションから続ける」を選んだ状態で開くときの、続ける元
  from?: HandoffStart;
  // 「入力に戻る」で開くときの、残した書きかけ
  draft?: NewSessionDraft;
};

export function NewSessionDialog(props: NewSessionDialogProps) {
  const writer = useContext(NewSessionWriterContext);
  return props.open && writer !== null ? <OpenNewSession {...props} client={writer.client} io={writer.io} /> : null;
}

function OpenNewSession({ onClose, feed, teamId, owned, from: given, draft, client, io }: NewSessionDialogProps & { client: RouteClient<"R2">; io: ScreenIo }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const online = io.online();
  const from = draft === undefined ? given : draft.from;
  const [, keep] = useContext(NewSessionDraftContext);
  const action = useSettingsAction(client, io, { returnTo: "/", failed: "local.answer.actionFailed", reload: feed.reload });

  const workProjectId = useWorkProject(client, io);
  const projects = useMemo(() => feed.projects.filter((p) => teamId === null || p.team_id === teamId), [feed.projects, teamId]);
  // 切り替えるまでは開発。一覧を読み終えて、プロジェクトが 1 つも無いと分かったときだけミッションモードにする
  const [chosenKind, setChosenKind] = useState<SessionKind | null>(null);
  const kind = chosenKind ?? (feed.projectsRead === "read" && projects.length === 0 ? "mission" : "project");
  const mission = kind === "mission";
  // 選ぶまでは最初のプロジェクト。ミッションモードの間も持ち続け、戻したときに選んだものを残す
  const [projectId, setProjectId] = useState(draft?.projectId ?? from?.project_id ?? "");
  const project = projects.find((p) => p.project_id === projectId) ?? projects[0];
  // 主のリポジトリを先に出す
  const repositories = feed.repositories.filter((r) => r.project_id === project?.project_id).sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false));
  const [repository, setRepository] = useState(draft?.repository ?? from?.repository ?? "");
  const repo = repositories.find((r) => r.github_repo === repository)?.github_repo ?? repositories[0]?.github_repo ?? "";
  const [branch, setBranch] = useState(draft?.branch ?? "");
  const [name, setName] = useState(draft?.name ?? "");
  const known = knownRepository(feed.containers, repo);
  // 一覧に並ぶのは自分のセッションだけなので、ほかの人のものは当たらない。ミッションのセッションはいくつでも持てるので知らせない
  // 続ける元のセッションは、開くように勧めない
  const existing = mission ? null : existingSession(feed.containers.filter((c) => c.session_id !== from?.continue_from.session_id), repo);
  const nameOf = useSessionName(feed);
  const authOf = useMachineAuths(client, feed.machines.map((m) => m.machine_id), online);
  const teamOfChoice = mission ? (feed.projects.find((p) => p.project_id === workProjectId)?.team_id ?? null) : (project?.team_id ?? null);
  const choices = machineChoices(feed.machines, teamOfChoice, authOf);
  const [machineId, setMachineId] = useState(draft?.machineId ?? "");
  // 選んだマシンが選べなくなったら、空きの多いマシンへ戻す
  const machine = choices.find((c) => c.machine.machine_id === machineId && c.block === null) ?? choices.find((c) => c.block === null);
  // 選べるマシンがまだ無く、NDF の認証を読んでいる途中のマシンがあれば、読み終えるまで「開始」を押せなくする（押しても何も起きないため）
  const authsReading = machine === undefined && choices.some((c) => c.block === "authReading");
  const createTeam = teamId ?? owned[0]?.team_id ?? null;
  const canCreate = createTeam !== null && owned.some((team) => team.team_id === createTeam);

  const publicRepository = usePublicRepository(client, project?.project_id, repo, online);
  const secrets = useSecretChoice(client, project?.project_id, repo, online, machine?.machine.cloud_tokens ?? true, draft?.asked);
  const handoff = useHandoffChoice(client, project?.project_id, repo, online, machine?.machine, feed.machines, from?.continue_from);

  // 設定を開いて離れる前に、書きかけを残す。何も選ばず、書いていなければ残さない
  const leaveForSettings = (selected: string) => {
    const picked = handoff.values.continue_from;
    const written = [projectId, repository, branch.trim(), name.trim(), machineId].some((value) => value !== "") || secrets.asked.ids.size > 0 || picked !== undefined;
    const start = picked === undefined ? undefined : { project_id: selected, repository: repo, continue_from: picked };
    keep(written ? { teamId, projectId: selected, repository: repo, branch, name, machineId, asked: secrets.asked, from: start } : null);
    onClose();
  };

  const openExisting = ({ kind, container }: NonNullable<typeof existing>) => {
    onClose();
    // 停止中なら、再開のボタンのある準備のページへ移る
    void navigate(kind === "stopped" ? preparingPath(container.machine_id, container.session_id) : containerPath(feed, container));
  };

  const startMission = () => {
    if (typeof workProjectId !== "string" || machine === undefined || !online || action.busy) return;
    const values = { machine_id: machine.machine.machine_id, web: false, ...filled("name", name) };
    action.run("consultations.create", { project_id: workProjectId, ...values }, { ids: { project_id: workProjectId } }, "local.start.started", (item) => {
      const sessionId = item["session_id"];
      if (typeof sessionId !== "string") return;
      onClose();
      void navigate(preparingPath(values.machine_id, sessionId));
    });
  };

  const start = () => {
    if (mission) return startMission();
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
    <FormDialog open title={t("local.start.title")} body={t("local.start.lead")} confirmLabel={t("local.start.start")} confirmDisabled={authsReading || (mission ? typeof workProjectId !== "string" : project === undefined || secrets.reading)} onConfirm={start} onClose={onClose}>
      <div data-part="new-session" data-mission={mission}>
        <KindSwitch kind={kind} onChange={setChosenKind} />
        {mission ? (
          <MissionNote workProjectId={workProjectId} onClose={onClose} />
        ) : project === undefined ? (
          <ProjectsNote read={feed.projectsRead} />
        ) : (
          <>
            <div className="nd-field-row">
              <SelectField
                label={t("local.start.project")}
                value={project.project_id}
                options={projects.map((p) => ({ value: p.project_id, label: p.name ?? p.project_id }))}
                onChange={(value) => {
                  setProjectId(value);
                  setRepository("");
                }}
              />
              <Link className="nd-link-block" to={projectSettingsPath(project.project_id)} onClick={() => leaveForSettings(project.project_id)} data-part="project-settings">
                {t("local.start.projectSettings")}
              </Link>
            </div>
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
        {!mission && known.ndf === false ? (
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
        {canCreate && !mission ? (
          <p>
            <Link className="nd-link-block" to={projectsPath(createTeam, true)} onClick={onClose}>
              {t("local.start.createProject")}
            </Link>
          </p>
        ) : null}
        <TextField label={t("local.start.name")} value={name} onChange={setName} maxLength={SESSION_NAME_MAX} />
        <p className="nd-note">{t("local.start.nameNote")}</p>
        {mission || project === undefined ? null : (
          <>
            <TextField label={t("local.start.branch")} value={branch} onChange={setBranch} suggestions={known.branches} />
            <p className="nd-note" data-part="branch-note">
              {t("local.start.branchNote")} {known.branches.length === 0 ? t("local.start.branchesUnknown") : null}
            </p>
          </>
        )}
        <MachineField choices={choices} machine={machine} onChange={setMachineId} onClose={onClose} />
        {mission ? null : secrets.part}
        <ActionNotes action={action} online={online} />
        <AskDialog action={action} />
      </div>
    </FormDialog>
  );
}
