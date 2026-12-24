import { describe, expect, it } from "vitest";
import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { classifyLine } from "../../src/transcript/classify.ts";
import type { LineEntry } from "../../src/transcript/types.ts";
import { FIXTURE_LINES, fixtureLine, sourceLine } from "./fixture.ts";

// 1 行を写しの表で行の項目に分ける（#399 の受け入れ条件 7。文の中身を変えず、知らない形も元の行のまま出す）

function classify(id: string): LineEntry {
  return classifyLine(sourceLine(fixtureLine(id), 7));
}

describe("classifyLine の写しの表", () => {
  it("文字列の user は human になり、文が元の値と同じ", () => {
    const entry = classify("u-0001");
    expect(entry).toMatchObject({ kind: "human", text: "見本: 人の発言（文字列）", uuid: "u-0001", line: 7, at: "2026-01-01T00:00:00.000Z" });
  });

  it("assistant の行は message.id・model・ブロックを持つ assistant_part になる。空の thinking は空の文のまま", () => {
    expect(classify("a-0001")).toMatchObject({
      kind: "assistant_part",
      messageId: "msg_0001",
      model: "claude-acme-model",
      blocks: [{ type: "thinking", text: "" }],
    });
    expect(classify("a-0002")).toMatchObject({ kind: "assistant_part", blocks: [{ type: "text", text: "見本: 応答の 2 行目" }] });
    expect(classify("a-0003")).toMatchObject({
      kind: "assistant_part",
      blocks: [{ type: "tool_use", id: "toolu_0001", name: "Bash", input: { command: "echo 見本: ツールの入力" }, result: null, resultAgentId: null }],
    });
  });

  it("並びの user の tool_result は tool_use_id・is_error・中身を持つ", () => {
    expect(classify("u-0002")).toMatchObject({
      kind: "user_blocks",
      parts: [{ type: "tool_result", toolUseId: "toolu_0001", result: { isError: false, parts: [{ type: "text", text: "見本: ツールの結果" }] } }],
      resultAgentId: null,
    });
    expect(classify("u-0007")).toMatchObject({
      kind: "user_blocks",
      parts: [{ type: "tool_result", toolUseId: "toolu_0002", result: { parts: [{ type: "text", text: "見本: サブエージェントの最後の報告" }] } }],
      resultAgentId: "agent0001",
    });
  });

  it("並びの user の文と画像は、文のまま・画像は位置の参照だけを持つ", () => {
    expect(classify("u-0008")).toMatchObject({
      kind: "user_blocks",
      parts: [
        { type: "text", text: "見本: 画像つきの発言" },
        { type: "image", ref: { line: 7, path: [1], mediaType: "image/png", bytes: 8 } },
      ],
    });
  });

  it("isMeta の user は内部の行になる", () => {
    expect(classify("u-0003")).toMatchObject({ kind: "internal", type: "user" });
  });

  it("<command-name> で始まる発言はコマンドの名前と引数、<local-command-stdout> は出力になる", () => {
    expect(classify("u-0004")).toMatchObject({ kind: "command", name: "/compact", args: "見本: コマンドの引数" });
    expect(classify("u-0005")).toMatchObject({ kind: "command_output", text: "見本: コマンドの出力" });
  });

  it("要約の境目と要約の本文", () => {
    expect(classify("s-0001")).toMatchObject({ kind: "compact_boundary", preTokens: 12345 });
    expect(classify("u-0006")).toMatchObject({ kind: "compact_summary", text: "見本: 要約の本文" });
  });

  it("attachment と message を持たない既知の種類は内部の行になる", () => {
    expect(classify("t-0001")).toMatchObject({ kind: "internal", type: "attachment" });
    expect(classify("file-history-snapshot")).toMatchObject({ kind: "internal", type: "file-history-snapshot" });
    expect(classifyLine(sourceLine('{"type":"api-request-example","x":1}'))).toMatchObject({ kind: "internal", type: "api-request-example" });
  });

  it.each(["data-flow-records", "atis-latch", "bridge-session", "call-started"])("%s は内部の行になる", (type) => {
    expect(classifyLine(sourceLine(JSON.stringify({ type })))).toMatchObject({ kind: "internal", type });
  });

  it("system の warning と、API のエラーの assistant は system になる", () => {
    expect(classify("s-0002")).toMatchObject({ kind: "system", level: "warning", text: "見本: 注意の行" });
    expect(classify("a-0004")).toMatchObject({ kind: "system", level: "error", text: "見本: API のエラー" });
  });

  it("isSidechain の行は agentId と、ふだんの分け方で分けた中身を持つ", () => {
    expect(classify("a-0101")).toMatchObject({
      kind: "sidechain",
      agentId: "agent0001",
      inner: { kind: "assistant_part", messageId: "msg_0101", blocks: [{ type: "text", text: "見本: サブエージェントの応答" }] },
    });
  });

  it("見本のどの行も投げずに分けられる", () => {
    FIXTURE_LINES.forEach((line, i) => expect(() => classifyLine(sourceLine(line, i))).not.toThrow());
  });
});

