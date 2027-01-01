import { NDF_HOME_NAME } from "@nd-factory/contracts/ndf-home";
import { useContext, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { authSetupPath, myWorkPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { GuideText } from "../../ui/guide-text.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { projectPlace, useGroupChoice } from "../local/group-choice.tsx";
import { machineChoices } from "../local/new-session.ts";
import { NewSessionDialog, preparingPath } from "../local/new-session-dialog.tsx";
import { type SessionFeed, SessionFeedContext } from "../local/session-feed.ts";
import { MachineRegisterInline } from "../me-machine-setup.tsx";
import { availableRepositories, GithubConnect } from "../project-new-github.tsx";
import { machineNeedsAction } from "../settings/attention.ts";
import { itemServed } from "../settings/served-items.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { CreateTeam } from "../team-create.tsx";
import { NdfHomeCreate } from "../work/ndf-home-create.tsx";
import { AccountBody, GuideStart, Preparations, RepositoryAccessFigure, RepositoryBody } from "./setup-beginner.tsx";
import { SetupContinue } from "./setup-continue.tsx";
import { FirstStarts, ReadyStarts } from "./start-choice.tsx";
import { SetupContext, type SetupState } from "./setup-feed.ts";
import { authsReady, currentStep, type FirstSessionFacts, firstSession, readyMachines, type SetupProgress, type SetupStep, type SetupStepId } from "./setup-steps.ts";

// R18 サインイン直後のセットアップ（web-settings.md の「サインイン直後のセットアップ」・fewer-actions.md の「セットアップ」）。済んだかは今の状態から決め、進めるステップだけを開く。
// チームの作成・GitHub App の導入（戻ると R18 へ戻り、接続まで済ませる）・PC の登録・最初のセッションは、R18 の中で済ませる。
// 部品は設定と同じものを使い、同じ項目を 2 通りに作らない。NDF の認証だけは設定の続けて許可（R14）へ移り、そろうと R18 へ戻る

const TITLES: Record<SetupStepId, MessageKey> = {
  team: "screens.setup.steps.team.title",
  join: "screens.setup.steps.join.title",
  home: "screens.setup.steps.home.title",
  account: "screens.setup.steps.account.title",
  repository: "screens.setup.steps.repository.title",
  github: "screens.setup.steps.github.title",
  machine: "screens.setup.steps.machine.title",
  auth: "screens.setup.steps.auth.title",
  session: "screens.setup.steps.session.title",
};

const teamPath = (teamId: string, item: string) => `${generatePath(routePath("R9"), { teamId })}?item=${item}`;
const machinePath = (params: Record<string, string>) => `${routePath("R19")}?${new URLSearchParams(params).toString()}`;

// GitHub App の導入とプロジェクトの作成は設定の「チーム」（R9）の、PC の登録は R20 の、セッションの開始は枠（R2）の、進め方の選択は「アカウント」（R14）の操作で送る
type SetupClients = { team: RouteClient<"R9">; machine: RouteClient<"R20">; session: RouteClient<"R2">; account: RouteClient<"R14"> };

export type SetupProps = { client: RouteClient<"R18">; clients: SetupClients; io: ScreenIo; frame: FrameState; online: boolean };

export function SetupScreen({ client, clients, io, frame, online }: SetupProps) {
  const { t } = useI18n();
  const setup = useContext(SetupContext);
  const feed = useContext(SessionFeedContext);
  const guideOn = useContext(FeatureFlagsContext).get("guide.beginner_mode") === true;
  const action = useSettingsAction(client, io, { returnTo: routePath("R18"), failed: "screens.team.states.failed", reload: setup.reload });
  let body;
  if (!online) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (feed.kind === "error" || feed.kind === "uncached") body = <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  else if (setup.progress === null) body = <Loading />;
  else {
    const steps = <Steps progress={setup.progress} setup={setup} feed={feed} frame={frame} action={action} online={online} clients={clients} io={io} />;
    // 進め方をまだ選んでいなければ、ステップの前に選んでもらう。終えた人には聞かない
    body =
      guideOn && setup.progress.remaining > 0 ? (
        <GuideStart client={clients.account} io={io} invited={setup.progress.path === "invited"}>
          {steps}
        </GuideStart>
      ) : (
        steps
      );
  }
  return (
    <>
      <TopBar title={t("routes.setup.title")} />
      <ActionNotes action={action} online={online} />
      {body}
      <AskDialog action={action} />
    </>
  );
}

type StepsProps = {
  progress: SetupProgress;
  setup: SetupState;
  feed: SessionFeed;
  frame: FrameState;
  action: ReturnType<typeof useSettingsAction>;
  online: boolean;
  clients: SetupClients;
  io: ScreenIo;
};

function Steps({ progress, setup, feed, frame, action, online, clients, io }: StepsProps) {
  const { t } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  const { steps, remaining, path, beginner } = progress;
  const guideOn = flags.get("guide.beginner_mode") === true;
  // まだ何も済ませていないか。招待された人の「チームに参加」は初めから済んでいるので、数えない
  const untouched = steps.every((s) => s.state !== "done" || s.id === "join");
  // ビギナーモードは 1 つだけを開く。後のものは名前だけを見せ、進められるものは名前を押すと開く
  const [picked, setPicked] = useState<SetupStepId | null>(null);
  const current = beginner ? currentStep(steps, picked) : null;
  const isOpen = (step: SetupStep) => (beginner ? step.id === current : step.state === "open");
  const owned = (frame.teams ?? []).filter((team) => team.my_role === "owner");
  const heading =
    remaining === 0 ? t("screens.setup.doneTitle") : path === "first" ? t("screens.setup.welcome") : t("screens.setup.joinedTitle", { team: progress.joined[0] ?? "" });
  // 何も済んでいなければ空の状態として出す（描き分けの組の空）
  const state = steps.every((s) => s.state !== "done") ? "empty" : "rows";
  return (
    <section className="nd-setup" data-state={state} data-setup-path={path}>
      <h2>{heading}</h2>
      <p className="nd-note">{remaining === 0 ? t("screens.setup.doneLead") : t("screens.setup.lead", { count: remaining })}</p>
      {remaining === 0 && flags.get("mission_scenarios") === true ? <SetupContinue client={clients.session} io={io} online={online} /> : null}
      {remaining > 0 ? (
        <details data-part="setup-preparations" open={!guideOn && untouched}>
          <summary>{t("screens.setup.prepare.title")}</summary>
          <Preparations invited={path === "invited"} />
          {guideOn ? (
            <p>
              <Link to={`${routePath("R14")}?item=profile`}>{t("screens.setup.prepare.change")}</Link>
            </p>
          ) : null}
        </details>
      ) : null}
      {remaining > 0 && flags.get("first_guide") === true ? <FirstStarts progress={progress} setup={setup} io={io} teams={frame.teams} /> : null}
      <ol className="nd-setup-steps" aria-label={t("screens.setup.progress", { total: steps.length, done: steps.length - remaining })}>
        {steps.map((step, index) => (
          <li key={step.id} data-setup-step={step.id} data-step-state={beginner && step.state === "open" && !isOpen(step) ? "later" : step.state} aria-current={step.id === current ? "step" : undefined}>
            <p className="nd-setup-head">
              <span className="nd-setup-no" aria-hidden="true">
                {step.state === "done" ? "✓" : index + 1}
              </span>
              {beginner && step.state === "open" && !isOpen(step) ? (
                <button type="button" className="nd-setup-pick" onClick={() => setPicked(step.id)}>
                  {t(TITLES[step.id])}
                </button>
              ) : (
                <b>{step.id === current ? t("screens.setup.next", { step: t(TITLES[step.id]) }) : t(TITLES[step.id])}</b>
              )}
              {!beginner || step.state === "done" ? <StepBadge step={step} /> : null}
            </p>
            {!beginner && step.state === "blocked" && step.blockedBy !== undefined ? (
              <p className="nd-note">{t("screens.setup.blocked", { step: t(TITLES[step.blockedBy]) })}</p>
            ) : null}
            {step.id === "join" ? <p className="nd-note">{t("screens.setup.steps.join.value", { teams: progress.joined.join(t("screens.setup.separator")) })}</p> : null}
            {isOpen(step) ? <StepBody id={step.id} beginner={beginner} setup={setup} feed={feed} frame={frame} action={action} online={online} owned={owned} clients={clients} io={io} /> : null}
          </li>
        ))}
      </ol>
      <h2>{t("screens.setup.later.title")}</h2>
      <ul className="nd-setup-later">
        {beginner && path === "first" ? <Later title="screens.setup.steps.home.title" lead="screens.setup.later.homeLead" to={myWorkPath} /> : null}
        <Later title="screens.setup.later.notifications" lead="screens.setup.later.notificationsLead" to={`${routePath("R14")}?item=notifications`} />
        {owned[0] === undefined ? null : (
          <>
            <Later title="screens.setup.later.members" lead="screens.setup.later.membersLead" to={teamPath(owned[0].team_id, "members")} />
            {itemServed("usage") ? <Later title="screens.setup.later.spendCap" lead="screens.setup.later.spendCapLead" to={teamPath(owned[0].team_id, "usage")} /> : null}
          </>
        )}
        <Later title="screens.setup.later.logins" lead="screens.setup.later.loginsLead" to={`${routePath("R14")}?item=logins`} />
      </ul>
    </section>
  );
}

function StepBadge({ step }: { step: SetupStep }) {
  if (step.state === "done") return <StatusBadge tone="done" labelKey="screens.setup.states.done" />;
  if (step.state === "blocked") return <StatusBadge tone="pending" labelKey="screens.setup.states.blocked" />;
  return <StatusBadge tone="waiting" labelKey="screens.setup.states.open" />;
}

function Later({ title, lead, to }: { title: MessageKey; lead: MessageKey; to: string }) {
  const { t } = useI18n();
  return (
    <li>
      <span>
        <b>{t(title)}</b>
        <br />
        <small>{t(lead)}</small>
      </span>
      <Link className="nd-button" to={to}>
        {t("screens.setup.later.open")}
      </Link>
    </li>
  );
}

type BodyProps = Omit<StepsProps, "progress"> & { id: SetupStepId; beginner: boolean; owned: readonly { team_id: string }[] };

function StepBody({ id, beginner, setup, feed, frame, action, online, owned, clients, io }: BodyProps) {
  const { t } = useI18n();
  const startOn = useContext(FeatureFlagsContext).get("first_guide") === true;
  const go = (to: string, label: MessageKey) => (
    <p>
      <Link className="nd-button" data-variant="primary" to={to}>
        {t(label)}
      </Link>
    </p>
  );
  switch (id) {
    case "team":
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.team.lead")}</p>
          <CreateTeam action={action} online={online} defaultName={t("screens.team.defaults.name")} onCreated={setup.reload} inline />
          <p className="nd-note">{t("screens.setup.steps.team.invited")}</p>
        </div>
      );
    case "home":
      // 作ったかはサーバーが知らない（App を入れる前）ので、押したら済んだものにする。作った後のつなぎは、設定の「ndf-home」で行う
      return (
        <div className="nd-setup-body">
          <p>
            <GuideText text={t("screens.setup.steps.home.lead")} />
          </p>
          <NdfHomeCreate name={NDF_HOME_NAME} onOpened={setup.passHome} />
          <p>
            <Button onClick={setup.passHome}>{t("screens.setup.steps.home.later")}</Button>
          </p>
          <p className="nd-note">{t("screens.setup.steps.home.laterNote")}</p>
          {/* 前のサーバーで使っていた ndf-home は、設定の「ndf-home」でつなぎ、控えから取り込む */}
          <Link className="nd-link-block" to={myWorkPath} onClick={setup.passHome}>
            {t("screens.setup.steps.home.connect")}
          </Link>
        </div>
      );
    case "account":
      return <AccountBody onReady={setup.passAccount} />;
    case "repository":
      return <RepositoryBody onMade={setup.passRepository} />;
    case "github": {
      // GitHub から戻ると R18 へ戻り、導入が 1 つなら選ぶ欄を出さずに結ぶ
      const teamId = owned[0]?.team_id;
      return (
        <div className="nd-setup-body">
          <p>
            <GuideText text={t("screens.setup.steps.github.lead")} />
          </p>
          {beginner || setup.start === "new" ? <RepositoryAccessFigure /> : null}
          <p className="nd-note">{t("screens.setup.steps.github.approval")}</p>
          {teamId === undefined ? null : (
            <GithubConnect client={clients.team} io={io} teamId={teamId} returnTo={routePath("R18")} back={routePath("R18")} ready={frame.deviceOpening !== true} onLinked={setup.reload} linkSingle />
          )}
        </div>
      );
    }
    case "machine": {
      // 動作環境の欠けたマシンがあれば、その項目を開く。無ければ、ステップの中で登録する
      const broken = feed.machines.find(machineNeedsAction);
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.machine.lead")}</p>
          <p className="nd-note">
            <GuideText text={t("screens.setup.steps.machine.terminal")} />
          </p>
          <p className="nd-note">{t("screens.me.setup.monitoring")}</p>
          {broken === undefined ? (
            <MachineRegisterInline client={clients.machine} io={io} ready={frame.deviceOpening !== true} />
          ) : (
            go(machinePath({ machine: broken.machine_id, item: "environment" }), "screens.setup.steps.machine.fix")
          )}
        </div>
      );
    }
    case "auth": {
      const machine = readyMachines(feed.machines)[0];
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.auth.lead")}</p>
          {machine === undefined ? null : go(authSetupPath(machine.machine_id, true), "screens.setup.steps.auth.action")}
        </div>
      );
    }
    case "session":
      return startOn ? (
        <StartedSession setup={setup} feed={feed} frame={frame} owned={owned} clients={clients} io={io} online={online} />
      ) : (
        <FirstSessionBody setup={setup} projects={feed.projects} feed={feed} owned={owned} clients={clients} io={io} online={online} />
      );
    case "join":
      return null;
  }
}

