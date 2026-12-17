import { tokensText } from "@nd-factory/contracts/local-session-status";
import { ndfListsQueuedRuns } from "@nd-factory/contracts/ndf-run";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatElapsed } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { approvalKey, waitingPath } from "../frame/bell-items.ts";
import { GATE_KEYS } from "../shared/approval-material.tsx";
import { approvalEntries, type ApprovalEntry, type ApprovalRow, findEntry, GROUPS, hasQueue, minutesOf, type QueueEntry, type QueueGroup, queueCounts, queueView, reasonOf, repoLabel, type SessionQueue, type StateLabel, stepLabel, stepNow, type WaitLabel } from "./queue-view.ts";
import { panelOfGate, withPanel } from "./side-panel.tsx";

// 会話の見出しの進捗の帯と、補助パネルの進捗・実行の詳細（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// 読むだけで、キューと実行を操作する手段は置かない。止まった実行の続きは「承認待ち・問い合わせ」、ほかの指示は会話で頼む

const NONE: readonly ApprovalRow[] = [];

function Label({ label }: { label: StateLabel }) {
  const { t } = useI18n();
  return <>{"key" in label ? t(label.key) : label.text}</>;
}

/**
 * 組ごとの印。動いているものを、終わった・止まった・人を待つものと、色と形と言葉で見分ける。マージ後の確認待ちは、利用者の回答が要る承認待ちと
 * 見分けられるよう、急ぎでない待ちの印にする
 */
const TONES: Readonly<Record<QueueGroup, Tone>> = { approval: "waiting", human_work: "pending", failed: "failed", running: "running", paused: "stopped", waiting: "pending", blocked: "pending", other: "neutral", done: "done" };

