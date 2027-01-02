import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ListRow, PagesRead, RouteClient, ScreenIo } from "../app/operations.ts";
import { type I18n, useI18n } from "../i18n/context.ts";
import { formatElapsed } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import type { PlacesSnapshot } from "../offline/sync.ts";
import { useKeptState } from "../sw/kept-state.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { detailPanelId } from "../ui/panels.ts";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { approvalKey, BELL_KINDS, type BellItem, type BellKind, bySince, isActionable, kindOfGate } from "./frame/bell-items.ts";
import { PanelDockContext } from "./frame/panel-dock.ts";
import { foldSame, sameApprovalKey } from "./frame/same-approval.ts";
import type { AskedQuestion } from "./local/chunks.ts";
import { type SessionFeed, SessionFeedContext } from "./local/session-feed.ts";
import { type Unconfirmed, UnconfirmedReasons } from "./shared/approval-unconfirmed.tsx";
import { type Hold, HoldBadge, HoldNext, holdReasonKey } from "./shared/approval-hold.tsx";
import { GATE_KEYS } from "./shared/approval-material.tsx";
import { repositoriesOf } from "./shared/approval-answer.tsx";
import { approvalTitle } from "./shared/approval-title.ts";
import { serviceNameOf } from "./shared/connector-connecting.ts";
import { isInputRefused } from "./shared/dev-container-input.tsx";
import { SearchLink, usePlace } from "./shared/place.tsx";
import type { ProjectsCheck, ReadSpec, ReadState } from "./shared/read.ts";
import { useScreenRead, valueOf } from "./shared/read.ts";
import { type AskedSession, SessionHaltNotes } from "./shared/session-halt.tsx";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { ProjectName, type ShownProject } from "./shared/shown-project.tsx";
import { untilCleanup } from "./shared/until-cleanup.ts";
import { useWriter } from "./shared/use-writer.ts";
import { useReloadOnMark, useShownReload } from "./shared/visible-reload.ts";
import { confirmationNames } from "./waiting-connector.tsx";
import { useAskedQuestions } from "./waiting-detail.tsx";

// 承認待ちの一覧（docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」）。640 px 以上ではサイドバーに、640 px 未満ではページ（approvals.tsx）に描く。
// 承認と `ndf ask` の質問はこの一覧がプロジェクトごとに読み（読めなかったプロジェクトは数だけを出す）、ほかの種類は枠が読んだ一覧（入口の件数と同じ値）を使う

/** 種類の文言と色 */
const KIND_KEYS = {
  approval: "frame.bell.kinds.approval",
  question: "frame.bell.kinds.question",
  verification: "frame.bell.kinds.verification",
  permission: "frame.bell.kinds.permission",
  browser: "frame.bell.kinds.browser",
  failure: "frame.bell.kinds.failure",
  interrupted: "frame.bell.kinds.interrupted",
  login: "frame.bell.kinds.login",
  resume: "frame.bell.kinds.resume",
  connector: "frame.bell.kinds.connector",
  auth: "frame.bell.kinds.auth",
} as const satisfies Record<BellKind, MessageKey>;

const KIND_TONES = { approval: "waiting", question: "waiting", verification: "waiting", permission: "waiting", browser: "waiting", failure: "failed", interrupted: "stopped", login: "failed", resume: "stopped", connector: "waiting", auth: "waiting" } as const satisfies Record<BellKind, string>;

// 見られるプロジェクトの読み出し（projects.list の全ページ）。枠の操作なので、組み立てが渡す
export type ProjectsSource = () => Promise<PagesRead<ListRow<"projects.list">>>;

// 行の型と値の並びは、操作の定義（packages/contracts）から引く
type ApprovalRow = ListRow<"approvals.list">;
type NoticeRow = ListRow<"notices.list">;

// 読めた結果は操作の名前を鍵にした値で届く。行の型は鍵の操作で決める
function rowsOf<N extends "approvals.list" | "notices.list">(
  parts: Readonly<Record<string, unknown>>,
  op: N,
): ListRow<N>[] {
  return (parts[op] ?? []) as ListRow<N>[];
}

/** 依頼のもと。projectId は、結び付くプロジェクトが無ければ null、どれか分からなければ undefined */
type Origin = { projectId: string | null | undefined; repositories: readonly string[] };

// 承認・質問・検証依頼のもと。依頼の対象のリポジトリが無ければ、出したセッションのリポジトリ
function originOfApproval(projectId: string, asked: Parameters<typeof repositoriesOf>[0]): Origin {
  const targets = repositoriesOf(asked);
  return { projectId, repositories: targets.length > 0 || asked.place === null ? targets : [asked.place.repository] };
}

