import { REPORT_LEAD, REPORT_NOTE, REPORT_STATE } from "@nd-factory/contracts/problem-report";
import type { FrontState } from "../../app/front-state.ts";
import { jsonLine } from "../shared/json-line.ts";

// 「問題を伝える」で AI に渡す文（docs/nd-factory/problem-report.md の「AI に渡す文」）

/** 開いているページのプロジェクト。session は短いセッション ID */
export type ReportPlace = { project: string; repository?: string; session?: string };
/** 添えるもの。添えるものが無い項目は null */
export type ReportParts = {
  page: FrontState["page"];
  place: ReportPlace | null;
  errors: FrontState["errors"] | null;
  api_failures: FrontState["api_failures"] | null;
  notice_presses: FrontState["notice_presses"] | null;
  versions: FrontState["versions"];
};
export type ReportItem = keyof ReportParts;
/** ダイアログに並べる順。状態の行の中の順も同じ */
export const REPORT_ITEMS = ["page", "place", "errors", "api_failures", "notice_presses", "versions"] as const satisfies readonly ReportItem[];

/** 送る文。外した項目は、外したことも書かない */
export function reportMessage(text: string, at: string, parts: ReportParts, isPicked: (item: ReportItem) => boolean): string {
  const picked = REPORT_ITEMS.filter((item) => parts[item] !== null && isPicked(item)).map((item) => [item, parts[item]]);
  return [REPORT_LEAD, text.trim(), "", REPORT_NOTE, `${REPORT_STATE} ${jsonLine({ at, ...Object.fromEntries(picked) })}`].join("\n");
}
