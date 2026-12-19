import { tokensText } from "@nd-factory/contracts/local-session-status";
import { ndfListsQueuedRuns } from "@nd-factory/contracts/ndf-run";
import { createContext, type ReactNode, useContext } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatElapsed } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { GithubRef, RefText } from "../../ui/github-ref.tsx";
import { MoneyText } from "../../ui/money-text.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { approvalKey, failureKey, waitingPath } from "../frame/bell-items.ts";
import { GATE_KEYS } from "../shared/approval-material.tsx";
import {
  approvalEntries,
  type ApprovalEntry,
  type AskedFailure,
  type ApprovalRow,
  cardOf,
  findEntry,
  githubOfEntry,
  GROUPS,
  hasQueue,
  minutesOf,
  type QueueCard,
  type QueueEntry,
  type QueueGroup,
  queueCounts,
  queueView,
  reasonOf,
  repoLabel,
  type SessionQueue,
  type StateLabel,
  stepLabel,
  stepNow,
  type WaitLabel,
} from "./queue-view.ts";
import { isAboutIssue } from "./session-place.ts";
import { panelOfGate, samePanel, withPanel } from "./side-panel.tsx";

// 会話の見出しの進捗の帯と、補助パネルの進捗・実行の詳細（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// 読むだけで、キューと実行を操作する手段は置かない。止まった実行の続きは「承認待ち・問い合わせ」、ほかの指示は会話で頼む

const NONE: readonly ApprovalRow[] = [];

/**
 * 行のリポジトリの GitHub の owner/name を引くのに使う、知っているリポジトリ（#1153）。session はセッションのリポジトリ、repositories はプロジェクトに
 * 登録したリポジトリ（サブリポジトリを含む）。会話の画面が渡し、無ければ nd ランタイムが送った値だけで引く
 */
export type KnownRepos = { session: string | null; repositories: readonly string[] };
export const KnownReposContext = createContext<KnownRepos>({ session: null, repositories: [] });

/** 行のリポジトリの GitHub の owner/name。引けなければ null */
function useGithubOf(): (entry: QueueEntry) => string | null {
  const known = useContext(KnownReposContext);
  return (entry) => githubOfEntry(entry, known);
}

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

