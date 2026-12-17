import type { DisplayUnit, LocalSessionRow } from "./types.ts";

// 本体の Agent の呼び出しと、サブエージェントの会話（本体と別の手元の会話）を結ぶ（決定 20）。
// 結ぶのは同じ置き場とラッパーの行だけにする（ほかのラッパーのサブエージェントの会話を出さない）

export type AgentCall = {
  // 呼び出しの tool_use の id
  id: string;
  // 結果の行の toolUseResult.agentId
  resultAgentId: string | null;
  // 本体の手元の会話の置き場とラッパー
  containerId: string;
  sessionId: string;
};

export function findSubagent(call: AgentCall, rows: readonly LocalSessionRow[]): LocalSessionRow | null {
  const candidates = rows.filter((row) => row.agent_id !== null && row.container_id === call.containerId && row.session_id === call.sessionId);
  const byToolUse = candidates.find((row) => row.tool_use_id === call.id);
  if (byToolUse !== undefined) return byToolUse;
  if (call.resultAgentId === null) return null;
  return candidates.find((row) => row.agent_id === call.resultAgentId) ?? null;
}

/** 打ったコマンドと引数を、打った形の 1 つの文にする。名前の無いコマンド（出力だけの行）は空 */
export function commandText(unit: Pick<Extract<DisplayUnit, { kind: "command" }>, "name" | "args">): string {
  return `${unit.name} ${unit.args}`.trim();
}

// 最後の人の発言の文を返す（R2 の行の名前に使う）。コマンドと内部の行は human の単位にならないので数えない。
// 画像だけの発言（文が空）は飛ばす
/** R2 の行の名前（後の単位が使う）。今はテストだけが使う @internal */
export function lastHumanUtterance(units: readonly DisplayUnit[]): string | null {
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const unit = units[i];
    if (unit?.kind === "human" && unit.text.length > 0) return unit.text;
  }
  return null;
}
