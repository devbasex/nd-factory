import { type ReactNode, useCallback, useContext, useMemo } from "react";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeNote } from "../../ui/time-text.tsx";
import { ApprovalBody, useApproval } from "../shared/approval-answer.tsx";
import { AskButton } from "../shared/approval-ask.tsx";
import { GATE_KEYS } from "../shared/approval-material.tsx";
import { approvalTitle } from "../shared/approval-title.ts";
import { SessionHaltNote } from "../shared/session-halt.tsx";
import { ChangeMarksContext } from "../shared/change-marks.ts";
import { useDropMark } from "../shared/detail-marks.ts";
import { useNoticeRead } from "../shared/notice-read.ts";
import { SearchLink, usePlace } from "../shared/place.tsx";
import { useRestartAsk } from "../shared/restart-ask.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useReloadOnChange, useReloadOnMark, useShownReload } from "../shared/visible-reload.ts";
import { approvalKey, type BellItem, blocksConversation, waitingPath } from "../frame/bell-items.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { isOpenAsk } from "./queue-ask.ts";
import { isAboutIssue, isAtSession } from "./session-place.ts";
import { type MaterialPanel, panelOfGate, withPanel } from "./side-panel.tsx";

// 会話の回答待ちの並びと、会話から開くパネルの承認資料・判断資料・検証依頼と、キュー・実行の詳細の承認待ちの行（docs/nd-factory/detail/web-panels.md の「会話から開くパネル」）

type LocalClient = RouteClient<"R17">;
type ApprovalRow = ListRow<"approvals.list">;
type SessionRow = ListRow<"local_sessions.list">;

export type SessionApprovals = {
  // この会話で、人が今答えられる待っている依頼。待ち始めた古い順。「承認待ち・問い合わせ」と同じく answerable が偽のものを外す（#1714）
  waiting: readonly ApprovalRow[];
  // この会話で待っている依頼のすべて。今は答えられないもの（オーガナイザーが先に捌いているものなど）も含む。進捗が「判断待ち」のわけを分けるのに使う（#2095）
  asks: readonly ApprovalRow[];
  // 読み直す。横の資料で答えが確定したときに呼ぶ
  reload: () => void;
};

/** この会話で待っている承認を読む。承認の一覧はプロジェクトごとなので、見られるプロジェクトの分を読んでから絞る */
export function useSessionApprovals({ client, io, frame, session, hiddenToo = false }: { client: LocalClient; io: ScreenIo; frame: FrameState; session: Pick<SessionRow, "machine_id" | "container_id"> | null; hiddenToo?: boolean }): SessionApprovals {
  const { pathname } = usePlace();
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
  const { bell, approvals: framed } = useContext(SessionFeedContext);
  const marks = useContext(ChangeMarksContext);
  // 変化の印を使う間は、枠が 30 秒ごとと番号が進んだときに同じ一覧を読む。ここで重ねて読まず、枠の一覧でこの会話の依頼が変わったときに読む
  const isRead = read.kind === "empty" || (read.kind === "rows" && !read.stale && read.failedAt === null && !read.unreadProjects);
  const isFollowing = () => isRead && framed !== null && session !== null && !marks.isInterval(session.machine_id);
  useShownReload(() => void (isFollowing() || reload()), io, hiddenToo);
  useReloadOnChange(ids, reload);
  // 枠の一覧で承認が増減するか中身が変わったら、次の間隔を待たずに読み直す。ほかの所で答えたものが、回答待ちにだけ残らない
  const listed = bell === null ? null : bell.flatMap((item) => (item.about.type === "approval" ? [item.key] : [])).join();
  useReloadOnMark(listed === null ? null : JSON.stringify([listed, sessionAsks(framed ?? [], session)]), reload);

  const rows = valueOf(read);
  const asks = sessionAsks(rows ?? [], session);
  return { waiting: asks.filter(isOpenAsk), asks, reload };
}

/**
 * この会話で待っている依頼。待ち始めた古い順。プロジェクトごとに読んだ一覧を重ねるので、同じ依頼は 1 つにする。
 * 回答待ちに数えるのは、「承認待ち・問い合わせ」（bell-items.ts の openApprovals）と同じく、API の判定 answerable が偽でないもの（isOpenAsk）だけ
 */
function sessionAsks(rows: readonly ApprovalRow[], session: Pick<SessionRow, "machine_id" | "container_id"> | null): ApprovalRow[] {
  const byId = new Map(rows.filter((row) => row.state === "waiting" && session !== null && isAtSession(row.place, session)).map((row) => [row.approval_id, row]));
  return [...byId.values()].sort((a, b) => (a.waiting_since ?? "").localeCompare(b.waiting_since ?? ""));
}