function StateBadge({ entry }: { entry: QueueEntry }) {
  return <StatusBadge tone={TONES[entry.group]} {...("key" in entry.state ? { labelKey: entry.state.key } : entry.state)} />;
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
          <Link className="nd-queue-open" to={{ search: withPanel(search, { panel: "queue" }) }} onClick={onOpen} aria-label={t("local.queue.band.open")} />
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

/** 行の名前。Issue は番号、リリースの判断は何の行か分かる語にする */
function useEntryName(): (entry: QueueEntry) => string {
  const { t } = useI18n();
  return ({ release, name }) => (release ? t("local.queue.releaseName", { name }) : name);
}

/** 一覧の 2 行目。組ごとに決めた 1 つの短い文だけにし、理由の全文は実行の詳細で出す */
function useSummary(): (entry: QueueEntry, now: number) => string {
  const { t, locale, timeZone } = useI18n();
  return (entry, now) => {
    const { run, waits } = entry;
    const step = run === null ? null : stepNow(run);
    const place = step === null || step.place === null ? null : t("local.queue.run.place", step.place);
    const stopped = step === null ? null : t("local.queue.summary.stoppedAt", { step: step.label });
    const join = (...parts: (string | null)[]) => parts.filter((part) => part !== null).join(" ・ ");
    switch (entry.group) {
      case "approval":
        return entry.issue === null && "key" in entry.state ? t(entry.state.key) : (step?.label ?? "");
      case "failed":
        return join(stopped, place);
      case "paused":
        return stopped ?? "";
      case "running":
        return join(step?.label ?? null, place, run === null || run.started_at === null ? null : formatElapsed(run.started_at, now, { locale, timeZone }));
      case "human_work": {
        const { conditions } = reasonOf(entry);
        return conditions.length === 0 ? "" : t("local.queue.summary.conditions", { count: conditions.length });
      }
      case "waiting":
      case "blocked": {
        const wait = waits.find((w) => "issues" in w && w.issues !== "") ?? waits[0];
        if (entry.position !== null && entry.group === "waiting") return t("local.queue.position", { n: entry.position });
        if (wait === undefined) return "";
        if ("text" in wait) return wait.text;
        return wait.issues === "" ? t(wait.key, { issues: "" }) : t("local.queue.summary.blockedBy", { issues: wait.issues });
      }
      case "other":
      case "done":
        return "";
    }
  };
}

/** 一覧の 1 件。1 行目は番号と題、2 行目は badge・リポジトリ・短い文。どちらも 1 行で省略する。answer は承認待ちの画面の「回答する」の行き先 */
function Row({ id, group, name, title, repo, badge, summary, to, answer }: { id: string; group: QueueGroup; name: string | null; title: string | null; repo: string | null; badge: ReactNode; summary: string; to: string; answer: string | null }) {
  const { t } = useI18n();
  const head = [name, title].filter((part) => part !== null).join(" ");
  return (
    <li className="nd-local-row nd-run-row" data-entry={id} data-group={group}>
      <Link className="nd-run-lines" to={{ search: to }}>
        <span data-line="title" title={head}>
          {name === null ? null : <strong>{name}</strong>} {title}
        </span>
        {badge === null && repo === null && summary === "" ? null : (
          <span data-line="summary" title={summary}>
            {badge} {repo === null ? null : <span className="nd-note">{repo}</span>} {summary}
          </span>
        )}
      </Link>
      {answer === null ? null : (
        <Link className="nd-link-block" data-part="answer" to={answer} aria-label={`${t("local.queue.summary.answer")} ${head}`}>
          {t("local.queue.summary.answer")}
        </Link>
      )}
    </li>
  );
}

function EntryRow({ entry, approval = null, mixed, search, now }: { entry: QueueEntry; approval?: ApprovalRow | null; mixed: boolean; search: string; now: number }) {
  const { t } = useI18n();
  const summary = useSummary();
  const nameOf = useEntryName();
  const { group, issue, state } = entry;
  // 組の見出しと同じ状態は、行に繰り返さない
  const same = group === "approval" || ("key" in state && t(state.key) === t(`local.queue.group.${group}`));
  const release = issue === null && approval !== null;
  return (
    <Row
      id={entry.key}
      group={group}
      name={release ? null : nameOf(entry)}
      title={entry.title ?? approval?.title ?? null}
      repo={mixed ? repoLabel(entry) : null}
      badge={same ? null : <StateBadge entry={entry} />}
      summary={approval === null ? summary(entry, now) : t(GATE_KEYS[approval.gate])}
      to={release ? approvalSearch(search, approval) : withPanel(search, { panel: "run", repo: entry.repo, ...(issue === null ? { name: entry.name } : { issue: String(issue) }) })}
      answer={group === "approval" ? waitingPath(approval === null ? undefined : approvalKey(approval.approval_id)) : null}
    />
  );
}

const approvalSearch = (search: string, { gate, approval_id: id }: ApprovalRow): string => withPanel(search, { panel: panelOfGate(gate), id });

function ApprovalRows({ rows, mixed, search, now }: { rows: readonly ApprovalEntry[]; mixed: boolean; search: string; now: number }) {
  const { t } = useI18n();
  return rows.map(({ entry, approval }) =>
    entry !== null ? (
      <EntryRow key={entry.key} entry={entry} approval={approval} mixed={mixed} search={search} now={now} />
    ) : (
      <Row
        key={approval.approval_id}
        id={approval.approval_id}
        group="approval"
        name={null}
        title={approval.title}
        repo={mixed ? (approval.place?.repository ?? null) : null}
        badge={null}
        summary={t(GATE_KEYS[approval.gate])}
        to={approvalSearch(search, approval)}
        answer={waitingPath(approvalKey(approval.approval_id))}
      />
    ),
  );
}

/** 見出しと件数だけを出して閉じておく組。人がすぐに動くものでないため。開閉は details が持つので、値の更新では変わらない */
const FOLDED: ReadonlySet<QueueGroup> = new Set(["human_work", "paused", "waiting", "blocked", "done"]);

/** 見出しの下に添える 1 行。見出しだけでは、だれが何をするのか分からない組に置く */
const GROUP_NOTES: Readonly<Partial<Record<QueueGroup, MessageKey>>> = { human_work: "local.queue.groupNote.human_work" };

function Group({ group, count, children }: { group: QueueGroup; count: number; children: ReactNode }) {
  const { t } = useI18n();
  const label = t(`local.queue.group.${group}`);
  const note = GROUP_NOTES[group];
  const head = (
    <>
      {label} <span className="nd-note">{count}</span>
    </>
  );
  const rows = (
    <>
      {note === undefined ? null : <p className="nd-note" data-part="group-note">{t(note)}</p>}
      <ul className="nd-local-rows">{children}</ul>
    </>
  );
  return (
    <section className="nd-queue-group" data-group={group} data-tone={TONES[group]} aria-label={label}>
      {FOLDED.has(group) ? (
        <details>
          <summary>{head}</summary>
          {rows}
        </details>
      ) : (
        <>
          <h3>{head}</h3>
          {rows}
        </>
      )}
    </section>
  );
}

/** 進捗のパネルの中身。waiting はこの会話で答えを待つ承認、halted はセッションのコンテナが止まっているか、beforeResume は再開した後の値がまだ届いていないか（どちらも止まったときの状態を出す）、now は経過時間を数える今の時刻 */
export function QueuePanelBody({ queue, waiting = NONE, receivedAt, halted, beforeResume = false, search, now }: { queue: SessionQueue | null; waiting?: readonly ApprovalRow[]; receivedAt: string | null; halted: boolean; beforeResume?: boolean; search: string; now: number }) {
  const { t } = useI18n();
  // そのコンテナの NDF が受ける名前で案内する
  const command = queue?.command ?? "supervisor";
  if (!hasQueue(queue)) {
    return (
      <>
        {waiting.length === 0 ? null : (
          <Group group="approval" count={waiting.length}>
            <ApprovalRows rows={approvalEntries([], waiting)} mixed={false} search={search} now={now} />
          </Group>
        )}
        <p className="nd-note" data-part="queue-empty">{t("local.queue.empty", { command })}</p>
      </>
    );
  }
  const view = queueView(queue, halted || beforeResume);
  const { slots } = view;
  const approvals = approvalEntries(view.groups.approval, waiting);
  // リポジトリの名前は、2 つ以上が混ざるときだけ出す
  const mixed = new Set(GROUPS.flatMap((group) => view.groups[group]).flatMap((entry) => repoLabel(entry) ?? [])).size > 1;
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
            <span className="nd-visually-hidden">{t("local.queue.received")}</span> <TimeText iso={receivedAt} mode="relative" />
          </span>
        )}
      </p>
      {slots.over ? <p className="nd-note" data-part="queue-over">{t("local.queue.over")}</p> : null}
      {note === null ? null : <p className="nd-note" data-part="queue-paused">{note}</p>}
      {queue.unread === true ? <p className="nd-note" data-part="queue-unread">{t("local.queue.unread")}</p> : ndfListsQueuedRuns(queue.command) ? null : <p className="nd-note" data-part="queue-no-waiting">{t("local.queue.noWaiting")}</p>}
      {GROUPS.map((group) => {
        const count = group === "approval" ? approvals.length : view.groups[group].length;
        if (count === 0) return null;
        return (
          <Group key={group} group={group} count={count}>
            {group === "approval" ? <ApprovalRows rows={approvals} mixed={mixed} search={search} now={now} /> : view.groups[group].map((entry) => <EntryRow key={entry.key} entry={entry} mixed={mixed} search={search} now={now} />)}
          </Group>
        );
      })}
    </div>
  );
}

