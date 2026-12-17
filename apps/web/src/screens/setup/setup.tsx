import { useContext, useState } from "react";
import { generatePath, Link } from "react-router";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { authSetupPath, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { NewSessionDialog } from "../local/new-session-dialog.tsx";
import { type SessionFeed, SessionFeedContext } from "../local/session-feed.ts";
import { machineNeedsAction } from "../settings/attention.ts";
import { itemServed } from "../settings/served-items.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { CreateTeam } from "../team-create.tsx";
import { SetupContext, type SetupState } from "./setup-feed.ts";
import { readyMachines, type SetupProgress, type SetupStep, type SetupStepId } from "./setup-steps.ts";

// R18 サインイン直後のセットアップ（web-screens.md の「サインイン直後のセットアップ」）。済んだかは今の状態から決め、進めるステップだけを開く。
// チームの作成のほかは、設定と同じ画面（R9 の GitHub との接続・R20 のマシンの登録・R14 の NDF の認証）へ移る。同じ項目を 2 通りに作らない

const TITLES: Record<SetupStepId, MessageKey> = {
  team: "screens.setup.steps.team.title",
  join: "screens.setup.steps.join.title",
  github: "screens.setup.steps.github.title",
  machine: "screens.setup.steps.machine.title",
  auth: "screens.setup.steps.auth.title",
  session: "screens.setup.steps.session.title",
};

const teamPath = (teamId: string, item: string) => `${generatePath(routePath("R9"), { teamId })}?item=${item}`;
const machinePath = (params: Record<string, string>) => `${routePath("R19")}?${new URLSearchParams(params).toString()}`;

export type SetupProps = { client: RouteClient<"R18">; io: ScreenIo; frame: FrameState; online: boolean };

export function SetupScreen({ client, io, frame, online }: SetupProps) {
  const { t } = useI18n();
  const setup = useContext(SetupContext);
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo: routePath("R18"), failed: "screens.team.states.failed", reload: setup.reload });
  let body;
  if (!online) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (feed.kind === "error" || feed.kind === "uncached") body = <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  else if (setup.progress === null) body = <Loading />;
  else body = <Steps progress={setup.progress} setup={setup} feed={feed} frame={frame} action={action} online={online} />;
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
};

function Steps({ progress, setup, feed, frame, action, online }: StepsProps) {
  const { t } = useI18n();
  const { steps, remaining, path } = progress;
  const owned = (frame.teams ?? []).filter((team) => team.my_role === "owner");
  const heading =
    remaining === 0 ? t("screens.setup.doneTitle") : path === "first" ? t("screens.setup.welcome") : t("screens.setup.joinedTitle", { team: progress.joined[0] ?? "" });
  // 何も済んでいなければ空の状態として出す（描き分けの組の空）
  const state = steps.every((s) => s.state !== "done") ? "empty" : "rows";
  return (
    <section className="nd-setup" data-state={state} data-setup-path={path}>
      <h2>{heading}</h2>
      <p className="nd-note">{remaining === 0 ? t("screens.setup.doneLead") : t("screens.setup.lead", { count: remaining })}</p>
      <ol className="nd-setup-steps" aria-label={t("screens.setup.progress", { total: steps.length, done: steps.length - remaining })}>
        {steps.map((step, index) => (
          <li key={step.id} data-setup-step={step.id} data-step-state={step.state}>
            <p className="nd-setup-head">
              <span className="nd-setup-no" aria-hidden="true">
                {step.state === "done" ? "✓" : index + 1}
              </span>
              <b>{t(TITLES[step.id])}</b>
              <StepBadge step={step} />
            </p>
            {step.state === "blocked" && step.blockedBy !== undefined ? (
              <p className="nd-note">{t("screens.setup.blocked", { step: t(TITLES[step.blockedBy]) })}</p>
            ) : null}
            {step.id === "join" ? <p className="nd-note">{t("screens.setup.steps.join.value", { teams: progress.joined.join(t("screens.setup.separator")) })}</p> : null}
            {step.state === "open" ? <StepBody id={step.id} setup={setup} feed={feed} frame={frame} action={action} online={online} owned={owned} /> : null}
          </li>
        ))}
      </ol>
      <h2>{t("screens.setup.later.title")}</h2>
      <ul className="nd-setup-later">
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

type BodyProps = Omit<StepsProps, "progress"> & { id: SetupStepId; owned: readonly { team_id: string }[] };

function StepBody({ id, setup, feed, frame, action, online, owned }: BodyProps) {
  const { t } = useI18n();
  const [starting, setStarting] = useState(false);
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
          <CreateTeam frame={frame} action={action} online={online} defaultName={t("screens.team.defaults.name")} onCreated={setup.reload} />
          <p className="nd-note">{t("screens.setup.steps.team.invited")}</p>
        </div>
      );
    case "github": {
      const teamId = owned[0]?.team_id;
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.github.lead")}</p>
          <p className="nd-note">{t("screens.setup.steps.github.approval")}</p>
          {teamId === undefined ? null : go(teamPath(teamId, "github"), "screens.setup.steps.github.action")}
        </div>
      );
    }
    case "machine": {
      // 動作環境の欠けたマシンがあれば、その項目を開く。無ければ登録
      const broken = feed.machines.find(machineNeedsAction);
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.machine.lead")}</p>
          <p className="nd-note">{t("screens.setup.steps.machine.terminal")}</p>
          <p className="nd-note">{t("screens.me.setup.monitoring")}</p>
          {broken === undefined
            ? go(routePath("R20"), "screens.setup.steps.machine.action")
            : go(machinePath({ machine: broken.machine_id, item: "environment" }), "screens.setup.steps.machine.fix")}
        </div>
      );
    }
    case "auth": {
      const machine = readyMachines(feed.machines)[0];
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.auth.lead")}</p>
          {machine === undefined ? null : go(authSetupPath(machine.machine_id), "screens.setup.steps.auth.action")}
        </div>
      );
    }
    case "session":
      return (
        <div className="nd-setup-body">
          <p>{t("screens.setup.steps.session.lead")}</p>
          <p>
            <Button variant="primary" needsConnection={!online} onClick={() => setStarting(true)}>
              {t("screens.setup.steps.session.action")}
            </Button>
          </p>
          <NewSessionDialog open={starting} onClose={() => setStarting(false)} feed={feed} teamId={null} owned={owned} />
        </div>
      );
    case "join":
      return null;
  }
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
