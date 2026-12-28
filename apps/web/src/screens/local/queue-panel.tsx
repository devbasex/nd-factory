import { PointerActivationConstraints } from "@dnd-kit/dom";
import { DragDropProvider, PointerSensor, useDragDropMonitor } from "@dnd-kit/react";
import { isSortable, useSortable } from "@dnd-kit/react/sortable";
import { tokensText } from "@nd-factory/contracts/local-session-status";
import { ndfListsQueuedRuns, supervisorStatusUnreadable } from "@nd-factory/contracts/ndf-run";
import { sameOrder } from "@nd-factory/contracts/queue-order";
import { createContext, Fragment, type ReactNode, useContext, useId, useRef, useState } from "react";
import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatElapsed, formatShortDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { Icon } from "../../ui/button.tsx";
import { GithubRef, IssueRef, issueRefText, type Redmine, RefText } from "../../ui/github-ref.tsx";
import { Menu, MenuItem } from "../../ui/menu.tsx";
import { MoneyText } from "../../ui/money-text.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { approvalKey, failureKey, waitingPath } from "../frame/bell-items.ts";
import { OrderAskDialog, type QueueOrdering } from "./queue-order.tsx";
import {
  type EscalatedNote,
  type FailureTriage,
  entriesIn,
  findEntry,
  githubOfEntry,
  GROUPS,
  hasQueue,
  idleReasons,
  isQueuedGroup,
  minutesOf,
  movingEntries,
  movedIndex,
  movedName,
  omittedIn,
  operationWho,
  type OrderMove,
  orderOf,
  placedNames,
  type QueueCard,
  type QueueEntry,
  type QueueGroup,
  queueCounts,
  queueView,
  reasonOf,
  releaseStep,
  repoLabel,
  type SessionQueue,
  SLOT_FREEING_STEP,
  STAGE_CARDS,
  STATE_CARDS,
  type StateLabel,
  stepLabel,
  stepNow,
  type WaitLabel,
  withBuilt,
  withOrders,
} from "./queue-view.ts";
import { HeldNote, isEntry, OwnIssuesCards, ownDragType, PlaceZone, PlacingLine, rowCollision, type WaitingRow, withPlacing } from "./own-issues.tsx";
import { AcceptanceCard, AcceptanceWaitText } from "./acceptance-card.tsx";
import { type AcceptanceList, acceptanceOf, type AcceptanceWait } from "./acceptance-view.ts";
import { landedAdds, placingAdds, type QueueAdds } from "./queue-adds.tsx";
import { type AskNow, askedEntry, askNow } from "./queue-ask.ts";
import { DeliveryFlowCard } from "./delivery-flow.tsx";
import { JudgeTalksCard, RunTalkRows } from "./run-talks.tsx";
import { talkDetailOf } from "../frame/dock-places.ts";
import { PanelDockContext } from "../frame/panel-dock.ts";
import { BackLink, SearchLink, usePlace } from "../shared/place.tsx";
import { type MaterialPanel, panelOfGate, samePanel, withPanel } from "./side-panel.tsx";

// 会話の見出しの進捗の帯と、進捗と実行の詳細のパネル（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// 操作は、順番待ちの並び順を変えること（#1580）と、計画に無い自分の Issue を計画に入れること（#2616）だけ。止まった実行の続きは「承認待ち・問い合わせ」、ほかの指示は会話で頼む

type ApprovalRow = ListRow<"approvals.list">;
const NONE: readonly ApprovalRow[] = [];
const NO_TESTS: readonly AcceptanceList[] = [];

/**
 * 行のリポジトリの GitHub の owner/name を引くのに使う、知っているリポジトリ（#1153）。session はセッションのリポジトリ、repositories はプロジェクトに
 * 登録したリポジトリ（サブリポジトリを含む）。会話のページが渡し、無ければ nd ランタイムが送った値だけで引く
 */
export type KnownRepos = { session: string | null; repositories: readonly string[] };
export const KnownReposContext = createContext<KnownRepos>({ session: null, repositories: [] });

/** 行のリポジトリの GitHub の owner/name。引けなければ null */
function useGithubOf(): (entry: QueueEntry) => string | null {
  const known = useContext(KnownReposContext);
  return (entry) => githubOfEntry(entry, known);
}

/**
 * 行を置くリポジトリの枝の名前（#1674）。キューに無い実行（`-`）は、セッションのリポジトリの短い名前の枝に置く。キューの行の repo は clone のディレクトリの名前なので、
 * 短い名前にそろえて同じ枝にまとめる。セッションのリポジトリも分からなければ `-`
 */
function useBranchOf(): (entry: Pick<QueueEntry, "repo">) => string {
  const known = useContext(KnownReposContext);
  return (entry) => repoLabel(entry) ?? known.session?.split("/").pop() ?? "-";
}

function Label({ label }: { label: StateLabel }) {
  const { t } = useI18n();
  return <>{"key" in label ? t(label.key) : label.text}</>;
}

/**
 * 組ごとの印。動いているものを、終わった・止まった・人を待つものと、色と形と言葉で見分ける。人の確認を待つ Issue も、利用者の回答が
 * 要る承認待ちと見分けられるよう、急ぎでない待ちの印にする
 */
const TONES: Readonly<Record<QueueGroup, Tone>> = {
  failed: "failed",
  running: "running",
  ci_merge: "running",
  approval_held: "neutral",
  asking: "neutral",
  elsewhere: "running",
  paused: "stopped",
  waiting: "pending",
  answered: "pending",
  blocked: "pending",
  waiting_on: "pending",
  human_work: "pending",
  handed: "pending",
  verifying: "done",
  other: "neutral",
  done: "done",
};

function StateBadge({ entry }: { entry: QueueEntry }) {
  return <StatusBadge tone={TONES[entry.group]} {...("key" in entry.state ? { labelKey: entry.state.key } : entry.state)} />;
}

/** 待つ理由。待つ相手の番号は、行のリポジトリ（github か、管理先が Redmine なら redmine）の Issue へのリンクにする */
function Wait({ wait, github, redmine }: { wait: WaitLabel; github: string | null; redmine: Redmine | null }) {
  const { t } = useI18n();
  return <RefText text={"key" in wait ? t(wait.key, { issues: wait.issues }) : wait.text} repo={github} redmine={redmine} />;
}

type QueueBandProps = {
  queue: SessionQueue | null;
  halted: boolean;
  search: string;
  // フロントから始めたセッションのコンテナか。ほかの会話は実行を読めない
  session: boolean;
  onOpen: () => void;
  // この会話の回答待ちの件数と、押したときに開く答える所。無ければ null
  answers: { count: number; path: string } | null;
  // セッションが待機モードに入った時刻（#1568）。待機モードでなければ null
  standbyAt?: string | null;
};

/**
 * 実行中・回答待ち・失敗・中断・前工程待ち・順番待ちの件数と、最初の実行中の今の工程の帯。回答待ちを押すと答える所へ進み、ほかの所を押すと進捗のパネルを開く。
 * 実行の無いセッションでは件数の代わりに無いことを出し、パネルで始め方を案内する。実行を読めない会話では、回答待ちだけを出す
 */
