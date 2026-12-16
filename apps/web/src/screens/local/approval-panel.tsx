import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { ApprovalBody, type ApprovalClient, useApproval } from "../shared/approval-answer.tsx";
import { GATE_KEYS } from "../shared/approval-material.tsx";
import { useNoticeRead } from "../shared/notice-read.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useVisibleReload } from "../shared/visible-reload.ts";
import { approvalKey, BELL_KINDS, type BellItem, blocksConversation, waitingPath } from "../frame/bell-items.ts";
import { KIND_KEYS } from "../frame/bell.tsx";
import { RunList, type RunRow } from "./run-list.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { isAtSession, sameRepository } from "./session-place.ts";
import { panelOfGate, withPanel } from "./side-panel.tsx";

// 会話に残す承認と質問の行・人を待つものの帯と、補助パネルの承認資料・判断資料と、キュー・実行の詳細の承認待ちの行（docs/nd-factory/detail/web-screens.md の「補助パネル」）

type LocalClient = RouteClient<"R17">;
type ApprovalRow = ListRow<"approvals.list">;
type SessionRow = ListRow<"local_sessions.list">;

export type SessionApprovals = {
  // この会話で答えを待っている承認。待ち始めた古い順
  waiting: readonly ApprovalRow[];
  // 会話に 1 行ずつ残す承認。開いている間に答えたものも、資料を読み返せるように残す
  shown: readonly ApprovalRow[];
  // 読み直す。横の資料で答えが確定したときに呼ぶ
  reload: () => void;
};

/** この会話で待っている承認を読む。承認の一覧はプロジェクトごとなので、見られるプロジェクトの分を読んでから絞る */
export function useSessionApprovals({ client, io, frame, session }: { client: LocalClient; io: ScreenIo; frame: FrameState; session: SessionRow | null }): SessionApprovals {
  const { pathname } = useLocation();
  const ids = frame.projectTeams === null ? null : [...frame.projectTeams.keys()].sort().join(" ");
  const projects = useCallback(async () => (ids === null ? { kind: "failed" as const } : { kind: "ok" as const, projectIds: ids === "" ? [] : ids.split(" ") }), [ids]);
  const spec = useMemo(
    (): ReadSpec<"R17", ApprovalRow[]> => ({
      reads: [{ op: "approvals.list", item: { state: "waiting" }, perProject: { kind: "approvals-list", prefix: "session" } }],
      perProject: { projects },
      offline: "readable",
      returnTo: pathname,
      select: (parts) => rowsOf<ApprovalRow>(parts["approvals.list"]),
    }),
    [projects, pathname],
  );
  const read = useScreenRead(spec, client, io);
  const { reload } = read;
  useVisibleReload(reload, io);
  const first = useRef(ids);
  useEffect(() => {
    if (first.current === ids) return;
    first.current = ids;
    reload();
  }, [ids, reload]);
  // 枠の一覧で承認が増減したら、次の間隔を待たずに読み直す。ほかの所で答えたものが、会話にだけ残らない
  const { bell } = useContext(SessionFeedContext);
  const listed = bell === null ? null : bell.flatMap((item) => (item.about.type === "approval" ? [item.key] : [])).join();
  const before = useRef(listed);
  useEffect(() => {
    if (before.current === listed) return;
    const known = before.current !== null;
    before.current = listed;
    if (known) reload();
  }, [listed, reload]);

  const rows = valueOf(read);
  const byId = new Map((rows ?? []).filter((row) => row.state === "waiting" && session !== null && isAtSession(row.place, session)).map((row) => [row.approval_id, row]));
  const waiting = [...byId.values()].sort((a, b) => (a.waiting_since ?? "").localeCompare(b.waiting_since ?? ""));
  const [seen, setSeen] = useState<readonly ApprovalRow[]>([]);
  const key = waiting.map((row) => row.approval_id).join();
  const latest = useRef(waiting);
  latest.current = waiting;
  useEffect(() => {
    setSeen((prev) => {
      const added = latest.current.filter((row) => !prev.some((held) => held.approval_id === row.approval_id));
      return added.length === 0 ? prev : [...prev, ...added];
    });
  }, [key]);
  return { waiting, shown: seen, reload };
}

/** 会話に流れた承認と質問。1 行ずつ残し、材料と答えの欄は「承認待ち・問い合わせ」と横の資料に置く */
export function ApprovalLines({ approvals }: { approvals: SessionApprovals }) {
  return approvals.shown.map((row) => <ApprovalLine key={row.approval_id} row={row} waiting={approvals.waiting.some((held) => held.approval_id === row.approval_id)} />);
}

function ApprovalLine({ row, waiting }: { row: ApprovalRow; waiting: boolean }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const panel = panelOfGate(row.gate);
  return (
    <section className="nd-approval-line" aria-label={t(panel === "question" ? "local.ask.card" : "local.approval.card", { title: row.title })} data-approval={row.approval_id} data-waiting={waiting}>
      <StatusBadge tone={waiting ? "waiting" : "pending"} labelKey={GATE_KEYS[row.gate]} />
      <span>{row.title}</span>
      {waiting ? null : <span className="nd-note">{t("local.approval.settled")}</span>}
      <Link className="nd-link-block" to={{ search: withPanel(search, { panel, id: row.approval_id }) }}>
        {t(panel === "question" ? "local.ask.read" : "local.approval.read")}
      </Link>
      {waiting ? (
        <Link className="nd-link-block" to={waitingPath(approvalKey(row.approval_id))}>
          {t("local.approval.openList")}
        </Link>
      ) : null}
    </section>
  );
}

