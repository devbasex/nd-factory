import type { ReactNode } from "react";
import { tokensText } from "@nd-factory/contracts/local-session-status";
import { ndfListsQueuedRuns } from "@nd-factory/contracts/ndf-run";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatElapsed } from "../../i18n/format.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { findEntry, GROUPS, hasQueue, minutesOf, type QueueEntry, queueCounts, queueView, repoLabel, type SessionQueue, type StateLabel, stepLabel, stepNow, type WaitLabel } from "./queue-view.ts";
import { withoutPanel } from "./side-panel.tsx";

// 会話の見出しの進捗の帯と、補助パネルの進捗・実行の詳細（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// 読むだけで、キューと実行を操作する手段は置かない。止まった実行の続きは「承認待ち・問い合わせ」、ほかの指示は会話で頼む

/** パネルを開く URL の後ろの値。ほかの値は残す */
function panelSearch(search: string, values: Readonly<Record<string, string>>): string {
  const params = new URLSearchParams(withoutPanel(search));
  for (const [name, value] of Object.entries(values)) params.set(name, value);
  return `?${params}`;
}

function Label({ label }: { label: StateLabel }) {
  const { t } = useI18n();
  return <>{"key" in label ? t(label.key) : label.text}</>;
}

/** 組ごとの印。動いているものを、終わった・止まった・人を待つものと、色と形と言葉で見分ける */
const TONES: Readonly<Record<QueueEntry["group"], Tone>> = { approval: "waiting", human_work: "waiting", failed: "failed", running: "running", paused: "stopped", waiting: "pending", blocked: "pending", other: "neutral", done: "done" };

function StateBadge({ entry }: { entry: QueueEntry }) {
  return <StatusBadge tone={TONES[entry.group]} {...("key" in entry.state ? { labelKey: entry.state.key } : entry.state)} />;
}

/** 今の工程・工程の進み・経過時間。動いていない実行の経過は、最後に変わった時刻で止める。終わった実行には工程を出さない */
function RunProgress({ entry, now }: { entry: QueueEntry; now: number }) {
  const { t, locale, timeZone } = useI18n();
  const { run, group } = entry;
  if (run === null) return null;
  const step = group === "done" ? null : stepNow(run);
  if (step === null && run.started_at === null) return null;
  return (
    <p className="nd-local-meta" data-part="run-progress">
      {step === null ? null : <span>{t(group === "failed" ? "local.queue.run.stoppedStep" : "local.queue.run.step", { step: step.label })}</span>}
      {step === null || step.place === null ? null : <span>{t("local.queue.run.place", step.place)}</span>}
      {run.started_at === null ? null : (
        <span className="nd-note">{t("local.queue.run.elapsed", { time: formatElapsed(run.started_at, group === "running" ? now : Date.parse(run.updated_at), { locale, timeZone }) })}</span>
      )}
    </p>
  );
}

function Wait({ wait }: { wait: WaitLabel }) {
  const { t } = useI18n();
  return <>{"key" in wait ? t(wait.key, { issues: wait.issues }) : wait.text}</>;
}

type QueueBandProps = {
  queue: SessionQueue | null;
  halted: boolean;
  search: string;
  // 画面から始めたセッションのコンテナか。ほかの会話は実行を読めない
  session: boolean;
  onOpen: () => void;
  // この会話の回答待ちの件数と、押したときに開く答える所。無ければ null
  answers: { count: number; path: string } | null;
};

/**
 * 実行中・回答待ち・失敗・中断・前工程待ち・待機中の件数と、最初の実行中の今の工程の帯。回答待ちを押すと答える所へ進み、ほかの所を押すと進捗のパネルを開く。
 * 実行の無いセッションでは件数の代わりに無いことを出し、パネルで始め方を案内する。実行を読めない会話では、回答待ちだけを出す
 */
export function QueueBand({ queue, halted, search, session, onOpen, answers }: QueueBandProps) {
  const { t } = useI18n();
  const counts = session ? queueCounts(queue, halted) : null;
  if (!session && answers === null) return null;
  const answer =
    answers === null ? null : (
      <Link to={answers.path} data-group="answer">
        {t("local.queue.band.answer", { count: answers.count })}
      </Link>
    );
  return (
    <div className="nd-queue-band" data-part="queue-band" data-empty={counts === null && answers === null}>
      {session ? (
        <>
          <Link className="nd-queue-open" to={{ search: panelSearch(search, { panel: "queue" }) }} onClick={onOpen} aria-label={t("local.queue.band.open")} />
          <strong>{t("local.panel.queue")}</strong>
        </>
      ) : null}
      {counts === null ? (
        <>
          {session ? <span className="nd-note" data-group="none">{t("local.queue.band.none")}</span> : null}
          {answer}
        </>
      ) : (
        <Counts counts={counts} first={queue === null ? undefined : queueView(queue, halted).groups.running[0]} answer={answer} />
      )}
    </div>
  );
}