// ほかの種類のもと。セッションのコンテナの行が、プロジェクトとリポジトリを持つ。開発コンテナの会話は、プロジェクトに結び付かない
function originOfItem({ place, container: orphan, sessionKey, about }: BellItem, feed: EntryFeed): Origin {
  const id = place?.container_id ?? orphan;
  const container = feed.containers.find((c) => c.session_id === id);
  const stoppedAt = about.type === "failure" || about.type === "interrupted" ? about.recordAt : null;
  const repository = stoppedAt ?? container?.repository ?? feed.rows.find((row) => row.key === sessionKey)?.row.status?.workspace?.repository;
  return {
    projectId: container?.project_id ?? (id !== undefined && isSessionContainer(id) ? undefined : null),
    repositories: repository === undefined ? [] : [repository],
  };
}

/** 承認待ちの一覧の 1 行。承認の依頼は、一覧の読み出しと枠が読んだ一覧のどちらか先に読めた方から作る */
export type Entry = {
  key: string;
  kind: BellKind;
  badge: StatusBadgeProps;
  // 問いの 1 文。無ければ、読めた質問の文か、種類ごとの文を出す
  title: string | null;
  blocks: MessageKey;
  issues: readonly string[];
  projectId: string | null;
  // 行と詳細に出す、どのプロジェクトとリポジトリの依頼か。絞り込みは projectId だけを見る
  origin: Origin;
  since: string | null;
  // 検証依頼のかかる時間と影響。ほかの種類は null
  estimate: string | null;
  // 承認を取り直す依頼か。題の頭に印を付ける
  reasked: boolean;
  // 待たせている依頼の理由と次にすること。ほかは null（#3493）
  hold: Hold | null;
  // 確かめられない依頼の理由と件数。ほかは null（#3610）
  unconfirmed: Unconfirmed | null;
  // 1 枚にまとめる依頼どうしで同じになる鍵。まとめない行は null
  sameKey: string | null;
  // この行にまとめた、同じ承認を待つほかの依頼の行の鍵
  twins: readonly string[];
  // 同じ鍵の中身が替わったかを見る値。答えた後に、読み直す前の古い行だけを外す
  mark: string;
  approval: { id: string; projectId: string } | null;
  organizer: string | null;
  // 自分の PC で待っているもの。ほかの人の PC のものと、会話に結び付かない承認は null
  item: BellItem | null;
  // 依頼を出したセッション。まとめた行では、まとめた依頼の分も並べる。承認・質問・検証依頼のほかと、ほかの人の PC のものは、置き場が null（#3677・#3803）
  askedBy: readonly AskedSession[];
};

const BLOCK_KEYS = {
  requirement: "screens.approvals.blocks.requirement",
  design: "screens.approvals.blocks.design",
  merge: "screens.approvals.blocks.merge",
  release: "screens.approvals.blocks.release",
  release_pull: "screens.approvals.blocks.releasePull",
  other: "screens.approvals.blocks.other",
  issue_request: "screens.approvals.blocks.issueRequest",
  ask: "screens.approvals.blocks.ask",
  verify: "screens.approvals.blocks.verify",
} as const satisfies Record<ApprovalRow["gate"], MessageKey>;

const entryOfApproval = (row: ApprovalRow, item: BellItem | null): Entry => ({
  key: approvalKey(row.approval_id),
  kind: kindOfGate(row.gate),
  badge: { tone: "waiting", labelKey: GATE_KEYS[row.gate] },
  title: row.title,
  blocks: BLOCK_KEYS[row.gate],
  issues: row.issues,
  projectId: row.project_id,
  origin: originOfApproval(row.project_id, row),
  since: row.waiting_since,
  // 前の版が端末に残した写しには estimate が無い
  estimate: row.estimate ?? null,
  reasked: row.reasked === true,
  hold: row.hold ?? null,
  unconfirmed: row.unconfirmed ?? null,
  sameKey: sameApprovalKey(row),
  twins: [],
  mark: String(row.version),
  approval: { id: row.approval_id, projectId: row.project_id },
  organizer: row.organizer_title,
  item,
  askedBy: [{ place: row.place, name: item?.session ?? null }],
});

const isRun = (about: BellItem["about"]) => about.type === "failure" || about.type === "interrupted";

