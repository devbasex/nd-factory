import { FIRST_GUIDE_STEPS, type FirstGuideStep } from "@nd-factory/core/first-guide";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { MenuItem } from "../../ui/menu.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { SearchLink } from "../shared/place.tsx";
import { APPROVAL_PHASES, ApprovalChoice } from "./first-guide-approval.tsx";
import { SetupPull } from "./first-guide-setup.tsx";
import { approvalPull, type FirstGuide, FirstGuideNotes, type GuideTask } from "./first-guide-state.tsx";
import { TaskChoice } from "./first-guide-task.tsx";
import { scenariosBlockedOf, type TalkState } from "./local-session-state.ts";
import type { Talk } from "./local-session-talk.ts";
import { MachineFix } from "./machine-fix.tsx";
import { useStatus } from "./queue-status.ts";
import { type QueueEntry, reasonOf, repoLabel } from "./queue-view.ts";
import { withPanel } from "./side-panel.tsx";

// 最初の 1 件の案内（docs/nd-factory/first-guide.md の「最初の 1 件の案内」）。開いた形は会話の流れの上に、畳んだ 1 行は見出しの下に出す

type GuideProps = { guide: FirstGuide; talk: Talk; state: TalkState };

// ---- 段の見え方 ----

/** 段に出す状態。next は次にすること、later はこのあと、put_off は「あとで決める」、running・answer・stopped は任せた 1 件の様子 */
type StepView = "done" | "unknown" | "next" | "later" | "put_off" | "running" | "answer" | "stopped";

const TONES: Readonly<Record<StepView, Tone>> = { done: "done", unknown: "neutral", next: "waiting", later: "pending", put_off: "pending", running: "running", answer: "waiting", stopped: "stopped" };

/** 任せた 1 件の様子。この会話のキューに無ければ、進んでいるとも止まったとも言わない */
function taskView(entry: QueueEntry | null, hasAnswer: boolean): StepView {
  if (entry === null) return "unknown";
  if (entry.group === "failed" || entry.group === "paused") return "stopped";
  return hasAnswer && (entry.group === "asking" || entry.group === "approval_held") ? "answer" : "running";
}

function viewOf(step: FirstGuideStep, { progress, task, entry, approvalLater }: FirstGuide, hasAnswer: boolean): StepView {
  const state = progress.states[step];
  if (state !== "todo") return state;
  if (step === "task" && task !== null) return taskView(entry, hasAnswer);
  if (progress.next === step) return "next";
  return step === "approval" && approvalLater ? "put_off" : "later";
}

const isOpened = ({ opened }: FirstGuide, { fresh }: TalkState): boolean => opened ?? fresh;
const runSearch = (entry: QueueEntry): string => {
  const repo = repoLabel(entry);
  return withPanel("", { panel: "run", ...(repo === null ? {} : { repo }), issue: String(entry.issue) });
};
/** 入力欄へ文を入れても送れない会話か */
const isMute = ({ stopped, refused, online }: Talk): boolean => stopped || refused || !online;

// ---- 段の中身 ----

/** 読めない理由と、読めるようにする次の一手 */
function UnreadBody({ step, guide, talk }: Omit<GuideProps, "state"> & { step: "setup" | "approval" }) {
  const { t } = useI18n();
  const { machine } = talk.read;
  const offline = machine !== null && machine.state !== "online";
  const outdated = !offline && step === "approval" && !guide.readsDefaultBranch;
  return (
    <>
      <p>{t(offline ? "local.guide.unread.offline" : outdated ? "local.guide.unread.outdated" : "local.guide.unread.reading")}</p>
      <p>
        {offline || outdated ? <MachineFix block={offline ? "offline" : "outdated"} machine={machine} /> : null} <Button needsConnection={!talk.online} onClick={guide.reread}>{t("local.guide.reread")}</Button>
      </p>
    </>
  );
}

