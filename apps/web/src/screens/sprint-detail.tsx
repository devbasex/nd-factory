import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { MoneyText } from "../ui/money-text.tsx";
import { PendingBadge } from "../ui/pending-badge.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { minorDigitsOf } from "./shared/currency.ts";
import { type PendingEntry, projectNameOf, ReasonField, usePendingEntry, Waiting, withdrawEntry } from "./shared/decision.tsx";
import { ErrorBoundary } from "./shared/error-boundary.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, useScreenRead, valueOf } from "./shared/read.ts";
import { readStateBody } from "./shared/read-state.tsx";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "./shared/settings-parts.tsx";
import { INFERENCE_KEYS, PLACE_KEYS } from "./shared/sprint-keys.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";
import { useNoticeRead } from "./shared/notice-read.ts";
import { useWriter } from "./shared/use-writer.ts";
import type { UnconfirmedWrite, WriteOutcome } from "./shared/write.ts";
import { SPRINT_STATES } from "./sprints.tsx";

// R5 スプリントの詳細。見出し・人を待つもの・レーン・進捗の事象・止まった理由を出し、スプリントを取り消し、止まったレーンを続きから流せる
// （web-screens.md の「止まったときに人へ伝えること」）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "sprints.get" }>;
type Sprint = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Lane = ListRow<"lanes.list">;
type ProgressEvent = ListRow<"progress_events.list">;
type UsageRecord = ListRow<"usage_records.list">;
type ApprovalRow = ListRow<"approvals.list">;

const CANCEL = "sprints.cancel";

const LANE_STATES: Record<Lane["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  waiting: { tone: "neutral", key: "screens.sprintDetail.laneStates.waiting" },
  assigned: { tone: "pending", key: "screens.sprintDetail.laneStates.assigned" },
  running: { tone: "running", key: "screens.sprintDetail.laneStates.running" },
  waiting_human: { tone: "waiting", key: "screens.sprintDetail.laneStates.waitingHuman" },
  stopped: { tone: "stopped", key: "screens.sprintDetail.laneStates.stopped" },
  finished: { tone: "done", key: "screens.sprintDetail.laneStates.finished" },
  failed: { tone: "failed", key: "screens.sprintDetail.laneStates.failed" },
  canceled: { tone: "neutral", key: "screens.sprintDetail.laneStates.canceled" },
};
const ENDED: ReadonlySet<Lane["state"]> = new Set(["finished", "failed", "canceled"]);

type LaneIssue = Lane["issues"][number];
const ISSUE_STATES: Record<LaneIssue["state"], MessageKey> = {
  waiting: "screens.sprintDetail.issueStates.waiting",
  running: "screens.sprintDetail.issueStates.running",
  waiting_human: "screens.sprintDetail.issueStates.waitingHuman",
  stopped: "screens.sprintDetail.issueStates.stopped",
  done: "screens.sprintDetail.issueStates.done",
  partial: "screens.sprintDetail.issueStates.partial",
  failed: "screens.sprintDetail.issueStates.failed",
  dropped: "screens.sprintDetail.issueStates.dropped",
};

// 進捗の事象の文。API は種類だけを返す
const EVENT_KINDS: Record<ProgressEvent["kind"], MessageKey> = {
  assigned: "screens.sprintDetail.eventKinds.assigned",
  resumed: "screens.sprintDetail.eventKinds.resumed",
  canceling: "screens.sprintDetail.eventKinds.canceling",
  canceled: "screens.sprintDetail.eventKinds.canceled",
  failed: "screens.sprintDetail.eventKinds.failed",
  running: "screens.sprintDetail.eventKinds.running",
  waiting_human: "screens.sprintDetail.eventKinds.waitingHuman",
  stopped: "screens.sprintDetail.eventKinds.stopped",
  done: "screens.sprintDetail.eventKinds.done",
  partial: "screens.sprintDetail.eventKinds.partial",
  unreadable: "screens.sprintDetail.eventKinds.unreadable",
};

