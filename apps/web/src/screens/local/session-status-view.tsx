import type { LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import type { Clock } from "@nd-factory/core/clock";
import { type ReactNode, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { formatRelative } from "../../i18n/format.ts";
import type { Translator } from "../../i18n/translate.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import { type StatusCell, statusCells } from "./session-status.ts";
import { useTicker } from "../shared/poll.ts";

// status の描き方（docs/nd-factory/detail/local-conversation.md の「ページの置き方」）。注意と警告は、色のほかに印と言葉でも出す

const REDRAW_MS = 30_000;

/** フロントの今の時刻。読み出しが止まっている間（オフラインなど）も古さの表示が進むよう、見えている間は描き直す */
export function useStatusNow(clock: Clock): number {
  useStatusTick();
  return clock.epochMs();
}

/** 上の描き直しの回数。描くたびに変わる今の時刻の代わりに、計算し直すきっかけに使う */
export function useStatusTick(): number {
  return useTicker(REDRAW_MS);
}

function usageText(t: Translator, id: StatusCell["id"], used: string): ReactNode {
  // 狭い幅では、項目の名前を読み上げだけに残す
  if (id === "context") return <><span className="nd-status-name">{t("local.status.context")}</span> {used}</>;
  return t(id === "limit_5h" ? "local.status.limit5h" : "local.status.limit7d", { used });
}

function Usage({ cell }: { cell: StatusCell }) {
  const { t } = useI18n();
  return (
    <span className="nd-usage" data-cell={cell.id} data-level={cell.tone}>
      {cell.tone === "plain" ? null : <span aria-hidden="true">▲</span>}
      {usageText(t, cell.id, cell.text)}
      {cell.tone === "plain" ? null : t(`local.status.${cell.tone}`)}
    </span>
  );
}

function BarCell({ cell, now, stale }: { cell: StatusCell; now: number; stale: boolean }) {
  const { t, locale, timeZone } = useI18n();
  switch (cell.id) {
    case "context":
    case "limit_5h":
    case "limit_7d":
      return <Usage cell={cell} />;
    case "cost":
      return (
        <span data-cell="cost">
          <MoneyText amount={Number(cell.text)} currency="USD" />
        </span>
      );
    case "updated": {
      // 端末の時計が遅れていても「〜後」と出さない
      const at = formatRelative(new Date(Math.min(Date.parse(cell.text), now - 1)).toISOString(), now, { locale, timeZone });
      return (
        <span className="nd-note" data-cell="updated">
          {t(stale ? "local.status.staleAt" : "local.status.updatedAt", { at })}
        </span>
      );
    }
    case "effort":
      return <span data-cell="effort">{t("local.status.effort", { effort: cell.text })}</span>;
    case "version":
      return <span data-cell="version">{t("local.status.version", { version: cell.text })}</span>;
    case "ndf":
      return <span data-cell="ndf">{t("local.status.ndfVersion", { version: cell.text })}</span>;
    case "account":
      return <span data-cell="account">{t("local.status.account", { account: cell.text })}</span>;
    default:
      return <span data-cell={cell.id}>{cell.text}</span>;
  }
}

/** モデルとコンテキストの行を押して「詳しく」を開くまで隠す項目。利用上限は注意か警告のとき、更新の時刻は古い値の印のときだけ、いつも出す */
const DETAILS: ReadonlySet<StatusCell["id"]> = new Set(["effort", "cost", "limit_5h", "limit_7d", "updated", "version", "ndf", "account"]);
const isFolded = ({ id, tone }: StatusCell, stale: boolean): boolean => DETAILS.has(id) && tone === "plain" && !(stale && id === "updated");

/** R17 の入力欄のすぐ下の、status の 1 行（ndf は会話の NDF のバージョンで、「詳しく」に出す）。出す項目が 1 つも無ければ描かない（リポジトリとブランチは見出しの置き場の行が出す） */
export function SessionStatusBar({ status, now, ndf = null }: { status: LocalSessionStatus | null; now: number; ndf?: string | null }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { cells: all, stale } = statusCells(status, now, ndf);
  const cells = all.filter((cell) => cell.id !== "workspace").map((cell) => ({ cell, folded: isFolded(cell, stale) }));
  if (cells.length === 0) return null;
  const items = (want: boolean) =>
    cells
      .filter(({ folded }) => folded === want)
      .map(({ cell, folded }) => (
        <span key={cell.id} className="nd-status-item" data-folded={folded}>
          <BarCell cell={cell} now={now} stale={stale} />
        </span>
      ));
  const [shown, details] = [items(false), items(true)];
  const line = (
    <>
      {shown}
      {stale && !cells.some(({ cell }) => cell.id === "updated") ? <span className="nd-status-item nd-note">{t("local.status.stale")}</span> : null}
    </>
  );
  return (
    <div className="nd-status" role="group" aria-label={t("local.status.label")} data-stale={stale} data-open={open}>
      {details.length === 0 ? (
        <div className="nd-status-line">{line}</div>
      ) : (
        <button type="button" className="nd-status-line" aria-expanded={open} onClick={() => setOpen(!open)}>
          {line}
          <span className={shown.length === 0 ? undefined : "nd-visually-hidden"}>{t("local.status.details")}</span>
          {/* 押すと開く印。前の文字との間で行を分けない（U+2060）。印だけが次の行へ離れて残らないようにする */}
          <span className="nd-status-more" aria-hidden="true">{`\u2060${open ? "▴" : "▾"}`}</span>
        </button>
      )}
      <div className="nd-status-details">{details}</div>
    </div>
  );
}
