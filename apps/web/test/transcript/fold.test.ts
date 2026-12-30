import { WAKE_LINE } from "@nd-factory/contracts/hook-notice";
import { RELAY_PROMPT_MARK } from "@nd-factory/contracts/relay-prompt";
import { describe, expect, it, vi } from "vitest";
import { classifyLine } from "../../src/transcript/classify.ts";
import { createRawReporter, foldEntries, isAgentCall } from "../../src/transcript/fold.ts";
import type { DisplayUnit, LineEntry, SourceLine } from "../../src/transcript/types.ts";
import { FIXTURE_LINES, fixtureLine, sourceLine, sourceLines } from "./fixture.ts";

// 行の項目の並びを表示単位にまとめる（#399 の受け入れ条件 7。人の発言・応答・ツール・思考がそれぞれの単位になり、文を変えない）

function fold(lines: readonly SourceLine[]): readonly DisplayUnit[] {
  return foldEntries(lines.map(classifyLine));
}

function foldIds(ids: readonly string[]): readonly DisplayUnit[] {
  return fold(sourceLines(ids.map(fixtureLine)));
}

const human = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });
const meta = (uuid: string) => JSON.stringify({ type: "user", uuid, isMeta: true, message: { role: "user", content: "見本: 注記" } });

describe("起こす行（#3634）", () => {
  it("人の発言にせず、別の単位にする。人の文字が混ざった行は、人の発言のまま出す", () => {
    const units = fold(sourceLines([human("u-0", "見本: 依頼"), human("u-1", WAKE_LINE), human("u-2", `${WAKE_LINE}続けて`)]));
    expect(units.map((unit) => unit.kind)).toEqual(["human", "wake", "human"]);
  });
});