function entryOfItem(item: BellItem, feed: EntryFeed): Entry {
  const { about } = item;
  const base = { key: item.key, kind: item.kind, title: item.title, since: item.since, organizer: null, item, unconfirmed: null, twins: [], askedBy: [{ place: about.type === "approval" ? about.askedFrom : about.type === "question" ? item.place : null, name: item.session }] };
  if (about.type === "approval") {
    const { gate, issues, projectId, approvalId, version, estimate, reasked, hold = null, sameKey } = about;
    return { ...base, badge: { tone: "waiting", labelKey: GATE_KEYS[gate] }, blocks: BLOCK_KEYS[gate], issues, projectId, origin: originOfApproval(projectId, { gate, issues, place: about.askedFrom }), estimate, reasked, hold, sameKey, mark: String(version), approval: { id: approvalId, projectId } };
  }
  return {
    ...base,
    // 端末での選択のうち、ツールの許可と見分けたものだけは、その名前で出す
    badge: { tone: KIND_TONES[item.kind], labelKey: about.type === "permission" && about.choice === "permission" ? "frame.bell.kinds.toolPermission" : KIND_KEYS[item.kind] },
    blocks: about.type === "login" && about.reason !== undefined ? "screens.approvals.blocks.loginExpired" : `screens.approvals.blocks.${about.type}`,
    issues: [],
    estimate: null,
    reasked: false,
    hold: null,
    sameKey: null,
    projectId: feed.containers.find((c) => c.session_id === item.place?.container_id)?.project_id ?? null,
    origin: originOfItem(item, feed),
    // 実行の無い項目（リリースの失敗など）は、止まった時刻が同じでも理由が変われば新しい失敗なので、理由も含める
    mark: about.type === "question" ? about.openQuestions.join() : isRun(about) ? [item.since ?? "", about.item?.reason ?? ""].join("\n") : about.type === "resume" ? String(about.count) : "",
    approval: null,
  };
}

type Names = ReadonlyMap<string, string>;

// 未読の通知の ID を、通知の対象の ID ごとにまとめる
function unreadOf(notices: readonly NoticeRow[]): Map<string, string[]> {
  const unread = new Map<string, string[]>();
  for (const n of notices) if (n.read_at === null) unread.set(n.target_id, [...(unread.get(n.target_id) ?? []), n.notice_id]);
  return unread;
}

export const isAnsweredIn = (answered: ReadonlyMap<string, string>, entry: Entry) => answered.get(entry.key) === entry.mark;

type EntryFeed = Pick<SessionFeed, "machines" | "containers" | "rows">;

/** 一覧が読んだ承認と枠が読んだ一覧を 1 つの並びにし、自分の答えを待つもの・ほかの人の答えを待つもの・確かめられない依頼に分ける。一覧から消えたことを見る settled-details.tsx も使う */
export function entriesOf(approvals: readonly ApprovalRow[], items: readonly BellItem[], feed: EntryFeed, answered: ReadonlyMap<string, string>) {
  const itemOf = new Map(items.map((item) => [item.key, item]));
  // フロントから答えられない開発コンテナのものは、入口の件数と同じく並べない
  const isRefused = ({ place }: ApprovalRow) => place !== null && isInputRefused(feed.machines.find((m) => m.machine_id === place.machine_id), place.container_id);
  // 人が今手を打っても進まない依頼（オーガナイザーが先に捌いている依頼を含む。#1385）は並べない
  const open = approvals.filter((r) => r.state === "waiting" && !isRefused(r));
  const rows = open.filter(isActionable).map((r) => entryOfApproval(r, itemOf.get(approvalKey(r.approval_id)) ?? null));
  // 確かめられない依頼は、答えても届くか分からないので、件数に数えず別の節に出す（#3610）
  const unconfirmed = open.filter((r) => r.unconfirmed != null).map((r) => entryOfApproval(r, null)).sort(bySince);
  const unconfirmedKeys = new Set(unconfirmed.map((entry) => entry.key));
  const listed = new Set(rows.map((entry) => entry.key));
  const sorted = [...rows, ...items.filter((item) => !listed.has(item.key) && !unconfirmedKeys.has(item.key)).map((item) => entryOfItem(item, feed))].sort(bySince);
  // 答えた行を外す前にまとめる。後にすると、答えた直後に、まとめた残りの依頼が別の行として出る
  const actionable = foldSame(sorted, (entry) => entry.sameKey)
    .map(({ first, others }): Entry => ({ ...first, twins: others.map((entry) => entry.key), askedBy: [first, ...others].flatMap((entry) => entry.askedBy) }))
    .filter((entry) => entry.kind === "question" && entry.approval === null ? true : !isAnsweredIn(answered, entry));
  // 置き場は、PC を登録した本人にだけ返る。ほかの人の PC で待つ承認は、読めるが答えられないので、件数に数えず別の節に出す
  const owned = new Set(approvals.filter((r) => r.place !== null).map((r) => approvalKey(r.approval_id)));
  const waiting = actionable.filter((entry) => entry.item !== null || owned.has(entry.key));
  const others = actionable.filter((entry) => entry.item === null && !owned.has(entry.key));
  return { all: [...actionable, ...unconfirmed], waiting, others, unconfirmed };
}

