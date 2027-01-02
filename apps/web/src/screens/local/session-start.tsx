import { NO_ASSIGNEE } from "@nd-factory/contracts/values";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { MissionStartPanel } from "../mission/mission-start.tsx";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { fillOf } from "../work/mission-start.tsx";
import { DockerHelp } from "./docker-help.tsx";
import { preparingPath } from "./new-session-dialog.tsx";
import { GUIDED, type IssueCounts, OTHER_WORK, repoSituation, type Suggestion, suggestionFor } from "./new-session.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { MachineFix } from "./machine-fix.tsx";
import { controlBlock, controlMachineBlock } from "./session-control.tsx";
import { useResume } from "./session-secrets.tsx";
import { currentConversation, startWaitingOf } from "./session-list.ts";
import { SessionCleanupContext } from "./session-cleanup.tsx";
import { containerPath, sessionPath } from "./session-nav.tsx";
import { StartProblem } from "./start-problem.tsx";

// 新しいセッションの準備の段階（R17 の会話の場所）と、準備が終わった後の開始のページ
// （docs/nd-factory/detail/web-screens.md の「セッションを始めてから指示するまで」）

type LocalClient = RouteClient<"R17">;
type ContainerRow = ListRow<"session_containers.list">;
type SessionRow = ListRow<"local_sessions.list">;

const POLL_MS = 2000;
// 始めるときと再開するときに順に進む段階。carry は別の PC から移ってきたときだけ、sidecar は Docker を使うリポジトリだけ、handoff は「前のセッションから続ける」で始めたときだけ出す
const START_STEPS = ["image", "access", "project_image", "container", "repository", "carry", "sidecar", "handoff", "secrets", "claude"] as const;

const firstItems = <T,>(reply: Awaited<ReturnType<LocalClient["call"]>>): readonly T[] | null => {
  if (reply.kind !== "response" || !reply.result.ok) return null;
  const first = reply.result.results[0] as { ok: boolean; items?: readonly T[] } | undefined;
  return first?.ok === true ? (first.items ?? []) : null;
};

type IssueFilter = { project_id: string; repository: string; assignee?: string };

/** 条件に合う開いている Issue の数。次のページがある間は読み続ける。読めなければ null */
async function countIssues(client: LocalClient, filter: IssueFilter): Promise<number | null> {
  let count = 0;
  let cursor: string | null = null;
  do {
    const reply = await client.call("issue_candidates.list", [{ ...filter, ...(cursor === null ? {} : { cursor }) } as never]);
    if (reply.kind !== "response" || !reply.result.ok) return null;
    const page = reply.result.results[0] as { ok: boolean; items?: readonly unknown[]; next_cursor?: string | null } | undefined;
    if (page?.ok !== true) return null;
    count += page.items?.length ?? 0;
    cursor = page.next_cursor ?? null;
  } while (cursor !== null);
  return count;
}

/** 本人の担当と、担当者のいない Issue の数。本人の GitHub の名前を知らせない前の nd ランタイムでは、担当者で分けずに数える（#2235） */
async function readIssueCounts(client: LocalClient, place: Omit<IssueFilter, "assignee">, login: string | undefined): Promise<IssueCounts | null> {
  if (login === undefined) {
    const all = await countIssues(client, place);
    return all === null ? null : { mine: all, unassigned: 0 };
  }
  const [mine, unassigned] = await Promise.all([login, NO_ASSIGNEE].map((assignee) => countIssues(client, { ...place, assignee })));
  return mine == null || unassigned == null ? null : { mine, unassigned };
}

type PrepareProps = { client: LocalClient; io: ScreenIo; machineId: string; sessionId: string };