export function QueueBand({ queue, halted, search, session, onOpen, answers, standbyAt = null }: QueueBandProps) {
  const { t, now, locale, timeZone } = useI18n();
  const counts = session ? queueCounts(queue, halted) : null;
  if (!session && answers === null) return null;
  // 計画の形の版を読めなければ、承認を待つものが無いとは言えない（#1608）
  const unreadable = session && queue !== null && supervisorStatusUnreadable(queue.status_version) ? (
    <span className="nd-note" role="status" data-group="approvals-unreadable">
      {t("local.queue.band.approvalsUnreadable")}
    </span>
  ) : null;
  const answer =
    answers === null ? null : (
      <Link to={answers.path} data-group="answer">
        {t("local.queue.band.answer", { count: answers.count })}
      </Link>
    );
  return (
    <div className="nd-queue-band" data-part="queue-band" data-empty={counts === null && answers === null && unreadable === null && !(session && standbyAt !== null)}>
      {session ? (
        <>
          <SearchLink className="nd-queue-open" search={withPanel(search, { panel: "queue" })} onClick={onOpen} aria-label={t("local.queue.band.open")} />
          <strong>{t("local.panel.queue")}</strong>
        </>
      ) : null}
      {unreadable}
      {/* 待機モード（#1568）。押すものは置かず、文を送れば戻ることだけを添える */}
      {session && standbyAt !== null ? (
        <span role="status" data-group="standby" title={t("local.queue.band.standbyNote")}>
          {t("local.queue.band.standby", { time: formatShortDateTime(standbyAt, now(), { locale, timeZone }) })}
          <span className="nd-note" data-part="standby-note">
            {t("local.queue.band.standbyNote")}
          </span>
        </span>
      ) : null}
      {counts === null ? (
        <>
          {session && unreadable === null ? <span className="nd-note" data-group="none">{t("local.queue.band.none")}</span> : null}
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
  const nameOf = useEntryName();
  const step = first?.run == null ? null : stepNow(first.run);
  return (
    <>
      {counts.running + counts.ciMerge > 0 ? <span data-group="running">{t("local.queue.band.running", { count: counts.running })}</span> : null}
      {/* 上限に数えないもの（CI とマージを待つ実行とリリース）。実行中の数に混ぜず、別に添える（#1968） */}
      {counts.ciMerge > 0 ? <span data-group="others">{t("local.queue.band.others", { count: counts.ciMerge })}</span> : null}
      {first === undefined || step === null ? null : (
        <span data-part="band-step">
          {nameOf(first)} {step.label} {step.place === null ? null : t("local.queue.run.place", step.place)}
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

/** 行の名前。Issue は番号（管理先が Redmine なら `#R番号`）、始めたリリースはリポジトリとバージョン（#1968）、リリースの判断は何の行か分かる語にする */
function useEntryName(): (entry: QueueEntry) => string {
  const { t } = useI18n();
  return ({ release, releaseProgress, repo, name, issue, redmine }) => {
    if (releaseProgress !== null) return t("local.queue.release.name", { repo, name: releaseProgress.version ?? name });
    return release ? t("local.queue.releaseName", { name }) : issue === null ? name : issueRefText(issue, redmine);
  };
}

/** 行の題。Issue の題が届いていなければ、番号だけの行にせず、読めなかったことを出す（#2277）。Issue でない行は題を持たないことがある */
function useEntryTitle(): (entry: QueueEntry) => string | null {
  const { t } = useI18n();
  return ({ issue, title }) => title ?? (issue === null ? null : t("local.queue.titleUnread"));
}

/** 題を読めなかった理由の文。理由が届いていなければ null（#2440） */
function useTitleMissing(): (entry: QueueEntry) => string | null {
  const { t } = useI18n();
  return ({ titleMissing }) => (titleMissing === null ? null : t(`local.queue.titleMissing.${titleMissing}`));
}

/** 実行の題（番号と Issue の題）を引く。キューに無ければ null */
export function useRunTitle(): (queue: SessionQueue | null, repo: string | null, name: string | null) => string | null {
  const nameOf = useEntryName();
  const titleOf = useEntryTitle();
  return (queue, repo, name) => {
    const entry = findEntry(queue, repo, name);
    return entry === null ? null : [nameOf(entry), titleOf(entry)].filter((part) => part !== null).join(" ");
  };
}

/** 行の今の状態。組ごとに決めた 1 つの短い語だけにし、理由の全文は実行の詳細で出す */
function useStatus(): (entry: QueueEntry) => string {
  const { t } = useI18n();
  return (entry) => {
    const { run, waits, state } = entry;
    const holder = entry.holder === null ? null : t(`local.queue.holder.${entry.holder.by}`);
    const label = "key" in state ? t(state.key) : state.text;
    const step = run === null ? null : stepNow(run);
    const place = step === null || step.place === null ? null : t("local.queue.run.place", step.place);
    const stopped = step === null ? null : t("local.queue.summary.stoppedAt", { step: step.label });
    const join = (...parts: (string | null)[]) => parts.filter((part) => part !== null).join(" ・ ");
    switch (entry.group) {
      case "failed":
        return join(stopped ?? label, stopped === null ? null : place, holder);
      case "paused":
        return join(stopped ?? label, holder);
      case "running":
      case "ci_merge":
        return step === null ? label : join(step.label, place);
      case "elsewhere":
        return join(label, entry.elsewhereStep);
      case "waiting":
      case "answered":
      case "blocked":
      case "waiting_on":
      case "human_work": {
        if (entry.verifies !== null) return t("local.queue.summary.verifies", { count: entry.verifies.length });
        const wait = waits.find((w) => "issues" in w && w.issues !== "") ?? waits[0];
        if (entry.start !== null && entry.group === "waiting") return t("local.queue.position", { n: entry.start });
        if (wait === undefined) return label;
        if ("text" in wait) return wait.text;
        return wait.issues === "" ? t(wait.key, { issues: "" }) : t("local.queue.summary.blockedBy", { issues: wait.issues });
      }
      case "approval_held":
      case "asking":
      case "handed":
      case "verifying":
      case "other":
      case "done":
        return label;
    }
  };
}

/** マージの工程の中の今（NDF の merge_phase）の短い語。CI を待つのか、先にマージする Issue を待つのかを分けて出す（#1734）。知らない語は工程の ID で出す */
const MERGE_PHASES: Readonly<Record<string, MessageKey>> = {
  resolving_conflict: "local.queue.label.phase.resolving_conflict",
  fixing: "local.queue.label.phase.fixing",
  waiting_slot: "local.queue.label.phase.waiting_slot",
  waiting_others: "local.queue.label.phase.waiting_others",
  waiting_ci: "local.queue.label.phase.waiting_ci",
};

/**
 * 行のラベル（#1674）。スロットを使う実行と、CI とマージを待つ実行は、今の工程の ID と進み（「build 3/10」「CI 待ち 8/10」）、ほかは組ごとに決めた 1 つの短い語にする。
 * 元の状況の文（工程の名前・待つ理由・NDF の理由の文・題を読めなかった理由）は full に持ち、ツールチップとラベルを開いた中で読む
 */
function useRowLabel(): (entry: QueueEntry, ask: string | null) => RowLabelText {
  const { t } = useI18n();
  const status = useStatus();
  const missingOf = useTitleMissing();
  return (entry, ask) => {
    const long = status(entry);
    const { text } = reasonOf(entry);
    const full = [long, ask ?? "", text ?? "", missingOf(entry) ?? ""].filter((part) => part !== "").join(" ・ ");
    const step = entry.run === null ? null : stepNow(entry.run);
    if ((entry.group !== "running" && entry.group !== "ci_merge") || entry.run?.step == null || step === null) return { short: long, full };
    const phase = entry.mergePhase === null ? undefined : MERGE_PHASES[entry.mergePhase];
    const name = phase !== undefined ? t(phase) : entry.run.step === SLOT_FREEING_STEP ? t("local.queue.label.ciWait") : entry.run.step;
    return { short: step.place === null ? name : t("local.queue.label.step", { step: name, ...step.place }), full };
  };
}

/** 行のラベル。short は行に出す短い語、full は元の状況の文（ツールチップと、ラベルを開いた中に出す） */
type RowLabelText = { short: string; full: string };

type RowProps = {
  id: string;
  group: QueueGroup;
  /** 行の id（Issue の `#番号`）。Issue でない行（リリース・課題発見など）は null */
  idText: string | null;
  /** 行の名前（題）。題の無い Issue は空 */
  name: string;
  label: RowLabelText;
  to: string;
  action: ReactNode;
  fold: ReactNode;
  /** 行の Issue と、その行き先（GitHub のリポジトリか Redmine）。Issue でない行は null。行き先が決まらなければ、番号を文字だけで出す */
  issue?: { github: string | null; redmine: Redmine | null; number: number } | null;
  /** 題の前に添える短い語。確認の Issue が確かめる元の Issue の番号（「#100・#102 の確認」）か「設計承認待ち」。無ければ null */
  tag?: string | null;
  /** 行の左端の、並び順を動かす持ち手（#1580）。動かせない行は null */
  handle?: ReactNode;
  /** 行の下にいつも出す文（運用の Issue の次の手順・始めたリリースの進み）。無ければ null */
  below?: ReactNode;
  /** 並べ替えの部品が行の要素を知るための ref と、動かしている最中か */
  itemRef?: ((element: Element | null) => void) | undefined;
  dragging?: boolean;
  /** 自分の Issue を落とすと、この行の前に入るか */
  dropping?: boolean;
};

/**
 * 一覧の 1 件。id・名前・ラベルの 3 つだけを 1 行に収め、折り返さずに名前を「…」で省略する（#1674）。リポジトリは行に出さず、枝の見出しに出す。
 * fold があれば名前を押すと下に開き（実行中の工程の一覧）、無ければ実行の詳細を開く。ラベルを押すと、元の状況の文を行の下に開く。
 * action は人が次にすること（回答する・対処する）で、あればラベルの欄に置く
 */
// 最後に見た中身（実行の詳細のパネルか、1 つずつ出す幅の隣のタブの資料）を開いた URL の後ろの値。無ければ空
const OpenedContext = createContext("");

function Row({ id, group, idText, name, label, to, action, fold, issue = null, tag = null, handle = null, below = null, itemRef, dragging = false, dropping = false }: RowProps) {
  const head = [idText, tag, name].filter((part) => part !== null && part !== "").join(" ");
  // 最後に見た中身の行。一覧と詳細が離れていても、どの行の詳細かが見て分かるよう印を付ける
  const current = samePanel(to, useContext(OpenedContext));
  // 行をダブルクリックしたら、実行の詳細のタブを固定する
  const dock = useContext(PanelDockContext);
  const { pathname } = usePlace();
  const pinRun = () => {
    const id = talkDetailOf({ pathname, search: to });
    if (id !== null) dock?.pinPanel(id);
  };
  // 番号のリンクは行の押し先（実行の詳細）の外に置き、当たり判定を分ける（a の中に a を置けない）
  const idField =
    idText === null ? null : (
      <strong data-part="row-ref">
        <span data-line="id">
          {issue === null ? idText : (
            <IssueRef repo={issue.github} redmine={issue.redmine} number={issue.number}>
              {idText}
            </IssueRef>
          )}
        </span>
      </strong>
    );
  const line = (
    <span data-line="title" title={head}>
      {tag === null ? null : <span className="nd-queue-tag" data-part="row-tag">{tag}</span>} {name}
    </span>
  );
  return (
    <li ref={itemRef} className="nd-local-row nd-run-row" data-entry={id} data-group={group} data-current={current ? "true" : undefined} data-dragging={dragging ? "true" : undefined} data-dropping={dropping ? "true" : undefined}>
      {handle}
      {idField}
      {fold === null ? (
        <SearchLink className="nd-run-line" search={to} onDoubleClick={pinRun} aria-current={current ? "true" : undefined} aria-label={head === "" ? undefined : head}>
          {line}
        </SearchLink>
      ) : (
        <details className="nd-run-fold">
          <summary className="nd-run-line">{line}</summary>
          {fold}
          <SearchLink className="nd-note" data-part="row-detail" search={to} onDoubleClick={pinRun} aria-current={current ? "true" : undefined}>
            {head === "" ? null : <span className="nd-visually-hidden">{head} </span>}
            <OpenDetail />
          </SearchLink>
        </details>
      )}
      {action ?? <RowLabel label={label} head={head} />}
      {below}
    </li>
  );
}

/** 行のラベル。色だけで見分けさせず、短い語を持たせる。押すと元の状況の文を行の下に開き、もう一度押すと閉じる（#1674） */
function RowLabel({ label, head }: { label: RowLabelText; head: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const text = useId();
  if (label.short === "") return null;
  return (
    <>
      <button
        type="button"
        className="nd-run-label"
        title={label.full}
        aria-expanded={open}
        aria-controls={open ? text : undefined}
        aria-label={t("local.queue.label.open", { name: head, label: label.short })}
        onClick={() => setOpen(!open)}
      >
        <span data-line="state">{label.short}</span>
      </button>
      {open ? (
        <p id={text} className="nd-note nd-run-label-text" data-part="row-label-text">
          {label.full}
        </p>
      ) : null}
    </>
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
function HandleLink({ entry, place, head, title }: { entry: QueueEntry; place: QueuePlace | null; head: string; title: string }) {
  const { t } = useI18n();
  const to = waitingPath(place === null ? undefined : failureKey({ ...place, repo: repoLabel(entry), name: entry.name }));
  return (
    <Link className="nd-link-block nd-run-label" data-part="handle" to={to} title={title} aria-label={`${t("local.queue.summary.handle")} ${head}`}>
      <span data-line="state">{t("local.queue.summary.handle")}</span>
    </Link>
  );
}

function AnswerLink({ to, head, title }: { to: string; head: string; title: string }) {
  const { t } = useI18n();
  return (
    <Link className="nd-link-block nd-run-label" data-part="answer" to={to} title={title} aria-label={`${t("local.queue.summary.answer")} ${head}`}>
      <span data-line="state">{t("local.queue.summary.answer")}</span>
    </Link>
  );
}

/** 動いている実行が無いことと、その理由の 1 行（#1968）。理由を言い切れなければ出さない */
function IdleNote({ reasons }: { reasons: readonly StateLabel[] }) {
  const { t } = useI18n();
  if (reasons.length === 0) return null;
  return (
    <p className="nd-note" data-part="queue-idle">
      {t("local.queue.idle", { reasons: reasons.map((reason) => ("key" in reason ? t(reason.key) : reason.text)).join("・") })}
    </p>
  );
}

/** 失敗の捌きの様子。API が行に添えた値のまま受け、今の時刻は描く所で足す */
type FailureTriageRow = Omit<FailureTriage, "nowMs">;

/** 進捗を出す会話のコンテナ。「対処する」が「承認待ち・問い合わせ」の行を指すのに使う */
export type QueuePlace = { machine_id: string; session_id: string };

/** 待っているものの種類（開く資料のパネル）ごとの、待っていることの文と、詳細を開くリンクの文言 */
const OPEN_KEYS = {
  approval: { text: "local.queue.ask.approval", link: "local.queue.ask.openApproval" },
  question: { text: "local.queue.ask.question", link: "local.queue.ask.openQuestion" },
  verification: { text: "local.queue.ask.verification", link: "local.queue.ask.openVerification" },
} as const satisfies Record<MaterialPanel, { text: MessageKey; link: MessageKey }>;

/** 承認と質問の今の文 */
function useAskText(): (ask: AskNow) => string {
  const { t } = useI18n();
  return (ask) => {
    switch (ask.kind) {
      case "open":
        return t(OPEN_KEYS[panelOfGate(ask.row.gate)].text);
      case "triaging":
        return t("local.queue.ask.triaging", { who: t(`local.queue.holderName.${ask.by}`) });
      case "answered":
        return t("local.queue.ask.answered");
      case "unknown":
        return t("local.queue.ask.unknown");
    }
  };
}

/** 実行の詳細の、承認と質問の今。答えられる行があるときだけ、「承認待ち・問い合わせ」のその行を開くリンクを添える（#2095） */
function AskLine({ ask }: { ask: AskNow }) {
  const { t } = useI18n();
  const textOf = useAskText();
  return (
    <p data-part="run-ask" data-ask={ask.kind}>
      {textOf(ask)}
      {ask.kind === "open" ? (
        <>
          {" "}
          <Link className="nd-link-block" to={waitingPath(approvalKey(ask.row.approval_id))}>
            {t(OPEN_KEYS[panelOfGate(ask.row.gate)].link)}
          </Link>
        </>
      ) : null}
    </p>
  );
}

/** 確認の Issue が確かめる元の Issue の番号の並び */
const verifiesRefs = (verifies: readonly number[], redmine: Redmine | null): string => verifies.map((n) => issueRefText(n, redmine)).join("・");

/** 確認の Issue が確かめる元の Issue の番号。番号は、行のリポジトリの管理先へのリンクにする */
function VerifiesText({ verifies, github, redmine }: { verifies: readonly number[]; github: string | null; redmine: Redmine | null }) {
  const { t } = useI18n();
  return <RefText text={t("local.queue.verifyOf", { issues: verifiesRefs(verifies, redmine) })} repo={github} redmine={redmine} />;
}

/** 運用の Issue の行の下に出す、次の手順と行う人（#2513）。残る手順が無いか、NDF が返さなければ出さない */
function NextStep({ operation }: Pick<QueueEntry, "operation">) {
  const { t } = useI18n();
  const step = operation?.step ?? null;
  if (step === null) return null;
  const who = operationWho(step.who);
  return (
    <p className="nd-note nd-run-label-text" data-part="row-operation" data-who={step.who}>
      {t("local.queue.operation.row", { n: step.number, who: "key" in who ? t(who.key) : who.text, text: step.text })}
    </p>
  );
}

/** 始めたリリースの今のステップ・PR・始めてからの時間（#1968）。止まっていれば止まったステップだけにし、経過時間を出さない。進みが無ければ出さない */
function ReleaseProgress({ entry, github, now }: { entry: QueueEntry; github: string | null; now: number }) {
  const { t, locale, timeZone } = useI18n();
  if (entry.releaseProgress === null) return null;
  const { step, pr, started_at } = entry.releaseProgress;
  const stopped = entry.group === "failed" || entry.group === "paused";
  const label = step === null ? null : releaseStep(step);
  const name = label === null ? null : "key" in label ? t(label.key) : label.text;
  const parts = [
    name === null ? null : <span data-part="release-step">{stopped ? t("local.queue.summary.stoppedAt", { step: name }) : name}</span>,
    pr === null ? null : (
      <GithubRef repo={github} number={pr}>
        {t("local.queue.run.pr", { pr })}
      </GithubRef>
    ),
    started_at === null || stopped ? null : <span data-part="release-elapsed">{t("local.queue.release.elapsed", { time: formatElapsed(started_at, now, { locale, timeZone }) })}</span>,
  ].filter((part) => part !== null);
  if (parts.length === 0) return null;
  return (
    <p className="nd-note nd-run-label-text" data-part="release-progress">
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i === 0 ? null : " ・ "}
          {part}
        </Fragment>
      ))}
    </p>
  );
}

/** 実行の詳細の、運用の Issue の次の手順。人の手順なら、AI が代われない理由も出す（#2513） */
function OperationDetail({ entry, github }: { entry: QueueEntry; github: string | null }) {
  const { t } = useI18n();
  const { operation, redmine } = entry;
  const step = operation?.step ?? null;
  if (operation === null || step === null) return null;
  const text = (value: string) => <RefText text={value} repo={github} redmine={redmine} />;
  return (
    <div data-part="run-operation">
      <DetailList
        items={[
          { name: t("local.queue.operation.next", { n: step.number }), value: text(step.text) },
          { name: t("local.queue.operation.by"), value: <Label label={operationWho(step.who)} /> },
          ...(step.why === null ? [] : [{ name: t("local.queue.operation.why"), value: text(step.why) }]),
          ...(operation.together.length < 2 ? [] : [{ name: t("local.queue.operation.together"), value: operation.together.join("・") }]),
        ]}
      />
    </div>
  );
}

/** 1 件の行。ask は行の承認と質問の今 */
function EntryRow({
  entry,
  ask,
  search,
  now,
  place,
  wait = null,
  handle = null,
  itemRef,
  dragging = false,
  dropping = false,
}: {
  entry: QueueEntry;
  ask: AskNow | null;
  search: string;
  now: number;
  place: QueuePlace | null;
  /** 受け入れテストの前に待っているもの。無ければ null */
  wait?: AcceptanceWait | null;
  handle?: ReactNode;
  itemRef?: ((element: Element | null) => void) | undefined;
  dragging?: boolean;
  dropping?: boolean;
}) {
  const { t } = useI18n();
  const labelOf = useRowLabel();
  const nameOf = useEntryName();
  const titleOf = useEntryTitle();
  const githubOf = useGithubOf();
  const { group, issue, redmine } = entry;
  const github = githubOf(entry);
  // Issue は番号を id に、題を名前にする。Issue でない行（リリース・課題発見など）は id を持たず、何の行かを名前にする
  const idText = issue === null ? null : nameOf(entry);
  const title = titleOf(entry);
  const name = issue === null ? [nameOf(entry), title].filter((part) => part !== null).join(" ") : (title ?? "");
  const head = [idText, name].filter((part) => part !== null && part !== "").join(" ");
  const textOf = useAskText();
  const label = labelOf(entry, ask === null ? null : textOf(ask));
  // 人が次にすること（回答する・対処する）がある行は、それをラベルの欄に置く。状況の文はツールチップと実行の詳細で読む（#1674）
  let action: ReactNode = null;
  let tag = entry.verifies === null ? null : t("local.queue.verifyOf", { issues: verifiesRefs(entry.verifies, redmine) });
  // 止まりの対処が先なので、「対処する」を添える行には「回答する」を出さない（#1659）
  if (entry.actionable) action = <HandleLink entry={entry} place={place} head={head} title={label.full} />;
  else if (ask?.kind === "open") {
    action = <AnswerLink to={waitingPath(approvalKey(ask.row.approval_id))} head={head} title={label.full} />;
    // ラベルの欄は「回答する」が使うので、何を待つかは題の前に添える（#3097）
    if (ask.row.gate === "design") tag = t("local.queue.designApproval");
  }
  return (
    <Row
      id={entry.key}
      group={group}
      idText={idText}
      name={name}
      label={label}
      to={withPanel(search, { panel: "run", repo: entry.repo, ...(issue === null ? { name: entry.name } : { issue: String(issue) }) })}
      action={action}
      fold={(group === "running" || group === "ci_merge") && entry.run !== null ? <RunSteps entry={entry} now={now} /> : null}
      issue={issue === null ? null : { github, redmine, number: issue }}
      tag={tag}
      handle={handle}
      below={
        <>
          <NextStep operation={entry.operation} />
          <ReleaseProgress entry={entry} github={github} now={now} />
          {wait === null ? null : <AcceptanceWaitText wait={wait} />}
        </>
      }
      itemRef={itemRef}
      dragging={dragging}
      dropping={dropping}
    />
  );
}

/** 行の描き方。順番待ちの並べ替えの部品が、持ち手と要素の ref を添えて描く */
type RowRender = (entry: QueueEntry, extra?: { handle: ReactNode; itemRef: (element: Element | null) => void; dragging: boolean; dropping: boolean }) => ReactNode;

/** PC のドラッグ。持ち手を 5 px 動かしてから始め、押しただけなら「先頭へ・上へ・下へ」を開く */
const DRAG_SENSORS = [PointerSensor.configure({ activationConstraints: () => [new PointerActivationConstraints.Distance({ value: 5 })] })];
/** スマートフォンの幅ではドラッグを使わず、持ち手のタップで動かす。行を押して詳細を開く操作とぶつけない */
const NO_SENSORS: typeof DRAG_SENSORS = [];

/** 上限のために届かなかった件数。無ければ出さない。開いても読みに行かない（#2625） */
function MoreRow({ count }: { count: number }) {
  const { t } = useI18n();
  return count === 0 ? null : (
    <li className="nd-note nd-queue-more" data-part="queue-more">
      {t("local.queue.more", { count })}
    </li>
  );
}

/**
 * 組の中の行を、リポジトリの枝に分けて出す（#1674）。tree が偽（パネルに出すリポジトリが 1 つだけ）なら枝を出さず、行をそのまま並べる。
 * 枝は、先に始まる見込みの行（番号の小さい行）を持つものから並べる（#2625）。番号の無い枝どうしはリポジトリの名前の順に並べ、届いた順に頼らない。
 * リポジトリが増えても減っても、ほかの枝の並びが入れ替わらないため。枝の中の行の並びは渡された順のまま。omitted は、上限のために届かなかった数（リポジトリごと）
 */
function RepoBranches<T extends Pick<QueueEntry, "repo" | "start">>({ entries, tree, rows, omitted }: { entries: readonly T[]; tree: boolean; rows: (entries: readonly T[]) => ReactNode; omitted: ReadonlyMap<string, number> }) {
  const branchOf = useBranchOf();
  const counts = [...omitted].map(([repo, count]) => ({ name: branchOf({ repo }), count }));
  const moreIn = (own: typeof counts) => <MoreRow count={own.reduce((sum, { count }) => sum + count, 0)} />;
  if (!tree) return <>{rows(entries)}{moreIn(counts)}</>;
  const firstOf = (name: string): number => Math.min(...entries.map((entry) => (branchOf(entry) === name && entry.start !== null ? entry.start : Number.MAX_SAFE_INTEGER)));
  const names = [...new Set([...entries.map(branchOf), ...counts.map(({ name }) => name)])].sort((a, b) => firstOf(a) - firstOf(b) || a.localeCompare(b));
  return names.map((name) => (
    <li key={name} className="nd-queue-repo" data-part="repo-branch" data-repo={name}>
      <span className="nd-note" data-part="repo-name">
        {name}
      </span>
      <ul className="nd-local-rows" aria-label={name}>
        {rows(entries.filter((entry) => branchOf(entry) === name))}
        {moreIn(counts.filter((one) => one.name === name))}
      </ul>
    </li>
  ));
}

/**
 * 順番待ちの行を、並び順を動かせる形で出す（#1580）。並び順は NDF がリポジトリごとに持つので、ドラッグも「先頭へ・上へ・下へ」もリポジトリの中だけで動かす。
 * リポジトリが 2 つ以上なら、ほかの組と同じくリポジトリの枝に分け、動かせる範囲が見て分かるようにする。動かしている間は、読み直した値で行が飛ばないよう、始めたときの並びのまま出す
 */
function OrderedWaiting({ entries, ordering, render, tree, omitted }: { entries: readonly WaitingRow[]; ordering: QueueOrdering; render: RowRender; tree: boolean; omitted: ReadonlyMap<string, number> }) {
  const [frozen, setFrozen] = useState<readonly WaitingRow[] | null>(null);
  const held = useRef<readonly WaitingRow[] | null>(null);
  const shown = frozen ?? entries;
  const rowsOf = (rows: readonly WaitingRow[]) => {
    const own = rows.filter(isEntry);
    return rows.map((row) => {
      if (!isEntry(row)) return <PlacingLine key={row.key} placing={row.placing} />;
      const names = orderOf(own, row.repo);
      return row.orderable ? <SortableEntry key={row.key} entry={row} index={names.indexOf(row.name)} names={names} ordering={ordering} render={render} /> : <Fragment key={row.key}>{render(row)}</Fragment>;
    });
  };
  useDragDropMonitor({
    onDragStart: () => {
      held.current = entries;
      setFrozen(entries);
    },
    onDragEnd: (event) => {
      const before = held.current ?? entries;
      held.current = null;
      setFrozen(null);
      const { source } = event.operation;
      if (event.canceled || !isSortable(source)) return;
      const repo = String(source.group);
      const names = orderOf(before.filter(isEntry), repo);
      const next = movedIndex(names, source.initialIndex, source.index);
      if (!sameOrder(names, next)) ordering.move(repo, next);
    },
  });
  return <RepoBranches entries={shown} tree={tree} rows={rowsOf} omitted={omitted} />;
}

/** 動かせる 1 行。並べ替えの範囲（group）はリポジトリで、ほかのリポジトリの行の間へは落とせない。同じリポジトリの自分の Issue も、この行の前に落とせる */
function SortableEntry({ entry, index, names, ordering, render }: { entry: QueueEntry; index: number; names: readonly string[]; ordering: QueueOrdering; render: RowRender }) {
  const githubOf = useGithubOf();
  const { ref, handleRef, isDragging, isDropTarget } = useSortable({ id: entry.key, index, group: entry.repo, type: entry.repo, accept: [entry.repo, ownDragType(githubOf(entry))], collisionDetector: rowCollision, data: { before: entry.name } });
  return <>{render(entry, { itemRef: ref, dragging: isDragging, dropping: isDropTarget, handle: <OrderHandle entry={entry} names={names} ordering={ordering} handleRef={handleRef} /> })}</>;
}

/** 行の左端の持ち手。PC ではドラッグで動かし、押すと（スマートフォンではタップで、キーボードでは Enter で）「先頭へ・上へ・下へ」を開く */
function OrderHandle({ entry, names, ordering, handleRef }: { entry: QueueEntry; names: readonly string[]; ordering: QueueOrdering; handleRef: (element: Element | null) => void }) {
  const { t } = useI18n();
  const nameOf = useEntryName();
  const titleOf = useEntryTitle();
  const head = [nameOf(entry), titleOf(entry)].filter((part) => part !== null).join(" ");
  const at = names.indexOf(entry.name);
  const go = (move: OrderMove, close: () => void) => {
    close();
    const next = movedName(names, entry.name, move);
    if (!sameOrder(names, next)) ordering.move(entry.repo, next);
  };
  return (
    <span ref={handleRef} className="nd-order-handle" data-part="order-handle">
      <Menu
        className="nd-order-menu"
        name={t("local.queue.order.handle", { name: head })}
        label={
          <Icon>
            <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />
          </Icon>
        }
      >
        {(close) => (
          <div role="group" aria-label={t("local.queue.order.menu", { name: head })}>
            <MenuItem icon="top" disabled={at <= 0} data-control="order-top" onSelect={() => go("top", close)}>
              {t("local.queue.order.top")}
            </MenuItem>
            <MenuItem icon="up" disabled={at <= 0} data-control="order-up" onSelect={() => go("up", close)}>
              {t("local.queue.order.up")}
            </MenuItem>
            <MenuItem icon="down" disabled={at < 0 || at >= names.length - 1} data-control="order-down" onSelect={() => go("down", close)}>
              {t("local.queue.order.down")}
            </MenuItem>
          </div>
        )}
      </Menu>
    </span>
  );
}

/** 着手前のカードの、条件か前工程を待つ行。件数つきの 1 行にたたんで始め、押すと開く。開くと順番を待つ行が埋もれるため（#2035） */
function HeldRows({ count, children }: { count: number; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <details className="nd-queue-held" data-part="before-held">
      <summary>{t("local.queue.held", { count })}</summary>
      <ul className="nd-local-rows">{children}</ul>
    </details>
  );
}

/** 見出しの下に添える 1 行。見出しだけでは、だれが何をするのか分からない種類の行があるときに置く */
const GROUP_NOTES: Readonly<Partial<Record<QueueCard, MessageKey>>> = { ci_merge: "local.queue.groupNote.ci_merge" };

/** 見出しと件数だけを出して、閉じて始めるカード。マージ後の確認は、何日も残りうるので閉じて始める */
const CLOSED_CARDS: ReadonlySet<QueueCard> = new Set<QueueCard>(["verify", ...STATE_CARDS]);
/** 行が無くてもカードを出し、無いことを 1 行で出す工程 */
const EMPTY_NOTES: Readonly<Partial<Record<QueueCard, MessageKey>>> = { develop: "local.queue.cardEmpty.develop", before: "local.queue.cardEmpty.before" };

/**
 * カード 1 枚。見出しは名前と件数で、押すと開閉する（#1433）。held は、着手前のカードの、条件か前工程を待つ行（HeldRows）。count はその分も含み、empty は children に行が無いか。
 * 開閉はカードが持つので、値の更新では変わらない
 */
function Card({ card, count, empty = count === 0, children, note: extra = null, held = null }: { card: QueueCard; count: number; empty?: boolean; children: ReactNode; note?: ReactNode; held?: ReactNode }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(!CLOSED_CARDS.has(card));
  const label = t(`local.queue.card.${card}`);
  const note = GROUP_NOTES[card];
  const emptyNote = EMPTY_NOTES[card];
  return (
    <section className="nd-queue-card" data-card={card} data-later={(STATE_CARDS as readonly QueueCard[]).includes(card) ? "" : undefined} aria-label={label}>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span data-part="card-name">
            {label} <span className="nd-note">{count}</span>
          </span>
        </summary>
        {note === undefined ? null : (
          <p className="nd-note" data-part="group-note">
            {t(note)}
          </p>
        )}
        {held}
        {empty && emptyNote !== undefined ? (
          <p className="nd-note" data-part="card-empty">{t(emptyNote)}</p>
        ) : (
          <>
            {extra}
            <ul className="nd-local-rows">{children}</ul>
          </>
        )}
      </details>
    </section>
  );
}

/**
 * 進捗のパネルの中身。人が答えるものの枠は持たず、それは「承認待ち・問い合わせ」のパネルだけに置く（#1432）。waiting はこの会話で待っている承認と質問（今は答えられないものも含む。その Issue の行に結び、「判断待ち」のわけを分ける。#2095）、halted はセッションのコンテナが止まっているか、beforeResume は再開した後の値がまだ届いていないか（どちらも止まったときの状態を出す）、
 * now は経過時間を数える今の時刻、place は会話のコンテナ（「対処する」が「承認待ち・問い合わせ」の行を指す。無ければ一覧を開く）、
 * triage は API が行に添えた失敗の捌きの様子（受け持つ者（計画・レフェリー・会話）がいる失敗には「対処する」を添えず、受け持つ者を出す。#1084・#1507）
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
  triage = {},
  opened = "",
  ordering = null,
  own = null,
  acceptance = NO_TESTS,
}: {
  queue: SessionQueue | null;
  waiting?: readonly ApprovalRow[];
  receivedAt: string | null;
  halted: boolean;
  beforeResume?: boolean;
  search: string;
  now: number;
  place?: QueuePlace | null;
  triage?: FailureTriageRow;
  // 最後に見た中身（実行の詳細か、隣のタブの資料）を開いた URL の後ろの値。その行に印を付ける
  opened?: string;
  // 順番待ちの並び順を動かせるときの様子と動かし方（#1580）。動かせなければ null で、動かす手を出さない
  ordering?: QueueOrdering | null;
  // 計画に無い自分の Issue / チケットの読み方と、計画に入れる頼みの様子（#2616）。持ち主でなければ null で、カードを出さない
  own?: QueueAdds | null;
  // 受け入れテストの一覧（#2522）。フィーチャートグルが Off の間は空で、カードも「マージ後の確認」の行に添える文も出さない
  acceptance?: readonly AcceptanceList[];
}) {
  const { t } = useI18n();
  const narrow = useMedia(NARROW_MEDIA);
  const githubOf = useGithubOf();
  const branchOf = useBranchOf();
  const known = useContext(KnownReposContext);
  // そのコンテナの NDF が受ける名前で案内する
  const command = queue?.command ?? "supervisor";
  // 計画の形の版を読めなければ、承認と問い合わせが無いとは言わず、更新が要ると出す（#1608）
  const unreadable = queue !== null && supervisorStatusUnreadable(queue.status_version) ? (
    <p className="nd-note" role="alert" data-part="approvals-unreadable">
      {t("local.queue.approvalsUnreadable")}
    </p>
  ) : null;
  // 担当者のために計画から外れた Issue の数（#2235）。知らせない前の NDF では出さない
  const outside = queue?.outside_assignee;
  const outsideNote = outside === undefined ? null : (
    <p className="nd-note" data-part="queue-outside-assignee">
      {t("local.queue.outsideAssignee", { none: outside.none, others: outside.others })}
    </p>
  );
  const placing = placingAdds(own);
  // ドラッグは、着手前のカードと「自分のIssue / Ticket」のカードをまたぐので、パネルの全体で受ける
  const dragged = (children: ReactNode) => <DragDropProvider sensors={narrow ? NO_SENSORS : DRAG_SENSORS}>{children}</DragDropProvider>;
  // キューを 1 度も受けていない間は、集計を受けていないとも言えないので出さない
  const flow = queue === null ? null : <DeliveryFlowCard flows={queue.delivery_flows} />;
  if (!hasQueue(queue)) {
    const empty = (
      <>
        {unreadable ?? <p className="nd-note" data-part="queue-empty">{t("local.queue.empty", { command })}</p>}
        <AcceptanceCard lists={acceptance} search={search} opened={opened} />
      </>
    );
    if (own === null) {
      return (
        <>
          {empty}
          {flow}
        </>
      );
    }
    return dragged(
      <>
        {empty}
        <PlaceZone own={own}>
          <Card card="before" count={placing.length}>
            {placing.map((add) => <PlacingLine key={add.key} placing={add} />)}
          </Card>
        </PlaceZone>
        <OwnIssuesCards own={own} queue={queue} />
        {flow}
      </>,
    );
  }
  const acceptanceFor = (entry: QueueEntry) => acceptanceOf(acceptance, entry, githubOf(entry));
  const view = withBuilt(queueView(queue, halted || beforeResume, { ...triage, nowMs: now }), (entry) => acceptanceFor(entry) !== null);
  const { slots } = view;
  // リポジトリは行に出さず、2 つ以上が混ざるときは組の中の枝の見出しに、1 つだけのときはパネルの頭に 1 回だけ出す（#1674。決めた理由は local-conversation.md の「進捗と実行の詳細」）
  const shown = GROUPS.flatMap((group) => view.groups[group]);
  const isShown = (repo: string, issue: number): boolean => shown.some((entry) => entry.repo === repo && entry.issue === issue);
  const askOf = (entry: QueueEntry) => askNow(entry, waiting, known, isShown);
  const render: RowRender = (entry, extra) => {
    const ask = askOf(entry);
    const tested = acceptanceFor(entry);
    return <EntryRow key={entry.key} entry={askedEntry(entry, ask)} ask={ask} search={search} now={now} place={place} wait={tested?.kind === "waiting" ? tested.wait : null} {...extra} />;
  };
  const omittedOf = (card: QueueCard, held = false) => omittedIn(queue, card, held, halted || beforeResume);
  const rowsOf = (entries: readonly QueueEntry[], omitted: ReadonlyMap<string, number>) => <RepoBranches entries={entries} tree={tree} rows={(rows) => rows.map((entry) => render(entry))} omitted={omitted} />;
  const before = entriesIn(view.groups, "before");
  const isQueued = ({ group }: QueueEntry): boolean => isQueuedGroup(group);
  const held = before.filter((entry) => !isQueued(entry));
  const heldOmitted = omittedOf("before", true);
  // 動かした並びは、NDF の結果が届くまで、読み直した値に重ねて出す
  const orders = ordering?.orders ?? new Map<string, readonly string[]>();
  const queued = withOrders(before.filter(isQueued), orders);
  const waitingRows = withPlacing(queued, placing, githubOf);
  // 待っているものの無い Issue は受け入れテストのカードだけに出し、「マージ後の確認」と両方に並べない
  const verifying = entriesIn(view.groups, "verify");
  const moved = new Set(verifying.filter((entry) => acceptanceFor(entry)?.kind === "listed"));
  const branches = [...new Set([...shown.filter((entry) => !moved.has(entry)), ...(queue.omitted ?? []), ...waitingRows].map(branchOf))];
  const tree = branches.length > 1;
  const single = branches.length === 1 && branches[0] !== "-" ? branches[0]! : null;
  const beforeOrdering = ordering === null ? null : { ...ordering, move: (repo: string, names: readonly string[]) => ordering.move(repo, placedNames(orderOf(withOrders(view.groups.waiting, orders), repo), names)) };
  let note: string | null = null;
  if (halted && (view.paused || queue.state !== null)) note = t("local.queue.pausedStopped");
  else if (!halted && beforeResume) note = t("local.queue.beforeResume");
  else if (view.paused) note = t("local.queue.pausedRunning", { command });
  // 中断と停止は上の知らせが理由を言い、読めなかった回は動いていないと言い切れない
  const idle = note !== null || queue.unread === true || movingEntries(view.groups).length > 0 ? [] : idleReasons(queue, shown.map((entry) => askedEntry(entry, askOf(entry))));
  return dragged(
    <OpenedContext value={opened}>
    <div data-part="queue">
      <p className="nd-local-meta" data-part="queue-slots">
        <span data-part="queue-count">{slots.limit === null ? t("local.queue.slotsNoLimit", { running: slots.running }) : t("local.queue.slots", { running: slots.running, limit: slots.limit })}</span>
        {view.groups.ci_merge.length === 0 ? null : <span data-part="queue-others">{t("local.queue.others", { count: view.groups.ci_merge.length })}</span>}
        {single === null ? null : (
          <span className="nd-note" data-part="queue-repo">
            {single}
          </span>
        )}
        {receivedAt === null ? null : (
          <span className="nd-note">
            <span className="nd-visually-hidden">{t("local.queue.received")}</span> <TimeText iso={receivedAt} mode="relative" />
          </span>
        )}
      </p>
      {unreadable}
      <IdleNote reasons={idle} />
      {slots.over ? <p className="nd-note" data-part="queue-over">{t("local.queue.over")}</p> : null}
      {outsideNote}
      {note === null ? null : <p className="nd-note" data-part="queue-paused">{note}</p>}
      {queue.unread === true ? <p className="nd-note" data-part="queue-unread">{t("local.queue.unread")}</p> : ndfListsQueuedRuns(queue.command) ? null : <p className="nd-note" data-part="queue-no-waiting">{t("local.queue.noWaiting")}</p>}
      {STAGE_CARDS.map((card) => {
        if (card === "before") {
          return (
            <PlaceZone key={card} own={own}>
              <Card
                card={card}
                count={before.length + placing.length}
                empty={waitingRows.length + omittedOf(card).size === 0}
                held={
                  held.length + heldOmitted.size === 0 ? null : (
                    <>
                      <HeldNote landed={landedAdds(own, now)} held={held} githubOf={githubOf} />
                      <HeldRows count={held.length}>{rowsOf(held, heldOmitted)}</HeldRows>
                    </>
                  )
                }
                note={
                  ordering === null ? null : (
                    <>
                      {ordering.problem === null ? null : (
                        <p className="nd-note" role="alert" data-part="order-problem">
                          {ordering.problem}
                        </p>
                      )}
                      {new Set(queued.map((entry) => entry.repo)).size < 2 ? null : (
                        <p className="nd-note" data-part="order-scope">
                          {t("local.queue.order.scope")}
                        </p>
                      )}
                      <OrderAskDialog ordering={ordering} />
                    </>
                  )
                }
              >
                {beforeOrdering === null ? (
                  <RepoBranches entries={waitingRows} tree={tree} rows={(rows) => rows.map((row) => (isEntry(row) ? render(row) : <PlacingLine key={row.key} placing={row.placing} />))} omitted={omittedOf(card)} />
                ) : (
                  <OrderedWaiting entries={waitingRows} ordering={beforeOrdering} render={render} tree={tree} omitted={omittedOf(card)} />
                )}
              </Card>
            </PlaceZone>
          );
        }
        const rows = card === "verify" ? verifying.filter((entry) => !moved.has(entry)) : entriesIn(view.groups, card);
        const omitted = omittedOf(card);
        return (
          <Fragment key={card}>
            {card === "verify" ? <AcceptanceCard lists={acceptance} search={search} opened={opened} /> : null}
            {rows.length + omitted.size === 0 && EMPTY_NOTES[card] === undefined ? null : (
              <Card card={card} count={rows.length} empty={rows.length + omitted.size === 0}>
                {rowsOf(rows, omitted)}
              </Card>
            )}
          </Fragment>
        );
      })}
      {own === null ? null : <OwnIssuesCards own={own} queue={queue} />}
      {STATE_CARDS.map((card) => {
        // 行の無い組は出さない
        const rows = entriesIn(view.groups, card);
        const omitted = omittedOf(card);
        return rows.length + omitted.size === 0 ? null : (
          <Card key={card} card={card} count={rows.length}>
            {rowsOf(rows, omitted)}
          </Card>
        );
      })}
      <JudgeTalksCard talks={queue.talks} search={search} />
      {flow}
    </div>
    </OpenedContext>,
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
          <RefText text={t("local.queue.reason", { reason: text })} repo={github} redmine={entry.redmine} />
        </p>
      )}
      {conditions.length === 0 ? null : (
        <section data-part="run-conditions" aria-label={t("local.queue.run.conditions")}>
          <h4>{t("local.queue.run.conditions")}</h4>
          <ul>
            {conditions.map((condition, i) => (
              <li key={i} className="nd-run-reason">
                <RefText text={condition} repo={github} redmine={entry.redmine} />
              </li>
            ))}
          </ul>
          {entry.group === "human_work" ? <p className="nd-note" data-part="run-conditions-done">{t("local.queue.run.conditionsDone")}</p> : null}
        </section>
      )}
    </>
  );
}

/** 捌く者が失敗を人へ回したわけと、人がすること */
export function EscalatedNoteText({ note }: { note: EscalatedNote }) {
  const { t } = useI18n();
  // 段を尽くしても捌かれなかったものは、捌けなかったことと経過（いつ、だれへ頼んだか）を、人がすることと理由より先に出す（#1656）
  const unhandled =
    note.unhandled === undefined
      ? []
      : [
          { name: t("local.queue.escalated.unhandled"), value: <span data-part="escalated-unhandled">{t("local.queue.escalated.unhandledNote")}</span> },
          {
            name: t("local.queue.escalated.history"),
            value: (
              <ol data-part="escalated-history">
                {note.unhandled.map(({ at, by }) => (
                  <li key={at}>
                    <TimeText iso={at} mode="absolute" /> {t("local.queue.escalated.asked", { who: by === undefined ? "" : t(`local.queue.holderName.${by}`) })}
                  </li>
                ))}
              </ol>
            ),
          },
        ];
  return (
    <DetailList
      items={[
        ...unhandled,
        { name: t("local.queue.escalated.todo"), value: <span className="nd-plain" data-part="escalated-todo">{note.todo}</span> },
        { name: t("local.queue.escalated.why"), value: <span className="nd-plain" data-part="escalated-why">{note.why}</span> },
      ]}
    />
  );
}

/** 実行の詳細の中身。back は進捗へ戻るリンクを出すか。waiting は QueuePanelBody と同じ。工程の並び・状態・かかった時間・失敗した工程の出力の末尾・トークン量。費用は、従量で払った分だけを出す */
export function RunDetailBody({ queue, waiting = NONE, halted, repo, name, search, now, triage = {}, back: goesBack = true }: { queue: SessionQueue | null; waiting?: readonly ApprovalRow[]; halted: boolean; repo: string | null; name: string | null; search: string; now?: number; triage?: FailureTriageRow; back?: boolean }) {
  const { t, now: i18nNow } = useI18n();
  const nameOf = useEntryName();
  const titleOf = useEntryTitle();
  const missingOf = useTitleMissing();
  const githubOf = useGithubOf();
  const known = useContext(KnownReposContext);
  const found = findEntry(queue, repo, name, halted, now === undefined ? null : { ...triage, nowMs: now });
  // 確認の Issue の詳細では、元の Issue が進捗の行に出ていれば、検証依頼はその Issue の詳細から開く（進捗の行と同じ）
  const ask = found === null ? null : askNow(found, waiting, known, (of, issue) => findEntry(queue, of, `#${issue}`, halted) !== null);
  const entry = found === null ? null : askedEntry(found, ask);
  const { pathname } = usePlace();
  const back = !goesBack ? null : (
    <BackLink to={{ pathname, search: withPanel(search, { panel: "queue" }) }} text={t("local.queue.run.backShort")} label={t("local.queue.run.back")} />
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
  const missing = missingOf(entry);
  const repoName = repoLabel(entry);
  const github = githubOf(entry);
  return (
    <div data-part="run-detail">
      <div className="nd-back-head">
        {back}
        <h3>
          {entry.issue === null ? nameOf(entry) : <IssueRef repo={github} redmine={entry.redmine} number={entry.issue}>{nameOf(entry)}</IssueRef>} {titleOf(entry) ?? ""}
        </h3>
      </div>
      {missing === null ? null : (
        <p className="nd-note" data-part="title-missing">
          {missing}
        </p>
      )}
      <p className="nd-local-meta">
        {repoName === null ? null : <span className="nd-note">{repoName}</span>}
        <StateBadge entry={entry} />
        {entry.start === null ? null : <span>{t("local.queue.position", { n: entry.start })}</span>}
        {entry.waits.map((wait, i) => (
          <span key={i} data-wait="">
            <Wait wait={wait} github={github} redmine={entry.redmine} />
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
      {entry.verifies === null ? null : (
        <p data-part="run-verifies">
          <VerifiesText verifies={entry.verifies} github={github} redmine={entry.redmine} />
        </p>
      )}
      {ask === null ? null : <AskLine ask={ask} />}
      <OperationDetail entry={entry} github={github} />
      <ReleaseProgress entry={entry} github={github} now={now ?? i18nNow()} />
      <Reason entry={entry} github={github} />
      {entry.holder === null ? null : (
        <p data-part="run-holder">
          {t("local.queue.run.holder", { who: t(`local.queue.holderName.${entry.holder.by}`) })} <TimeText iso={entry.holder.until} mode="absolute" />
        </p>
      )}
      {entry.escalated === null ? null : <EscalatedNoteText note={entry.escalated} />}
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
                    {/* 承認の工程も、答えられる行が無ければ「承認待ち」と出さない（#2095） */}
                    <Label label={step.state === "running" && entry.group === "paused" ? { key: "local.queue.result.paused" } : step.state === "waiting" && ask !== null && ask.kind !== "open" ? entry.state : stepLabel(step.state)} />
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
      {run === null || entry.issue === null ? null : <RunTalkRows talks={run.talks} steps={(run.steps ?? []).filter((step) => step.state !== "pending").map((step) => step.id)} repo={repo ?? run.repo} issue={entry.issue} search={search} />}
    </div>
  );
}
