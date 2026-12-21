import type { ReactNode } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime, formatShortDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { MachineNotice } from "./machine-notices.ts";
import { isResting } from "./machine-rest.ts";

// マシンの状態の点と文言の描き方。R2・R14・R17 が使う

type MachineRow = ListRow<"machines.list">;
type DotState = "online" | "offline" | "paused" | "pending" | "suspended" | "rested";

// 色だけに頼らないよう、状態ごとに形の違う印にし、読み上げには文字を添える
const DOTS: Record<DotState, { mark: string; key: MessageKey }> = {
  online: { mark: "●", key: "local.machines.state.online" },
  offline: { mark: "○", key: "local.machines.state.offline" },
  paused: { mark: "‖", key: "local.machines.state.paused" },
  pending: { mark: "◌", key: "local.machines.state.pending" },
  suspended: { mark: "✕", key: "local.machines.state.suspended" },
  rested: { mark: "◑", key: "local.machines.state.rested" },
};

// 利用者が休ませている PC は、つながっていなくても「休止中」にする（pc-stop.md の「知らせ」）
const dotStateOf = (machine: MachineRow): DotState => {
  if (isResting(machine)) return "rested";
  return machine.state === "online" && machine.paused ? "paused" : machine.state;
};

export function MachineDot({ machine }: { machine: MachineRow }) {
  const { t } = useI18n();
  const state = dotStateOf(machine);
  const dot = DOTS[state];
  if (dot === undefined) return null;
  return (
    <span className="nd-machine-dot" data-state={state} role="img" aria-label={t(dot.key)}>
      {dot.mark}
    </span>
  );
}

/** 状態の文言の並び。action は、文言ごとに添える手（版の文言の更新の手順） */
export function MachineNotices({ notices, action }: { notices: readonly MachineNotice[]; action?: (notice: MachineNotice) => ReactNode }) {
  const { t, locale, timeZone, now } = useI18n();
  // 休ませた時刻は、状態の見出しに収まるよう短く出す（今日なら時刻だけ）
  const timeOf = (notice: MachineNotice, at: string) => (notice.kind === "rested" ? formatShortDateTime(at, now(), { locale, timeZone }) : formatDateTime(at, { locale, timeZone }));
  return notices.map((notice) => {
    const at = notice.values?.at;
    return (
      <p key={notice.key} className="nd-note nd-machine-notice" role="note" data-notice={notice.kind} data-tone={notice.tone}>
        {notice.tone === "warn" ? <span aria-hidden="true">⚠ </span> : null}
        {t(notice.key, { ...notice.values, ...(at === undefined ? {} : { at: timeOf(notice, at) }) })}
        {action?.(notice)}
      </p>
    );
  });
}
