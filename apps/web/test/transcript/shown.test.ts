import { describe, expect, it } from "vitest";
import { classifyLine } from "../../src/transcript/classify.ts";
import { foldEntries } from "../../src/transcript/fold.ts";
import { shownUnits } from "../../src/transcript/shown.ts";
import type { DisplayUnit } from "../../src/transcript/types.ts";
import { sourceLines } from "./fixture.ts";

// 会話の流れに描く単位の選び方（#1010）。既定では内部の行と思考を出さず、切り替えで内部の行と本文のある思考を出す

let next = 0;
const id = () => `u-${(next += 1)}`;
const human = (text: string) => JSON.stringify({ type: "user", uuid: id(), message: { role: "user", content: text } });
const part = (messageId: string, block: object) => JSON.stringify({ type: "assistant", uuid: id(), message: { id: messageId, model: "m", content: [block] } });
const thinking = (messageId: string, text = "") => part(messageId, { type: "thinking", thinking: text });
const toolUse = (messageId: string, callId: string, name = "Bash") => part(messageId, { type: "tool_use", id: callId, name, input: {} });
const toolResult = (callId: string) => JSON.stringify({ type: "user", uuid: id(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "見本: 結果" }] } });
const text = (messageId: string, body: string) => part(messageId, { type: "text", text: body });
const record = (type: string, extra: object = {}) => JSON.stringify({ type, uuid: id(), ...extra });
const system = (subtype: string, level?: string) => JSON.stringify({ type: "system", uuid: id(), subtype, ...(level === undefined ? {} : { level, content: `見本: ${level}` }) });
const notice = () => JSON.stringify({ type: "user", uuid: id(), origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification><status>completed</status><summary>見本</summary></task-notification>" } });

// Issue の内訳に近い、オーガナイザーのセッションの会話ログの見本。1 回の応答ごとに、ツールの呼び出しの間へ記録の行が挟まる
function sampleLog(): string[] {
  const lines: string[] = [];
  for (let turn = 0; turn < 14; turn += 1) {
    lines.push(human(`見本: 指示 ${turn}`), record("queue-operation"), record("last-prompt"), record("mode"), record("permission-mode"), record("session-owner"), record("atis-latch"));
    for (let call = 0; call < 6; call += 1) {
      const messageId = `m-${turn}-${call}`;
      const callId = `c-${turn}-${call}`;
      // 思考の 9 割以上は本文が空
      lines.push(thinking(messageId, call === 0 && turn % 4 === 0 ? "見本: 考え" : ""), record("api-request-start"), toolUse(messageId, callId));
      lines.push(record("data-flow-records"), record("api-request-end"), record("attachment", { attachment: { type: "deferred_tools_record" } }), toolResult(callId), record("pr-link"));
    }
    lines.push(text(`m-${turn}-end`, `見本: 応答 ${turn}`), system("stop_hook_summary"), system("turn_duration"));
    if (turn % 5 === 0) lines.push(notice(), system("api_error", "error"), system("hook", "warning"), system("away_summary"));
  }
  return lines;
}

function fold(lines: readonly string[]): readonly DisplayUnit[] {
  return foldEntries(sourceLines(lines).map(classifyLine));
}

const thinkings = (units: readonly DisplayUnit[]) => units.flatMap((unit) => (unit.kind === "assistant" ? unit.blocks.filter((block) => block.type === "thinking") : []));

it.each([false, true])("渡し直しただけのシークレットの知らせは出さず、初めてのものと CLI を入れられなかったものは出す（切り替え %s、#2032）", (detail) => {
  const unit = (key: string, names: string[], missing: string[]): DisplayUnit => ({ kind: "secrets_notice", key, at: null, text: "見本", names, missing, source: { lines: [0] } });
  expect(shownUnits([unit("new", ["ACME_TOKEN"], []), unit("again", [], []), unit("cli", [], ["aws"])], detail).map(({ key }) => key)).toEqual(["new", "cli"]);
});

describe("shownUnits の既定（切り替えを入れていない）", () => {
  it("内訳に近い見本の会話ログで、描く単位の数が、内部の行と思考の行を除いた会話ログから作った単位の数と同じになる", () => {
    const lines = sampleLog();
    const units = fold(lines);
    expect(units.filter((unit) => unit.kind === "internal").length).toBeGreaterThan(14 * 6);
    const shown = shownUnits(units, false);
    const withoutRecords = fold(lines.filter((line) => classifyLine(sourceLines([line])[0]!).kind !== "internal" && !line.includes('"type":"thinking"')));
    expect(shown.map((unit) => unit.kind)).toEqual(shownUnits(withoutRecords, false).map((unit) => unit.kind));
    // 6 回のツールの実行は 1 つにまとまる
    expect(shown.length).toBe(14 * (1 + 1 + 1) + 3 * 3);
  });

  it("内部の行と思考は出ず、会話の発言・ツールの実行・裏の作業の知らせ・エラーと警告の system の行は今のまま出る", () => {
    const shown = shownUnits(fold(sampleLog()), false);
    expect(shown.some((unit) => unit.kind === "internal")).toBe(false);
    expect(thinkings(shown)).toEqual([]);
    const kinds = new Set(shown.map((unit) => unit.kind));
    expect([...kinds].sort()).toEqual(["assistant", "human", "system", "task_notice", "tool_group"]);
    expect(shown.filter((unit) => unit.kind === "system").map((unit) => unit.kind === "system" && unit.level)).toEqual(["error", "warning", "error", "warning", "error", "warning"]);
    const tools = shown.flatMap((unit) => (unit.kind === "tool_group" ? unit.units.flatMap((inner) => inner.blocks) : []));
    expect(tools).toHaveLength(14 * 6);
    expect(tools.every((block) => block.type === "tool_use" && block.result !== null)).toBe(true);
  });

  it("思考だけの応答は単位ごと出ず、元の単位の並びは変えない", () => {
    const units = fold([human("見本"), thinking("m1", "見本: 考え"), text("m2", "見本: 応答")]);
    expect(shownUnits(units, false).map((unit) => unit.kind)).toEqual(["human", "assistant"]);
    expect(units.map((unit) => unit.kind)).toEqual(["human", "assistant", "assistant"]);
  });

  it("内部の行だけで分かれていたサブエージェントの会話は、1 つにまとまる", () => {
    const side = (line: string) => JSON.stringify({ ...JSON.parse(line), isSidechain: true, agentId: "a1" });
    const units = fold([side(text("s1", "見本: 1")), record("attachment"), side(text("s2", "見本: 2"))]);
    expect(units.map((unit) => unit.kind)).toEqual(["sidechain", "internal", "sidechain"]);
    const shown = shownUnits(units, false);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ kind: "sidechain", agentId: "a1", source: { lines: [0, 2] } });
    expect(shown[0]?.kind === "sidechain" && shown[0].units.map((unit) => unit.kind)).toEqual(["assistant", "assistant"]);
  });

  it("内部の行だけで分かれていた要約の区切りと要約の本文は、1 つにまとまる", () => {
    const boundary = JSON.stringify({ type: "system", uuid: id(), subtype: "compact_boundary", compactMetadata: { preTokens: 1 } });
    const summary = JSON.stringify({ type: "user", uuid: id(), isCompactSummary: true, message: { role: "user", content: "見本: 要約" } });
    const shown = shownUnits(fold([boundary, record("attachment"), summary]), false);
    expect(shown).toEqual([expect.objectContaining({ kind: "compact", summary: "見本: 要約", source: { lines: [0, 2] } })]);
  });
});

