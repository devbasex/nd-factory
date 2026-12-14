import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { findEntry, GROUPS, hasQueue, minutesOf, type QueueEntry, queueCounts, queueView, type SessionQueue, type StateLabel, stepLabel, type WaitLabel } from "./queue-view.ts";
import { withoutPanel } from "./side-panel.tsx";

// 会話の見出しの下のキューの帯と、補助パネルのキュー・実行の詳細（docs/nd-factory/detail/web-screens.md の「キューと実行の詳細」）。
// 読むだけで、キューと実行を操作する手段は置かない。指示は会話で頼む

/** パネルを開く URL の後ろの値。ほかの値は残す */
export function panelSearch(search: string, values: Readonly<Record<string, string>>): string {
  const params = new URLSearchParams(withoutPanel(search));
  for (const [name, value] of Object.entries(values)) params.set(name, value);
  return `?${params}`;
}

function Label({ label }: { label: StateLabel }) {
  const { t } = useI18n();
  return <>{"key" in label ? t(label.key) : label.text}</>;
}

function Wait({ wait }: { wait: WaitLabel }) {
  const { t } = useI18n();
  return <>{"key" in wait ? t(wait.key, { issues: wait.issues }) : wait.text}</>;
}

/**
 * 承認待ち・失敗・実行中・待機中の件数の帯。押すとキューのパネルを開く。キューの無いセッションでは件数の代わりに無いことを出し、
 * パネルで始め方を案内する。画面から始めたセッションのコンテナでなければ（キューを持てない）出さない
 */
export function QueueBand({ queue, search, session }: { queue: SessionQueue | null; search: string; session: boolean }) {
  const { t } = useI18n();
  if (!session) return null;
  const counts = queueCounts(queue);
  return (
    <Link className="nd-queue-band" to={{ search: panelSearch(search, { panel: "queue" }) }} aria-label={t("local.queue.band.open")} data-part="queue-band">
      <code>ndf queue</code>
      {counts === null ? <span className="nd-note" data-group="none">{t("local.queue.band.none")}</span> : <Counts counts={counts} />}
    </Link>
  );
}

function Counts({ counts }: { counts: NonNullable<ReturnType<typeof queueCounts>> }) {
  const { t } = useI18n();
  return (
    <>
      {counts.approval > 0 ? <span data-group="approval">{t("local.queue.band.approval", { count: counts.approval })}</span> : null}
      {counts.failed > 0 ? <span data-group="failed">{t("local.queue.band.failed", { count: counts.failed })}</span> : null}
      {counts.running > 0 ? <span data-group="running">{t("local.queue.band.running", { count: counts.running })}</span> : null}
      <span data-group="waiting">{t("local.queue.band.waiting", { count: counts.waiting })}</span>
    </>
  );
}

function EntryRow({ entry, search }: { entry: QueueEntry; search: string }) {
  const { t } = useI18n();
  const body = (
    <>
      <p className="nd-local-meta">
        {entry.position === null ? null : <span className="nd-note">{t("local.queue.position", { n: entry.position })}</span>}
        <strong>{entry.name}</strong>
        {entry.title === null ? null : <span>{entry.title}</span>}
        <span className="nd-note">{entry.repo}</span>
        <span data-state-label="">
          <Label label={entry.state} />
        </span>
        {entry.waits.map((wait, i) => (
          <span key={i} className="nd-note" data-wait="">
            <Wait wait={wait} />
          </span>
        ))}
      </p>
      {entry.reason === null ? null : <p className="nd-run-reason">{t("local.queue.reason", { reason: entry.reason })}</p>}
    </>
  );
  return (
    <li className="nd-local-row" data-entry={entry.key} data-group={entry.group}>
      {entry.issue === null ? body : <Link to={{ search: panelSearch(search, { panel: "run", repo: entry.repo, issue: String(entry.issue) }) }}>{body}</Link>}
    </li>
  );
}

/** キューのパネルの中身。stopped はセッションが止まっているか（中断したキューの続け方を変える） */
export function QueuePanelBody({ queue, receivedAt, stopped, search }: { queue: SessionQueue | null; receivedAt: string | null; stopped: boolean; search: string }) {
  const { t } = useI18n();
  if (!hasQueue(queue)) return <p className="nd-note" data-part="queue-empty">{t("local.queue.empty")}</p>;
  const view = queueView(queue);
  const { slots } = view;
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
      {view.paused || stopped ? <p className="nd-note" data-part="queue-paused">{t(stopped ? "local.queue.pausedStopped" : "local.queue.pausedRunning")}</p> : null}
      {GROUPS.map((group) =>
        view.groups[group].length === 0 ? null : (
          <section key={group} data-group={group} aria-label={t(`local.queue.group.${group}`)}>
            <h3>
              {t(`local.queue.group.${group}`)} <span className="nd-note">{view.groups[group].length}</span>
            </h3>
            <ul className="nd-local-rows">
              {view.groups[group].map((entry) => (
                <EntryRow key={entry.key} entry={entry} search={search} />
              ))}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}

/** 実行の詳細の中身。工程の並び・状態・かかった時間・失敗した工程の出力の末尾・費用 */
export function RunDetailBody({ queue, repo, issue, search }: { queue: SessionQueue | null; repo: string | null; issue: number | null; search: string }) {
  const { t } = useI18n();
  const entry = findEntry(queue, repo, issue);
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
  return (
    <div data-part="run-detail">
      {back}
      <h3>
        {entry.name} {entry.title ?? ""}
      </h3>
      <p className="nd-local-meta">
        <span className="nd-note">{entry.repo}</span>
        <span data-state-label="">
          <Label label={entry.state} />
        </span>
        {run === null ? null : (
          <>
            {run.pr === null ? null : <span>{t("local.queue.run.pr", { pr: run.pr })}</span>}
            <span>
              {t("local.queue.run.cost")} <MoneyText amount={run.usd} currency="USD" />
            </span>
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
                    <Label label={stepLabel(step.state)} />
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