/** 資料を開くリンクの文言。依頼の区分が開くパネルごと */
const READ_KEYS = { approval: "local.approval.read", question: "local.ask.read", verification: "local.verify.read" } as const satisfies Record<MaterialPanel, MessageKey>;

/** この会話の回答待ち 1 つ。答える所と、文では答えにならない承認・許可か */
export type Answerable = { path: string; approval: boolean };

/** この会話の回答待ち。承認と質問と、答えるまで会話が止まる許可などを、答える所とともに並べる。items は枠の一覧の、承認のほかの行 */
export function answerablesOf(approvals: readonly ApprovalRow[], items: readonly BellItem[]): readonly Answerable[] {
  return [
    ...approvals.map((row) => ({ path: waitingPath(approvalKey(row.approval_id)), approval: row.gate !== "ask" })),
    ...items.filter(blocksConversation).map((item) => ({ path: waitingPath(item.key), approval: item.kind !== "question" })),
  ];
}

/** 承認資料と判断資料のパネルの中身。onAsk は、会話の入力欄に質問の下書きを入れる。送れない会話では null。onSettled は、答えが確定したときに呼ぶ */
export function ApprovalPanel({ client, io, frame, onAsk, onSettled }: { client: LocalClient; io: ScreenIo; frame: FrameState; onAsk: ((draft: string) => void) | null; onSettled: () => void }) {
  const { search } = usePlace();
  const approvalId = new URLSearchParams(search).get("id") ?? "";
  useNoticeRead(client, io);
  return <OneApproval key={approvalId} client={client} io={io} frame={frame} approvalId={approvalId} onAsk={onAsk} onSettled={onSettled} />;
}

function OneApproval({ client, io, frame, approvalId, onAsk, onSettled }: { client: LocalClient; io: ScreenIo; frame: FrameState; approvalId: string; onAsk: ((draft: string) => void) | null; onSettled: () => void }) {
  const { pathname, search } = usePlace();
  const returnTo = `${pathname}${search}`;
  const open = useApproval({ client, io, approvalId, returnTo, onSettled });
  const restart = useRestartAsk(client, io, returnTo);
  useDropMark(approvalKey(approvalId));
  return <ApprovalBody open={open} io={io} frame={frame} restart={restart} session={<SessionHaltNote client={client} io={io} place={open.approval?.place ?? null} returnTo={returnTo} />} extra={<AskButton approval={open.approval} onAsk={onAsk} />} />;
}

function WaitingRows({ rows }: { rows: readonly ApprovalRow[] }) {
  const { t } = useI18n();
  const { search } = usePlace();
  return (
    <ul className="nd-queue">
      {rows.map((row) => (
        <li key={row.approval_id} data-row={row.approval_id}>
          <SearchLink className="nd-queue-row" search={withPanel(search, { panel: panelOfGate(row.gate), id: row.approval_id })}>
            <StatusBadge tone="waiting" labelKey={GATE_KEYS[row.gate]} />
            <span>{approvalTitle(row, t)}</span>
            {row.waiting_since === null ? null : <TimeNote iso={row.waiting_since} />}
            <span>{t(READ_KEYS[panelOfGate(row.gate)])}</span>
          </SearchLink>
        </li>
      ))}
    </ul>
  );
}

/** 進捗のパネル。queue はフロントから始めたセッションのキュー（#625）で、承認待ちの行も自分で並べる。ほかの会話では null にし、承認待ちの行だけを出す */
export function QueuePanel({ waiting, queue }: { waiting: readonly ApprovalRow[]; queue: ReactNode | null }) {
  const { t } = useI18n();
  if (queue !== null) return queue;
  return (
    <section data-section="waiting">
      <h3>{t("local.approval.waiting")}</h3>
      {waiting.length === 0 ? <p className="nd-note">{t("local.approval.empty")}</p> : <WaitingRows rows={waiting} />}
    </section>
  );
}

/** 実行の詳細のパネル。その実行の承認待ちの行を添える。repository はその実行のリポジトリ（repositoryOfRun）、detail はフロントから始めたセッションの実行の詳細（#625）で、ほかの会話では null にする */
export function RunPanel({ waiting, repository, detail }: { waiting: readonly ApprovalRow[]; repository: string | null; detail: ReactNode | null }) {
  const { t } = useI18n();
  const params = new URLSearchParams(usePlace().search);
  const issue = params.get("issue");
  const own = issue === null ? [] : waiting.filter((row) => isAboutIssue(row, repository, Number(issue)));
  return (
    <>
      {own.length === 0 ? null : <WaitingRows rows={own} />}
      {detail ?? <p className="nd-note">{t("local.approval.noRun")}</p>}
    </>
  );
}
