import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { AnswerPart, ApprovalBody, type ApprovalClient, useApproval } from "../shared/approval-answer.tsx";
import { ApprovalFacts, GATE_KEYS } from "../shared/approval-material.tsx";
import { AskFacts } from "../shared/ask-material.tsx";
import { useNoticeRead } from "../shared/notice-read.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useVisibleReload } from "../shared/visible-reload.ts";
import { RunList, type RunRow } from "./run-list.tsx";
import { isAtSession, sameRepository } from "./session-place.ts";
import { panelOfGate, withPanel } from "./side-panel.tsx";

// 会話の承認カード・質問のカードと、補助パネルの承認資料・判断資料と、キュー・実行の詳細の承認待ちの行（docs/nd-factory/detail/web-screens.md の「補助パネル」）

type LocalClient = RouteClient<"R17">;
type ApprovalRow = ListRow<"approvals.list">;
type SessionRow = ListRow<"local_sessions.list">;

export type SessionApprovals = {
  // この会話で答えを待っている承認。待ち始めた古い順
  waiting: readonly ApprovalRow[];
  // カードに出す承認。開いている間に答えたものも、答えと時刻を読めるように残す
  shown: readonly ApprovalRow[];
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
  return { waiting, shown: seen };
}

export function ApprovalCards({ client, io, approvals }: { client: LocalClient; io: ScreenIo; approvals: SessionApprovals }) {
  return approvals.shown.map((row) => (
    <ApprovalCard key={row.approval_id} client={client} io={io} row={row} waiting={approvals.waiting.some((held) => held.approval_id === row.approval_id)} />
  ));
}

// 承認カード。何を承認するか・変更の量・CI・未確認のことの件数と、資料を読む・却下・承認
function ApprovalCard({ client, io, row, waiting }: { client: ApprovalClient; io: ScreenIo; row: ApprovalRow; waiting: boolean }) {
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  const open = useApproval({ client, io, approvalId: row.approval_id, projectId: row.project_id, returnTo: pathname });
  const { approval } = open;
  const params = new URLSearchParams(search);
  const panel = panelOfGate(row.gate);
  const reading = params.get("panel") === panel && params.get("id") === row.approval_id;
  const ask = approval?.material?.ask;
  // 資料のパネルか別の画面で答えた後は、読み直して答えを出す
  const { reload } = open.read;
  const before = useRef(`${waiting} ${reading}`);
  useEffect(() => {
    const now = `${waiting} ${reading}`;
    if (before.current !== now) reload();
    before.current = now;
  }, [waiting, reading, reload]);
  // 会話に関わらなくなった依頼は、カードを残さない
  if (approval?.state === "canceled") return null;
  return (
    <section className="nd-approval-card" data-waiting={waiting} aria-label={t(panel === "question" ? "local.ask.card" : "local.approval.card", { title: row.title })} data-approval={row.approval_id}>
      <p>
        <StatusBadge tone="waiting" labelKey={GATE_KEYS[row.gate]} />
      </p>
      <h3>{row.title}</h3>
      {approval === null ? null : ask !== undefined ? (
        // 文中の根拠のリンクは、横の判断資料の根拠の該当する行を開く
        <AskFacts ask={ask} hrefOf={(index) => withPanel(search, { panel, id: row.approval_id, tab: "evidence", ev: String(index) })} />
      ) : (
        <ApprovalFacts approval={approval} />
      )}
      <p>
        <Link className="nd-link-block" to={{ search: withPanel(search, { panel, id: row.approval_id }) }}>
          {t(panel === "question" ? "local.ask.read" : "local.approval.read")}
        </Link>
      </p>
      {/* 横の資料を開いている間は、答えの欄を資料の下端だけに出す */}
      <div hidden={reading}>
        <AnswerPart open={open} io={io} />
      </div>
    </section>
  );
}

/** 承認資料と判断資料のパネルの中身。onAsk は、会話の入力欄に質問の下書きを入れる。送れない会話では null */
export function ApprovalPanel({ client, io, frame, onAsk }: { client: LocalClient; io: ScreenIo; frame: FrameState; onAsk: ((title: string) => void) | null }) {
  const { search } = useLocation();
  const approvalId = new URLSearchParams(search).get("id") ?? "";
  useNoticeRead(client, io);
  return <OneApproval key={approvalId} client={client} io={io} frame={frame} approvalId={approvalId} onAsk={onAsk} />;
}

function OneApproval({ client, io, frame, approvalId, onAsk }: { client: ApprovalClient; io: ScreenIo; frame: FrameState; approvalId: string; onAsk: ((title: string) => void) | null }) {
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  const open = useApproval({ client, io, approvalId, returnTo: `${pathname}${search}` });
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