/** 入力欄の上の帯。この会話で人を待っているものの件数と種類を出し、「承認待ち・問い合わせ」を開く。会話が止まっているなら、そう添える。
 * session は画面から始めたセッションか。ほかの会話には進捗の帯が無いので、承認を待つ間は進捗のパネルもここから開く */
export function WaitingBand({ approvals, items, session }: { approvals: readonly ApprovalRow[]; items: readonly BellItem[]; session: boolean }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const count = approvals.length + items.length;
  if (count === 0) return null;
  const found = new Set([...approvals.map((row) => (row.gate === "ask" ? "question" : "approval")), ...items.map((item) => item.kind)]);
  const kinds = BELL_KINDS.filter((kind) => found.has(kind)).map((kind) => t(KIND_KEYS[kind]));
  const key = count > 1 ? undefined : (items[0]?.key ?? approvalKey(approvals[0]!.approval_id));
  return (
    <p className="nd-approval-band">
      <Link to={waitingPath(key)}>{t("local.approval.band", { count, kinds: kinds.join("・") })}</Link>
      {items.some(blocksConversation) ? <span className="nd-note">{t("local.approval.bandStopped")}</span> : null}
      {session || approvals.length === 0 ? null : <Link to={{ search: withPanel(search, { panel: "queue" }) }}>{t("local.queue.band.open")}</Link>}
    </p>
  );
}

/** 承認資料と判断資料のパネルの中身。onAsk は、会話の入力欄に質問の下書きを入れる。送れない会話では null。onSettled は、答えが確定したときに呼ぶ */
export function ApprovalPanel({ client, io, frame, onAsk, onSettled }: { client: LocalClient; io: ScreenIo; frame: FrameState; onAsk: ((title: string) => void) | null; onSettled: () => void }) {
  const { search } = useLocation();
  const approvalId = new URLSearchParams(search).get("id") ?? "";
  useNoticeRead(client, io);
  return <OneApproval key={approvalId} client={client} io={io} frame={frame} approvalId={approvalId} onAsk={onAsk} onSettled={onSettled} />;
}

function OneApproval({ client, io, frame, approvalId, onAsk, onSettled }: { client: ApprovalClient; io: ScreenIo; frame: FrameState; approvalId: string; onAsk: ((title: string) => void) | null; onSettled: () => void }) {
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  const open = useApproval({ client, io, approvalId, returnTo: `${pathname}${search}`, onSettled });
  const title = open.approval?.title;
  return <ApprovalBody open={open} io={io} frame={frame} extra={onAsk === null || title === undefined ? null : <Button onClick={() => onAsk(title)}>{t("local.approval.ask")}</Button>} />;
}

function WaitingRows({ rows }: { rows: readonly ApprovalRow[] }) {
  const { t } = useI18n();
  const { search } = useLocation();
  return (
    <ul className="nd-queue">
      {rows.map((row) => (
        <li key={row.approval_id} data-row={row.approval_id}>
          <Link className="nd-queue-row" to={{ search: withPanel(search, { panel: panelOfGate(row.gate), id: row.approval_id }) }}>
            <StatusBadge tone="waiting" labelKey={GATE_KEYS[row.gate]} />
            <span>{row.title}</span>
            {row.waiting_since === null ? null : (
              <span className="nd-note">
                <TimeText iso={row.waiting_since} mode="relative" />
              </span>
            )}
            <span>{t(row.gate === "ask" ? "local.ask.read" : "local.approval.read")}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

type PanelRows = { waiting: readonly ApprovalRow[]; runs: readonly RunRow[] };

/**
 * 進捗のパネル。承認待ちの行を上に置く。queue は画面から始めたセッションのキュー（#625）で、ほかの会話では null にし、
 * 代わりに `ndf run` の実行を並べて実行の詳細への入口にする
 */
export function QueuePanel({ waiting, runs, queue }: PanelRows & { queue: ReactNode | null }) {
  const { t } = useI18n();
  const { search } = useLocation();
  return (
    <>
      {queue !== null && waiting.length === 0 ? null : (
        <section data-section="waiting">
          <h3>{t("local.approval.waiting")}</h3>
          {waiting.length === 0 ? <p className="nd-note">{t("local.approval.empty")}</p> : <WaitingRows rows={waiting} />}
        </section>
      )}
      {queue ??
        (runs.length === 0 ? null : (
          <section data-section="runs">
            <h3>{t("local.runs.title")}</h3>
            <ul className="nd-queue">
              {runs.map((run, index) => (
                <li key={`${run.repo}#${run.issue}/${index}`}>
                  <Link className="nd-queue-row" to={{ search: withPanel(search, { panel: "run", repo: run.repo, issue: String(run.issue) }) }}>
                    {run.repo} #{run.issue}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
    </>
  );
}

/**
 * 実行の詳細のパネル。その実行の承認待ちの行を添える。detail は画面から始めたセッションの実行の詳細（#625）で、ほかの会話では null にし、
 * 代わりに `ndf run` の実行の状態を出す
 */
export function RunPanel({ waiting, runs, detail }: PanelRows & { detail: ReactNode | null }) {
  const { t } = useI18n();
  const params = new URLSearchParams(useLocation().search);
  const repository = params.get("repo") ?? "";
  const issue = params.get("issue") ?? "";
  const run = runs.filter((row) => sameRepository(row.repo, repository) && String(row.issue) === issue);
  const own = waiting.filter((row) => row.issues.some((ref) => ref.endsWith(`#${issue}`) && sameRepository(ref.split("#")[0], repository)));
  return (
    <>
      {own.length === 0 ? null : <WaitingRows rows={own} />}
      {detail ?? (run.length === 0 ? <p className="nd-note">{t("local.approval.noRun")}</p> : <RunList runs={run} />)}
    </>
  );
}