// 絞り込みの選択肢は、行のあるプロジェクトと種類だけにする。読めなかったプロジェクトの名前を出さない
function filtersOf(all: readonly Entry[], names: Names, only: string, onlyKind: string) {
  const shownIds = [...new Set(all.flatMap((entry) => entry.projectId ?? []))].filter((id) => names.has(id));
  const filter = shownIds.includes(only) ? only : "";
  const kinds = BELL_KINDS.filter((kind) => all.some((entry) => entry.kind === kind));
  const kind = kinds.find((name) => name === onlyKind) ?? "";
  const within = (entries: readonly Entry[]) => entries.filter((entry) => (filter === "" || entry.projectId === filter) && (kind === "" || entry.kind === kind));
  return { shownIds, filter, kinds, kind, within };
}

// 見られるプロジェクトを読み、名前を覚える。読めるまで names は null。404（denied）は「見つからない」を出すために覚える
function useProjects(projects: ProjectsSource) {
  const [names, setNames] = useState<Names | null>(null);
  const [denied, setDenied] = useState(false);
  const check = useCallback(async (): Promise<ProjectsCheck> => {
    const read = await projects();
    setDenied(read.kind === "denied");
    if (read.kind !== "ok") return { kind: "failed" };
    setNames(new Map(read.items.map((p) => [p.project_id, p.name])));
    return { kind: "ok", projectIds: read.items.map((p) => p.project_id) };
  }, [projects]);
  return { names, denied, check };
}

const NO_NAMES: Names = new Map();

// 場所の一覧の写しのプロジェクトの名前。projects.list を読めていない間（オフラインを含む）に使う。
// 出している行が変わるたびに読み直す
function useStoredNames(device: ScreenIo["device"], rows: string): Names {
  const [names, setNames] = useState<Names>(NO_NAMES);
  useEffect(() => {
    if (device === null) return;
    return untilCleanup(device.readSnapshot("places", "places"), (found) => {
      const listed = found.kind === "value" ? (found.value as PlacesSnapshot).projects : [];
      setNames(new Map(listed.flatMap((p) => (p.name === undefined ? [] : [[p.project_id, p.name] as const]))));
    });
  }, [device, rows]);
  return names;
}

// 確定待ちの対象の ID。端末のデータを使えないときは無い。出している行が変わるたびに読み直す
function usePendingTargets(device: ScreenIo["device"], rows: string): ReadonlySet<string> {
  const [targets, setTargets] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (device === null) return;
    return untilCleanup(device.pending(), (found) => setTargets(new Set(found)));
  }, [device, rows]);
  return targets;
}

// 既読にする。同じ行を押し直しても送り直さないよう、既読にした通知を覚える。
// 失敗した通知は忘れ、次に選んだときに送り直す。送る列に置いた後に断られた件は、端末のデータの拒否の知らせで分かる
function useMarkRead(writer: ReturnType<typeof useWriter>, device: ScreenIo["device"], unread: ReadonlyMap<string, readonly string[]>): (targetId: string) => void {
  const marked = useRef(new Set<string>());
  return (targetId) => {
    const sending = (unread.get(targetId) ?? []).filter((id) => !marked.current.has(id) || (device !== null && device.takeRejection(id) !== null));
    if (sending.length === 0) return;
    for (const id of sending) marked.current.add(id);
    void writer.submitAll("notices.mark_read", sending.map((id) => ({ ids: { notice_id: id } }))).then((outcomes) => {
      for (const [at, { kind }] of outcomes.entries()) if (kind !== "confirmed" && kind !== "queued") marked.current.delete(sending[at]!);
    });
  };
}

// 選んだ行。読み直しで一覧から外れても、書いている途中の答えを消さないよう、承認は開いたままにする
function useSelected(all: readonly Entry[], search: string): { selectedKey: string | null; selected: Entry | null } {
  const asked = new URLSearchParams(search).get("item");
  // まとめた依頼の通知やリンクから開いたときは、まとめた行を選ぶ
  const found = all.find((entry) => entry.key === asked || (asked !== null && entry.twins.includes(asked))) ?? null;
  const last = useRef<{ asked: string | null; entry: Entry } | null>(null);
  if (found !== null) last.current = { asked, entry: found };
  const selected = found ?? (last.current?.asked === asked && last.current?.entry.approval !== null ? last.current.entry : null);
  return { selectedKey: selected?.key ?? asked, selected };
}

