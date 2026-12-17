import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { ListRow, PagesRead, RouteClient, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatElapsed } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import type { PlacesSnapshot } from "../offline/sync.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { useKeptState } from "../sw/kept-state.ts";
import { SelectField } from "../ui/select-field.tsx";
import { Button } from "../ui/button.tsx";
import { PaneDivider } from "../ui/side-divider.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { approvalKey, BELL_KINDS, type BellItem, type BellKind, bySince } from "./frame/bell-items.ts";
import { usePanelWidth } from "./local/panel-width.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { GATE_KEYS } from "./shared/approval-material.tsx";
import { isInputRefused } from "./shared/dev-container-input.tsx";
import type { ProjectsCheck, ReadSpec } from "./shared/read.ts";
import { useScreenRead, valueOf } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useWriter } from "./shared/use-writer.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";
import { ApprovalWaiting, ConversationLink, ItemWaiting, useAskedQuestions } from "./waiting-detail.tsx";

// R16 承認待ち・問い合わせ。自分の答えを待つものを、すべてのセッションとプロジェクトから 1 か所に集め、その場で答える
// （docs/nd-factory/detail/web-routes.md の「承認待ち・問い合わせ」）。承認と `ndf ask` の質問はこの画面がプロジェクトごとに読み
// （読めなかったプロジェクトは数だけを出す）、ほかの種類は枠が読んだ一覧（入口の件数と同じ値）を使う

/** 種類の文言と色 */
const KIND_KEYS = {
  approval: "frame.bell.kinds.approval",
  question: "frame.bell.kinds.question",
  permission: "frame.bell.kinds.permission",
  browser: "frame.bell.kinds.browser",
  failure: "frame.bell.kinds.failure",
  interrupted: "frame.bell.kinds.interrupted",
  login: "frame.bell.kinds.login",
} as const satisfies Record<BellKind, MessageKey>;

const KIND_TONES = { approval: "waiting", question: "waiting", permission: "waiting", browser: "waiting", failure: "failed", interrupted: "stopped", login: "failed" } as const satisfies Record<BellKind, string>;

// 見られるプロジェクトの読み出し（projects.list の全ページ）。枠の操作なので、組み立てが渡す
export type ProjectsSource = () => Promise<PagesRead<ListRow<"projects.list">>>;

export type ApprovalsScreenProps = RouteScreenProps<"R16"> & { projects: ProjectsSource };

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

/** 一覧の 1 行。承認の依頼は、この画面の読み出しと枠が読んだ一覧のどちらか先に読めた方から作る */
type Entry = {
  key: string;
  kind: BellKind;
  badge: StatusBadgeProps;
  // 問いの 1 文。無ければ、読めた質問の文か、種類ごとの文を出す
  title: string | null;
  blocks: MessageKey;
  issues: readonly string[];
  projectId: string | null;
  since: string | null;
  // 同じ鍵の中身が替わったかを見る値。答えた後に、読み直す前の古い行だけを外す
  mark: string;
  approval: { id: string; projectId: string } | null;
  organizer: string | null;
  // 自分の PC で待っているもの。ほかの人の PC のものと、会話に結び付かない承認は null
  item: BellItem | null;
};

// 右のパネル。一覧との境目の分割線が幅を変える
const DETAIL_ID = "waiting-detail";

const BLOCK_KEYS = {
  design: "screens.approvals.blocks.design",
  merge: "screens.approvals.blocks.merge",
  release: "screens.approvals.blocks.release",
  release_pull: "screens.approvals.blocks.releasePull",
  other: "screens.approvals.blocks.other",
  issue_request: "screens.approvals.blocks.issueRequest",
  ask: "screens.approvals.blocks.ask",
} as const satisfies Record<ApprovalRow["gate"], MessageKey>;

