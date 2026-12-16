import { useContext, useId } from "react";
import { useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import type { BellItem, WaitingRun } from "./frame/bell-items.ts";
import { preparingPath } from "./local/new-session-dialog.tsx";
import { controlBlock } from "./local/session-control.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { useResume } from "./local/session-secrets.tsx";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 「承認待ち・問い合わせ」で選んだ、失敗したか中断した実行の操作（docs/nd-factory/detail/web-routes.md の「止まった実行の対処」）

/** 続きを流し始めてから、止まったままならもう一度押せるようにするまで。nd ランタイムは 1 分ごとにキューを送る */
const STARTED_WAIT_MS = 3 * 60_000;

type RunWaitingProps = { client: RouteClient<"R16">; io: ScreenIo; place: NonNullable<BellItem["place"]>; run: WaitingRun; onDismissed: () => void };

/** 続きから実行・一覧から削除。セッションが動いていなければ、続きから実行の代わりに再開を出す */
export function RunWaiting({ client, io, place, run, onDismissed }: RunWaitingProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const note = useId();
  const feed = useContext(SessionFeedContext);
  const ids = { machine_id: place.machine_id, session_id: place.container_id };
  const action = useSettingsAction(client, io, { returnTo: "/approvals", failed: "local.answer.actionFailed", reload: feed.reload });
  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids }, "local.start.started", () => void navigate(preparingPath(ids.machine_id, ids.session_id))));
  const container = feed.containers.find((c) => c.machine_id === ids.machine_id && c.session_id === ids.session_id);
  if (container === undefined) return null;

  const online = io.online();
  const machine = feed.machines.find((m) => m.machine_id === ids.machine_id) ?? null;
  const block = controlBlock("resume", { online, machine, teamId: feed.projects.find((p) => p.project_id === container.project_id)?.team_id ?? null });
  // 今の止まりへの指示だけを見る。もう一度動いて止まった実行には、前の結果を出さない
  const last = container.continued_run ?? null;
  const continued = last !== null && last.issue === run.issue && last.run_updated_at === run.updatedAt ? last : null;
  const moving = continued?.state === "starting" || (continued?.state === "started" && io.clock.epochMs() - Date.parse(continued.at) < STARTED_WAIT_MS);
  const stopped = container.state === "stopped" || container.state === "failed";
  const ready = container.state === "running" && !moving;
  const target = { issue: run.issue, updated_at: run.updatedAt };
  const pressable = { disabled: action.busy || resume.reading || block !== null, "aria-describedby": block === null ? undefined : note };
  return (
    <div data-part="run-actions">
      {run.step === null ? null : <p className="nd-note">{t("local.queue.run.stoppedStep", { step: run.step })}</p>}
      {stopped ? <p>{t("screens.approvals.detail.resumeFirst")}</p> : null}
      {container.state === "resuming" || container.state === "stopping" ? <WorkingNote label={t(container.state === "stopping" ? "local.control.progress.stopping" : "local.control.progress.preparing")} /> : null}
      {moving ? <WorkingNote label={t(`screens.approvals.detail.continued.${continued.state === "starting" ? "starting" : "started"}`)} /> : null}
      {continued?.state === "failed" && continued.problem !== null && !action.busy ? (
        <div role="alert" data-part="continue-problem">
          <p>{t(reasonKey(continued.problem.code))}</p>
          {continued.problem.text === "" ? null : <pre className="nd-plain">{continued.problem.text}</pre>}
        </div>
      ) : null}
      <div className="nd-control-buttons">
        {stopped ? (
          <Button variant="primary" {...pressable} onClick={() => resume.press(container)}>
            {t("local.control.resume")}
          </Button>
        ) : null}
        {ready ? (
          <Button variant="primary" {...pressable} onClick={() => action.run("session_runs.continue", target, { ids }, "screens.approvals.detail.continued.sent")}>
            {t("screens.approvals.actions.continueRun")}
          </Button>
        ) : null}
        <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("session_runs.dismiss", target, { ids }, "screens.approvals.detail.dismissed", onDismissed)}>
          {t("screens.approvals.actions.dismissRun")}
        </Button>
      </div>
      {block !== null && (stopped || ready) ? (
        <p className="nd-note" id={note}>
          {t(block)}
        </p>
      ) : null}
      <p className="nd-note">{t("screens.approvals.detail.dismissNote")}</p>
      {/* 始める間は、上の今の様子だけを出す */}
      <ActionNotes action={moving && action.note?.alert === false ? { ...action, note: null } : action} online={online} />
      {resume.dialog}
      <AskDialog action={action} />
    </div>
  );
}
