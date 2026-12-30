import { describe, expect, it } from "vitest";
import { inputMark, isWakeLine, readHookContext, readHookNotice, WAKE_LINE } from "../src/hook-notice.ts";

const notice = (text: string): string => `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": ${text}\n</system-reminder>`;
const context = (text: string) => ({ type: "hook_additional_context", hookEvent: "PostToolBatch", content: [text] });

describe("別のセッションから届いた文の頭の 1 行（#1983）", () => {
  const sent = `${inputMark("acme-dev", "session_message", 12)}\n#12 を流して\n続きの行`;

  it("応答の終わりと途中のどちらでも、送り元の番号と文を読み取れる", () => {
    const expected = { text: "#12 を流して\n続きの行", agent: { origin: "session_message", by: null, session: 12 } };
    expect(readHookNotice(notice(sent))).toEqual(expected);
    expect(readHookContext(context(sent))).toEqual(expected);
  });

  it("人が書いた文とも、仕組みが組んだ決まった文とも別に読む", () => {
    expect(inputMark(null, "session_message", 12)).toContain("S12");
    expect(readHookNotice(notice(`${inputMark("acme-dev", undefined)}\n見本`))).toEqual({ text: "見本" });
    expect(readHookNotice(notice(`${inputMark("acme-dev", "ask_conversation")}\n見本`))).toEqual({ text: "見本", agent: { origin: "ask_conversation", by: "acme-dev" } });
  });

  it("渡らなかったことの知らせは、仕組みが組んだ文と読み、人の文とも別のセッションの文とも、誰かが押したとも読まない（#3477）", () => {
    expect(readHookNotice(notice(`${inputMark("acme-dev", "session_message_failed")}\n見本`))).toEqual({ text: "見本", agent: { origin: "session_message_failed", by: null } });
  });

  it("文の途中にある同じ印は、送り元として読まない", () => {
    expect(readHookContext(context(`見本\n${sent}`))).toBeNull();
  });
});

describe("起こす行（#3599）", () => {
  it("起こす行だけを読み分け、人の文字が混ざった文と、フロントから送った文には当てない", () => {
    expect(isWakeLine(WAKE_LINE)).toBe(true);
    expect(isWakeLine(`${WAKE_LINE}\n`)).toBe(true);
    for (const text of [`${WAKE_LINE}続けて`, `続けて${WAKE_LINE}`, "", inputMark(null, undefined)]) expect(isWakeLine(text)).toBe(false);
  });

  it("端末で 1 行として打てる", () => {
    expect(WAKE_LINE).not.toMatch(/[\r\n]/);
  });
});
