import { describe, expect, it } from "vitest";
import { classifyLine } from "../../src/transcript/classify.ts";
import { foldEntries } from "../../src/transcript/fold.ts";
import { findSubagent, lastHumanUtterance } from "../../src/transcript/subagent.ts";
import type { LocalSessionRow } from "../../src/transcript/types.ts";
import { FIXTURE_LINES, sourceLines } from "./fixture.ts";

// サブエージェントの会話を本体の呼び出しへ結ぶ（決定 20）と、最後の人の発言（R2 の行の名前）

const row = (over: Partial<LocalSessionRow>): LocalSessionRow => ({
  machine_id: "mch_1",
  container_id: "dev-0",
  session_id: "wrap-0001",
  agent_id: "agent0001",
  parent_file_id: "aaaa-0",
  tool_use_id: null,
  ...over,
});

const call = (id: string, resultAgentId: string | null) => ({ id, resultAgentId, containerId: "dev-0", sessionId: "wrap-0001" });

describe("findSubagent", () => {
  it("tool_use_id の合う行を返す", () => {
    const target = row({ agent_id: "agent0001", tool_use_id: "toolu_0002" });
    expect(findSubagent(call("toolu_0002", null), [row({ agent_id: null }), target])).toBe(target);
  });

  it("tool_use_id の無い行は、結果の toolUseResult.agentId で結ぶ", () => {
    const target = row({ agent_id: "agent0001", tool_use_id: null });
    expect(findSubagent(call("toolu_0002", "agent0001"), [row({ agent_id: "agent0002" }), target])).toBe(target);
  });

  it("両方の手掛かりが違う行を指せば tool_use_id を先にする", () => {
    const byAgent = row({ agent_id: "agent0001", tool_use_id: null });
    const byTool = row({ agent_id: "agent0009", tool_use_id: "toolu_0002" });
    expect(findSubagent(call("toolu_0002", "agent0001"), [byAgent, byTool])).toBe(byTool);
  });

  it("どちらも合わなければ null", () => {
    expect(findSubagent(call("toolu_0002", "agent0001"), [row({ agent_id: "agent0002", tool_use_id: "toolu_9999" })])).toBeNull();
    expect(findSubagent(call("toolu_0002", null), [])).toBeNull();
  });

  it("ほかのラッパーのサブエージェントの会話の行と、本体の行を返さない", () => {
    const otherWrapper = row({ session_id: "wrap-0002", tool_use_id: "toolu_0002" });
    const otherContainer = row({ container_id: "ctr-0001", agent_id: "agent0001" });
    const body = row({ agent_id: null, tool_use_id: "toolu_0002" });
    expect(findSubagent(call("toolu_0002", "agent0001"), [otherWrapper, otherContainer, body])).toBeNull();
  });
});

describe("lastHumanUtterance", () => {
  const human = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });
  const units = (lines: readonly string[]) => foldEntries(sourceLines(lines).map(classifyLine));

  it("最後の人の発言を返す", () => {
    expect(lastHumanUtterance(units(FIXTURE_LINES))).toBe("見本: 画像つきの発言");
    expect(lastHumanUtterance(units([human("h1", "見本: 1"), human("h2", "見本: 2")]))).toBe("見本: 2");
  });

  it("コマンドと isMeta の行は数えない", () => {
    const command = human("c1", "<command-name>/clear</command-name>");
    const meta = JSON.stringify({ type: "user", uuid: "m1", isMeta: true, message: { role: "user", content: "見本: 注記" } });
    expect(lastHumanUtterance(units([human("h1", "見本: 本当の発言"), command, meta]))).toBe("見本: 本当の発言");
  });

  it("人の発言が無ければ null", () => {
    expect(lastHumanUtterance(units([JSON.stringify({ type: "user", uuid: "m1", isMeta: true, message: { role: "user", content: "x" } })]))).toBeNull();
    expect(lastHumanUtterance([])).toBeNull();
  });
});
