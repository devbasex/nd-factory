import { supervisorStatusUnreadable } from "@nd-factory/contracts/ndf-run";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatShortDateTime } from "../../i18n/format.ts";
import { SearchLink } from "../shared/place.tsx";
import { FrozenNote } from "./queue-notes.tsx";
import { useEntryName } from "./queue-panel.tsx";
import { slotsText } from "./queue-status.ts";
import { queueCounts, type QueueEntry, queueView, type SessionQueue, stepNow } from "./queue-view.ts";
import { withPanel } from "./side-panel.tsx";

// 会話の見出しの進捗の帯（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。押すと開くパネルは queue-panel.tsx が持つ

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
  // 一時停止で値が止まった時刻（session-list.ts の frozenAtOf）。一時停止中でなければ null
  frozenAt?: string | null;
};

/**
 * 実行中・回答待ち・失敗・中断・前工程待ち・順番待ちの件数と、最初の実行中の今の工程の帯。回答待ちを押すと答える所へ進み、ほかの所を押すと進捗のパネルを開く。
 * 実行の無いセッションでは件数の代わりに無いことを出し、パネルで始め方を案内する。実行を読めない会話では、回答待ちだけを出す
 */
export function QueueBand({ queue, halted, search, session, onOpen, answers, standbyAt = null, frozenAt = null }: QueueBandProps) {
  const { t } = useI18n();
  const answer =
    answers === null ? null : (
      <Link to={answers.path} data-group="answer">
        {t("local.queue.band.answer", { count: answers.count })}
      </Link>
    );
  if (session) return <SessionBand queue={queue} halted={halted} search={search} onOpen={onOpen} answer={answer} standbyAt={standbyAt} frozenAt={frozenAt} />;
  if (answer === null) return null;
  return (
    <div className="nd-queue-band" data-part="queue-band" data-empty={false}>
      {answer}
    </div>
  );
}

type SessionBandProps = Pick<QueueBandProps, "queue" | "halted" | "search" | "onOpen"> & { answer: ReactNode; standbyAt: string | null; frozenAt: string | null };

/** 実行を読めるセッションの帯 */
function SessionBand({ queue, halted, search, onOpen, answer, standbyAt, frozenAt }: SessionBandProps) {
  const { t } = useI18n();
  const counts = queueCounts(queue, halted);
  // 計画の形の版を読めなければ、承認を待つものが無いとは言えない（#1608）
  const unreadable = queue !== null && supervisorStatusUnreadable(queue.status_version);
  return (
    <div className="nd-queue-band" data-part="queue-band" data-empty={counts === null && answer === null && !unreadable && standbyAt === null}>
      <SearchLink className="nd-queue-open" search={withPanel(search, { panel: "queue" })} onClick={onOpen} aria-label={t("local.queue.band.open")} />
      <strong>{t("local.panel.queue")}</strong>
      {unreadable ? (
        <span className="nd-note" role="status" data-group="approvals-unreadable">
          {t("local.queue.band.approvalsUnreadable")}
        </span>
      ) : null}
      {frozenAt === null ? null : (
        <span role="status" data-group="frozen">
          <FrozenNote />
        </span>
      )}
      {standbyAt === null ? null : <StandbyNote at={standbyAt} />}
      {counts === null ? (
        <>
          {unreadable ? null : <span className="nd-note" data-group="none">{t("local.queue.band.none")}</span>}
          {answer}
        </>
      ) : (
        <Counts counts={counts} first={queue === null ? undefined : queueView(queue, halted).groups.running[0]} answer={answer} />
      )}
    </div>
  );
}

/** 待機モード（#1568）。押すものは置かず、文を送れば戻ることだけを添える */
function StandbyNote({ at }: { at: string }) {
  const { t, now, locale, timeZone } = useI18n();
  return (
    <span role="status" data-group="standby" title={t("local.queue.band.standbyNote")}>
      {t("local.queue.band.standby", { time: formatShortDateTime(at, now(), { locale, timeZone }) })}
      <span className="nd-note" data-part="standby-note">
        {t("local.queue.band.standbyNote")}
      </span>
    </span>
  );
}

function Counts({ counts, first, answer }: { counts: NonNullable<ReturnType<typeof queueCounts>>; first: QueueEntry | undefined; answer: ReactNode }) {
  const { t } = useI18n();
  const nameOf = useEntryName();
  const step = first?.run == null ? null : stepNow(first.run);
  return (
    <>
      {counts.running + counts.ciMerge > 0 ? <span data-group="running">{slotsText(counts, t)}</span> : null}
      {/* 上限に数えないもの（CI とマージを待つ実行とリリース）。実行中の数に混ぜず、別に添える（#1968） */}
      {counts.ciMerge > 0 ? <span data-group="others">{t("local.queue.band.others", { count: counts.ciMerge })}</span> : null}
      {first === undefined || step === null ? null : (
        <span data-part="band-step">
          {nameOf(first)} {step.label} {step.place === null ? null : t("local.queue.run.place", step.place)}
        </span>
      )}
      {answer}
      {counts.failed > 0 ? <span data-group="failed">{t("local.queue.band.failed", { count: counts.failed })}</span> : null}
      {counts.resuming > 0 ? <span data-group="resuming">{t("local.queue.band.resuming", { count: counts.resuming })}</span> : null}
      {counts.paused > 0 ? <span data-group="paused">{t("local.queue.band.paused", { count: counts.paused })}</span> : null}
      {counts.blocked > 0 ? <span data-group="blocked">{t("local.queue.band.blocked", { count: counts.blocked })}</span> : null}
      <span data-group="waiting">{counts.waiting === null ? t("local.queue.band.waitingUnknown") : t("local.queue.band.waiting", { count: counts.waiting })}</span>
    </>
  );
}