function ApprovalBody({ guide, talk, state }: GuideProps) {
  const { t } = useI18n();
  const { container, setApprovalLater, setOpened } = guide;
  const { sending } = talk.writing;
  const promptOf = (phase: (typeof APPROVAL_PHASES)[number]) => t("local.guide.approval.prompt", { phase: t(`local.guide.phase.${phase}.name`), value: phase });
  const isDone = guide.progress.states.approval === "done";
  const pull = isDone ? null : approvalPull(talk.read.transcript.units, APPROVAL_PHASES.map(promptOf), container.repository);
  const choice = (
    <ApprovalChoice
      recommended={container.repository_facts?.phase_recommended}
      blocked={scenariosBlockedOf(talk, state.session)}
      busy={sending.busy || sending.sending !== null}
      onChoose={(phase) => {
        sending.send(promptOf(phase), [], () => {});
        // 続きは会話の質問なので、畳んで会話を見せる
        setOpened(false);
      }}
    />
  );
  return (
    <>
      {pull === null ? (
        choice
      ) : (
        <>
          <p data-part="approval-pull">
            {t("local.guide.approval.waiting")}{" "}
            <a className="nd-inline" href={`https://github.com/${container.repository}/pull/${pull}`} target="_blank" rel="noopener noreferrer">
              {t("local.guide.setup.openPull", { n: String(pull) })}
            </a>
          </p>
          <details>
            <summary>{t("local.guide.approval.again")}</summary>
            {choice}
          </details>
        </>
      )}
      {isDone ? null : (
        <p>
          <Button onClick={() => setApprovalLater(true)}>{t("local.guide.approval.later")}</Button>
        </p>
      )}
    </>
  );
}

/** 決まった範囲。「変える」を押すと、選び方をもう一度出す */
function ApprovalDone(props: GuideProps) {
  const { t } = useI18n();
  const [changing, setChanging] = useState(false);
  const phase = props.guide.container.repository_facts?.phase;
  return (
    <>
      <p>
        {phase === undefined ? t("local.guide.approval.elsewhere") : t(`local.guide.phase.${phase}.name`)}{" "}
        <Button aria-expanded={changing} onClick={() => setChanging(!changing)}>
          {t("local.guide.approval.change")}
        </Button>
      </p>
      {changing ? <ApprovalBody {...props} /> : null}
    </>
  );
}

const taskName = (task: GuideTask, entry: QueueEntry | null): string => `#${task.number}${entry?.title == null ? "" : ` ${entry.title}`}`;
const githubOf = ({ repository, number, pr, tracker }: GuideTask): string | null =>
  pr !== null ? `https://github.com/${repository}/pull/${pr}` : tracker === null ? `https://github.com/${repository}/issues/${number}` : null;

const TASK_LEADS = { running: "local.guide.task.running", answer: "local.guide.task.answer", stopped: "local.guide.task.stopped", unknown: "local.guide.task.elsewhere" } as const satisfies Partial<Record<StepView, MessageKey>>;

/** 任せた 1 件の様子と、次の一手 */
function StartedTask({ task, entry, answerPath }: { task: GuideTask; entry: QueueEntry | null; answerPath: string | null }) {
  const { t } = useI18n();
  const statusOf = useStatus();
  const view = taskView(entry, answerPath !== null) as keyof typeof TASK_LEADS;
  const url = githubOf(task);
  const reason = entry === null || view !== "stopped" ? null : reasonOf(entry).text;
  return (
    <>
      <p>{taskName(task, entry)}</p>
      <p>
        {entry === null || view === "answer" ? null : <b>{statusOf(entry)}</b>} {t(TASK_LEADS[view])}
      </p>
      {reason === null ? null : <p className="nd-note">{reason}</p>}
      {view === "answer" && answerPath !== null ? (
        <p>
          <Link className="nd-button" data-variant="primary" to={answerPath}>
            {t("local.guide.task.openAnswer")}
          </Link>
        </p>
      ) : entry !== null ? (
        <p>
          <SearchLink className="nd-button" search={runSearch(entry)}>
            {t(view === "stopped" ? "local.guide.task.openStopped" : "local.guide.task.openProgress")}
          </SearchLink>
        </p>
      ) : url === null ? null : (
        <p>
          <a className="nd-button" href={url} target="_blank" rel="noopener noreferrer">
            {t("local.guide.task.openGithub")}
          </a>
        </p>
      )}
    </>
  );
}

