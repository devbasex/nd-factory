import type { LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import type { Clock } from "@nd-factory/core/clock";
import { useEffect, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { formatRelative } from "../../i18n/format.ts";
import type { Translator } from "../../i18n/translate.ts";
import { MoneyText } from "../../ui/money-text.tsx";
import { type StatusCell, statusCells, statusHints } from "./session-status.ts";

// status の描き方（docs/nd-factory/detail/local-conversation.md の「画面の置き方」）。注意と警告は、色のほかに印と言葉でも出す

const REDRAW_MS = 30_000;

/** 画面の今の時刻。読み出しが止まっている間（オフラインなど）も古さの表示が進むよう、見えている間は描き直す */
export function useStatusNow(clock: Clock): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") setTick((n) => n + 1);
    }, REDRAW_MS);
    return () => clearInterval(timer);
  }, []);
  return clock.epochMs();
}

function usageText(t: Translator, id: StatusCell["id"], used: string, place: "bar" | "hint"): string {
  if (id === "context") return t("local.status.context", { used });
  const limit = t(id === "limit_5h" ? "local.status.limit5h" : "local.status.limit7d", { used });
  return place === "bar" ? limit : t("local.status.limitHint", { limit });
}

function Usage({ cell, place }: { cell: StatusCell; place: "bar" | "hint" }) {
  const { t } = useI18n();
  return (
    <span className="nd-usage" data-cell={cell.id} data-level={cell.tone}>
      {cell.tone === "plain" ? null : <span aria-hidden="true">▲</span>}
      {usageText(t, cell.id, cell.text, place)}
      {cell.tone === "plain" ? null : t(cell.tone === "note" ? "local.status.note" : "local.status.warn")}
    </span>
  );
}

function BarCell({ cell, now, stale }: { cell: StatusCell; now: number; stale: boolean }) {
  const { t, locale, timeZone } = useI18n();
  switch (cell.id) {
    case "context":
    case "limit_5h":
    case "limit_7d":
      return <Usage cell={cell} place="bar" />;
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
    default:
      return <span data-cell={cell.id}>{cell.id === "effort" ? t("local.status.effort", { effort: cell.text }) : cell.text}</span>;
  }
}

/** R17 の見出しの status の行。出す項目が 1 つも無ければ描かない（リポジトリとブランチは置き場の行が出す） */
export function SessionStatusBar({ status, now }: { status: LocalSessionStatus | null; now: number }) {
  const { t } = useI18n();
  const { cells, stale } = statusCells(status, now);
  const row = cells.filter((cell) => !["workspace", "version", "account"].includes(cell.id));
  const details = cells.flatMap((cell) => {
    if (cell.id === "version") return [t("local.status.version", { version: cell.text })];
    return cell.id === "account" ? [t("local.status.account", { account: cell.text })] : [];
  });
  if (row.length === 0 && details.length === 0) return null;
  return (
    <div className="nd-status" role="group" aria-label={t("local.status.label")} data-stale={stale}>
      {row.map((cell) => (
        <BarCell key={cell.id} cell={cell} now={now} stale={stale} />
      ))}
      {stale && !row.some((cell) => cell.id === "updated") ? <span className="nd-note">{t("local.status.stale")}</span> : null}
      {details.length === 0 ? null : (
        <details>
          <summary>{t("local.status.details")}</summary>
          <span>{details.join("・")}</span>
        </details>
      )}
    </div>
  );
}

/** R2 の行の、コンテキストの使用率と利用上限の注意。無ければ描かない */
export function SessionStatusHint({ status, now }: { status: LocalSessionStatus | null; now: number }) {
  const { t } = useI18n();
  const hints = statusHints(status, now);
  const { stale } = statusCells(status, now);
  if (hints.length === 0) return null;
  return (
    <span className="nd-status" data-stale={stale}>
      {hints.map((cell) => (
        <Usage key={cell.id} cell={cell} place="hint" />
      ))}
      {stale ? <span className="nd-note">{t("local.status.stale")}</span> : null}
    </span>
  );
}