/** 待つ理由。待つ相手の `#番号` は、行のリポジトリ（github）の Issue へのリンクにする */
function Wait({ wait, github }: { wait: WaitLabel; github: string | null }) {
  const { t } = useI18n();
  return <RefText text={"key" in wait ? t(wait.key, { issues: wait.issues }) : wait.text} repo={github} />;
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

/** 行の今の状態。組ごとに決めた 1 つの短い語だけにし、理由の全文は実行の詳細で出す。approval は行に結んだ承認の依頼 */
function useStatus(): (entry: QueueEntry, approval: ApprovalRow | null) => string {
  const { t } = useI18n();
  return (entry, approval) => {
    const { run, waits, state } = entry;
    const label = "key" in state ? t(state.key) : state.text;
    const step = run === null ? null : stepNow(run);
    const place = step === null || step.place === null ? null : t("local.queue.run.place", step.place);
    const stopped = step === null ? null : t("local.queue.summary.stoppedAt", { step: step.label });
    const join = (...parts: (string | null)[]) => parts.filter((part) => part !== null).join(" ・ ");
    switch (entry.group) {
      case "approval":
        if (approval !== null) return t(GATE_KEYS[approval.gate]);
        return entry.issue === null ? label : (step?.label ?? label);
      case "failed":
        return stopped === null ? label : join(stopped, place);
      case "paused":
        return stopped ?? label;
      case "running":
        return step === null ? label : join(step.label, place);
      case "human_work": {
        const { conditions } = reasonOf(entry);
        return conditions.length === 0 ? label : t("local.queue.summary.conditions", { count: conditions.length });
      }
      case "waiting":
      case "blocked": {
        const wait = waits.find((w) => "issues" in w && w.issues !== "") ?? waits[0];
        if (entry.position !== null && entry.group === "waiting") return t("local.queue.position", { n: entry.position });
        if (wait === undefined) return label;
        if ("text" in wait) return wait.text;
        return wait.issues === "" ? t(wait.key, { issues: "" }) : t("local.queue.summary.blockedBy", { issues: wait.issues });
      }
      case "other":
      case "done":
        return label;
    }
  };
}

type RowProps = {
  id: string;
  group: QueueGroup;
  name: string | null;
  title: string | null;
  repo: string | null;
  status: string;
  to: string;
  action: ReactNode;
  fold: ReactNode;
  /** 行の Issue の GitHub へのリンク。リポジトリが分からない行と Issue でない行は null で、番号を行の文字として出す */
  issue?: { github: string; number: number } | null;
};

/**
 * 一覧の 1 件。番号・題・今の状態を 1 行に収め、題を省略する。fold があれば行を押すと下に開き（実行中の工程の一覧）、無ければ実行の詳細を開く。
 * action は行の右の、次にすること（回答する・対処する）
 */
// 進捗の隣のタブで開いている中身（実行の詳細か資料）を開いた URL の後ろの値。無ければ空
const OpenedContext = createContext("");

function Row({ id, group, name, title, repo, status, to, action, fold, issue = null }: RowProps) {
  const head = [name, title].filter((part) => part !== null).join(" ");
  // 隣のタブで開いている中身の行。進捗へ戻っても、どの行の詳細かが見て分かるよう印を付ける
  const current = samePanel(to, useContext(OpenedContext));
  // 番号のリンクは行の押し先（実行の詳細）の外に置き、当たり判定を分ける（a の中に a を置けない）
  const ref =
    issue === null ? null : (
      <strong data-part="row-ref">
        <GithubRef repo={issue.github} number={issue.number}>
          {name}
        </GithubRef>
      </strong>
    );
  const line = (
    <>
      <span data-line="title" title={head}>
        {name === null || ref !== null ? null : <strong>{name}</strong>} {title}
      </span>
      {repo === null ? null : <span className="nd-note" data-line="repo">{repo}</span>}
      {status === "" ? null : (
        <span className="nd-note" data-line="state" title={status}>
          {status}
        </span>
      )}
    </>
  );
  return (
    <li className="nd-local-row nd-run-row" data-entry={id} data-group={group} data-current={current ? "true" : undefined}>
      {ref}
      {fold === null ? (
        <Link className="nd-run-line" to={{ search: to }} aria-current={current ? "true" : undefined}>
          {line}
        </Link>
      ) : (
        <details className="nd-run-fold">
          <summary className="nd-run-line">{line}</summary>
          {fold}
          <Link className="nd-note" data-part="row-detail" to={{ search: to }} aria-current={current ? "true" : undefined}>
            {head === "" ? null : <span className="nd-visually-hidden">{head} </span>}
            <OpenDetail />
          </Link>
        </details>
      )}
      {action}
    </li>
  );
}

function OpenDetail() {
  const { t } = useI18n();
  return <>{t("local.queue.run.open")}</>;
}

/** 実行中の行を開いたときの中身。工程の並びと状態と、始めてからの経過時間。工程ごとの経過を返さない前の NDF では、今の工程だけ */
function RunSteps({ entry, now }: { entry: QueueEntry; now: number }) {
  const { t, locale, timeZone } = useI18n();
  const { run } = entry;
  if (run === null) return null;
  return (
    <div data-part="row-steps">
      {run.steps == null ? (
        run.step === null ? null : <p>{t("local.queue.run.step", { step: run.step })}</p>
      ) : (
        <ol aria-label={t("local.queue.run.steps")}>
          {run.steps.map((step) => (
            <li key={step.id} data-step={step.id} data-step-state={step.state}>
              {step.label} <span className="nd-note"><Label label={stepLabel(step.state)} /></span>
            </li>
          ))}
        </ol>
      )}
      {run.started_at === null ? null : <p className="nd-note" data-part="row-elapsed">{formatElapsed(run.started_at, now, { locale, timeZone })}</p>}
    </div>
  );
}

/** 止まった実行の行の「対処する」。「承認待ち・問い合わせ」の同じ行を開き、流し直すか会話に対処を頼む */
function HandleLink({ entry, place, head }: { entry: QueueEntry; place: QueuePlace | null; head: string }) {
  const { t } = useI18n();
  const to = waitingPath(place === null ? undefined : failureKey({ ...place, repo: repoLabel(entry), name: entry.name }));
  return (
    <Link className="nd-link-block" data-part="handle" to={to} aria-label={`${t("local.queue.summary.handle")} ${head}`}>
      {t("local.queue.summary.handle")}
    </Link>
  );
}

function AnswerLink({ to, head }: { to: string; head: string }) {
  const { t } = useI18n();
  return (
    <Link className="nd-link-block" data-part="answer" to={to} aria-label={`${t("local.queue.summary.answer")} ${head}`}>
      {t("local.queue.summary.answer")}
    </Link>
  );
}

/** 進捗を出す会話のコンテナ。「対処する」が「承認待ち・問い合わせ」の行を指すのに使う */
export type QueuePlace = { machine_id: string; session_id: string };

/** マージ後の確認待ちの行が指す Issue の、答えを待つ検証依頼。無ければ null */
function verifyOf({ group, issue, repo }: QueueEntry, waiting: readonly ApprovalRow[]): ApprovalRow | null {
  if (group !== "human_work" || issue === null) return null;
  return waiting.find((row) => row.gate === "verify" && isAboutIssue(row, repo, issue)) ?? null;
}

/** 1 件の行。approval は行に結んだ承認の依頼、verify はマージ後の確認待ちの行が開く検証依頼 */
function EntryRow({
  entry,
  approval = null,
  verify = null,
  mixed,
  search,
  now,
  place,
}: {
  entry: QueueEntry;
  approval?: ApprovalRow | null;
  verify?: ApprovalRow | null;
  mixed: boolean;
  search: string;
  now: number;
  place: QueuePlace | null;
}) {
  const status = useStatus();
  const nameOf = useEntryName();
  const githubOf = useGithubOf();
  const { group, issue } = entry;
  const github = githubOf(entry);
  const release = issue === null && approval !== null;
  const name = release ? null : nameOf(entry);
  const title = entry.title ?? approval?.title ?? null;
  const head = [name, title].filter((part) => part !== null).join(" ");
  let action: ReactNode = null;
  if (group === "approval") action = <AnswerLink to={waitingPath(approval === null ? undefined : approvalKey(approval.approval_id))} head={head} />;
  else if (verify !== null) action = <AnswerLink to={waitingPath(approvalKey(verify.approval_id))} head={head} />;
  else if (entry.actionable) action = <HandleLink entry={entry} place={place} head={head} />;
  return (
    <Row
      id={entry.key}
      group={group}
      name={name}
      title={title}
      repo={mixed ? repoLabel(entry) : null}
      status={status(entry, approval)}
      to={release ? approvalSearch(search, approval) : withPanel(search, { panel: "run", repo: entry.repo, ...(issue === null ? { name: entry.name } : { issue: String(issue) }) })}
      action={action}
      fold={group === "running" && entry.run !== null ? <RunSteps entry={entry} now={now} /> : null}
      issue={issue === null || github === null ? null : { github, number: issue }}
    />
  );
}

const approvalSearch = (search: string, { gate, approval_id: id }: ApprovalRow): string => withPanel(search, { panel: panelOfGate(gate), id });

function ApprovalRows({ rows, mixed, search, now, place }: { rows: readonly ApprovalEntry[]; mixed: boolean; search: string; now: number; place: QueuePlace | null }) {
  const { t } = useI18n();
  return rows.map(({ entry, approval }) =>
    entry !== null ? (
      <EntryRow key={entry.key} entry={entry} approval={approval} mixed={mixed} search={search} now={now} place={place} />
    ) : (
      <Row
        key={approval.approval_id}
        id={approval.approval_id}
        group="approval"
        name={null}
        title={approval.title}
        repo={mixed ? (approval.place?.repository ?? null) : null}
        status={t(GATE_KEYS[approval.gate])}
        to={approvalSearch(search, approval)}
        action={<AnswerLink to={waitingPath(approvalKey(approval.approval_id))} head={approval.title} />}
        fold={null}
      />
    ),
  );
}

/** 見出しの下に添える 1 行。見出しだけでは、だれが何をするのか分からない種類の行があるときに置く */
const GROUP_NOTES: Readonly<Partial<Record<QueueGroup, MessageKey>>> = { human_work: "local.queue.groupNote.human_work" };

/**
 * カード 1 枚。「待ち・済み」だけは見出しと件数（種類ごとの件数も）だけを出して閉じておく。人がすぐに動くものでないため。開閉は details が持つので、
 * 値の更新では変わらない。kinds は、そのカードに入る行の種類と件数
 */
function Card({ card, count, kinds, children }: { card: QueueCard; count: number; kinds: readonly (readonly [QueueGroup, number])[]; children: ReactNode }) {
  const { t } = useI18n();
  const label = t(`local.queue.card.${card}`);
  const notes = kinds.flatMap(([group]) => GROUP_NOTES[group] ?? []);
  const head = (
    <>
      <span data-part="card-name">
        {label} <span className="nd-note">{count}</span>
      </span>
      {card === "later" && kinds.length > 0 ? (
        <span className="nd-note" data-part="card-kinds">
          {kinds.map(([group, n]) => `${t(`local.queue.group.${group}`)} ${n}`).join(" ・ ")}
        </span>
      ) : null}
    </>
  );
  const rows =
    count === 0 && card !== "later" ? (
      <p className="nd-note" data-part="card-empty">{t(`local.queue.cardEmpty.${card}`)}</p>
    ) : (
      <>
        {notes.map((note) => (
          <p key={note} className="nd-note" data-part="group-note">
            {t(note)}
          </p>
        ))}
        <ul className="nd-local-rows">{children}</ul>
      </>
    );
  return (
    <section className="nd-queue-card" data-card={card} aria-label={label}>
      {card === "later" ? (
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

/**
 * 進捗のパネルの中身。waiting はこの会話で答えを待つ承認、halted はセッションのコンテナが止まっているか、beforeResume は再開した後の値がまだ届いていないか（どちらも止まったときの状態を出す）、
 * now は経過時間を数える今の時刻、place は会話のコンテナ（「対処する」が「承認待ち・問い合わせ」の行を指す。無ければ一覧を開く）、
 * asked は API が会話へ対処を頼んだ失敗（会話が受け持つ失敗は「承認待ち・問い合わせ」のカードに出さない。#1084）
 */
export function QueuePanelBody({
  queue,
  waiting = NONE,
  receivedAt,
  halted,
  beforeResume = false,
  search,
  now,
  place = null,
  asked = [],
  opened = "",
}: {
  queue: SessionQueue | null;
  waiting?: readonly ApprovalRow[];
  receivedAt: string | null;
  halted: boolean;
  beforeResume?: boolean;
  search: string;
  now: number;
  place?: QueuePlace | null;
  asked?: readonly AskedFailure[];
  // 隣のタブで開いている中身を開いた URL の後ろの値。その行に印を付ける
  opened?: string;
}) {
  const { t } = useI18n();
  // そのコンテナの NDF が受ける名前で案内する
  const command = queue?.command ?? "supervisor";
  if (!hasQueue(queue)) {
    const answerable = waiting.filter((row) => row.answerable !== false);
    return (
      <OpenedContext value={opened}>
        {answerable.length === 0 ? null : (
          <Card card="yours" count={answerable.length} kinds={[["approval", answerable.length]]}>
            <ApprovalRows rows={approvalEntries([], answerable)} mixed={false} search={search} now={now} place={place} />
          </Card>
        )}
        <p className="nd-note" data-part="queue-empty">{t("local.queue.empty", { command })}</p>
      </OpenedContext>
    );
  }
  const view = queueView(queue, halted || beforeResume, asked, waiting);
  const { slots } = view;
  // マージ後の確認待ちの行が開く検証依頼は、その行に添え、承認待ちの行には重ねない。人が今答えても進まない依頼（API の answerable が偽）は「承認待ち・問い合わせ」に出さない（#1182）
  const linked = new Set(view.groups.human_work.flatMap((entry) => verifyOf(entry, waiting)?.approval_id ?? []));
  const approvals = approvalEntries(view.groups.approval, waiting.filter((row) => !linked.has(row.approval_id) && row.answerable !== false));
  // 組の並び（GROUPS）のまま、カードごとに分ける
  // 検証依頼を待つマージ後の確認待ちは、人がすぐに手順を進めるものなので「承認待ち・問い合わせ」のカードに置く
  const cardFor = (entry: QueueEntry): QueueCard => (verifyOf(entry, waiting) === null ? cardOf(entry) : "yours");
  const inCard = (card: QueueCard): QueueEntry[] => GROUPS.filter((group) => group !== "approval").flatMap((group) => view.groups[group].filter((entry) => cardFor(entry) === card));
  const kindsOf = (entries: readonly QueueEntry[]): [QueueGroup, number][] => GROUPS.flatMap((group): [QueueGroup, number][] => {
    const n = entries.filter((entry) => entry.group === group).length;
    return n === 0 ? [] : [[group, n]];
  });
  // リポジトリの名前は、2 つ以上が混ざるときだけ出す
  const mixed = new Set(GROUPS.flatMap((group) => view.groups[group]).flatMap((entry) => repoLabel(entry) ?? [])).size > 1;
  const rowsOf = (entries: readonly QueueEntry[]) => entries.map((entry) => <EntryRow key={entry.key} entry={entry} verify={verifyOf(entry, waiting)} mixed={mixed} search={search} now={now} place={place} />);
  const stops = inCard("yours");
  const moving = inCard("moving");
  const queued = inCard("waiting");
  const later = inCard("later");
  let note: string | null = null;
  if (halted && (view.paused || queue.state !== null)) note = t("local.queue.pausedStopped");
  else if (!halted && beforeResume) note = t("local.queue.beforeResume");
  else if (view.paused) note = t("local.queue.pausedRunning", { command });
  return (
    <OpenedContext value={opened}>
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
      <Card card="yours" count={approvals.length + stops.length} kinds={[...(approvals.length === 0 ? [] : [["approval", approvals.length] as const]), ...kindsOf(stops)]}>
        <ApprovalRows rows={approvals} mixed={mixed} search={search} now={now} place={place} />
        {rowsOf(stops)}
      </Card>
      <Card card="moving" count={moving.length} kinds={kindsOf(moving)}>
        {rowsOf(moving)}
      </Card>
      <Card card="waiting" count={queued.length} kinds={kindsOf(queued)}>
        {rowsOf(queued)}
      </Card>
      <Card card="later" count={later.length} kinds={kindsOf(later)}>
        {rowsOf(later)}
      </Card>
    </div>
    </OpenedContext>
  );
}

/** 理由の全文。人がすることは 1 件ずつの箇条書きにする */
function Reason({ entry, github }: { entry: QueueEntry; github: string | null }) {
  const { t } = useI18n();
  const { text, conditions } = reasonOf(entry);
  return (
    <>
      {text === null ? null : (
        <p className="nd-run-reason">
          <RefText text={t("local.queue.reason", { reason: text })} repo={github} />
        </p>
      )}
      {conditions.length === 0 ? null : (
        <section data-part="run-conditions" aria-label={t("local.queue.run.conditions")}>
          <h4>{t("local.queue.run.conditions")}</h4>
          <ul>
            {conditions.map((condition, i) => (
              <li key={i} className="nd-run-reason">
                <RefText text={condition} repo={github} />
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
  const githubOf = useGithubOf();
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
  const github = githubOf(entry);
  return (
    <div data-part="run-detail">
      {back}
      <h3>
        {entry.issue === null ? nameOf(entry) : <GithubRef repo={github} number={entry.issue}>{nameOf(entry)}</GithubRef>} {entry.title ?? ""}
      </h3>
      <p className="nd-local-meta">
        {repoName === null ? null : <span className="nd-note">{repoName}</span>}
        <StateBadge entry={entry} />
        {entry.position === null ? null : <span>{t("local.queue.position", { n: entry.position })}</span>}
        {entry.waits.map((wait, i) => (
          <span key={i} data-wait="">
            <Wait wait={wait} github={github} />
          </span>
        ))}
        {run === null ? null : (
          <>
            {run.pr === null ? null : (
              <span data-part="run-pr">
                <GithubRef repo={github} number={run.pr}>
                  {t("local.queue.run.pr", { pr: run.pr })}
                </GithubRef>
              </span>
            )}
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
      <Reason entry={entry} github={github} />
      {run?.steps == null ? (
        <>
          {run?.step == null ? null : <p>{t("local.queue.run.step", { step: run.step })}</p>}
          {/* 版のせいにする文は、NDF が本当に返さなかったときだけ。読まなかったもの（前の nd ランタイムを含む）は、開いている間に読み込む（#1371） */}
          {run?.steps_missing === "unsupported" ? (
            <p className="nd-note" data-part="run-no-steps">{t("local.queue.run.noSteps")}</p>
          ) : run === null ? null : (
            <p className="nd-note" data-part="run-steps-loading">{t("local.queue.run.stepsLoading")}</p>
          )}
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