type FirstSessionProps = Pick<BodyProps, "setup" | "feed" | "owned" | "clients" | "io" | "online"> & {
  // 始める所に選べるプロジェクト
  projects: SessionFeed["projects"];
  // 「新しく作る」で、今使えるようにしたリポジトリ
  made?: string | null;
};

// 始まりの選択を出すときの最後のステップ。参加したチームで始める人には、今の開始のボタンだけを出す（選択は上に出ている）
function StartedSession({ frame, owned, feed, setup, ...props }: Omit<FirstSessionProps, "projects" | "made"> & Pick<BodyProps, "frame">) {
  // ndf-home を置く 1 人だけのチームは、開発を始める所にしない
  const solo = new Set((frame.teams ?? []).filter((team) => team.solo === true).map((team) => team.team_id));
  const teams = owned.filter((team) => !solo.has(team.team_id));
  // 始まりを選んだ人は、参加したチームでなく、自分のチームで始める
  const isMine = (teamId: string) => setup.start === null || teams.some((team) => team.team_id === teamId);
  const projects = feed.projects.filter((project) => !solo.has(project.team_id) && isMine(project.team_id));
  const body = (made: string | null) => <FirstSessionBody {...props} setup={setup} feed={feed} owned={teams} projects={projects} made={made} />;
  if (setup.progress?.path === "invited") return body(null);
  return <ReadyStarts clients={props.clients} io={props.io} online={props.online} frame={frame} teamId={teams[0]?.team_id} reload={setup.reload} existing={body} />;
}