const entryOfApproval = (row: ApprovalRow, item: BellItem | null): Entry => ({
  key: approvalKey(row.approval_id),
  kind: row.gate === "ask" ? "question" : "approval",
  badge: { tone: "waiting", labelKey: GATE_KEYS[row.gate] },
  title: row.title,
  blocks: BLOCK_KEYS[row.gate],
  issues: row.issues,
  projectId: row.project_id,
  since: row.waiting_since,
  mark: String(row.version),
  approval: { id: row.approval_id, projectId: row.project_id },
  organizer: row.organizer_title,
  item,
});

const isRun = (about: BellItem["about"]) => about.type === "failure" || about.type === "interrupted";

function entryOfItem(item: BellItem, containerProject: (containerId: string | undefined) => string | null): Entry {
  const { about } = item;
  const base = { key: item.key, kind: item.kind, title: item.title, since: item.since, organizer: null, item };
  if (about.type === "approval") {
    const { gate, issues, projectId, approvalId, version } = about;
    return { ...base, badge: { tone: "waiting", labelKey: GATE_KEYS[gate] }, blocks: BLOCK_KEYS[gate], issues, projectId, mark: String(version), approval: { id: approvalId, projectId } };
  }
  return {
    ...base,
    badge: { tone: KIND_TONES[item.kind], labelKey: KIND_KEYS[item.kind] },
    blocks: `screens.approvals.blocks.${about.type}`,
    issues: [],
    projectId: containerProject(item.place?.container_id),
    // 実行の無い項目（リリースの失敗など）は、止まった時刻が同じでも理由が変われば新しい失敗なので、理由も含める
    mark: about.type === "question" ? about.openQuestions.join() : isRun(about) ? [item.since ?? "", about.item?.reason ?? ""].join("\n") : "",
    approval: null,
  };
}

type Names = ReadonlyMap<string, string>;

function ProjectName({ names, id }: { names: Names; id: string }) {
  const name = names.get(id);
  return name === undefined ? null : <span className="nd-note">{name}</span>;
}