// 選ぶ行を変えた検索の文字列。前の行の詳細のタブと出来事の指定は外す
function itemSearch(search: string, key: string | null): string {
  const params = new URLSearchParams(search);
  for (const name of ["item", "tab", "ev"]) params.delete(name);
  if (key !== null) params.set("item", key);
  return params.size === 0 ? "" : `?${params}`;
}

type StateBodyInput = {
  denied: boolean;
  read: { kind: string; reload: () => void };
  /** 出す行が 1 つも無い */
  empty: boolean;
  /** 読めたか写しがある */
  cached: boolean;
  /** 読めていないプロジェクトが無く、枠の一覧を読めて、行を選んでいない */
  quiet: boolean;
};

// 行の一覧の代わりに出す様子。一覧を出すなら null
function stateBodyOf({ denied, read, empty, cached, quiet }: StateBodyInput): ReactNode | null {
  if (denied) return <EmptyState kind="notFound" nextTo="/" />;
  if (empty && read.kind === "loading") return <Loading />;
  if (empty && read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "held") return <EmptyState kind="notFound" nextTo="/" />;
  if (empty && !cached) return <EmptyState kind="offlineNotCached" nextTo="/" />;
  if (empty && quiet) return <EmptyState kind="empty" nextTo="/" />;
  return null;
}

type ApprovalsFiltersProps = {
  kinds: readonly BellKind[];
  kind: string;
  onKind: (value: string) => void;
  projectIds: readonly string[];
  project: string;
  names: ReadonlyMap<string, string>;
  onProject: (value: string) => void;
};

// 種類とプロジェクトの絞り込み。選べるものが 2 つ以上あるときだけ出す
function ApprovalsFilters({ kinds, kind, onKind, projectIds, project, names, onProject }: ApprovalsFiltersProps) {
  const { t } = useI18n();
  return (
    <>
      {kinds.length > 1 ? (
        <SelectField
          label={t("screens.approvals.actions.filterKind")}
          value={kind}
          options={[{ value: "", label: t("screens.approvals.items.allProjects") }, ...kinds.map((name) => ({ value: name, label: t(KIND_KEYS[name]) }))]}
          onChange={onKind}
        />
      ) : null}
      {projectIds.length > 1 ? (
        <SelectField
          label={t("screens.approvals.actions.filter")}
          value={project}
          options={[
            { value: "", label: t("screens.approvals.items.allProjects") },
            ...projectIds.map((id) => ({ value: id, label: names.get(id)! })),
          ]}
          onChange={onProject}
        />
      ) : null}
    </>
  );
}

/**
 * 形に合わず、依頼にできない質問と検証依頼。1 件を 1 行で出す（docs/nd-factory/detail/decisions.md の「形に合わない質問の知らせ」）。
 * 人は答えられないので、行にも件数にも入れない
 */
export function MalformedAsks() {
  const { t } = useI18n();
  const { machines, containers } = useContext(SessionFeedContext);
  // malformed_asks は、この項目ができる前に端末へ置いた写しには無い
  const asks = machines.flatMap(({ machine_id, malformed_asks }) => (malformed_asks ?? []).map((ask) => ({ ...ask, machine_id })));
  return asks.map(({ machine_id, container_id, question_id, kind, fields }, index) => (
    <p key={JSON.stringify([container_id, question_id, kind, fields, index])} className="nd-note" role="status" data-malformed-ask="">
      {t(`screens.approvals.states.malformed.${kind}`, {
        id: question_id ?? t("screens.approvals.states.malformed.noId"),
        fields: fields.join(", "),
        session: containers.find((c) => c.machine_id === machine_id && c.session_id === container_id)?.name ?? container_id,
      })}
    </p>
  ));
}

/** 一覧の上の知らせ。読み直しの失敗と、読めないプロジェクトの数 */
export function ApprovalsNotices({ failedAt, unreadProjects }: { failedAt: number | null; unreadProjects: number }) {
  const { t } = useI18n();
  return (
    <>
      {failedAt !== null ? <ReloadFailedNotice at={failedAt} /> : null}
      {unreadProjects > 0 ? (
        <p className="nd-note" role="status" data-unread-projects="">
          {t("screens.approvals.states.unreadProjects", { count: unreadProjects })}
        </p>
      ) : null}
    </>
  );
}

