import { type ContextLevel, contextUsage, LOCAL_STATUS_STALE_SECONDS, type LocalSessionStatus, usageLevel } from "@nd-factory/contracts/local-session-status";

// 手元の会話の status（会話ログの外の、モデル・使用率・費用など）の並べ方・古さ（docs/nd-factory/detail/local-conversation.md の「ページの置き方」）。
// text は値だけで、単位と言葉は描く側（session-status-view.tsx）が言語に合わせて付ける

const STALE_MS = LOCAL_STATUS_STALE_SECONDS * 1000;

export type StatusCell = {
  id: "model" | "effort" | "context" | "cost" | "limit_5h" | "limit_7d" | "updated" | "workspace" | "version" | "ndf" | "account";
  text: string;
  tone: ContextLevel;
};

/** 更新から 5 分を過ぎたか、更新の時刻が無い */
export function isStale(status: LocalSessionStatus, now: number): boolean {
  return status.updated_at === undefined || now - Date.parse(status.updated_at) > STALE_MS;
}

function contextCell(context: LocalSessionStatus["context"], stale: boolean): StatusCell | null {
  const used = contextUsage(context);
  // 上限に達した会話は動かないので値が古くなるが、止まったことは変わらない
  return used === null ? null : { id: "context", text: used.text, tone: stale && used.level !== "reached" ? "plain" : used.level };
}

function limitCell(id: "limit_5h" | "limit_7d", value: number | undefined, stale: boolean): StatusCell | null {
  const used = usageLevel(value);
  return used === null ? null : { id, text: String(used.percent), tone: stale ? "plain" : used.level };
}

const textCell = (id: StatusCell["id"], text: string | undefined): StatusCell | null =>
  text === undefined || text === "" ? null : { id, text, tone: "plain" };

const present = (cells: readonly (StatusCell | null)[]): StatusCell[] => cells.filter((cell) => cell !== null);

/**
 * ある項目だけを statusline と同じ順に並べる。古い値（更新から 5 分を過ぎたか、更新の時刻が無い）には、運用上限に達したことのほかは注意の調子を付けない。
 * 会話の NDF のバージョン（ndf）は status の外の値で、Claude Code のバージョンの次に置く。status が無ければ、NDF のためだけに行を足さない（下端の帯で読める）
 */
export function statusCells(status: LocalSessionStatus | null, now: number, ndf: string | null = null): { cells: readonly StatusCell[]; stale: boolean } {
  if (status === null) return { cells: [], stale: false };
  const stale = isStale(status, now);
  const cost = status.usd_metered;
  const workspace = [status.workspace?.repository, status.workspace?.branch].filter((part) => part !== undefined && part !== "");
  const cells = present([
    textCell("model", status.model?.display_name),
    textCell("effort", status.effort),
    contextCell(status.context, stale),
    textCell("cost", cost === undefined || !(cost >= 0) ? undefined : String(cost)),
    limitCell("limit_5h", status.rate_limits?.five_hour_used_percentage, stale),
    limitCell("limit_7d", status.rate_limits?.seven_day_used_percentage, stale),
    textCell("updated", status.updated_at),
    textCell("workspace", workspace.join("・")),
    textCell("version", status.claude_code_version),
    textCell("ndf", ndf ?? undefined),
    textCell("account", status.account_label),
  ]);
  return { cells, stale };
}