// 行の全体をリンクにする。行のどこを押しても、右に材料と答えの欄を開く
function Row({ id, to, current, onOpen, children }: { id: string; to: string; current: boolean; onOpen: () => void; children: ReactNode }) {
  return (
    <li data-row={id}>
      <Link className="nd-queue-row" to={{ search: to }} onClick={onOpen} aria-current={current ? "true" : undefined}>
        {children}
      </Link>
    </li>
  );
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
function useStoredNames(device: ApprovalsScreenProps["io"]["device"], rows: string): Names {
  const [names, setNames] = useState<Names>(NO_NAMES);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.readSnapshot("places", "places").then(
      (found) => {
        if (!alive) return;
        const listed = found.kind === "value" ? (found.value as PlacesSnapshot).projects : [];
        setNames(new Map(listed.flatMap((p) => (p.name === undefined ? [] : [[p.project_id, p.name] as const]))));
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device, rows]);
  return names;
}

// 確定待ちの対象の ID。端末のデータを使えないときは無い。出している行が変わるたびに読み直す
function usePendingTargets(device: ApprovalsScreenProps["io"]["device"], rows: string): ReadonlySet<string> {
  const [targets, setTargets] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.pending().then(
      (found) => {
        if (alive) setTargets(new Set(found));
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device, rows]);
  return targets;
}

export function ApprovalsScreen({ client, io, frame, projects }: ApprovalsScreenProps) {
  const { t, locale, timeZone } = useI18n();
  const { names: listedNames, denied, check } = useProjects(projects);
  const [only, setOnly] = useKeptState("approvals-filter", "");
  const [onlyKind, setOnlyKind] = useKeptState("approvals-kind", "");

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

  const read = useScreenRead(spec, client as RouteClient<"R16">, io);
  const noticeRead = useScreenRead(noticeSpec, client, io);
  useVisibleReload(read.reload, io);
  useVisibleReload(noticeRead.reload, io);
  const writer = useWriter(client, io, { returnTo: "/approvals" });

  const notices: readonly NoticeRow[] = valueOf(noticeRead) ?? [];
  const unread = new Map<string, string[]>();
  for (const n of notices) if (n.read_at === null) unread.set(n.target_id, [...(unread.get(n.target_id) ?? []), n.notice_id]);
  // 既読にした通知。同じ行を押し直しても送り直さない
  const marked = useRef(new Set<string>());
  const open = (targetId: string) => {
    for (const noticeId of unread.get(targetId) ?? []) {
      if (marked.current.has(noticeId)) continue;
      marked.current.add(noticeId);
      void writer.submit("notices.mark_read", undefined, { ids: { notice_id: noticeId } });
    }
  };

  const feed = useContext(SessionFeedContext);
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const value = valueOf(read);
  const items = feed.bell ?? [];
  const itemOf = new Map(items.map((item) => [item.key, item]));
  const containerProject = (id: string | undefined) => feed.containers.find((c) => c.session_id === id)?.project_id ?? null;
  // 答えた行。読み直すまでの間、承認と一覧から外した実行は出さず、標準の質問は送ったことを添える
  const [answered, setAnswered] = useState<ReadonlyMap<string, string>>(new Map());
  const isAnswered = (entry: Entry) => answered.get(entry.key) === entry.mark;
  // 画面から答えられない開発コンテナのものは、入口の件数と同じく並べない
  const isRefused = ({ place }: ApprovalRow) => place !== null && isInputRefused(feed.machines.find((m) => m.machine_id === place.machine_id), place.container_id);
  const rows = (value ?? []).filter((r) => r.state === "waiting" && !isRefused(r)).map((r) => entryOfApproval(r, itemOf.get(approvalKey(r.approval_id)) ?? null));
  const listed = new Set(rows.map((entry) => entry.key));
  const all = [...rows, ...items.filter((item) => !listed.has(item.key)).map((item) => entryOfItem(item, containerProject))]
    .filter((entry) => entry.kind === "question" && entry.approval === null ? true : !isAnswered(entry))
    .sort(bySince);
  // 置き場は、PC を登録した本人にだけ返る。ほかの人の PC で待つ承認は、読めるが答えられないので、件数に数えず別の節に出す
  const owned = new Set((value ?? []).filter((r) => r.place !== null).map((r) => approvalKey(r.approval_id)));
  const waiting = all.filter((entry) => entry.item !== null || owned.has(entry.key));
  const others = all.filter((entry) => entry.item === null && !owned.has(entry.key));
  const questions = useAskedQuestions(client, io, items);
  const pending = usePendingTargets(io.device, all.map((entry) => entry.key).join());
  const unreadProjects = read.kind === "rows" ? (read.unreadProjects ?? 0) : 0;

  const storedNames = useStoredNames(io.device, all.map((entry) => entry.projectId).join());
  const names = listedNames ?? storedNames;

  // 絞り込みの選択肢は、行のあるプロジェクトと種類だけにする。読めなかったプロジェクトの名前を出さない
  const shownIds = [...new Set(all.flatMap((entry) => entry.projectId ?? []))].filter((id) => names.has(id));
  const filter = shownIds.includes(only) ? only : "";
  const kinds = BELL_KINDS.filter((kind) => all.some((entry) => entry.kind === kind));
  const kind = kinds.find((name) => name === onlyKind) ?? "";
  const within = (entries: readonly Entry[]) => entries.filter((entry) => (filter === "" || entry.projectId === filter) && (kind === "" || entry.kind === kind));
  const shownWaiting = within(waiting);
  const shownOthers = within(others);

  // 選んだ行。読み直しで一覧から外れても、書いている途中の答えを消さないよう、承認は開いたままにする
  const selectedKey = new URLSearchParams(search).get("item");
  const found = all.find((entry) => entry.key === selectedKey) ?? null;
  const last = useRef<Entry | null>(null);
  if (found !== null) last.current = found;
  const selected = found ?? (last.current?.key === selectedKey && last.current?.approval !== null ? last.current : null);
  const hrefOf = (key: string | null): string => {
    const params = new URLSearchParams(search);
    for (const name of ["item", "tab", "ev"]) params.delete(name);
    if (key !== null) params.set("item", key);
    return params.size === 0 ? "" : `?${params}`;
  };
  const textOf = (entry: Entry): string =>
    entry.title ?? questions.get(entry.key)?.[0]?.questions[0]?.question ?? t(`screens.approvals.titles.${entry.kind}`);
  const [notice, setNotice] = useState<string | null>(null);
  // 答えたら、次の行へ進む。下に無ければ上の行、どちらも無ければ一覧に戻る
  const advance = (entry: Entry, message: MessageKey) => {
    const marks = new Map(answered).set(entry.key, entry.mark);
    const index = shownWaiting.findIndex((row) => row.key === entry.key);
    const left = (row: Entry | undefined) => row !== undefined && row.key !== entry.key && marks.get(row.key) !== row.mark;
    const next = index < 0 ? undefined : (shownWaiting.slice(index + 1).find(left) ?? shownWaiting.slice(0, index).findLast(left));
    setAnswered(marks);
    setNotice(t(message, { title: textOf(entry) }));
    read.reload();
    feed.reload();
    void navigate({ pathname, search: hrefOf(next?.key ?? null) }, { replace: true });
  };
  const detail = useRef<HTMLElement>(null);
  const detailWidth = usePanelWidth()("waiting");
  const opened = selected?.key ?? null;
  // 選んだ行の材料へフォーカスを移す。狭い幅では一覧と入れ替わるので、頭から見せる
  useEffect(() => {
    if (opened === null) return;
    detail.current?.focus({ preventScroll: true });
    detail.current?.scrollIntoView?.({ block: "start" });
  }, [opened]);

  const rowOf = (entry: Entry) => (
    <Row
      key={entry.key}
      id={entry.approval?.id ?? entry.key}
      to={hrefOf(entry.key)}
      current={entry.key === selectedKey}
      onOpen={() => {
        setNotice(null);
        if (entry.approval !== null) open(entry.approval.id);
      }}
    >
      {entry.approval !== null && unread.has(entry.approval.id) ? (
        <span className="nd-unread" data-unread="">
          <span aria-hidden="true">●</span>
          {t("screens.approvals.items.unread")}
        </span>
      ) : null}
      <StatusBadge {...entry.badge} />
      <span data-part="question">{textOf(entry)}</span>
      {entry.item === null ? null : (
        <span className="nd-note">{entry.item.session === null ? entry.item.machine : t("frame.bell.where", { session: entry.item.session, machine: entry.item.machine })}</span>
      )}
      {entry.projectId === null ? null : <ProjectName names={names} id={entry.projectId} />}
      {entry.issues.length === 0 ? null : <span className="nd-note">{entry.issues.join(" ")}</span>}
      {entry.since === null ? null : (
        <span className="nd-note">
          <time dateTime={entry.since}>
            {t("screens.approvals.items.waitingFor", { time: formatElapsed(entry.since, io.clock.epochMs(), { locale, timeZone }) })}
          </time>
        </span>
      )}
      {entry.approval !== null && pending.has(entry.approval.id) ? <StatusBadge tone="pending" labelKey="pending.waiting" /> : null}
      {isAnswered(entry) ? <StatusBadge tone="pending" labelKey="screens.approvals.items.sent" /> : null}
      {entry.organizer === null ? null : <span className="nd-note">{t("screens.approvals.items.organizer", { title: entry.organizer })}</span>}
      <span className="nd-note nd-waiting-blocks" data-part="blocks">
        {t(entry.blocks)}
      </span>
    </Row>
  );

  let body;
  if (denied) body = <EmptyState kind="notFound" nextTo="/" />;
  else if (all.length === 0 && read.kind === "loading") body = <Loading />;
  else if (all.length === 0 && read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (all.length === 0 && value === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (all.length === 0 && unreadProjects === 0 && feed.bell !== null && selectedKey === null) {
    body = <EmptyState kind="empty" nextTo="/" />;
  } else {
    body = (
      <div className="nd-waiting" data-state="rows" data-selected={selectedKey !== null}>
        <div className="nd-waiting-list">
        {read.kind === "error" ? <ErrorNotice code="unavailable" onRetry={read.reload} /> : null}
        {kinds.length > 1 ? (
          <SelectField
            label={t("screens.approvals.actions.filterKind")}
            value={kind}
            options={[{ value: "", label: t("screens.approvals.items.allProjects") }, ...kinds.map((name) => ({ value: name, label: t(KIND_KEYS[name]) }))]}
            onChange={setOnlyKind}
          />
        ) : null}
        {shownIds.length > 1 ? (
          <SelectField
            label={t("screens.approvals.actions.filter")}
            value={filter}
            options={[
              { value: "", label: t("screens.approvals.items.allProjects") },
              ...shownIds.map((id) => ({ value: id, label: names.get(id)! })),
            ]}
            onChange={setOnly}
          />
        ) : null}
        <section aria-label={t("screens.approvals.items.waiting")} data-section="waiting">
          <h2>{t("screens.approvals.items.waiting")}</h2>
          {/* 枠の一覧を読めていない間は、0 件と言わない */}
          {feed.bell === null ? <p className="nd-note">{t(feed.kind === "loading" ? "common.loading" : "frame.bell.unreadList")}</p> : shownWaiting.length === 0 ? <p>{t("screens.approvals.empty.waiting")}</p> : null}
          {shownWaiting.length === 0 ? null : <ul className="nd-queue">{shownWaiting.map(rowOf)}</ul>}
        </section>
        {shownOthers.length === 0 ? null : (
          <section aria-label={t("screens.approvals.items.others")} data-section="others">
            <h2>{t("screens.approvals.items.others")}</h2>
            <ul className="nd-queue">{shownOthers.map(rowOf)}</ul>
          </section>
        )}
        </div>
        {selectedKey === null ? null : (
          // 一覧との境目。幅は ui.css が 1024 px 以上で使い、狭い幅では一覧と入れ替えるので出さない
          <PaneDivider {...detailWidth} controls={DETAIL_ID} labelKey="screens.approvals.detail.resize" widthVar="--nd-waiting-width" />
        )}
        {selectedKey === null ? null : (
          <section ref={detail} id={DETAIL_ID} tabIndex={-1} className="nd-waiting-detail" aria-label={selected === null ? t("screens.approvals.detail.gone") : textOf(selected)} data-part="detail">
            <p className="nd-waiting-back">
              <Link className="nd-link-block" to={{ search: hrefOf(null) }}>
                {t("screens.approvals.detail.back")}
              </Link>
            </p>
            {selected === null ? (
              // 読めていない間は、もう待っていないと言わない
              <p>{t(feed.bell === null || read.kind === "loading" ? "common.loading" : "screens.approvals.detail.gone")}</p>
            ) : (
              <div key={selected.key}>
                {/* 承認の依頼は、資料が自分の題を見出しに出す */}
                {selected.approval === null ? <h2>{textOf(selected)}</h2> : null}
                <p className="nd-note">{t(selected.blocks)}</p>
                {selected.approval !== null ? (
                  <ApprovalWaiting
                    client={client}
                    io={io}
                    frame={frame}
                    approvalId={selected.approval.id}
                    projectId={selected.approval.projectId}
                    onSettled={() => advance(selected, "screens.approvals.notes.answered")}
                  />
                ) : selected.item !== null ? (
                  <ItemWaiting client={client} io={io} item={selected.item} asked={questions.get(selected.key) ?? []} onSent={() => advance(selected, "screens.approvals.notes.sent")} onDismissed={() => advance(selected, "screens.approvals.notes.dismissed")} />
                ) : null}
                <ConversationLink place={selected.item?.place ?? null} />
              </div>
            )}
          </section>
        )}
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.approvals.title")} />
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {unreadProjects > 0 ? (
        <p className="nd-note" role="status" data-unread-projects="">
          {t("screens.approvals.states.unreadProjects", { count: unreadProjects })}
        </p>
      ) : null}
      {notice === null ? null : (
        <p className="nd-note" role="status" data-part="answered-notice">
          {notice}
          <Button onClick={() => setNotice(null)}>{t("common.close")}</Button>
        </p>
      )}
      {body}
    </>
  );
}