/** 行の題。題が無ければ最初の質問の文、それも無ければ種類の既定の題 */
export function entryTitle(entry: Entry, questions: ReadonlyMap<string, readonly AskedQuestion[]>, { t, locale }: Pick<I18n, "t" | "locale">): string {
  const about = entry.item?.about;
  if (about?.type === "connector") {
    const { service, operation } = confirmationNames(about.confirmation, locale);
    return t("screens.approvals.titles.connector", { service, operation });
  }
  if (about?.type === "auth") {
    const { request } = about;
    return t(request.connection_id === null ? "screens.approvals.titles.authFirst" : "screens.approvals.titles.auth", { service: serviceNameOf(request, locale) });
  }
  if (entry.title !== null) return approvalTitle({ title: entry.title, reasked: entry.reasked }, t);
  return questions.get(entry.key)?.[0]?.questions[0]?.question ?? t(`screens.approvals.titles.${entry.kind}`);
}

// 読めなかったプロジェクトの数。行を読めていなければ 0
const unreadProjectsOf = (read: ReadState<ApprovalRow[]>): number => (read.kind === "rows" ? (read.unreadProjects ?? 0) : 0);

type WaitingListInput = {
  client: RouteClient<"R16">;
  io: ScreenIo;
  projects: ProjectsSource;
  // 新しい版への切り替えで絞り込みを残すときの名前。同時に描くサイドバーとパネルで分ける
  keep: string;
};

type Answered = ReadonlyMap<string, string>;

/** 答えた行。承認待ちの詳細で答えた行を、サイドバーの一覧が読み直しを待たずに外すよう、枠が 1 つ持つ */
export const AnsweredContext = createContext<[Answered, (next: Answered) => void] | null>(null);

/** 承認待ちの一覧の読み出し・並び・絞り込み。選んだ行の材料と 640 px 未満の一覧（approvals.tsx）と、サイドバー（WaitingSide）が同じものを使う */
export function useWaitingList({ client, io, projects, keep }: WaitingListInput) {
  const { t, locale } = useI18n();
  const { names: listedNames, denied, check } = useProjects(projects);
  const [only, setOnly] = useKeptState(`${keep}-filter`, "");
  const [onlyKind, setOnlyKind] = useKeptState(`${keep}-kind`, "");

  const spec = useMemo(
    (): ReadSpec<"R16", ApprovalRow[]> => ({
      reads: [{ op: "approvals.list", item: { state: "waiting" }, perProject: { kind: "approvals-list", prefix: "waiting" } }],
      perProject: { projects: check },
      offline: "readable",
      returnTo: "/approvals",
      select: (parts) => rowsOf(parts, "approvals.list"),
    }),
    [check],
  );
  const noticeSpec = useMemo(
    (): ReadSpec<"R16", NoticeRow[]> => ({
      reads: [{ op: "notices.list", item: { limit: 100 }, pages: "first" }],
      snapshot: { kind: "notices", targetId: "all" },
      offline: "readable",
      returnTo: "/approvals",
      select: (parts) => rowsOf(parts, "notices.list"),
    }),
    [],
  );

  const read = useScreenRead(spec, client, io);
  const noticeRead = useScreenRead(noticeSpec, client, io);
  useShownReload(read.reload, io);
  useShownReload(noticeRead.reload, io);
  const writer = useWriter(client, io, { returnTo: "/approvals" });

  const unread = unreadOf(valueOf(noticeRead) ?? []);
  const markRead = useMarkRead(writer, io.device, unread);

  const feed = useContext(SessionFeedContext);
  // 枠が 5 秒ごとに読む値で、承認待ちが変わったと分かったら、間隔を待たずに読み直す
  useReloadOnMark(feed.approvalsMark, read.reload);
  const { search } = usePlace();
  const value = valueOf(read);
  const items = feed.bell ?? [];
  // 答えた行。読み直すまでの間、承認と一覧から外した実行は出さず、標準の質問は送ったことを添える
  const own = useState<Answered>(new Map());
  const [answered, setAnswered] = useContext(AnsweredContext) ?? own;
  const { all, waiting, others, unconfirmed } = entriesOf(value ?? [], items, feed, answered);
  const questions = useAskedQuestions(client, io, items);
  const pending = usePendingTargets(io.device, all.map((entry) => entry.key).join());
  const unreadProjects = unreadProjectsOf(read);

  const storedNames = useStoredNames(io.device, all.map((entry) => entry.projectId).join());
  const names = listedNames ?? storedNames;
  // 読めないプロジェクトは、ID も出さない
  const projectOf = ({ projectId, repositories }: Origin): ShownProject => {
    if (projectId === null) return { name: { kind: "none" }, repositories };
    const text = projectId === undefined ? undefined : names.get(projectId);
    if (text !== undefined) return { name: { kind: "named", text }, repositories };
    return { name: { kind: projectId !== undefined && listedNames === null && read.kind === "loading" ? "loading" : "unread" }, repositories };
  };

  const { shownIds, filter, kinds, kind, within } = filtersOf(all, names, only, onlyKind);
  const { selectedKey, selected } = useSelected(all, search);
  const hrefOf = (key: string | null): string => itemSearch(search, key);
  const textOf = (entry: Entry): string => entryTitle(entry, questions, { t, locale });
  return {
    read,
    feed,
    failedAt: read.kind === "rows" ? read.failedAt : null,
    unreadProjects,
    shownWaiting: within(waiting),
    shownOthers: within(others),
    shownUnconfirmed: within(unconfirmed),
    questions,
    answered,
    setAnswered,
    selectedKey,
    selected,
    hrefOf,
    textOf,
    projectOf,
    projectOfApproval: (approval: Pick<ApprovalRow, "project_id" | "gate" | "issues" | "place">) => projectOf(originOfApproval(approval.project_id, approval)),
    // 行の一覧の代わりに出す様子。一覧を出すなら null。1 行も無く読み漏れも無ければ、quiet のときだけ空の状態を出す
    stateBody: (quiet: boolean) => stateBodyOf({ denied, read, empty: all.length === 0, cached: value !== null, quiet: quiet && unreadProjects === 0 && feed.bell !== null }),
    filters: { kinds, kind, onKind: setOnlyKind, projectIds: shownIds, project: filter, names, onProject: setOnly },
    rowOf: (entry: Entry, onOpen?: () => void) => (
      <WaitingRow
        key={entry.key}
        entry={entry}
        text={textOf(entry)}
        project={projectOf(entry.origin)}
        unread={entry.approval !== null && unread.has(entry.approval.id)}
        pending={entry.approval !== null && pending.has(entry.approval.id)}
        answered={isAnsweredIn(answered, entry)}
        nowMs={io.clock.epochMs()}
        halt={<SessionHaltNotes client={client} io={io} sessions={entry.askedBy} returnTo="/approvals" />}
        to={hrefOf(entry.key)}
        current={entry.key === selectedKey}
        onOpen={() => {
          onOpen?.();
          if (entry.approval !== null) markRead(entry.approval.id);
        }}
      />
    ),
  };
}