describe("classifyLine の hook の知らせ", () => {
  const notice = (output: string, event = "Stop") =>
    `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\n${event} hook blocking error from command "${event}": ${output}\n</system-reminder>`;
  const entryOf = (content: string) => classifyLine(sourceLine(JSON.stringify({ type: "user", uuid: "u-h", message: { role: "user", content } })));

  it.each([
    ["1 行の文", "（nd-factory のフロントから送った）", "Stop", "見本: 作業中に送った文"],
    ["呼び名のある印と複数行の文", "（nd-factory のフロントから ops が送った）", "Stop", "見本: 1 行目\n\n  3 行目\n</system-reminder>\n5 行目"],
    ["起動の後に渡した文", "（nd-factory のフロントから送った）", "SessionStart", "見本: 起動の後の文"],
    // 前の印。前の印で送られた文と、更新前の nd ランタイムが残るので、人の文として読み続ける（#1508）
    ["前の印の 1 行の文", "（nd-factory の画面から送った）", "Stop", "見本: 作業中に送った文"],
    ["前の印の呼び名のある印", "（nd-factory の画面から ops が送った）", "Stop", "見本: 1 行目\n2 行目"],
    ["前の印の起動の後に渡した文", "（nd-factory の画面から送った）", "SessionStart", "見本: 起動の後の文"],
  ])("フロントから送った文は、包み無しで送った文のとおりの human になる（%s）", (_, mark, event, text) => {
    expect(entryOf(notice(`${mark}\n${text}`, event))).toMatchObject({ kind: "human", text, fromScreen: true });
  });

  it("Claude Code が閉じる前に挟む空の行を外し、文の後ろに添えた画像の行を読み分けられる形にする（#1272）", () => {
    const image = "[画像 1] /nd-relay/images/inp_0190a0b0-0000-7000-8000-000000000001/1.png";
    const entry = entryOf(notice(`（nd-factory のフロントから ops が送った）\n見本: これを見て\n${image}\n`));
    expect(entry).toMatchObject({ kind: "human", text: `見本: これを見て\n${image}`, fromScreen: true });
  });

  it.each([
    ["印が無い", "見本: ほかの hook の文"],
    ["印が頭に無い", "見本: ほかの hook の文\n（nd-factory のフロントから送った）\n見本: 引用"],
    ["前の印が頭に無い", "見本: ほかの hook の文\n（nd-factory の画面から送った）\n見本: 引用"],
  ])("%s hook の知らせは内部の行になる", (_, output) => {
    expect(entryOf(notice(output))).toMatchObject({ kind: "internal", type: "user" });
  });

  it("応答の途中に渡した文の行も、送った文のとおりの human になる。印が頭に無い行と、ほかの hook の行は内部の行のまま（#1023）", () => {
    const attached = (content: string, hookEvent = "PostToolBatch") =>
      classifyLine(sourceLine(JSON.stringify({ type: "attachment", uuid: "u-a", attachment: { type: "hook_additional_context", hookEvent, content: [content] } })));
    const sent = "（nd-factory のフロントから ops が送った）\n見本: 1 行目\n2 行目";
    expect(attached(sent)).toMatchObject({ kind: "human", text: "見本: 1 行目\n2 行目", fromScreen: true });
    // 前の印も人の文として読む（#1508）
    expect(attached("（nd-factory の画面から ops が送った）\n見本: 1 行目")).toMatchObject({ kind: "human", text: "見本: 1 行目", fromScreen: true });
    expect(attached(`見本: ほかの文\n${sent}`)).toMatchObject({ kind: "internal", type: "attachment" });
    expect(attached(sent, "SessionStart")).toMatchObject({ kind: "internal", type: "attachment" });
    const agentMark = "（nd-factory が送った依頼。人が書いた文ではない。出所: 「会話に対処を頼む」を ops が押した）";
    const agent = attached(`${agentMark}\n見本: 止まっています`);
    expect(agent).toMatchObject({ kind: "human", text: "見本: 止まっています", agent: { origin: "ask_conversation", by: "ops" } });
    expect(agent).not.toHaveProperty("fromScreen");
  });

  it.each([
    ["押した人の呼び名のある印", "（nd-factory が送った依頼。人が書いた文ではない。出所: 「会話に対処を頼む」を ops が押した）", { origin: "ask_conversation", by: "ops" }],
    ["呼び名の無い印", "（nd-factory が送った依頼。人が書いた文ではない。出所: 「会話に対処を頼む」）", { origin: "ask_conversation", by: null }],
    ["知らない出所の印", "（nd-factory が送った依頼。人が書いた文ではない。出所: 「見本の仕組み」）", { origin: null, by: null }],
  ])("nd-factory の仕組みが組んだ文は、人の印を付けず、出所を持つ human になる（%s・#1085）", (_, mark, agent) => {
    const entry = entryOf(notice(`${mark}\n見本: 止まっています`));
    expect(entry).toMatchObject({ kind: "human", text: "見本: 止まっています", agent });
    expect(entry).not.toHaveProperty("fromScreen");
  });

  it("シークレットを渡した知らせは、応答の終わりに届いても途中に届いても、発言でなく知らせの行になる。形を読めなければ仕組みの文のまま出す（#2032）", () => {
    const mark = "（nd-factory が送った依頼。人が書いた文ではない。出所: 「シークレットを渡す」）";
    const text = secretsNoticeText([{ name: "ACME_TOKEN", kind: "env", again: false }], ["aws"]);
    const expected = { kind: "secrets_notice", text, names: ["ACME_TOKEN"], missing: ["aws"] };
    expect(entryOf(notice(`${mark}\n${text}`))).toMatchObject(expected);
    const attachment = { type: "hook_additional_context", hookEvent: "PostToolBatch", content: [`${mark}\n${text}`] };
    expect(classifyLine(sourceLine(JSON.stringify({ type: "attachment", uuid: "u-a", attachment })))).toMatchObject(expected);
    expect(entryOf(notice(`${mark}\n見本: 知らない形`))).toMatchObject({ kind: "human", agent: { origin: "secrets_given", by: null } });
  });

  it("包みの無い発言は、印の文字を含んでいても元の文のまま", () => {
    const text = "（nd-factory のフロントから送った）\n見本: 端末で打った文";
    const entry = entryOf(text);
    expect(entry).toMatchObject({ kind: "human", text });
    expect(entry).not.toHaveProperty("fromScreen");
  });
});