/** 準備の段階。動き始めたら、そのコンテナの会話へ移る */
export function SessionPreparing({ client, io, machineId, sessionId }: PrepareProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  // テーマから始めたときに会話の入力欄へ入れる文（screens/work/mission-start.tsx）。会話へ移るときも持っていく
  const { state } = useLocation();
  const [row, setRow] = useState<ContainerRow | null | "loading">("loading");
  const action = useSettingsAction(client, io, { returnTo: preparingPath(machineId, sessionId), failed: "local.answer.actionFailed" });
  const online = io.online();

  useForegroundPolling(async (_resumed, signal) => {
    const rows = firstItems<ContainerRow>(await client.call("session_containers.list", [{ machine_id: machineId as never }]));
    signal.throwIfAborted();
    if (rows === null) throw new Error("read");
    const found = rows.find((r) => r.session_id === sessionId) ?? null;
    setRow(found);
    if (found?.state !== "running") return;
    // 会話の置き場の ID は、セッションのコンテナの ID にそろえてある
    const sessions = firstItems<SessionRow>(await client.call("local_sessions.list", [{ machine_id: machineId as never }]));
    signal.throwIfAborted();
    const session = currentConversation(sessions ?? [], { machine_id: machineId, container_id: sessionId });
    if (session !== null) void navigate(sessionPath(session), { replace: true, state });
  }, POLL_MS);

  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids: { machine_id: machineId, session_id: sessionId } }, "local.start.started"));
  const head = <TopBar title={t("local.start.title")} />;
  if (row === "loading") return head;
  if (row === null) {
    return (
      <>
        {head}
        <p className="nd-note" data-part="prep-not-found">
          {t("local.start.prep.notFound")}
        </p>
      </>
    );
  }
  // ストレージが空くのを待っている間は、失敗と出さない
  const waiting = startWaitingOf(row) !== null;
  const failed = row.state === "failed" && !waiting;
  const stopped = row.state === "stopped" || row.state === "moved";
  const again = row.state === "failed" ? "local.start.prep.retry" : "local.start.prep.resume";
  const named = <TopBar title={row.name ?? t("local.start.title")} />;
  const at = row.step === null ? -1 : START_STEPS.indexOf(row.step as (typeof START_STEPS)[number]);
  return (
    <div className="nd-local-session" data-state="preparing" data-container-state={row.state}>
      {named}
      <section className="nd-wl" aria-live="polite">
        <h2>{t(waiting ? "local.start.prep.held" : failed ? "local.start.prep.failed" : stopped ? "local.start.prep.stopped" : row.state === "running" ? "local.start.prep.opening" : "local.start.prep.heading")}</h2>
        {waiting || failed || stopped ? null : <WorkingNote label={t("local.start.prep.lead")} />}
        <ol className="nd-prep-steps">
          {START_STEPS.map((step, i) => {
            if (step === "handoff" && row.continue_from === undefined) return null;
            // 移ってきたのでないときと、Docker を使わないリポジトリでは通らないので、その段階にいるときだけ出す
            if ((step === "carry" || step === "sidecar") && i !== at) return null;
            const done = row.state === "running" || i < at;
            const current = i === at && !done;
            const tone = done ? "done" : current ? (waiting ? "pending" : failed ? "failed" : "running") : "pending";
            const label = done ? "local.start.prep.done" : current && waiting ? "local.list.state.startWaiting" : current && failed ? "local.start.prep.failed" : current ? "local.start.prep.current" : "local.start.prep.waiting";
            return (
              <li key={step} data-step={step} data-step-state={tone}>
                <StatusBadge tone={tone} labelKey={label} /> {t(`local.start.prep.step.${step}`)}
              </li>
            );
          })}
        </ol>
        {(waiting || failed) && row.problem !== null ? (
          <div role={waiting ? "status" : "alert"} data-part="prep-problem" data-problem={row.problem.code}>
            <StartProblem problem={row.problem} again={again} />
            {row.problem.text === "" ? null : (
              <details>
                <summary>{t("local.start.prep.output")}</summary>
                <pre className="nd-plain">{row.problem.text}</pre>
              </details>
            )}
            {row.step === "sidecar" && row.problem.code === "container_failed" ? <DockerHelp /> : null}
          </div>
        ) : null}
        {waiting || failed || row.state === "stopped" ? (
          <p>
            <Button variant="primary" needsConnection={!online} disabled={action.busy || resume.reading} onClick={() => resume.press(row)}>
              {t(again)}
            </Button>
          </p>
        ) : null}
        <ActionNotes action={action} online={online} />
        {resume.dialog}
        <AskDialog action={action} />
      </section>
    </div>
  );
}

type StartProps = { client: LocalClient; io: ScreenIo; machineId: string; containerId: string; onFill: (text: string) => void; guided?: boolean };

