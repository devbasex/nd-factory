import { NDF_HOME_NAME } from "@nd-factory/contracts/ndf-home";
import { SESSION_NAME_MAX } from "@nd-factory/contracts/rows/local";
import { createContext, type ReactNode, useContext, useEffect, useEffectEvent, useMemo, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router";
import { FrameSourceContext } from "../../app/frame-data.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { myWorkPath, projectSettingsPath, projectsPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { FormDialog } from "../../ui/form-dialog.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { readNdfAuths } from "../setup/setup-feed.ts";
import { authsReady } from "../setup/setup-steps.ts";
import { NEW_TAB } from "../shared/refusal-next-step.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { NdfHomeCreate } from "../work/ndf-home-create.tsx";
import { useConnectorTeam } from "./connector-team.tsx";
import { type ChosenGroup, type GroupChoice, MISSION_PLACE, projectPlace, useGroupChoice } from "./group-choice.tsx";
import { MachineFix } from "./machine-fix.tsx";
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

/** 別のタブで用を済ませて戻ったとき（ページが見えるようになったとき）に run を呼ぶ */
function useOnReturn(run: () => void): void {
  const onVisible = useEffectEvent(() => {
    if (document.visibilityState === "visible") run();
  });
  useEffect(() => {
    const listener = () => onVisible();
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  }, []);
}

/** ndf-home のプロジェクト（読んでいる間は undefined、まだ無ければ null）と、読めなかったか。まだ無ければ、別のタブで接続して戻ったときに読み直す */
export function useWorkProjectRead(client: RouteClient<"R2">, io: ScreenIo): { projectId: string | null | undefined; failed: boolean } {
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
  const read = useScreenRead(spec, client, io);
  const self = valueOf(read);
  const projectId = self === null ? undefined : (self.work_project_id ?? null);
  // 使えるマシンと渡るシークレットは ndf-home のプロジェクトのチームとリポジトリで決まるので、プロジェクトの一覧も読み直す
  const { reload: reloadProjects } = useContext(FrameSourceContext);
  useOnReturn(() => {
    if (projectId !== null || !io.online()) return;
    read.reload();
    reloadProjects?.();
  });
  return { projectId, failed: self === null && read.kind !== "loading" };
}

/** ndf-home のプロジェクト。読んでいる間と読めなかったときは undefined、まだ無ければ null */
export const useWorkProject = (client: RouteClient<"R2">, io: ScreenIo): string | null | undefined => useWorkProjectRead(client, io).projectId;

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
  readonly group?: ChosenGroup;
  readonly from: HandoffStart | undefined;
};

/** 残した書きかけ。ページを移っても残るよう、ログインの間に 1 つだけ置く。端末には保存しない */
export const NewSessionDraftContext = createContext<readonly [NewSessionDraft | null, (next: NewSessionDraft | null) => void]>([null, () => {}]);

/** 準備の段階を出す会話の場所。会話がまだ無いので、置き場と会話の ID の両方にセッションのコンテナの ID を入れる */
export const preparingPath = (machineId: string, sessionId: string): string => generatePath(routePath("R17"), { machineId, containerId: sessionId, sessionId });