function Counts({ counts, first, answer }: { counts: NonNullable<ReturnType<typeof queueCounts>>; first: QueueEntry | undefined; answer: ReactNode }) {
  const { t } = useI18n();
  const step = first?.run == null ? null : stepNow(first.run);
  return (
    <>
      {counts.running > 0 ? <span data-group="running">{t("local.queue.band.running", { count: counts.running })}</span> : null}
      {first === undefined || step === null ? null : (
        <span data-part="band-step">
          {first.name} {step.label} {step.place === null ? null : t("local.queue.run.place", step.place)}
        </span>
      )}
      {answer}
      {counts.failed > 0 ? <span data-group="failed">{t("local.queue.band.failed", { count: counts.failed })}</span> : null}
      {counts.paused > 0 ? <span data-group="paused">{t("local.queue.band.paused", { count: counts.paused })}</span> : null}
      {counts.blocked > 0 ? <span data-group="blocked">{t("local.queue.band.blocked", { count: counts.blocked })}</span> : null}
      <span data-group="waiting">{counts.waiting === null ? t("local.queue.band.waitingUnknown") : t("local.queue.band.waiting", { count: counts.waiting })}</span>
    </>
  );
}

function EntryRow({ entry, search, now }: { entry: QueueEntry; search: string; now: number }) {
  const { t } = useI18n();
  const repo = repoLabel(entry);
  const body = (
    <>
      <p className="nd-local-meta">
        {entry.position === null ? null : <span className="nd-note">{t("local.queue.position", { n: entry.position })}</span>}
        <strong>{entry.name}</strong>
        {entry.title === null ? null : <span>{entry.title}</span>}
        {repo === null ? null : <span className="nd-note">{repo}</span>}
        <StateBadge entry={entry} />
        {entry.waits.map((wait, i) => (
          <span key={i} className="nd-note" data-wait="">
            <Wait wait={wait} />
          </span>
        ))}
      </p>
      <RunProgress entry={entry} now={now} />
      {entry.reason === null ? null : <p className="nd-run-reason">{t("local.queue.reason", { reason: entry.reason })}</p>}
    </>
  );
  return (
    <li className="nd-local-row" data-entry={entry.key} data-group={entry.group}>
      {entry.issue === null ? body : <Link to={{ search: panelSearch(search, { panel: "run", repo: entry.repo, issue: String(entry.issue) }) }}>{body}</Link>}
    </li>
  );
}