describe("foldEntries の正常", () => {
  it("見本の会話が、人の発言・応答・ツール・思考などそれぞれの単位になり、文が元の値と同じ", () => {
    const units = fold(sourceLines(FIXTURE_LINES));
    expect(units.map((unit) => unit.kind)).toEqual([
      "human",
      "assistant",
      "internal",
      "command",
      "compact",
      "internal",
      "system",
      "system",
      "assistant",
      "sidechain",
      "human",
      "assistant",
      "raw",
      "raw",
    ]);
    expect(units[0]).toMatchObject({ kind: "human", text: "見本: 人の発言（文字列）", source: { lines: [0] } });
    expect(units[3]).toMatchObject({ kind: "command", name: "/compact", args: "見本: コマンドの引数", output: "見本: コマンドの出力", source: { lines: [6, 7] } });
    expect(units[4]).toMatchObject({ kind: "compact", summary: "見本: 要約の本文", source: { lines: [8, 9] } });
    expect(units[5]).toMatchObject({ kind: "internal", count: 2, types: ["attachment", "file-history-snapshot"] });
    expect(units[10]).toMatchObject({ kind: "human", text: "見本: 画像つきの発言", images: [{ line: 17, path: [1], mediaType: "image/png" }] });
  });

  it("出力の token の数は、会話ログに書かれた値を 1 つの応答で 1 回だけ持ち、書かれていなければ持たない", () => {
    const part = (uuid: string, id: string, at: string, usage?: object) => JSON.stringify({ type: "assistant", uuid, timestamp: at, message: { id, model: "m", ...(usage === undefined ? {} : { usage }), content: [{ type: "text", text: "見本" }] } });
    const units = fold(sourceLines([
      part("a", "m1", "2026-01-02T00:00:00.000Z", { output_tokens: 300 }),
      part("b", "m1", "2026-01-02T00:00:05.000Z", { output_tokens: 300 }),
      part("c", "m2", "2026-01-02T00:00:06.000Z"),
    ]));
    expect(units[0]).toMatchObject({ outputTokens: 300, at: "2026-01-02T00:00:00.000Z", lastAt: "2026-01-02T00:00:05.000Z" });
    expect(units[1]).not.toHaveProperty("outputTokens");
  });

  it("同じ message.id の 3 行（thinking・text・tool_use）が 1 単位になり、結果が呼び出しのカードへ付く", () => {
    const units = foldIds(["a-0001", "a-0002", "a-0003", "u-0002"]);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({
      kind: "assistant",
      model: "claude-acme-model",
      source: { lines: [0, 1, 2, 3] },
      blocks: [
        { type: "thinking", text: "" },
        { type: "text", text: "見本: 応答の 2 行目" },
        { type: "tool_use", id: "toolu_0001", result: { isError: false, parts: [{ type: "text", text: "見本: ツールの結果" }] } },
      ],
    });
  });

  it("Agent の呼び出しの結果の toolUseResult.agentId を resultAgentId に写す", () => {
    const units = foldIds(["a-0005", "u-0007"]);
    expect(units[0]).toMatchObject({ kind: "assistant", blocks: [{ type: "tool_use", name: "Agent", resultAgentId: "agent0001" }] });
  });

  it("Agent と前の版の Task の呼び出しをサブエージェントの呼び出しと見分ける", () => {
    const block = (name: string) => ({ type: "tool_use" as const, id: "toolu_x", name, input: {}, result: null, resultAgentId: null });
    expect([block("Agent"), block("Task"), block("Bash")].map(isAgentCall)).toEqual([true, true, false]);
    expect(isAgentCall({ type: "text", text: "Agent" })).toBe(false);
  });

  it("compact_boundary と要約が 1 単位になる", () => {
    expect(foldIds(["s-0001", "u-0006"])).toEqual([{ kind: "compact", key: "L0", at: "2026-01-01T00:00:08.000Z", summary: "見本: 要約の本文", source: { lines: [0, 1] } }]);
  });

  it("会話ログの ID が変わると区切りが入り、世代だけが進んだときは書き換えの区切りになる", () => {
    const lines = [
      sourceLine(human("u-a", "見本: 前"), 0, { fileId: "aaaa-0", generation: 0 }),
      sourceLine(human("u-b", "見本: 別の会話ログ"), 1, { fileId: "bbbb-0", generation: 0 }),
      sourceLine(human("u-c", "見本: 書き換えた後"), 2, { fileId: "bbbb-1", generation: 1 }),
    ];
    const units = fold(lines);
    expect(units.map((unit) => unit.kind)).toEqual(["human", "file_switch", "human", "file_switch", "human"]);
    expect(units[1]).toMatchObject({ rewritten: false });
    expect(units[3]).toMatchObject({ rewritten: true });
  });

  it("続きの会話の最初の行に区切りが入り、引継ぎの文をその中へ畳む。後の発言はそのまま出す", () => {
    const next = { fileId: "bbbb-0", generation: 0 };
    const units = fold([
      sourceLine(human("u-a", "見本: 前"), 0, { fileId: "aaaa-0", generation: 0 }),
      { ...sourceLine(human("u-b", "見本: 引継ぎ"), 1, next), opens: true },
      sourceLine(human("u-c", "見本: 次の指示"), 2, next),
    ]);
    expect(units.map((unit) => unit.kind)).toEqual(["human", "relay_switch", "human"]);
    expect(units[1]).toMatchObject({ handover: "見本: 引継ぎ", source: { lines: [1] } });
    expect(units[2]).toMatchObject({ text: "見本: 次の指示" });
  });

  it("フロントから送った文の印を単位へ写し、元の行を参照する", () => {
    const entry = { ...classifyLine(sourceLine(human("u-a", "見本: 送った文"), 3)), kind: "human", text: "見本: 送った文", fromScreen: true } as const;
    expect(foldEntries([entry])).toEqual([{ kind: "human", key: "L3", at: null, text: "見本: 送った文", images: [], fromScreen: true, source: { lines: [3] } }]);
  });

  it("欠落範囲は gap の単位になる", () => {
    const gap: SourceLine = { line: 1, seq: 1, fileId: "f-0", generation: 0, gap: true, reason: "paused" };
    const units = fold([sourceLine(human("u-a", "見本: 前")), gap]);
    expect(units[1]).toEqual({ kind: "gap", key: "G1", reason: "paused" });
  });
});