describe("shownUnits のツールの実行のまとめ（#1035）", () => {
  // 単位の種類と、まとまりの中のツールの名前
  const outline = (units: readonly DisplayUnit[]) =>
    units.map((unit) => {
      if (unit.kind === "tool_group") return unit.units.flatMap((inner) => inner.blocks.map((block) => (block.type === "tool_use" ? block.name : block.type)));
      if (unit.kind === "assistant") return unit.blocks.map((block) => (block.type === "tool_use" ? block.name : block.type)).join("+");
      return unit.kind;
    });

  it("応答をまたいで続いた実行が 1 つにまとまり、返事の文は外に残って区切りになる", () => {
    const units = fold([human("見本"), text("m1", "調べる"), toolUse("m1", "c1"), toolResult("c1"), record("mode"), toolUse("m2", "c2", "Read"), toolResult("c2"), text("m3", "分かった"), toolUse("m3", "c3")]);
    expect(outline(shownUnits(units, false))).toEqual(["human", "text", ["Bash", "Read"], "text", ["Bash"]]);
  });

  it("サブエージェント・問い・人の発言・エラーは、まとめに入らず区切りになる", () => {
    const lines = [toolUse("m1", "c1"), toolUse("m1", "c2", "Agent"), toolUse("m1", "c3"), toolUse("m2", "c4", "Task"), toolUse("m3", "c5"), toolUse("m4", "c6", "AskUserQuestion"), toolUse("m5", "c7"), human("見本"), toolUse("m6", "c8"), system("api_error", "error"), toolUse("m7", "c9")];
    expect(outline(shownUnits(fold(lines), false))).toEqual([["Bash"], "Agent", ["Bash"], "Task", ["Bash"], "AskUserQuestion", ["Bash"], "human", ["Bash"], "system", ["Bash"]]);
  });

  it("分けた単位の鍵は重ならず、実行が続いてもまとまりの鍵は変わらない", () => {
    const lines = [text("m1", "調べる"), toolUse("m1", "c1"), text("m1", "続ける"), toolUse("m1", "c2")];
    const before = shownUnits(fold(lines), false).map((unit) => unit.key);
    expect(new Set(before).size).toBe(4);
    expect(shownUnits(fold([...lines, toolUse("m2", "c3")]), false).map((unit) => unit.key)).toEqual(before);
  });

  it("文と問いの間にツールの実行があって分けても、文の単位に、問いのある応答だという印が残る", () => {
    const [body] = shownUnits(fold([text("m1", "#108 の件"), toolUse("m1", "c1"), toolUse("m1", "c2", "AskUserQuestion")]), false);
    expect(body).toMatchObject({ kind: "assistant", asks: true, blocks: [{ type: "text" }] });
  });

  it("サブエージェントの会話の中の実行もまとまる", () => {
    const side = (line: string) => JSON.stringify({ ...JSON.parse(line), isSidechain: true, agentId: "a1" });
    const [shown] = shownUnits(fold([side(toolUse("s1", "c1")), side(toolUse("s2", "c2"))]), false);
    expect(shown?.kind === "sidechain" && outline(shown.units)).toEqual([["Bash", "Bash"]]);
  });
});

describe("shownUnits の切り替えを入れたとき", () => {
  it("内部の行は今のとおり畳んだ単位で出て、本文のある思考は出る。本文が空の思考は出ない", () => {
    const units = fold([human("見本"), record("mode"), record("pr-link"), thinking("m1", "見本: 考え"), thinking("m2"), toolUse("m2", "c1"), toolResult("c1")]);
    const shown = shownUnits(units, true);
    expect(shown.map((unit) => unit.kind)).toEqual(["human", "internal", "assistant", "assistant"]);
    expect(shown[1]).toMatchObject({ kind: "internal", count: 2, types: ["mode", "pr-link"], source: { lines: [1, 2] } });
    expect(thinkings(shown)).toEqual([{ type: "thinking", text: "見本: 考え" }]);
    expect(shown[3]?.kind === "assistant" && shown[3].blocks.map((block) => block.type)).toEqual(["tool_use"]);
  });
});