const GATE_KEYS: Record<ApprovalRow["gate"], MessageKey> = {
  design: "screens.approvals.kinds.design",
  merge: "screens.approvals.kinds.merge",
  other: "screens.approvals.kinds.other",
  issue_request: "screens.approvals.kinds.issueRequest",
};

// 同じレーンと連番の事象は 1 つだけ出す（読み足したページが前のページと重なっても 2 度出さない）
function uniqueEvents(events: readonly ProgressEvent[]): ProgressEvent[] {
  const seen = new Set<string>();
  return events.filter((e) => {
    const key = `${e.lane_id}#${e.seq}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 費用は通貨ごとに最小単位の整数で足してから、金額の部品が受ける単位へ直す。通貨の違う記録を 1 つの額にしない
function costOf(records: readonly UsageRecord[]): { currency: string; amount: number }[] {
  const sums = new Map<string, number>();
  for (const r of records) sums.set(r.amount.currency, (sums.get(r.amount.currency) ?? 0) + r.amount.amount_minor);
  return [...sums].map(([currency, minor]) => ({ currency, amount: minor / 10 ** minorDigitsOf(currency) }));
}

type Note = { key: MessageKey; alert: boolean };

const rejectionNote = (reason: string): Note =>
  reason === "state_mismatch"
    ? { key: "screens.sprintDetail.states.ended", alert: true }
    : reason === "version_mismatch"
      ? { key: "screens.sprintDetail.states.changed", alert: true }
      : { key: reasonKey(reason), alert: true };

type Cancel = {
  submit(values: { reason?: string }, version: number): void;
  locked: boolean;
  note: Note | null;
  left: UnconfirmedWrite | null;
  recheck(): void;
  pending: PendingEntry | null;
  withdraw(): void;
};

// 取り消しの確定。つながっていれば直に送り、つながっていなければ確定待ちに置く（操作の 3 つの区分の「確定待ち」）
function useCancel(client: RouteClient<"R5">, io: ScreenIo, sprintId: string, projectId: string, returnTo: string, reload: () => void): Cancel {
  const writer = useWriter(client, io, { returnTo, routeProjectId: projectId });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  const onRejected = useCallback((reason: string) => setNote(rejectionNote(reason)), []);
  const pending = usePendingEntry(io.device, sprintId, reload, onRejected);

  const settle = (outcome: WriteOutcome) => {
    setLeft(null);
    switch (outcome.kind) {
      case "confirmed":
        setNote({ key: "screens.sprintDetail.states.canceled", alert: false });
        reload();
        return;
      case "rejected":
        setNote(rejectionNote(outcome.reason));
        reload();
        return;
      case "unconfirmed":
        if (outcome.row === "not_confirmed") setNote({ key: "screens.decision.states.notConfirmed", alert: false });
        else if (outcome.row === "changed") setNote({ key: "screens.decision.states.resultUnknown", alert: false });
        else {
          setNote({ key: outcome.row === "in_progress" ? "screens.decision.states.inProgress" : "screens.decision.states.unconfirmed", alert: false });
          setLeft(outcome.pending);
        }
        reload();
        return;
      case "resume":
        setNote({ key: "write.resume.note", alert: false });
        setLeft(outcome.pending);
        return;
      case "busy":
        setNote({ key: "write.busy", alert: false });
        return;
      case "offline":
        setNote({ key: "common.needsConnection", alert: false });
        return;
      case "pending":
      case "queued":
      case "aborted":
        setNote(null);
        return;
      default:
        setNote({ key: "screens.sprintDetail.states.failed", alert: true });
    }
  };

  const run = async (send: () => Promise<WriteOutcome>) => {
    setBusy(true);
    setNote(null);
    try {
      settle(await send());
    } catch {
      setNote({ key: "screens.sprintDetail.states.failed", alert: true });
    } finally {
      setBusy(false);
    }
  };
  const onChecking = useCallback(() => setNote({ key: "screens.decision.states.checking", alert: false }), []);
  const ids = { sprint_id: sprintId };

  return {
    submit: (values, version) => void run(() => writer.submit(CANCEL, values, { ids, check: { version }, onChecking })),
    locked: busy || left !== null,
    note,
    left,
    recheck: () => {
      if (left !== null) void run(() => writer.recheck(left));
    },
    pending,
    withdraw: () => {
      const device = io.device;
      if (pending === null || device === null) return;
      setNote(null);
      withdrawEntry(device, pending, () => {
        setNote({ key: "screens.decision.states.resultUnknown", alert: false });
        reload();
      });
    },
  };
}

// 1 つの欄の描く失敗を、その欄に留める。値が新しくなるか、「もう一度」で読み直すと描き直す
function Part({ values, reload, children }: { values: readonly unknown[]; reload: () => void; children: ReactNode }) {
  return (
    <ErrorBoundary
      resetKeys={values}
      fallback={(reset) => (
        <ErrorNotice
          code="unavailable"
          onRetry={() => {
            reset();
            reload();
          }}
        />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

function CancelSection({ sprint, lanes, cancel, online }: { sprint: Sprint; lanes: readonly Lane[]; cancel: Cancel; online: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const targets = lanes.filter((l) => !ENDED.has(l.state) && !l.canceling);
  // 動いているレーンは、マシンで止まったと届いてから取り消しになる（docs/nd-factory/detail/sprints.md の「取り消し」）
  const keeps = targets.some((l) => l.state === "running");
  // どのレーンも、もう止めている途中
  const allCanceling = targets.length === 0 && lanes.some((l) => l.canceling);

  const confirm = () => {
    const values = reason === "" ? {} : { reason };
    const invalid = fieldErrorsOf(checkFields(CANCEL, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setOpen(false);
    cancel.submit(values, sprint.version);
  };

  return (
    <section data-cancel="">
      {cancel.note === null ? null : (
        <p className="nd-note" role={cancel.note.alert ? "alert" : "status"}>
          {t(cancel.note.key)}
        </p>
      )}
      {cancel.left === null ? null : (
        <p>
          <Button needsConnection={!online} onClick={cancel.recheck}>
            {t("write.resume.recheck")}
          </Button>
        </p>
      )}
      {cancel.pending !== null ? (
        <p>
          <PendingBadge deadline={cancel.pending.deadline} onWithdraw={cancel.withdraw} />
        </p>
      ) : sprint.state === "running" || sprint.state === "stopped" ? (
        <p>
          <Button disabled={cancel.locked || allCanceling} onClick={() => setOpen(true)}>
            {t("screens.sprintDetail.actions.cancel")}
          </Button>
        </p>
      ) : null}
      <ConfirmDialog
        open={open}
        title={t("screens.sprintDetail.cancel.title")}
        body={t("screens.sprintDetail.cancel.body", { count: targets.length })}
        confirmLabel={t("screens.sprintDetail.actions.cancel")}
        onConfirm={confirm}
        onClose={() => setOpen(false)}
      >
        {keeps ? <p className="nd-note">{t("screens.sprintDetail.cancel.keepsRunning")}</p> : null}
        <ReasonField
          id="nd-sprint-cancel-reason"
          label={t("fields.sprints_cancel.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
      </ConfirmDialog>
    </section>
  );
}

function Cost({ records }: { records: readonly UsageRecord[] | null }) {
  const { t } = useI18n();
  if (records === null) return <span data-cost-unread="">{t("screens.sprintDetail.items.costUnread")}</span>;
  const cost = costOf(records);
  if (cost.length === 0) return t("screens.sprintDetail.items.noCost");
  return cost.map((c) => (
    <span key={c.currency}>
      <MoneyText amount={c.amount} currency={c.currency} />{" "}
    </span>
  ));
}

function Heading({ sprint, projectName, cost }: { sprint: Sprint; projectName: string; cost: ReactNode }) {
  const { t } = useI18n();
  const badge = SPRINT_STATES[sprint.state];
  return (
    <section data-heading="">
      <h2>{sprint.title}</h2>
      <p>
        <StatusBadge tone={badge.tone} labelKey={badge.key} />
      </p>
      <DetailList
        items={[
          { name: t("screens.decision.items.project"), value: projectName },
          {
            name: t("screens.sprintDetail.items.startedBy"),
            value: (
              <>
                {sprint.started_by_name} <TimeText iso={sprint.started_at} mode="absolute" />
              </>
            ),
          },
          { name: t("screens.sprintDetail.items.place"), value: t(PLACE_KEYS[sprint.place]) },
          ...(sprint.inference === null ? [] : [{ name: t("screens.sprintDetail.items.inference"), value: t(INFERENCE_KEYS[sprint.inference]) }]),
          {
            name: t("screens.sprintDetail.items.cost"),
            value: cost,
          },
        ]}
      />
    </section>
  );
}

type WaitingItem = { id: string; kind: MessageKey; title: string; since: string | null; to: string };

function waitingOf(approvals: readonly ApprovalRow[], sprintId: string): WaitingItem[] {
  const since = (iso: string | null) => (iso === null ? Number.POSITIVE_INFINITY : Date.parse(iso));
  return approvals
    .filter((a) => a.state === "waiting" && a.sprint_id === sprintId)
    .map((a) => ({
      id: a.approval_id,
      kind: GATE_KEYS[a.gate],
      title: a.title,
      since: a.waiting_since,
      to: generatePath(routePath("R6"), { projectId: a.project_id, approvalId: a.approval_id }),
    }))
    .sort((a, b) => since(a.since) - since(b.since));
}

function WaitingSection({ approvals, sprintId, unread, now }: { approvals: readonly ApprovalRow[] | null; sprintId: string; unread: boolean; now: number }) {
  const { t } = useI18n();
  const items = approvals === null ? null : waitingOf(approvals, sprintId);
  return (
    <section aria-label={t("screens.approvals.items.waiting")} data-section="waiting">
      <h2>{t("screens.approvals.items.waiting")}</h2>
      {items === null ? (
        <p>{t(unread ? "screens.approvals.states.stoppedUnread" : "common.loading")}</p>
      ) : items.length === 0 ? (
        <p>{t("screens.approvals.empty.waiting")}</p>
      ) : (
        <ul className="nd-queue">
          {items.map((w) => (
            <li key={w.id} data-row={w.id}>
              <Link className="nd-queue-row" to={w.to}>
                <StatusBadge tone="waiting" labelKey={w.kind} />
                <span>{w.title}</span>
                <Waiting since={w.since} now={now} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// レーンの課題 1 つ。状態・工程・PR と、残った条件・止まった理由・読めなかった値・NDF が見積もった参考の額
function IssueItem({ issue }: { issue: LaneIssue }) {
  const { t } = useI18n();
  return (
    <li data-issue={issue.issue}>
      <code>{issue.issue}</code> {t(ISSUE_STATES[issue.state])}
      {issue.step === null ? null : <span className="nd-note"> {t("screens.approvals.items.phase", { phase: issue.step })}</span>}
      {issue.usd === null ? null : (
        <span className="nd-note">
          {" "}
          {t("screens.sprintDetail.items.estimate")} <MoneyText amount={issue.usd.amount_minor / 10 ** minorDigitsOf(issue.usd.currency)} currency={issue.usd.currency} />
        </span>
      )}
      {issue.pull_request === null ? null : (
        <p>
          <a className="nd-inline" href={issue.pull_request} target="_blank" rel="noopener noreferrer">
            {issue.pull_request}
          </a>
        </p>
      )}
      {issue.attach ? (
        <p className="nd-note" data-attach="">
          {t("screens.sprintDetail.items.attach")} <code>{issue.attach}</code>
        </p>
      ) : null}
      {issue.unreadable === null ? null : <p className="nd-note">{t("screens.sprintDetail.items.unreadable", { value: issue.unreadable })}</p>}
      {issue.unmet.length === 0 ? null : (
        <div data-unmet="">
          <p className="nd-note">{t("screens.sprintDetail.items.unmet")}</p>
          <ul>
            {issue.unmet.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      )}
      {issue.stop_reason === null ? null : <p>{t(reasonKey(issue.stop_reason))}</p>}
      {issue.stop_config_dir ? (
        <p className="nd-note" data-config-dir="">
          {t("screens.sprintDetail.items.configDir")} <code>{issue.stop_config_dir}</code>
        </p>
      ) : null}
      {issue.stop_resets_at ? (
        <p className="nd-note" data-resets-at="">
          {t("screens.sprintDetail.items.resetsAt")} <TimeText iso={issue.stop_resets_at} mode="absolute" />
        </p>
      ) : null}
      {issue.stop_text === null ? null : <p data-stop-text="">{issue.stop_text}</p>}
    </li>
  );
}

function LanesSection({ lanes, resume, online }: { lanes: readonly Lane[]; resume: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const repoOf = new Map(lanes.map((l) => [l.lane_id, l.repository]));
  const press = (lane: Lane) =>
    resume.run(
      "lanes.resume",
      {},
      { ids: { project_id: lane.project_id, sprint_id: lane.sprint_id, lane_id: lane.lane_id }, check: { version: lane.version } },
      "screens.sprintDetail.states.resumed",
    );
  return (
    <section aria-label={t("screens.sprintDetail.sections.lanes")} data-section="lanes">
      <h2>{t("screens.sprintDetail.sections.lanes")}</h2>
      <ActionNotes action={resume} online={online} />
      {lanes.length === 0 ? (
        <p>{t("screens.sprintDetail.empty.lanes")}</p>
      ) : (
        <ul className="nd-queue">
          {lanes.map((lane) => (
            <li key={lane.lane_id} data-lane={lane.lane_id} className="nd-queue-row">
              <StatusBadge tone={LANE_STATES[lane.state].tone} labelKey={LANE_STATES[lane.state].key} />
              <code>{lane.repository}</code>
              {lane.after.length === 0 ? null : (
                <span className="nd-note" data-after="">
                  {t("screens.sprintDetail.items.after", { repos: lane.after.map((id) => repoOf.get(id) ?? id).join(" ") })}
                </span>
              )}
              {lane.offline_since === null ? null : (
                <span className="nd-note" data-offline="">
                  {t("screens.sprintDetail.items.offlineSince")} <TimeText iso={lane.offline_since} mode="relative" />
                </span>
              )}
              {lane.canceling ? (
                <span className="nd-note" data-canceling="">
                  {t("screens.sprintDetail.items.canceling")}
                </span>
              ) : null}
              {lane.status_unreadable ? <span className="nd-note">{t("screens.sprintDetail.items.statusUnreadable")}</span> : null}
              <ul>
                {lane.issues.map((i) => (
                  <IssueItem key={i.issue} issue={i} />
                ))}
              </ul>
              {lane.can_resume ? (
                <Button needsConnection={!online} disabled={resume.busy || resume.left !== null} onClick={() => press(lane)}>
                  {t("screens.sprintDetail.actions.resume")}
                </Button>
              ) : lane.state === "stopped" && !lane.canceling ? (
                <span className="nd-note">{t("screens.sprintDetail.items.resumeByOwner")}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function EventsSection({ events, lanes, loadMore }: { events: readonly ProgressEvent[]; lanes: readonly Lane[]; loadMore: (() => void) | null }) {
  const { t } = useI18n();
  const repoOf = new Map(lanes.map((l) => [l.lane_id, l.repository]));
  const shown = uniqueEvents(events);
  return (
    <section aria-label={t("screens.sprintDetail.sections.events")} data-section="events">
      <h2>{t("screens.sprintDetail.sections.events")}</h2>
      {shown.length === 0 ? (
        <p>{t("screens.sprintDetail.empty.events")}</p>
      ) : (
        <ul className="nd-queue">
          {shown.map((e) => (
            <li key={`${e.lane_id}#${e.seq}`} data-event="" className="nd-queue-row">
              <span>{t(EVENT_KINDS[e.kind])}</span>
              <span className="nd-note">{repoOf.get(e.lane_id) ?? e.lane_id}</span>
              <span className="nd-note">
                <TimeText iso={e.occurred_at} mode="relative" />
              </span>
              {e.issue === null ? null : <code>{e.issue}</code>}
              {e.step === null ? null : <span className="nd-note">{t("screens.approvals.items.phase", { phase: e.step })}</span>}
              {e.pr === null ? null : <span className="nd-note">{t("screens.sprintDetail.items.pr", { pr: e.pr })}</span>}
            </li>
          ))}
        </ul>
      )}
      {loadMore === null ? null : (
        <p>
          <Button onClick={loadMore}>{t("screens.sprintDetail.actions.older")}</Button>
        </p>
      )}
    </section>
  );
}