describe("中継が会話を起動し直して送った文（#911）", () => {
  const ORDER = "見本: 引継ぎ文書を書き継ぐ";
  // Claude Code 2.1.349 が SessionStart の hook の出力を残す行の形
  const attachment = (uuid: string, stdout: string, hookEvent = "SessionStart") =>
    JSON.stringify({ type: "attachment", uuid, attachment: { type: "hook_success", hookName: `${hookEvent}:resume`, hookEvent, content: "", stdout: `${stdout}\n`, stderr: "", exitCode: 0 } });
  const mark = attachment("m-1", RELAY_PROMPT_MARK);
  const reply = JSON.stringify({ type: "assistant", uuid: "a-1", message: { id: "msg_1", model: "m", content: [{ type: "text", text: "見本: 応答" }] } });
  const kinds = (lines: readonly string[]) => fold(sourceLines(lines)).map((unit) => unit.kind);

  it("印の次の発言だけを、人の発言でない単位にする。同じ文を利用者が送れば人の発言のまま", () => {
    const units = fold(sourceLines([human("u-0", ORDER), mark, meta("m-2"), human("u-1", ORDER), reply, human("u-2", ORDER)]));
    expect(units.map((unit) => unit.kind)).toEqual(["human", "internal", "relay_prompt", "assistant", "human"]);
    expect(units[2]).toMatchObject({ text: ORDER, source: { lines: [3] } });
  });

  it("コマンドの形の指示も、同じ単位にする", () => {
    const command = JSON.stringify({ type: "user", uuid: "c-1", message: { role: "user", content: "<command-name>/goal</command-name><command-args>見本</command-args>" } });
    expect(fold(sourceLines([mark, command]))[1]).toMatchObject({ kind: "relay_prompt", text: "/goal 見本" });
  });

  it("続きの会話の最初の指示は区切りへ入れ、その次の発言は人の発言のまま出す", () => {
    const [first, ...rest] = sourceLines([mark, human("u-1", ORDER), human("u-2", "見本: 次の指示")]);
    expect(fold([{ ...first!, opens: true }, ...rest]).map((unit) => unit.kind)).toEqual(["relay_switch", "internal", "human"]);
  });

  it("指示が届かないまま応答が来たら、後の発言は人の発言のまま出す", () => {
    expect(kinds([mark, reply, human("u-1", ORDER)])).toEqual(["internal", "assistant", "human"]);
  });

  it("ほかの hook の出力と、印の文を貼り付けた利用者の発言は、印にしない", () => {
    expect(kinds([attachment("m-3", "{}"), human("u-1", ORDER)])).toEqual(["internal", "human"]);
    expect(kinds([attachment("m-4", RELAY_PROMPT_MARK, "Stop"), human("u-1", ORDER)])).toEqual(["internal", "human"]);
    expect(kinds([human("u-1", RELAY_PROMPT_MARK), human("u-2", ORDER)])).toEqual(["human", "human"]);
  });
});