/** 進捗のパネルの中身。halted はセッションのコンテナが止まっているか、beforeResume は再開した後の値がまだ届いていないか（どちらも止まったときの状態を出す）、now は経過時間を数える今の時刻 */
export function QueuePanelBody({ queue, receivedAt, halted, beforeResume = false, search, now }: { queue: SessionQueue | null; receivedAt: string | null; halted: boolean; beforeResume?: boolean; search: string; now: number }) {
  const { t } = useI18n();
  // そのコンテナの NDF が受ける名前で案内する
  const command = queue?.command ?? "supervisor";
  if (!hasQueue(queue)) return <p className="nd-note" data-part="queue-empty">{t("local.queue.empty", { command })}</p>;
  const view = queueView(queue, halted || beforeResume);
  const { slots } = view;
  let note: string | null = null;
  if (halted && (view.paused || queue.state !== null)) note = t("local.queue.pausedStopped");
  else if (!halted && beforeResume) note = t("local.queue.beforeResume");
  else if (view.paused) note = t("local.queue.pausedRunning", { command });
  return (
    <div data-part="queue">
      <p className="nd-local-meta" data-part="queue-slots">
        <span>{slots.limit === null ? t("local.queue.slotsNoLimit", { running: slots.running }) : t("local.queue.slots", { running: slots.running, limit: slots.limit })}</span>
        {receivedAt === null ? null : (
          <span className="nd-note">
            {t("local.queue.received")} <TimeText iso={receivedAt} mode="relative" />
          </span>
        )}
      </p>
      {slots.over ? <p className="nd-note" data-part="queue-over">{t("local.queue.over")}</p> : null}
      {note === null ? null : <p className="nd-note" data-part="queue-paused">{note}</p>}
      {queue.unread === true ? <p className="nd-note" data-part="queue-unread">{t("local.queue.unread")}</p> : ndfListsQueuedRuns(queue.command) ? null : <p className="nd-note" data-part="queue-no-waiting">{t("local.queue.noWaiting")}</p>}
      {GROUPS.map((group) =>
        view.groups[group].length === 0 ? null : (
          <section key={group} data-group={group} aria-label={t(`local.queue.group.${group}`)}>
            <h3>
              {t(`local.queue.group.${group}`)} <span className="nd-note">{view.groups[group].length}</span>
            </h3>
            <ul className="nd-local-rows">
              {view.groups[group].map((entry) => (
                <EntryRow key={entry.key} entry={entry} search={search} now={now} />
              ))}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}

/** 実行の詳細の中身。工程の並び・状態・かかった時間・失敗した工程の出力の末尾・トークン量。費用は、従量で払った分だけを出す */
export function RunDetailBody({ queue, halted, repo, issue, search }: { queue: SessionQueue | null; halted: boolean; repo: string | null; issue: number | null; search: string }) {
  const { t } = useI18n();
  const entry = findEntry(queue, repo, issue, halted);
  const back = (
    <p>
      <Link to={{ search: panelSearch(search, { panel: "queue" }) }}>{t("local.queue.run.back")}</Link>
    </p>
  );
  if (entry === null) {
    return (
      <div data-part="run-detail">
        {back}
        <p className="nd-note">{t("local.queue.run.notFound")}</p>
      </div>
    );
  }
  const { run } = entry;
  const repoName = repoLabel(entry);
  return (
    <div data-part="run-detail">
      {back}
      <h3>
        {entry.name} {entry.title ?? ""}
      </h3>
      <p className="nd-local-meta">
        {repoName === null ? null : <span className="nd-note">{repoName}</span>}
        <StateBadge entry={entry} />
        {run === null ? null : (
          <>
            {run.pr === null ? null : <span>{t("local.queue.run.pr", { pr: run.pr })}</span>}
            {run.tokens === undefined ? null : (
              <span data-part="run-tokens">{t("local.queue.run.tokens", { used: tokensText(run.tokens.used), cached: tokensText(run.tokens.cache_read) })}</span>
            )}
            {run.usd_metered === undefined ? null : (
              <span>
                {t("local.queue.run.cost")} <MoneyText amount={run.usd_metered} currency="USD" />
              </span>
            )}
            {run.started_at === null ? null : (
              <span className="nd-note">
                {t("local.queue.run.started")} <TimeText iso={run.started_at} mode="relative" />
              </span>
            )}
            <span className="nd-note">
              {t("local.queue.run.updated")} <TimeText iso={run.updated_at} mode="relative" />
            </span>
          </>
        )}
      </p>
      {entry.reason === null ? null : <p className="nd-run-reason">{t("local.queue.reason", { reason: entry.reason })}</p>}
      {run?.steps == null ? (
        <>
          {run?.step == null ? null : <p>{t("local.queue.run.step", { step: run.step })}</p>}
          <p className="nd-note" data-part="run-no-steps">{t("local.queue.run.noSteps")}</p>
        </>
      ) : (
        <section aria-label={t("local.queue.run.steps")}>
          <h4>{t("local.queue.run.steps")}</h4>
          <ol className="nd-local-rows" data-part="run-steps">
            {run.steps.map((step) => (
              <li key={step.id} className="nd-local-row" data-step={step.id} data-step-state={step.state}>
                <p className="nd-local-meta">
                  <code>{step.id}</code>
                  <span>{step.label}</span>
                  <span>
                    {/* 中断した実行の工程を、動いているように見せない */}
                    <Label label={step.state === "running" && entry.group === "paused" ? { key: "local.queue.result.paused" } : stepLabel(step.state)} />
                  </span>
                  {step.seconds === null ? null : <span className="nd-note">{t("local.queue.run.duration", minutesOf(step.seconds))}</span>}
                  {step.retries === 0 ? null : <span className="nd-note">{t("local.queue.run.retries", { count: step.retries })}</span>}
                </p>
                {step.output === null ? null : (
                  <>
                    <p className="nd-note">
                      {t("local.queue.run.output")}
                      {step.output.truncated ? ` ${t("local.queue.run.truncated")}` : ""}
                    </p>
                    <pre className="nd-run-output">{step.output.text}</pre>
                  </>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
