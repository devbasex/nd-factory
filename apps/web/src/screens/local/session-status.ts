import { LOCAL_STATUS_STALE_SECONDS, type LocalSessionStatus } from "@nd-factory/contracts/local-session-status";

// 手元の会話の status（会話ログの外の、モデル・使用率・料金など）の並べ方・しきい値・古さ（docs/nd-factory/detail/local-conversation.md の「画面の置き方」）。
// R17 の見出しと R2 の行が同じ関数を使う。text は値だけで、単位と言葉は描く側（session-status-view.tsx）が言語に合わせて付ける

/** 使用率の注意と警告のしきい値（%） */
const NOTE_FROM = 80;
const WARN_FROM = 95;
const STALE_MS = LOCAL_STATUS_STALE_SECONDS * 1000;

export type StatusCell = {
  id: "model" | "effort" | "context" | "cost" | "limit_5h" | "limit_7d" | "updated" | "workspace" | "version" | "account";
  text: string;
  tone: "plain" | "note" | "warn";
};

function isStale(status: LocalSessionStatus, now: number): boolean {
  return status.updated_at === undefined || now - Date.parse(status.updated_at) > STALE_MS;
}

// 範囲の外の使用率は無いものとして扱う
const inRange = (used: number | undefined): number | null => (used === undefined || !(used >= 0 && used <= 100) ? null : used);

function usageCell(id: "context" | "limit_5h" | "limit_7d", value: number | undefined, stale: boolean): StatusCell | null {
  const used = inRange(value);
  if (used === null) return null;
  let tone: StatusCell["tone"] = "plain";
  if (!stale && used >= NOTE_FROM) tone = used >= WARN_FROM ? "warn" : "note";
  return { id, text: String(Math.floor(used)), tone };
}

const textCell = (id: StatusCell["id"], text: string | undefined): StatusCell | null =>
  text === undefined || text === "" ? null : { id, text, tone: "plain" };

const present = (cells: readonly (StatusCell | null)[]): StatusCell[] => cells.filter((cell) => cell !== null);

/** ある項目だけを statusline と同じ順に並べる。古い値（更新から 5 分を過ぎたか、更新の時刻が無い）には注意の調子を付けない */
export function statusCells(status: LocalSessionStatus | null, now: number): { cells: readonly StatusCell[]; stale: boolean } {
  if (status === null) return { cells: [], stale: false };
  const stale = isStale(status, now);
  const cost = status.cost_usd;
  const workspace = [status.workspace?.repository, status.workspace?.branch].filter((part) => part !== undefined && part !== "");
  const cells = present([
    textCell("model", status.model?.display_name),
    textCell("effort", status.effort),
    usageCell("context", status.context?.used_percentage, stale),
    textCell("cost", cost === undefined || !(cost >= 0) ? undefined : String(cost)),
    usageCell("limit_5h", status.rate_limits?.five_hour_used_percentage, stale),
    usageCell("limit_7d", status.rate_limits?.seven_day_used_percentage, stale),
    textCell("updated", status.updated_at),
    textCell("workspace", workspace.join("・")),
    textCell("version", status.claude_code_version),
    textCell("account", status.account_label),
  ]);
  return { cells, stale };
}

/** R2 の行に出す値。コンテキストの使用率と、利用上限の高い方（80% 以上のときだけ。同じ値なら 5 時間） */
export function statusHints(status: LocalSessionStatus | null, now: number): readonly StatusCell[] {
  if (status === null) return [];
  const five = inRange(status.rate_limits?.five_hour_used_percentage) ?? -1;
  const seven = inRange(status.rate_limits?.seven_day_used_percentage) ?? -1;
  const limit = Math.max(five, seven) < NOTE_FROM ? null : five >= seven ? "limit_5h" : "limit_7d";
  return statusCells(status, now).cells.filter((cell) => cell.id === "context" || cell.id === limit);
}