/** テーマから始めたときの文を、1 回だけ入力欄へ入れる。入れたら履歴の値を消し、読み直しで入れ直さない */
function useCarriedFill(onFill: (text: string) => void) {
  const navigate = useNavigate();
  const location = useLocation();
  const fill = fillOf(location.state);
  useEffect(() => {
    if (fill === null) return;
    onFill(fill);
    void navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [fill, onFill, navigate, location.pathname, location.search]);
}

/** セッションのリポジトリの、開いている Issue の数。読み終えるまでと、読めないときと、相談の会話では null */
function useOpenIssues(client: LocalClient, self: ContainerRow | undefined): IssueCounts | null {
  const [openIssues, setOpenIssues] = useState<IssueCounts | null>(null);
  const projectId = self?.project_id;
  const repository = self?.repository;
  const login = self?.repository_facts?.github_login;
  const consulting = self?.consultation != null;
  useEffect(() => {
    if (projectId === undefined || repository === undefined || consulting) return;
    let alive = true;
    void readIssueCounts(client, { project_id: projectId, repository }, login).then(
      (counts) => {
        if (alive && counts !== null) setOpenIssues(counts);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [client, projectId, repository, login, consulting]);
  return openIssues;
}

/** 停止中のセッションの再開。受け付けたら、今の空のセッションを片付けに回して、準備のページへ移る */
function useStoppedResume({ client, io, machineId, containerId }: Omit<StartProps, "onFill" | "guided">, self: ContainerRow | undefined) {
  const navigate = useNavigate();
  const { reload } = useContext(SessionFeedContext);
  const { discard } = useContext(SessionCleanupContext);
  const action = useSettingsAction(client, io, { returnTo: preparingPath(machineId, containerId), failed: "local.answer.actionFailed", reload });
  // 押したときの元のセッション。確かめている間に一覧が変わっても、押したものを再開する
  const resuming = useRef<ContainerRow | null>(null);
  // 再開を受け付けたら、準備のページへ移る。やめたか断られたときは、今のセッションを使い続けられるよう片付けない
  const onResumed = () => {
    const target = resuming.current;
    if (self === undefined || target === null) return;
    discard(self, target);
    void navigate(preparingPath(target.machine_id, target.session_id));
  };
  const resume = useResume(client, (values) => {
    const target = resuming.current;
    if (target !== null) action.run("session_containers.resume", values, { ids: { machine_id: target.machine_id, session_id: target.session_id } }, "local.start.started", onResumed);
  });
  const press = (target: ContainerRow) => {
    resuming.current = target;
    resume.press(target);
  };
  // 再開を送った後に勧める作業が変わっても、結果と確かめは出し続ける
  const parts = (
    <>
      <ActionNotes action={{ ...action, recheck: () => action.recheckAs("local.start.started", onResumed) }} online={io.online()} />
      {resume.dialog}
      <AskDialog action={action} />
    </>
  );
  return { press, isBusy: action.busy || resume.reading, parts };
}

type SuggestedProps = { found: NonNullable<ReturnType<typeof suggestionFor>>; kind: string; isBusy: boolean; isShown: boolean; online: boolean; onPress: (chosen: Suggestion["action"]) => void };

/** 勧める作業 1 つ。停止中のセッションを今は再開できなければ、押せなくして理由を出す。isShown が偽なら、理由だけを出す */
function SuggestedWork({ found: { heading, suggestion, params }, kind, isBusy, isShown, online, onPress }: SuggestedProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const blockNote = useId();
  const target = "resume" in suggestion.action ? suggestion.action.resume : null;
  const place = {
    online,
    machine: feed.machines.find((m) => m.machine_id === target?.machine_id) ?? null,
    teamId: feed.projects.find((p) => p.project_id === target?.project_id)?.team_id ?? null,
  };
  const block = target === null ? null : controlBlock("resume", place);
  return (
    <>
      {isShown ? (
        <>
          <h2>{t(heading, params)}</h2>
          <button
            type="button"
            className="nd-recommend"
            data-suggestion={kind}
            disabled={target !== null && (isBusy || block !== null)}
            aria-describedby={block === null ? undefined : blockNote}
            onClick={() => onPress(suggestion.action)}
          >
            <span className="nd-tag">{t("local.start.recommended")}</span>
            <b>{t(suggestion.title, params)}</b>
            <small>{t(suggestion.note, params)}</small>
          </button>
        </>
      ) : null}
      {block === null ? null : (
        <p className="nd-note" id={blockNote} data-part="resume-block">
          {t(block)} <MachineFix block={controlMachineBlock("resume", place)} machine={place.machine} />
        </p>
      )}
    </>
  );
}

/** 担当者のいない Issue の数と、棚卸しの入口 */
function UnassignedNote({ count, onFill }: { count: number; onFill: (text: string) => void }) {
  const { t } = useI18n();
  return (
    <p className="nd-note" data-part="unassigned">
      {t("local.start.unassigned.note", { n: String(count) })}{" "}
      <Button data-suggestion="unassigned" onClick={() => onFill(t("local.start.suggest.unassigned.prompt"))}>
        {t("local.start.suggest.unassigned.title")}
      </Button>
    </p>
  );
}

/** 勧める作業のほかに、いつも選べる作業 */
function OtherWork({ onFill }: { onFill: (text: string) => void }) {
  const { t } = useI18n();
  return (
    <>
      <h3>{t("local.start.others")}</h3>
      <div className="nd-other-work">
        {OTHER_WORK.map((work) => (
          <Button key={work} data-other={work} onClick={() => onFill(t(`local.start.other.${work}.prompt`))}>
            {t(`local.start.other.${work}.title`)}
          </Button>
        ))}
      </div>
    </>
  );
}

/** 開始のページ。会話にまだ人の発言が無い、フロントから始めたセッションで出す。勧める作業を押すと文を入力欄に入れるだけで、送らない。停止中のセッションの再開だけは、押すとその場で始める。
 * guided は、最初の 1 件の案内が開いている会話か。案内と重なる勧めは出さない。
 * ミッションのセッションには、前回の続きとテーマへの入口を出す（screens/mission/mission-start.tsx） */
export function SessionStartPanel({ client, io, machineId, containerId, onFill, guided = false }: StartProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  useCarriedFill(onFill);
  const feed = useContext(SessionFeedContext);
  const self = feed.containers.find((c) => c.machine_id === machineId && c.session_id === containerId);
  const { discard, cancel } = useContext(SessionCleanupContext);
  // 元のセッションが動く前にここへ戻ってきたら、使い続けるものとして片付けない
  useEffect(() => cancel({ machine_id: machineId, session_id: containerId } as Parameters<typeof cancel>[0]), [cancel, machineId, containerId]);
  const openIssues = useOpenIssues(client, self);
  const resume = useStoppedResume({ client, io, machineId, containerId }, self);

  if (self?.consultation?.mission === true) return <MissionStartPanel client={client} io={io} projectId={self.project_id} onFill={onFill} />;
  // フロントから始めたセッションでなければ出さない。テーマの相談はキューを持たず開発の作業もしないので、開発の作業の案内を出さない
  if (self === undefined || self.consultation != null) return null;
  // 前の版の nd ランタイムは、NDF の設定の有無を知らせない（null は分からない）
  const situation = repoSituation({ self, containers: feed.kind === "ready" ? feed.containers : null, interrupted: feed.interrupted, ndf: self.repository_facts?.ndf ?? null, openIssues });
  const found = suggestionFor(situation);
  if (found === null) {
    return (
      <section className="nd-wl" data-part="start" data-situation="unknown">
        <p className="nd-note">{t("local.start.unknown")}</p>
        {resume.parts}
      </section>
    );
  }
  const suggests = !(guided && GUIDED.has(situation.kind));
  const press = (chosen: Suggestion["action"]) => {
    if ("prompt" in chosen) onFill(t(chosen.prompt, found.params));
    else if ("open" in chosen) {
      discard(self, chosen.open);
      void navigate(containerPath(feed, chosen.open));
    } else resume.press(chosen.resume);
  };
  return (
    <section className="nd-wl" data-part="start" data-situation={situation.kind}>
      <SuggestedWork found={found} kind={situation.kind} isBusy={resume.isBusy} isShown={suggests} online={io.online()} onPress={press} />
      {suggests && situation.kind === "openIssues" && situation.unassigned > 0 ? <UnassignedNote count={situation.unassigned} onFill={onFill} /> : null}
      {resume.parts}
      <OtherWork onFill={onFill} />
    </section>
  );
}