type WaitingListProps = { list: ReturnType<typeof useWaitingList>; onOpen?: () => void };

/** 絞り込みと行。自分の答えを待つもの、ほかの人の答えを待つもの、確かめられない依頼の順に出す */
export function WaitingList({ list, onOpen }: WaitingListProps) {
  const { t } = useI18n();
  const { read, feed, shownWaiting, shownOthers, shownUnconfirmed, rowOf } = list;
  return (
    <>
      {read.kind === "error" ? <ErrorNotice code="unavailable" onRetry={read.reload} /> : null}
      <ApprovalsFilters {...list.filters} />
      <section aria-label={t("screens.approvals.items.waiting")} data-section="waiting">
        <h2>{t("screens.approvals.items.waiting")}</h2>
        {/* 枠の一覧を読めていない間は、0 件と言わない */}
        {feed.bell === null ? <p className="nd-note">{t(feed.kind === "loading" ? "common.loading" : "frame.bell.unreadList")}</p> : shownWaiting.length === 0 ? <p>{t("screens.approvals.empty.waiting")}</p> : null}
        {shownWaiting.length === 0 ? null : <ul className="nd-queue">{shownWaiting.map((entry) => rowOf(entry, onOpen))}</ul>}
      </section>
      {shownOthers.length === 0 ? null : (
        <section aria-label={t("screens.approvals.items.others")} data-section="others">
          <h2>{t("screens.approvals.items.others")}</h2>
          <ul className="nd-queue">{shownOthers.map((entry) => rowOf(entry, onOpen))}</ul>
        </section>
      )}
      {shownUnconfirmed.length === 0 ? null : (
        <section aria-label={t("screens.approvals.items.unconfirmed")} data-section="unconfirmed">
          <h2>{t("screens.approvals.items.unconfirmed")}</h2>
          <p className="nd-note">{t("screens.approvals.unconfirmed.note")}</p>
          <ul className="nd-queue">{shownUnconfirmed.map((entry) => rowOf(entry, onOpen))}</ul>
        </section>
      )}
    </>
  );
}