// 最初のセッションを 1 手で始める。プロジェクトが無ければ作ってから始め、作った後に開始が失敗しても、作ったプロジェクトで始め直す（作り直さない）
function FirstSessionBody({ setup, feed, projects, owned, clients, io, online, made = null }: FirstSessionProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [chosen, setChosen] = useState<string | null>(null);
  const [created, setCreated] = useState<FirstSessionFacts["created"]>(null);
  const [changing, setChanging] = useState(false);
  const returnTo = routePath("R18");
  const projectAction = useSettingsAction(clients.team, io, { returnTo, failed: "screens.projectNew.states.failed" });
  const sessionAction = useSettingsAction(clients.session, io, { returnTo, failed: "local.answer.actionFailed", reload: feed.reload });
  const plan = firstSession({
    projects,
    repositories: feed.repositories,
    owned: owned.map((team) => team.team_id),
    available: availableRepositories(setup.installations),
    chosen,
    created,
    made,
  });
  const teamId = plan.kind === "create" ? plan.teamId : plan.kind === "start" ? (feed.projects.find((p) => p.project_id === plan.projectId)?.team_id ?? created?.teamId ?? null) : null;
  const authOf = (machineId: string) => (authsReady(setup.auths.get(machineId)) ? "ready" : setup.auths.has(machineId) ? "missing" : "reading");
  const machine = machineChoices(feed.machines, teamId, authOf).find((choice) => choice.block === null)?.machine;
  // プロジェクトを作った後に開始が失敗しても選び直させないよう、始める所を 1 つに数える
  const group = useGroupChoice(feed, { ...projectPlace(feed.containers, plan.kind === "start" ? { project_id: plan.projectId, name: plan.projectName } : undefined), key: "first-session" });
  const busy = projectAction.busy || sessionAction.busy;

  const startIn = (projectId: string, repository: string, machineId: string) =>
    sessionAction.run("session_containers.create", { machine_id: machineId, repository, ...group.values }, { ids: { project_id: projectId } }, "local.start.started", (item) => {
      const sessionId = item["session_id"];
      if (typeof sessionId === "string") void navigate(preparingPath(machineId, sessionId));
    });
  const press = () => {
    if (machine === undefined || busy || !online || !group.ready) return;
    const machineId = machine.machine_id;
    if (plan.kind === "start") startIn(plan.projectId, plan.repository, machineId);
    else if (plan.kind === "create") {
      const { teamId: team, projectName, repository } = plan;
      projectAction.run("projects.create", { name: projectName, primary_repository: repository }, { ids: { team_id: team } }, "screens.projectSettings.states.created", (item) => {
        const projectId = item["project_id"];
        if (typeof projectId !== "string") return;
        setCreated({ projectId, teamId: team, projectName, repository });
        startIn(projectId, repository, machineId);
      });
    }
  };

  return (
    <div className="nd-setup-body" data-part="first-session" data-plan={plan.kind}>
      <ActionNotes action={projectAction} online={online} />
      <ActionNotes action={sessionAction} online={online} />
      {plan.kind === "none" ? (
        <p className="nd-note" data-part="first-session-none">
          {t(owned.length === 0 ? "screens.setup.steps.session.noProject" : "screens.setup.steps.session.noRepository")}
        </p>
      ) : (
        <>
          <p>{t("screens.setup.steps.session.lead")}</p>
          {plan.kind === "create" && plan.candidates.length > 1 ? (
            <SelectField label={t("screens.setup.steps.session.repository")} value={plan.repository} options={plan.candidates.map((repo) => ({ value: repo, label: repo }))} onChange={setChosen} />
          ) : null}
          {group.part}
          <p data-part="first-session-plan">
            {t(plan.kind === "create" ? "screens.setup.steps.session.createPlan" : "screens.setup.steps.session.startPlan", {
              project: plan.projectName,
              repository: plan.repository,
              machine: machine?.name ?? t("screens.setup.steps.session.noMachine"),
            })}
          </p>
          <p>
            <Button variant="primary" needsConnection={!online} disabled={busy || machine === undefined || !group.ready} onClick={press}>
              {t(plan.kind === "create" ? "screens.setup.steps.session.createAction" : "screens.setup.steps.session.action")}
            </Button>
            {plan.kind === "start" ? <Button onClick={() => setChanging(true)}>{t("screens.setup.steps.session.change")}</Button> : null}
          </p>
        </>
      )}
      <NewSessionDialog open={changing} onClose={() => setChanging(false)} feed={feed} teamId={null} owned={owned} />
      <AskDialog action={projectAction} />
      <AskDialog action={sessionAction} />
    </div>
  );
}

/** 左の列の「セットアップ」。途中の間だけ、残りのステップの数を出し、終わると消える */
export function SetupEntry() {
  const { t } = useI18n();
  const setup = useContext(SetupContext);
  const { progress } = setup;
  if (!setup.active || progress === null || progress.remaining === 0) return null;
  const total = progress.steps.length;
  return (
    <Link className="nd-setup-entry" to={routePath("R18")} data-part="setup-entry">
      <b>{t("screens.setup.entry.title")}</b>
      <small>{t("screens.setup.entry.left", { count: progress.remaining })}</small>
      <span className="nd-setup-dots" aria-hidden="true">
        {progress.steps.map((step) => (
          <i key={step.id} data-done={step.state === "done"} />
        ))}
      </span>
      <span className="nd-visually-hidden">{t("screens.setup.progress", { total, done: total - progress.remaining })}</span>
    </Link>
  );
}