/** 自分のマシンの NDF の認証を、選ばせている間に読む。別のタブで認証して戻ったら読み直す。machineIds が空なら読まない */
export function useMachineAuths(client: RouteClient<"R2"> | null, machineIds: readonly string[], online: boolean): (machineId: string) => MachineAuth {
  const [read, setRead] = useState<{ key: string; auths: ReadonlyMap<string, MachineAuth> } | null>(null);
  // 一覧は 5 秒ごとに新しい配列で届くので、ID が変わったときだけ読み直す
  const key = machineIds.join(",");
  const [returns, setReturns] = useState(0);
  useOnReturn(() => setReturns((count) => count + 1));
  useEffect(() => {
    if (client === null || !online || key === "") return;
    return untilCleanup(
      readNdfAuths(client, key.split(",")),
      (found) => setRead({ key, auths: new Map([...found].map(([id, value]) => [id, authsReady(value) ? "ready" : "missing"])) }),
      // 読み直しに失敗したら、前に読んだ値を残す
      () => setRead((before) => (before?.key === key ? before : { key, auths: new Map() })),
    );
  }, [client, key, online, returns]);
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

type MachineFieldProps = { choices: readonly MachineChoice[]; machine: MachineChoice | undefined; onChange: (machineId: string) => void };

/** マシンを選ぶ欄。選べないマシンの理由と直すページ、選べるマシンが無いときのマシンの設定への案内を添える。直すページは新しいタブで開き、書いた内容を残す */
function MachineField({ choices, machine, onChange }: MachineFieldProps) {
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
                  {" "}
                  <MachineFix block={block} machine={m} />
                </li>,
              ],
        )}
      </ul>
      {machine === undefined && !choices.some((c) => c.block === "authReading") ? (
        <p className="nd-note" data-part="no-machines">
          {t("local.start.noMachines")}{" "}
          <Link to={routePath("R19")} {...NEW_TAB}>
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

/** ミッションモードの説明。ndf-home がまだ無ければ、作る案内を出す。接続のページは新しいタブで開き、書いた内容を残す */
export function MissionNote({ workProjectId }: { workProjectId: string | null | undefined }) {
  const { t } = useI18n();
  if (workProjectId === undefined) return <p className="nd-note">{t("local.start.missionReading")}</p>;
  if (workProjectId === null) {
    return (
      <div data-part="mission-no-home">
        <p className="nd-note">{t("local.start.missionNoHome")}</p>
        <NdfHomeCreate name={NDF_HOME_NAME} />
        <p>
          <Link className="nd-link-block" to={myWorkPath} {...NEW_TAB}>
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
  // 初めから選んでおく種類。無ければ、プロジェクトがあるかで決める
  kind?: SessionKind;
};

export function NewSessionDialog(props: NewSessionDialogProps) {
  const writer = useContext(NewSessionWriterContext);
  return props.open && writer !== null ? <OpenNewSession {...props} client={writer.client} io={writer.io} /> : null;
}

/** 開いたときに欄へ入れておく値。残した書きかけがあればそれを、無ければ続ける元のセッションのプロジェクトとリポジトリを使う */
function initialValues(draft: NewSessionDraft | undefined, given: HandoffStart | undefined): Omit<NewSessionDraft, "teamId" | "asked"> & { readonly asked: AskedSecrets | undefined } {
  if (draft !== undefined) return draft;
  return { projectId: given?.project_id ?? "", repository: given?.repository ?? "", branch: "", name: "", machineId: "", asked: undefined, from: given };
}

/** 設定を開いて離れる前に残す書きかけ。何も選ばず、書いていなければ null。selected は、欄に出ているプロジェクトとリポジトリと、選んだ引継ぎ文書 */
function draftToKeep(written: Omit<NewSessionDraft, "from">, selected: { projectId: string; repository: string; picked: HandoffStart["continue_from"] | undefined }): NewSessionDraft | null {
  const { projectId, repository, picked } = selected;
  const isWritten = [written.projectId, written.repository, written.branch.trim(), written.name.trim(), written.machineId].some((value) => value !== "") || written.asked.ids.size > 0 || picked !== undefined;
  if (!isWritten) return null;
  return { ...written, projectId, repository, from: picked === undefined ? undefined : { project_id: projectId, repository, continue_from: picked } };
}

/** 「プロジェクトを作成」の入口。選んでいるチーム（「すべてのチーム」なら持ち主の最初のチーム）で作れなければ出さない */
function CreateProjectLink({ teamId, owned, onClose }: Pick<NewSessionDialogProps, "teamId" | "owned" | "onClose">) {
  const { t } = useI18n();
  const team = teamId ?? owned[0]?.team_id;
  if (team === undefined || !owned.some((own) => own.team_id === team)) return null;
  return (
    <p>
      <Link className="nd-link-block" to={projectsPath(team, true)} onClick={onClose}>
        {t("local.start.createProject")}
      </Link>
    </p>
  );
}

/** 始めるセッションの種類。切り替えるまでは開発。一覧を読み終えて、プロジェクトが 1 つも無いと分かったときだけミッションモードにする */
function useSessionKind(read: SessionFeed["projectsRead"], projects: readonly unknown[], given: SessionKind | undefined): readonly [SessionKind, (kind: SessionKind) => void] {
  const [chosen, setChosen] = useState<SessionKind | null>(given ?? null);
  const initial = read === "read" && projects.length === 0 ? "mission" : "project";
  return [chosen ?? initial, setChosen];
}

/** プロジェクトとリポジトリの選択。選ぶまでは、最初のプロジェクトと、主のリポジトリ */
function useRepositoryChoice(feed: SessionFeed, teamId: string | null, initial: { projectId: string; repository: string }) {
  const projects = useMemo(() => feed.projects.filter((p) => teamId === null || p.team_id === teamId), [feed.projects, teamId]);
  // ミッションモードの間も持ち続け、戻したときに選んだものを残す
  const [projectId, setProjectId] = useState(initial.projectId);
  const [repository, setRepository] = useState(initial.repository);
  const project = projects.find((p) => p.project_id === projectId) ?? projects[0];
  // 主のリポジトリを先に出す
  const repositories = feed.repositories.filter((r) => r.project_id === project?.project_id).sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false));
  const repo = (repositories.find((r) => r.github_repo === repository) ?? repositories[0])?.github_repo ?? "";
  const chooseProject = (value: string) => {
    setProjectId(value);
    setRepository("");
  };
  return { projects, project, repositories, repo, chosen: { projectId, repository }, chooseProject, chooseRepository: setRepository };
}

/** マシンの選択。選ぶまでと、選んだマシンが選べなくなったときは、空きの多いマシン */
function useMachineChoice(client: RouteClient<"R2">, feed: SessionFeed, online: boolean, teamId: string | null, initial: string) {
  const authOf = useMachineAuths(client, feed.machines.map((m) => m.machine_id), online);
  const choices = machineChoices(feed.machines, teamId, authOf);
  const [machineId, setMachineId] = useState(initial);
  const machine = choices.find((c) => c.machine.machine_id === machineId && c.block === null) ?? choices.find((c) => c.block === null);
  // 選べるマシンが無ければ（NDF の認証を読んでいる途中も）、選べるようになるまで「開始」を押せなくする（押しても何も起きないため）
  return { choices, machine, machineId, setMachineId };
}

type ProjectFieldsProps = { choice: ReturnType<typeof useRepositoryChoice>; read: SessionFeed["projectsRead"]; isPublic: boolean; hasNdf: boolean | null; handoffs: ReactNode; onSettings: (projectId: string) => void };

/** 選んだリポジトリに NDF の設定が無いと分かったときの、セットアップを勧める文 */
function NdfNote({ hasNdf }: { hasNdf: boolean | null }) {
  const { t } = useI18n();
  if (hasNdf !== false) return null;
  return (
    <p className="nd-note" data-part="ndf-missing">
      {t("local.start.ndfMissing")}
    </p>
  );
}

/** プロジェクトとリポジトリを選ぶ欄。リポジトリのすぐ下に、引継ぎ文書の選択と、公開のリポジトリの説明を添える。選べるプロジェクトが無ければ、その知らせ */
function ProjectFields({ choice, read, isPublic, hasNdf, handoffs, onSettings }: ProjectFieldsProps) {
  const { t } = useI18n();
  const { projects, project, repositories, repo } = choice;
  if (project === undefined) {
    return (
      <>
        <ProjectsNote read={read} />
        <NdfNote hasNdf={hasNdf} />
      </>
    );
  }
  return (
    <>
      <div className="nd-field-row">
        <SelectField label={t("local.start.project")} value={project.project_id} options={projects.map((p) => ({ value: p.project_id, label: p.name ?? p.project_id }))} onChange={choice.chooseProject} />
        <Link className="nd-link-block" to={projectSettingsPath(project.project_id)} onClick={() => onSettings(project.project_id)} data-part="project-settings">
          {t("local.start.projectSettings")}
        </Link>
      </div>
      {repositories.length > 1 ? (
        <SelectField label={t("local.start.repository")} value={repo} options={repositories.map((r) => ({ value: r.github_repo, label: r.github_repo }))} onChange={choice.chooseRepository} />
      ) : (
        <p data-part="repository">
          {t("local.start.repository")}: {repo}
        </p>
      )}
      {handoffs}
      {repo !== "" && isPublic ? (
        <p className="nd-note" data-part="public-note">
          {t("local.start.publicNote")}
        </p>
      ) : null}
      <NdfNote hasNdf={hasNdf} />
    </>
  );
}

/** 同じリポジトリの自分のセッションの知らせと、それを開くボタン */
function ExistingNote({ existing, feed, onClose }: { existing: NonNullable<ReturnType<typeof existingSession>>; feed: SessionFeed; onClose: () => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const nameOf = useSessionName(feed);
  const { kind, container } = existing;
  const open = () => {
    onClose();
    // 停止中なら、再開のボタンのある準備のページへ移る
    void navigate(kind === "stopped" ? preparingPath(container.machine_id, container.session_id) : containerPath(feed, container));
  };
  return (
    <div className="nd-existing" role="status" data-part="existing-session" data-existing={kind}>
      <p>{t(`local.start.existing.${kind}.note`, { name: nameOf(container) })}</p>
      <Button onClick={open}>{t(`local.start.existing.${kind}.action`)}</Button>
    </div>
  );
}

type ContainerRow = SessionFeed["containers"][number];

// ブランチの一覧を付けて読んだ、自分のセッションのコンテナ。読み直しの続くセッションの一覧では頼まず、ブランチの欄を出したときに 1 回だけ読む
// （docs/nd-factory/detail/database.md の「手元の会話のテーブル」）。undefined は読んでいる途中、null は読めなかった
function useBranchContainers(client: RouteClient<"R2">, online: boolean): readonly ContainerRow[] | null | undefined {
  const [read, setRead] = useState<readonly ContainerRow[] | null>();
  useEffect(() => {
    if (!online) return;
    return untilCleanup(
      client.call("session_containers.list", [{ branches: true }]),
      (reply) => {
        const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        setRead(first?.ok === true ? first.items : null);
      },
      () => setRead(null),
    );
  }, [client, online]);
  return online ? read : (read ?? null);
}

type BranchFieldProps = { client: RouteClient<"R2">; online: boolean; containers: readonly ContainerRow[]; repository: string; branch: string; onChange: (branch: string) => void };

/** 始めるブランチの欄。候補を読めなければセッションの一覧にある分を使い、それも無ければそのことを添える */
function BranchField({ client, online, containers, repository, branch, onChange }: BranchFieldProps) {
  const { t } = useI18n();
  const read = useBranchContainers(client, online);
  const { branches, remaining } = knownRepository(read ?? containers, repository);
  return (
    <>
      <TextField label={t("local.start.branch")} value={branch} onChange={onChange} suggestions={branches} />
      <p className="nd-note" data-part="branch-note">
        {t("local.start.branchNote")} {read !== undefined && branches.length === 0 ? t("local.start.branchesUnknown") : null}
      </p>
      <RemainingNote
        remaining={remaining}
        all={
          <>
            {t("local.start.branchesRemaining")}{" "}
            <a href={`https://github.com/${repository}/branches/all`} {...NEW_TAB}>
              {t("local.start.branchesAll")}
            </a>
          </>
        }
      />
    </>
  );
}

type OpenProps = NewSessionDialogProps & { client: RouteClient<"R2">; io: ScreenIo };
type InitialValues = ReturnType<typeof initialValues>;

/** 始める場所。セッションの種類・プロジェクトとリポジトリ・マシンの選択 */
function useSessionPlace({ feed, teamId, client, io, kind: given }: OpenProps, initial: InitialValues) {
  const workProjectId = useWorkProject(client, io);
  const choice = useRepositoryChoice(feed, teamId, initial);
  const [kind, setKind] = useSessionKind(feed.projectsRead, choice.projects, given);
  const mission = kind === "mission";
  const project = mission ? feed.projects.find((p) => p.project_id === workProjectId) : choice.project;
  const machines = useMachineChoice(client, feed, io.online(), project?.team_id ?? null, initial.machineId);
  return { workProjectId, choice, kind, setKind, mission, machines };
}
type SessionPlace = ReturnType<typeof useSessionPlace>;

/** 渡るシークレットを読む場所。アカウントグループを選ぶまでは無い。ミッションのセッションに渡るものは、アカウントグループを選ばせる人にだけ出す */
function offerPlace(feed: SessionFeed, { workProjectId, choice: { project, repo }, mission }: SessionPlace, group: GroupChoice): Parameters<typeof useSecretChoice>[1] {
  if (group.asks && group.group === undefined) return null;
  if (!mission || !group.asks) return project === undefined ? null : { project_id: project.project_id, repository: repo, ...group.values };
  const repository = feed.repositories.find((r) => r.project_id === workProjectId && r.primary === true)?.github_repo;
  return typeof workProjectId !== "string" || repository === undefined ? null : { project_id: workProjectId, repository, mission: true, ...group.values };
}

/** 始めるセッションへ渡すもの。続ける元の引継ぎ文書・アカウントグループ・シークレット・コネクタに使うチームの選択 */
function useSessionGives({ feed, draft, client, io }: OpenProps, initial: InitialValues, place: SessionPlace) {
  const online = io.online();
  const { project, repo } = place.choice;
  const machine = place.machines.machine?.machine;
  const handoff = useHandoffChoice(client, project?.project_id, repo, online, machine, feed.machines, initial.from?.continue_from);
  const group = useGroupChoice(feed, place.mission ? MISSION_PLACE : projectPlace(feed.containers, project, handoff.values.continue_from?.session_id), draft?.group);
  const secrets = useSecretChoice(client, offerPlace(feed, place, group), { online, cloudTokens: machine?.cloud_tokens ?? true, initial: initial.asked });
  const connectorTeam = useConnectorTeam(feed.teams);
  return { handoff, group, secrets, connectorTeam };
}
type SessionGives = ReturnType<typeof useSessionGives>;

/** 知らせる、同じリポジトリの自分のセッション。一覧に並ぶのは自分のセッションだけなので、ほかの人のものは当たらない */
function existingToShow(feed: SessionFeed, { mission, choice }: SessionPlace, from: HandoffStart | undefined): ReturnType<typeof existingSession> {
  // ミッションのセッションはいくつでも持てるので知らせない
  if (mission) return null;
  // 続ける元のセッションは、開くように勧めない
  return existingSession(feed.containers.filter((c) => c.session_id !== from?.continue_from.session_id), choice.repo);
}

type StartRequest = { operation: "consultations.create" | "session_containers.create"; projectId: string; values: Record<string, unknown> };

/** 始める指示。始める場所が決まらないか、渡るシークレットを読んでいる間は null */
function startRequest({ workProjectId, choice: { project, repo }, mission }: SessionPlace, { handoff, group, secrets, connectorTeam }: SessionGives, { name, branch }: { name: string; branch: string }): StartRequest | null {
  if (mission) {
    if (typeof workProjectId !== "string") return null;
    return { operation: "consultations.create", projectId: workProjectId, values: { project_id: workProjectId, ...filled("name", name), ...group.values, ...connectorTeam.values } };
  }
  if (project === undefined || repo === "" || secrets.reading) return null;
  return { operation: "session_containers.create", projectId: project.project_id, values: { repository: repo, ...filled("branch", branch), ...filled("name", name), ...secrets.values, ...handoff.values, ...group.values } };
}

/** 渡るシークレットの欄。アカウントグループを選ぶまでは、選ぶと出ることを知らせる */
function SecretFields({ mission, group, secrets }: Pick<SessionPlace, "mission"> & Pick<SessionGives, "group" | "secrets">) {
  const { t } = useI18n();
  return (
    <>
      {group.asks && group.group === undefined ? (
        <p className="nd-note" data-part="secrets-unchosen">
          {t("screens.accountGroups.start.secrets")}
        </p>
      ) : null}
      {mission && !group.asks ? null : secrets.part}
    </>
  );
}

function OpenNewSession(props: OpenProps) {
  const { onClose, feed, teamId, owned, from: given, draft, client, io } = props;
  const { t } = useI18n();
  const navigate = useNavigate();
  const online = io.online();
  const initial = initialValues(draft, given);
  const [, keep] = useContext(NewSessionDraftContext);
  const action = useSettingsAction(client, io, { returnTo: "/", failed: "local.answer.actionFailed", reload: feed.reload });

  const [branch, setBranch] = useState(initial.branch);
  const [name, setName] = useState(initial.name);
  const place = useSessionPlace(props, initial);
  const { workProjectId, choice, mission, machines } = place;
  const { project, repo } = choice;
  const publicRepository = usePublicRepository(client, project?.project_id, repo, online);
  const gives = useSessionGives(props, initial, place);
  const { handoff, group, secrets } = gives;
  const { ndf: hasNdf } = knownRepository(feed.containers, repo);
  const existing = existingToShow(feed, place, initial.from);

  const leaveForSettings = (projectId: string) => {
    keep(draftToKeep({ teamId, ...choice.chosen, branch, name, machineId: machines.machineId, asked: secrets.asked, group: group.chosen }, { projectId, repository: repo, picked: handoff.values.continue_from }));
    onClose();
  };

  // 始める指示を送り、受け付けられたら準備の段階を出す会話の場所へ移る
  const begin = (machineId: string, { operation, projectId, values }: StartRequest) =>
    action.run(operation, { machine_id: machineId, ...values }, { ids: { project_id: projectId } }, "local.start.started", (item) => {
      const sessionId = item["session_id"];
      if (typeof sessionId !== "string") return;
      onClose();
      void navigate(preparingPath(machineId, sessionId));
    });

  const start = () => {
    if (machines.machine === undefined || !online || action.busy || !group.ready) return;
    const request = startRequest(place, gives, { name, branch });
    if (request !== null) begin(machines.machine.machine.machine_id, request);
  };

  const notReady = mission ? typeof workProjectId !== "string" : project === undefined || secrets.reading;
  return (
    <FormDialog open title={t("local.start.title")} body={t("local.start.lead")} confirmLabel={t("local.start.start")} confirmDisabled={machines.machine === undefined || notReady || !group.ready} onConfirm={start} onClose={onClose}>
      <div data-part="new-session" data-mission={mission}>
        <KindSwitch kind={place.kind} onChange={place.setKind} />
        {mission ? <MissionNote workProjectId={workProjectId} /> : null}
        {mission ? null : <ProjectFields choice={choice} read={feed.projectsRead} isPublic={publicRepository === true} hasNdf={hasNdf} handoffs={handoff.part} onSettings={leaveForSettings} />}
        {mission || project !== undefined ? group.part : null}
        {mission ? gives.connectorTeam.part : null}
        {existing === null ? null : <ExistingNote existing={existing} feed={feed} onClose={onClose} />}
        {mission ? null : <CreateProjectLink teamId={teamId} owned={owned} onClose={onClose} />}
        <TextField label={t("local.start.name")} value={name} onChange={setName} maxLength={SESSION_NAME_MAX} />
        <p className="nd-note">{t("local.start.nameNote")}</p>
        {mission || project === undefined ? null : <BranchField client={client} online={online} containers={feed.containers} repository={repo} branch={branch} onChange={setBranch} />}
        <MachineField choices={machines.choices} machine={machines.machine} onChange={machines.setMachineId} />
        <SecretFields {...{ mission, group, secrets }} />
        <ActionNotes action={action} online={online} />
        <AskDialog action={action} />
      </div>
    </FormDialog>
  );
}