/** サイドバーに出す承認待ちの一覧。行を押すと、材料を承認待ちの詳細（640 px 未満ではページ）に開く。題はサイドバーが出す */
export function WaitingSide(props: Omit<WaitingListInput, "keep">) {
  const list = useWaitingList({ ...props, keep: "approvals-side" });
  const empty = list.stateBody(true) !== null;
  return (
    <>
      <ApprovalsNotices failedAt={list.failedAt} unreadProjects={list.unreadProjects} />
      <MalformedAsks />
      {/* 0 件でも、会話から離れるリンクのある空の状態は出さず、節の中の 1 行で伝える */}
      {list.stateBody(false) ?? (
        <div data-state={empty ? "empty" : "rows"}>
          <WaitingList list={list} />
        </div>
      )}
    </>
  );
}

// 行の補い。どこで待っているか・同じ承認を待つ依頼の数・対象の Issue・待っている時間・かかる時間のうち、分かるものだけを出す
function RowNotes({ entry, nowMs }: { entry: Entry; nowMs: number }) {
  const { t, locale, timeZone } = useI18n();
  const { item } = entry;
  return (
    <>
      {item === null || item.machine === null ? null : (
        <span className="nd-note">
          {item.session === null ? null : `${item.session} ・ `}
          <span className="nd-machine-name" data-part="machine">
            {item.machine}
          </span>
        </span>
      )}
      {entry.twins.length === 0 ? null : (
        <span className="nd-note" data-part="twins">
          {t("screens.approvals.items.sharedBy", { count: entry.twins.length + 1 })}
        </span>
      )}
      {entry.issues.length === 0 ? null : <span className="nd-note">{entry.issues.join(" ")}</span>}
      {entry.since === null ? null : (
        <span className="nd-note">
          <time dateTime={entry.since}>{t("screens.approvals.items.waitingFor", { time: formatElapsed(entry.since, nowMs, { locale, timeZone }) })}</time>
        </span>
      )}
      {entry.estimate === null ? null : (
        <span className="nd-note" data-part="estimate">
          {t("screens.approvals.items.estimate", { text: entry.estimate })}
        </span>
      )}
    </>
  );
}

type WaitingRowProps = { entry: Entry; text: string; project: ShownProject; unread: boolean; pending: boolean; answered: boolean; nowMs: number; halt: ReactNode; to: string; current: boolean; onOpen: () => void };

// 行の全体をリンクにする。行のどこを押しても、材料と答えの欄を開く。ダブルクリックでは、開いた詳細のタブを固定する
function WaitingRow({ entry, text, project, unread, pending, answered, nowMs, halt, to, current, onOpen }: WaitingRowProps) {
  const { t } = useI18n();
  const dock = useContext(PanelDockContext);
  return (
    <li data-row={entry.approval?.id ?? entry.key}>
      <SearchLink className="nd-queue-row" search={to} onClick={onOpen} onDoubleClick={() => dock?.pinPanel(detailPanelId(entry.key))} aria-current={current ? "true" : undefined}>
        <ProjectName project={project} />
        {unread ? (
          <span className="nd-unread" data-unread="">
            <span aria-hidden="true">●</span>
            {t("screens.approvals.items.unread")}
          </span>
        ) : null}
        <StatusBadge {...entry.badge} />
        {entry.hold === null ? null : <HoldBadge hold={entry.hold} />}
        <span data-part="question">{text}</span>
        <RowNotes entry={entry} nowMs={nowMs} />
        {pending ? <StatusBadge tone="pending" labelKey="pending.waiting" /> : null}
        {answered ? <StatusBadge tone="pending" labelKey="screens.approvals.items.sent" /> : null}
        {entry.organizer === null ? null : <span className="nd-note">{t("screens.approvals.items.organizer", { title: entry.organizer })}</span>}
        <span className="nd-note nd-waiting-blocks" data-part="blocks">
          {entry.unconfirmed !== null ? <UnconfirmedReasons unconfirmed={entry.unconfirmed} /> : t(entry.hold === null ? entry.blocks : holdReasonKey(entry.hold))}
        </span>
      </SearchLink>
      {/* 行の全体がリンクなので、次の一手はその外に置く */}
      {entry.hold === null || entry.projectId === null ? null : <HoldNext hold={entry.hold} projectId={entry.projectId} />}
      {halt}
    </li>
  );
}