/** 結果を開く。実行の記録がもう無ければ Pull Request を、それも無ければ Issue を開く */
function ResultBody({ guide: { entry, update, action }, task, online }: { guide: FirstGuide; task: GuideTask; online: boolean }) {
  const { t } = useI18n();
  const url = githubOf(task);
  const look = { className: "nd-button", "data-variant": "primary", "data-part": "see-result", onClick: () => update({ seen: true }) };
  const label = t("local.guide.result.open");
  return (
    <>
      <p>{t("local.guide.result.lead", { name: taskName(task, entry) })}</p>
      <p>
        {!online || action.busy ? (
          <Button variant="primary" needsConnection={!online} disabled>
            {label}
          </Button>
        ) : entry !== null ? (
          <SearchLink {...look} search={runSearch(entry)}>
            {label}
          </SearchLink>
        ) : url !== null ? (
          <a {...look} href={url} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        ) : (
          <Button variant="primary" onClick={look.onClick}>
            {label}
          </Button>
        )}
      </p>
    </>
  );
}

function StepBody({ step, view, answerPath, ...props }: GuideProps & { step: FirstGuideStep; view: StepView; answerPath: string | null }): ReactNode {
  const { t } = useI18n();
  const { guide, talk } = props;
  const { task, progress, container } = guide;
  const isSetUp = progress.states.setup === "done";
  switch (step) {
    case "setup":
      if (view === "unknown") return <UnreadBody step="setup" guide={guide} talk={talk} />;
      return view === "next" ? <SetupPull client={talk.client} machineId={container.machine_id} repository={container.repository} disabled={isMute(talk)} onFill={talk.writing.onFill} /> : null;
    case "approval":
      if (view === "done") return <ApprovalDone {...props} />;
      // 設定を入れる段も分からなければ、理由はそちらに 1 回だけ出す
      if (view === "unknown") return isSetUp ? <UnreadBody step="approval" guide={guide} talk={talk} /> : null;
      if (view === "next") return <ApprovalBody {...props} />;
      return view === "put_off" && isSetUp ? (
        <p>
          <Button onClick={() => guide.setApprovalLater(false)}>{t("local.guide.approval.now")}</Button>
        </p>
      ) : null;
    case "task":
      if (view === "done") return task === null ? null : <p>{taskName(task, guide.entry)}</p>;
      if (task !== null) return <StartedTask task={task} entry={guide.entry} answerPath={answerPath} />;
      return view === "next" ? <TaskChoice client={talk.client} container={container} disabled={isMute(talk)} onFill={talk.writing.onFill} /> : null;
    case "result":
      return progress.states.task === "done" && view !== "done" && task !== null ? <ResultBody guide={guide} task={task} online={talk.online} /> : null;
  }
}

// ---- 開いた形・畳んだ形・開き直す項目 ----

/** 4 つとも済んだ後の、次の 1 件と順番の案 */
function FinishedBody({ guide, talk }: Omit<GuideProps, "state">) {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const disabled = isMute(talk);
  return (
    <>
      <p>{t("local.guide.finished.lead")}</p>
      <p>
        <Button variant="primary" aria-expanded={picking} onClick={() => setPicking(!picking)}>
          {t("local.guide.finished.next")}
        </Button>{" "}
        <Button disabled={disabled} onClick={() => talk.writing.onFill(t("local.start.suggest.openIssues.prompt"))}>
          {t("local.guide.finished.plan")}
        </Button>
      </p>
      {picking ? <TaskChoice client={talk.client} container={guide.container} disabled={disabled} onFill={talk.writing.onFill} /> : null}
    </>
  );
}

const COUNT = String(FIRST_GUIDE_STEPS.length);

