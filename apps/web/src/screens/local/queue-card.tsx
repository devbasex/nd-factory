import { type ReactNode, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { type QueueCard, STATE_CARDS } from "./queue-view.ts";

// 進捗のパネル（queue-panel.tsx）の、行を並べるカードの枠。中の行は知らない

/** 着手前のカードの、条件か前工程を待つ行。件数つきの 1 行にたたんで始め、押すと開く。開くと順番を待つ行が埋もれるため（#2035） */
export function HeldRows({ count, children }: { count: number; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <details className="nd-queue-held" data-part="before-held">
      <summary>{t("local.queue.held", { count })}</summary>
      <ul className="nd-local-rows">{children}</ul>
    </details>
  );
}

/** 見出しの下に添える 1 行。見出しだけでは、だれが何をするのか分からない種類の行があるときに置く */
const GROUP_NOTES: Readonly<Partial<Record<QueueCard, MessageKey>>> = { ci_merge: "local.queue.groupNote.ci_merge", resuming: "local.queue.groupNote.resuming" };

/** 見出しと件数だけを出して、閉じて始めるカード。マージ後の確認は、何日も残りうるので閉じて始める */
const CLOSED_CARDS: ReadonlySet<QueueCard> = new Set<QueueCard>(["verify", ...STATE_CARDS]);
/** 行が無くてもカードを出し、無いことを 1 行で出す工程 */
export const EMPTY_NOTES: Readonly<Partial<Record<QueueCard, MessageKey>>> = { develop: "local.queue.cardEmpty.develop", before: "local.queue.cardEmpty.before" };

/**
 * カード 1 枚。見出しは名前と件数で、押すと開閉する（#1433）。held は、着手前のカードの、条件か前工程を待つ行（HeldRows）。count はその分も含み、empty は children に行が無いか。
 * 開閉はカードが持つので、値の更新では変わらない
 */
export function Card({ card, count, empty = count === 0, children, note: extra = null, held = null }: { card: QueueCard; count: number; empty?: boolean; children: ReactNode; note?: ReactNode; held?: ReactNode }) {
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