describe("foldEntries の境界値", () => {
  it("呼び出しと結果の間に別の応答の行が挟まっても、同じ message.id の単位と呼び出しのカードへ足す", () => {
    const other = JSON.stringify({ type: "assistant", uuid: "a-x", message: { id: "msg_x", model: "m", content: [{ type: "text", text: "見本: 別の応答" }] } });
    const units = fold(sourceLines([fixtureLine("a-0001"), fixtureLine("a-0003"), other, fixtureLine("a-0002"), fixtureLine("u-0002")]));
    expect(units).toHaveLength(2);
    expect(units[0]).toMatchObject({
      kind: "assistant",
      source: { lines: [0, 1, 3, 4] },
      blocks: [{ type: "thinking" }, { type: "tool_use", result: { parts: [{ text: "見本: ツールの結果" }] } }, { type: "text", text: "見本: 応答の 2 行目" }],
    });
  });

  it("同じ uuid の行が 2 回来ると 1 回だけ出る", () => {
    const units = fold(sourceLines([fixtureLine("u-0001"), fixtureLine("u-0001"), fixtureLine("a-0002"), fixtureLine("a-0002")]));
    expect(units.map((unit) => unit.kind)).toEqual(["human", "assistant"]);
    expect(units[1]).toMatchObject({ blocks: [{ type: "text" }] });
  });

  it("呼び出しの無い結果は単独の単位になり、古い行を前に足して作り直すとカードへ付く", () => {
    const result = sourceLine(fixtureLine("u-0002"), 10);
    expect(fold([result])).toMatchObject([{ kind: "tool_result", result: { parts: [{ text: "見本: ツールの結果" }] } }]);
    const units = fold([sourceLine(fixtureLine("a-0003"), 9), result]);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ kind: "assistant", blocks: [{ type: "tool_use", result: { parts: [{ text: "見本: ツールの結果" }] } }] });
  });

  it("内部の行が続くと 1 単位、間に発言があると 2 単位", () => {
    expect(fold(sourceLines([meta("m1"), meta("m2"), meta("m3")]))).toMatchObject([{ kind: "internal", count: 3, types: ["user"] }]);
    expect(fold(sourceLines([meta("m1"), human("h1", "見本: 間"), meta("m2")])).map((unit) => unit.kind)).toEqual(["internal", "human", "internal"]);
  });

  it("知らない type の行が挟まっても、発言・応答・コマンドの単位は変わらない", () => {
    const ids = ["u-0001", "a-0002", "a-0003", "u-0002", "u-0004", "u-0005"];
    const unknown = JSON.stringify({ type: "future-kind" });
    // 行の番号をそろえ、知らない type の行の有無だけを変える
    const known = ids.map((id, i) => sourceLine(fixtureLine(id), i * 2));
    const mixed = known.flatMap((line, i) => [line, sourceLine(unknown, i * 2 + 1)]);
    const units = fold(mixed);
    expect(units.filter((unit) => unit.kind === "raw")).toHaveLength(ids.length);
    expect(units.filter((unit) => unit.kind !== "raw")).toEqual(fold(known));
  });

  it("どの行の項目もどれかの単位に入る（捨てない）", () => {
    const units = fold(sourceLines(FIXTURE_LINES));
    const covered = new Set<number>();
    const walk = (list: readonly DisplayUnit[]) => {
      for (const unit of list) {
        if ("source" in unit) unit.source.lines.forEach((line) => covered.add(line));
        if (unit.kind === "raw") covered.add(FIXTURE_LINES.indexOf(unit.text));
        if (unit.kind === "sidechain") walk(unit.units);
      }
    };
    walk(units);
    expect([...covered].sort((a, b) => a - b)).toEqual(FIXTURE_LINES.map((_, i) => i));
  });

  it("同じ入力からは同じ並びを返す", () => {
    const entries: LineEntry[] = sourceLines(FIXTURE_LINES).map(classifyLine);
    expect(foldEntries(entries)).toEqual(foldEntries(entries));
  });
});

describe("foldEntries の異常系", () => {
  it("isSidechain の行が本体に混ざると agentId ごとに畳まれる", () => {
    const side = (uuid: string, agentId: string, text: string) =>
      JSON.stringify({ type: "assistant", uuid, isSidechain: true, agentId, message: { id: `msg_${uuid}`, model: "m", content: [{ type: "text", text }] } });
    const units = fold(sourceLines([side("s1", "ag1", "見本: 1"), side("s2", "ag1", "見本: 2"), side("s3", "ag2", "見本: 3"), human("h", "見本: 本体")]));
    expect(units.map((unit) => unit.kind)).toEqual(["sidechain", "sidechain", "human"]);
    expect(units[0]).toMatchObject({ agentId: "ag1", source: { lines: [0, 1] }, units: [{ kind: "assistant" }, { kind: "assistant" }] });
    expect(units[1]).toMatchObject({ agentId: "ag2", units: [{ kind: "assistant", blocks: [{ text: "見本: 3" }] }] });
  });
});

describe("createRawReporter", () => {
  it("raw の件数と理由と type だけを 1 回だけ出し、元の行の文を出さない", () => {
    const warn = vi.fn();
    const report = createRawReporter({ warn });
    const units = fold(sourceLines(FIXTURE_LINES));
    report(units);
    report(units);
    expect(warn).toHaveBeenCalledTimes(1);
    const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(fields).toEqual({ raw_count: 2, reasons: { bad_json: 1, unknown_shape: 0, unknown_type: 1 }, types: ["future-kind"] });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("見本");
  });

  it("raw が無ければ出さない", () => {
    const warn = vi.fn();
    createRawReporter({ warn })(foldIds(["u-0001"]));
    expect(warn).not.toHaveBeenCalled();
  });
});