/** 開いた案内。会話の流れの上に置く */
export function FirstGuidePanel({ guide, talk, state }: GuideProps) {
  const { t } = useI18n();
  const box = useRef<HTMLElement>(null);
  const { action, finished } = guide;
  const isShown = !guide.closed && isOpened(guide, state);
  // 現れたら案内まで送る。案内の返事は開始のページより遅れて届くことがあり、その間に会話の末尾へ送られている。
  // 畳んだ 1 行と「⋯」から開くときも、会話のどこからでも押せるので同じに送る
  useEffect(() => {
    if (isShown) box.current?.scrollIntoView({ block: "start" });
  }, [isShown]);
  const answerPath = state.answerables[0]?.path ?? null;
  return (
    <>
      {isShown ? (
        <section className="nd-first-guide" ref={box} data-part="first-guide" aria-label={t("local.guide.title")}>
          <div className="nd-first-guide-bar">
            <h2>
              {t(finished ? "local.guide.finished.title" : "local.guide.title")} <small>{t("local.guide.count", { n: String(guide.done), all: COUNT })}</small>
            </h2>
            {finished ? null : (
              <Button aria-expanded onClick={() => guide.setOpened(false)}>
                {t("local.guide.fold")}
              </Button>
            )}
            <Button needsConnection={!talk.online} disabled={action.busy} onClick={() => guide.update({ closed: true })}>
              {t("local.guide.close")}
            </Button>
          </div>
          {finished ? (
            <FinishedBody guide={guide} talk={talk} />
          ) : (
            <ol>
              {FIRST_GUIDE_STEPS.map((step) => {
                const view = viewOf(step, guide, answerPath !== null);
                return (
                  <li key={step} data-guide-step={step} data-view={view} aria-current={guide.progress.next === step ? "step" : undefined}>
                    <h3>
                      {t(`local.guide.step.${step}`)} <StatusBadge tone={TONES[view]} labelKey={`local.guide.view.${view}`} />
                    </h3>
                    <StepBody step={step} view={view} answerPath={answerPath} guide={guide} talk={talk} state={state} />
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      ) : null}
      <FirstGuideNotes action={action} online={talk.online} />
    </>
  );
}

/** 畳んだ 1 行。見出しの下に置き、会話の末尾を見ている間も、済んだ数と次の段を出す */
export function FirstGuideBar({ guide, state }: Omit<GuideProps, "talk">) {
  const { t } = useI18n();
  const { next } = guide.progress;
  if (guide.closed || isOpened(guide, state)) return null;
  const view = next === null ? "unknown" : viewOf(next, guide, state.answerables.length > 0);
  const now = guide.finished ? null : next === null ? t("local.guide.view.unknown") : view === "next" ? t("local.guide.next", { step: t(`local.guide.step.${next}`) }) : t("local.guide.now", { step: t(`local.guide.step.${next}`), view: t(`local.guide.view.${view}`) });
  return (
    <section className="nd-first-guide-bar" data-part="first-guide-bar" aria-label={t("local.guide.title")}>
      <p>
        <b>{t(guide.finished ? "local.guide.finished.title" : "local.guide.title")}</b> <small>{[t("local.guide.count", { n: String(guide.done), all: COUNT }), ...(now === null ? [] : [now])].join(t("local.guide.separator"))}</small>
      </p>
      <Button aria-expanded={false} onClick={() => guide.setOpened(true)}>
        {t("local.guide.unfold")}
      </Button>
    </section>
  );
}

/** 閉じた案内を開き直す、見出しの「⋯」の項目。4 つとも済んだ後は出さない */
export function FirstGuideMenuItem({ guide, online, onSelect }: { guide: FirstGuide | null; online: boolean; onSelect: () => void }) {
  const { t } = useI18n();
  if (guide === null || !guide.closed || guide.finished) return null;
  return (
    <MenuItem
      icon="undo"
      disabled={!online || guide.action.busy}
      onSelect={() => {
        onSelect();
        guide.setOpened(true);
        guide.update({ closed: false });
      }}
    >
      {t("local.guide.reopen", { n: String(guide.done), all: COUNT })}
    </MenuItem>
  );
}
