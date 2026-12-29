import { createContext } from "react";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineNotices } from "../local/machine-notices.ts";

// 設定の「要対応」。区分のタブ・アカウントのメニュー・上に出す次の対応が、同じ値から数える（web-settings.md の「設定」）。
// 数えるのは、枠が読んだチームとマシンから分かるものだけにする。区分の中でだけ読む値で数えると、開いた区分で件数が変わる。
// 無くても動く項目（通知・上限額など）は「未設定」にして数えない

// saas は SaaS オーナーにだけ出す区分（R26）で、要対応を数えない。projects（R27・R28）も数えない
export type SettingsTab = "me" | "machines" | "projects" | "team" | "ndf" | "saas";

type MachineRow = ListRow<"machines.list">;

export type AttentionFacts = {
  // 席のあるチーム。読めていなければ null
  teams: readonly { readonly team_id: string }[] | null;
  // 自分のマシン。読めていなければ null
  machines: readonly MachineRow[] | null;
};

export type Attention = {
  tab: SettingsTab;
  // 開く項目（?item=）
  item: string;
  // 次の対応に出す文
  key: MessageKey;
  // 自分のマシンの項目は、どのマシンのものか（?machine=）
  machineId?: string;
};

// 入れる版があるのに、最後の更新が失敗したまま。runtime_update は、この項目ができる前に端末へ置いた写しには無い
const updateFailed = ({ runtime_update: update }: MachineRow): boolean => update?.state?.phase === "failed" && update.available_version !== null;

/** マシンの動作環境が要対応か。送信の止まったマシンと、nd ランタイムの更新に失敗したマシンと、注意の知らせ（版の食い違い・量の上限など）があるマシン */
export function machineNeedsAction(machine: MachineRow): boolean {
  return machine.state === "suspended" || updateFailed(machine) || machineNotices(machine).some((n) => n.tone === "warn");
}

/**
 * 設定の「動作環境」の項目の状態。要対応なら action。受信の途絶えた（offline。サーバーが最後の受信から決めた時間で決める）マシンと、
 * まだ受信の無い（pending）マシンは、今の動作環境が分からないので null（「設定済み」にしない。#1129）。受信が続いていれば done
 */
export function environmentState(machine: MachineRow): "action" | "done" | null {
  if (machineNeedsAction(machine)) return "action";
  return machine.state === "online" ? "done" : null;
}

/** 要対応の項目を、上に出す順（チーム → マシン）に返す。読めていない値からは数えない */
export function attentionOf({ teams, machines }: AttentionFacts): readonly Attention[] {
  const out: Attention[] = [];
  if (teams !== null && teams.length === 0) out.push({ tab: "team", item: "create", key: "settings.attention.noTeam" });
  if (machines !== null && machines.length === 0) out.push({ tab: "machines", item: "register", key: "settings.attention.noMachine" });
  for (const machine of machines ?? []) {
    if (machineNeedsAction(machine)) out.push({ tab: "machines", item: "environment", key: "settings.attention.machine", machineId: machine.machine_id });
  }
  return out;
}

/** 区分ごとの要対応の件数 */
export function attentionCounts(list: readonly Attention[]): Readonly<Record<SettingsTab, number>> {
  const counts = { me: 0, machines: 0, projects: 0, team: 0, ndf: 0, saas: 0 };
  for (const a of list) counts[a.tab] += 1;
  return counts;
}

/** ヘッダーのチームの切り替え。設定の「チーム」が、開いているチームとそろえるのに使う */
export type HeaderTeam = {
  // ヘッダーで選んでいるチーム。null は「すべてのチーム」
  selected: string | null;
  // ヘッダーで人が最後に選んだチームと、選んだ回数（同じ選びを 2 度目と見分ける）。まだ選んでいなければ null
  picked: { teamId: string | null; count: number } | null;
  select: (teamId: string | null) => void;
};

/** 枠が数えた要対応と、チームの区分で開くチーム（ヘッダーで選んだチームか、席のある最初のチーム。無ければ null）と、プロジェクトの区分で開く path（無ければ一覧）と、「部品のバージョン」に出すマシン。設定の区分のページが読む */
export type SettingsPlace = { attention: readonly Attention[]; teamId: string | null; projects?: string; machines?: readonly { machine_id: string; name: string; runtime_version: string | null }[]; header?: HeaderTeam };
export const SettingsPlaceContext = createContext<SettingsPlace>({ attention: [], teamId: null });