describe("classifyLine の境界値", () => {
  it("秘密の形の文字列を含む行がそのまま出る（伏せない。決定 219）", () => {
    // 走査の道具に拾われないよう、作り物の秘密の形をつないで作る
    const secret = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
    const token = ["ghp", "_", "0".repeat(36)].join("");
    const line = JSON.stringify({ type: "user", uuid: "u-s", message: { role: "user", content: `見本: 鍵 ${secret} と ${token}` } });
    expect(classifyLine(sourceLine(line))).toMatchObject({ kind: "human", text: `見本: 鍵 ${secret} と ${token}` });
    const tool = JSON.stringify({
      type: "assistant",
      uuid: "a-s",
      message: { id: "msg_s", model: "m", content: [{ type: "tool_use", id: "toolu_s", name: "Bash", input: { env: `TOKEN=${token}` } }] },
    });
    expect(classifyLine(sourceLine(tool))).toMatchObject({ blocks: [{ type: "tool_use", input: { env: `TOKEN=${token}` } }] });
  });

  it("文を切り詰めない", () => {
    const long = "見本".repeat(100_000);
    const line = JSON.stringify({ type: "user", uuid: "u-l", message: { role: "user", content: long } });
    const entry = classifyLine(sourceLine(line));
    expect(entry.kind === "human" && entry.text).toBe(long);
  });
});

describe("classifyLine の異常系", () => {
  it("知らない type は raw（unknown_type）で元の行のまま出る", () => {
    const text = fixtureLine("future-kind");
    expect(classifyLine(sourceLine(text))).toMatchObject({ kind: "raw", reason: "unknown_type", type: "future-kind", text });
  });

  it("壊れた JSON は raw（bad_json）で元の行のまま出る", () => {
    const text = fixtureLine("u-0009");
    expect(classifyLine(sourceLine(text))).toMatchObject({ kind: "raw", reason: "bad_json", type: null, text });
  });

  it("user と assistant で message の形が違う行は raw（unknown_shape）になる", () => {
    const text = '{"type":"assistant","uuid":"a-x","message":"見本: 形の違う message"}';
    expect(classifyLine(sourceLine(text))).toMatchObject({ kind: "raw", reason: "unknown_shape", type: "assistant", text });
    expect(classifyLine(sourceLine("[1,2]"))).toMatchObject({ kind: "raw", reason: "unknown_shape", type: null });
  });

  it("知っている type の中の知らないブロックは raw_block になる", () => {
    expect(classify("a-0006")).toMatchObject({
      kind: "assistant_part",
      blocks: [{ type: "raw_block", json: JSON.stringify({ type: "future_block", value: "見本: 知らないブロック" }) }],
    });
  });
});