// 止まったか、失敗で終わった理由と、次にすること。止まったレーンごとに理由の種類を出す
function StopReason({ sprint, lanes }: { sprint: Sprint; lanes: readonly Lane[] }) {
  const { t } = useI18n();
  const stopped = lanes.filter((l) => l.stop_reason !== null);
  if (sprint.state === "finished" || (stopped.length === 0 && sprint.state !== "stopped")) return null;
  return (
    <section aria-label={t("screens.sprintDetail.sections.stopReason")} data-section="stop">
      <h2>{t("screens.sprintDetail.sections.stopReason")}</h2>
      {stopped.map((l) => (
        <p key={l.lane_id}>
          <code>{l.repository}</code> {t(reasonKey(l.stop_reason ?? "unknown"))}
        </p>
      ))}
      {lanes.some((l) => l.state === "waiting_human") ? (
        <p>
          <Link to={routePath("R16")}>{t("screens.sprintDetail.items.stopNext")}</Link>
        </p>
      ) : null}
    </section>
  );
}

type Detail = { sprint: Sprint | null; lanes: Lane[]; events: ProgressEvent[] };

export function SprintDetailScreen({ client, io, frame, params }: RouteScreenProps<"R5">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  useNoticeRead(client, io);
  const projectId = params["projectId"] ?? "";
  const sprintId = params["sprintId"] ?? "";
  // 始める（R4）から確定して移ったときは「始めました」を出す
  const started = (location.state as { started?: unknown } | null)?.started === true;

  // スプリント・レーン・進捗の事象を 1 件の写し（sprint）にまとめる。進捗の事象は新しい順の 50 件を読み、続きは読み足す
  const spec = useMemo(
    (): ReadSpec<"R5", Detail> => ({
      reads: [
        { op: "sprints.get", item: { sprint_id: sprintId } },
        { op: "lanes.list", item: { project_ids: [projectId], sprint_id: sprintId }, pages: "all" },
        { op: "progress_events.list", item: { project_ids: [projectId], sprint_id: sprintId, limit: 50 }, pages: "first" },
      ],
      snapshot: { kind: "sprint", targetId: sprintId },
      projectId,
      offline: "readable",
      returnTo,
      select: (parts) => ({
        sprint: (parts["sprints.get"] ?? null) as Sprint | null,
        lanes: (parts["lanes.list"] ?? []) as Lane[],
        events: (parts["progress_events.list"] ?? []) as ProgressEvent[],
      }),
    }),
    [sprintId, projectId, returnTo],
  );
  // このスプリントの待ち。読む条件ごとの写し（sprint:<ID>）に置く
  const waitingSpec = useMemo(
    (): ReadSpec<"R5", ApprovalRow[]> => ({
      reads: [{ op: "approvals.list", item: { state: "waiting", project_ids: [projectId], sprint_id: sprintId }, pages: "all" }],
      snapshot: { kind: "approvals-list", targetId: `sprint:${sprintId}` },
      offline: "readable",
      returnTo,
      select: (parts) => (parts["approvals.list"] ?? []) as ApprovalRow[],
    }),
    [sprintId, projectId, returnTo],
  );
  // 費用の記録。読めなければ費用の欄だけを「読めませんでした」にする
  const usageSpec = useMemo(
    (): ReadSpec<"R5", UsageRecord[]> => ({
      reads: [{ op: "usage_records.list", item: { project_ids: [projectId], sprint_id: sprintId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => ((parts["usage_records.list"] ?? []) as UsageRecord[]).filter((r) => r.sprint_id === sprintId),
    }),
    [sprintId, projectId, returnTo],
  );

  const read = useScreenRead(spec, client, io);
  const waitingRead = useScreenRead(waitingSpec, client, io);
  const usageRead = useScreenRead(usageSpec, client, io);
  useVisibleReload(read.reload, io);
  useVisibleReload(waitingRead.reload, io);
  useVisibleReload(usageRead.reload, io);
  const reloadAll = useCallback(() => {
    read.reload();
    waitingRead.reload();
  }, [read.reload, waitingRead.reload]);
  const cancel = useCancel(client, io, sprintId, projectId, returnTo, reloadAll);

  const resume = useSettingsAction(client, io, { returnTo, routeProjectId: projectId, failed: "screens.sprintDetail.states.resumeFailed", reload: reloadAll });

  const detail = read.kind === "rows" || read.kind === "offline" ? read.value : null;
  const sprint = detail?.sprint ?? null;
  const waiting = valueOf(waitingRead);
  const usage = usageRead.kind === "rows" || usageRead.kind === "empty" ? usageRead.value : null;

  const shown = detail === null || sprint === null ? null : { detail, sprint };
  const body = readStateBody(read, shown, ({ detail, sprint }) => (
    <div data-state="rows">
      {started ? (
        <p className="nd-note" role="status" data-started="">
          {t("screens.sprintDetail.states.started")}
        </p>
      ) : null}
      <Part values={[sprint]} reload={read.reload}>
        <Heading
          sprint={sprint}
          projectName={projectNameOf(frame, projectId)}
          cost={
            <Part values={[usage]} reload={usageRead.reload}>
              <Cost records={usage} />
            </Part>
          }
        />
      </Part>
      <Part values={[sprint, detail.lanes]} reload={read.reload}>
        <StopReason sprint={sprint} lanes={detail.lanes} />
      </Part>
      <Part values={[sprint, detail.lanes]} reload={read.reload}>
        <CancelSection sprint={sprint} lanes={detail.lanes} cancel={cancel} online={io.online()} />
      </Part>
      <Part values={[waiting]} reload={waitingRead.reload}>
        <WaitingSection approvals={waiting} sprintId={sprintId} unread={waitingRead.kind === "error" || waitingRead.kind === "notFound"} now={io.clock.epochMs()} />
      </Part>
      <Part values={[detail.lanes]} reload={read.reload}>
        <LanesSection lanes={detail.lanes} resume={resume} online={io.online()} />
      </Part>
      <Part values={[detail.events, detail.lanes]} reload={read.reload}>
        <EventsSection events={detail.events} lanes={detail.lanes} loadMore={read.loadMore} />
      </Part>
    </div>
  ));
  return (
    <>
      <TopBar title={t("routes.sprintDetail.title")} />
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {body}
      <BlindDialog action={resume} />
    </>
  );
}