/** 理由の全文。人がすることは 1 件ずつの箇条書きにする */
function Reason({ entry }: { entry: QueueEntry }) {
  const { t } = useI18n();
  const { text, conditions } = reasonOf(entry);
  return (
    <>
      {text === null ? null : <p className="nd-run-reason">{t("local.queue.reason", { reason: text })}</p>}
      {conditions.length === 0 ? null : (
        <section data-part="run-conditions" aria-label={t("local.queue.run.conditions")}>
          <h4>{t("local.queue.run.conditions")}</h4>
          <ul>
            {conditions.map((condition, i) => (
              <li key={i} className="nd-run-reason">
                {condition}
              </li>
            ))}
          </ul>
          {entry.group === "human_work" ? <p className="nd-note" data-part="run-conditions-done">{t("local.queue.run.conditionsDone")}</p> : null}
        </section>
      )}
    </>
  );
}

/** 実行の詳細の中身。工程の並び・状態・かかった時間・失敗した工程の出力の末尾・トークン量。費用は、従量で払った分だけを出す */
export function RunDetailBody({ queue, halted, repo, name, search }: { queue: SessionQueue | null; halted: boolean; repo: string | null; name: string | null; search: string }) {
  const { t } = useI18n();
  const nameOf = useEntryName();
  const entry = findEntry(queue, repo, name, halted);
  const back = (
    <p>
      <Link to={{ search: withPanel(search, { panel: "queue" }) }}>{t("local.queue.run.back")}</Link>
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
        {nameOf(entry)} {entry.title ?? ""}
      </h3>
      <p className="nd-local-meta">
        {repoName === null ? null : <span className="nd-note">{repoName}</span>}
        <StateBadge entry={entry} />
        {entry.position === null ? null : <span>{t("local.queue.position", { n: entry.position })}</span>}
        {entry.waits.map((wait, i) => (
          <span key={i} data-wait="">
            <Wait wait={wait} />
          </span>
        ))}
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
      <Reason entry={entry} />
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
