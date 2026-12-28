import { useEffect, useState } from "react";
import { useI18n } from "../i18n/context.ts";

// 処理中の印（#691）。回るインジケーターか、段の数が分かれば進み具合のバーと、今していることの一文を出す。始めた時刻があれば経過時間も出す。
// 読み上げには一文の変化だけを伝え、毎秒変わる経過時間と段の数は伝えない。動きを減らす設定では回転を止める（styles/parts.css）

export type WorkingNoteProps = {
  /** 今していることの一文。ほかの所で出していれば省く */
  label?: string;
  /** 済んだ段と全体の段。分からなければ省くか null（割合を作らずに回るインジケーターを出す） */
  steps?: { readonly step: number; readonly total: number } | null;
  /** 始めた時刻（ISO 8601）。あれば経過時間を出す */
  since?: string | null;
};

const TICK_MS = 1_000;

/** 経過の分と秒 */
function elapsedOf(sinceIso: string, nowMs: number): { minutes: number; seconds: number } {
  const total = Math.max(0, Math.floor((nowMs - Date.parse(sinceIso)) / 1000));
  return { minutes: Math.floor(total / 60), seconds: total % 60 };
}

export function WorkingNote({ label, steps = null, since = null }: WorkingNoteProps) {
  const { t, now } = useI18n();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (since === null) return;
    const timer = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(timer);
  }, [since]);
  const elapsed = since === null || Number.isNaN(Date.parse(since)) ? null : elapsedOf(since, now());
  const count = steps === null ? null : t("common.working.steps", { step: String(Math.min(steps.step, steps.total)), total: String(steps.total) });
  return (
    <div className="nd-working" data-part="working" data-indicator={steps === null ? "spinner" : "bar"}>
      {steps === null ? <span className="nd-spinner" aria-hidden="true" /> : <progress max={steps.total} value={Math.min(steps.step, steps.total)} aria-label={count ?? ""} />}
      {label === undefined ? null : <p role="status">{label}</p>}
      {count === null && elapsed === null ? null : (
        <p className="nd-note" data-part="working-detail">
          {count}
          {count !== null && elapsed !== null ? " ・ " : null}
          {elapsed === null ? null : t("common.working.elapsed", { minutes: String(elapsed.minutes), seconds: String(elapsed.seconds) })}
        </p>
      )}
    </div>
  );
}
