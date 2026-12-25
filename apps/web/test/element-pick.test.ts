import { describe, expect, it } from "vitest";
import { readPickReply } from "../src/screens/documents/element-pick.ts";

// 枠から届いた値の検査（docs/nd-factory/element-pick.md の「枠との受け渡し」）

const INNER = {} as Window;
const PICKED = { nd: "element-pick", kind: "picked", selector: "#cart .buy", text: "注文を確定する", width: 123, height: 35, frame_width: 390, can_widen: true, can_restore: false };
const read = (data: unknown, over: { origin?: string; source?: Window | null } = {}, inner: Window | null = INNER) => readPickReply({ data, origin: "null", source: INNER, ...over }, inner);

describe("枠から届いた値の検査", () => {
  it("今の枠の中から届いた値を読み、知らない項目は捨てる", () => {
    expect(read({ ...PICKED, document: "https://evil.example/" })).toEqual(PICKED);
    for (const kind of ["ready", "done", "cancel"]) expect(read({ nd: "element-pick", kind, element: PICKED })).toEqual({ nd: "element-pick", kind });
  });

  it("ほかの送り元の値を捨てる", () => {
    expect(read(PICKED, { source: {} as Window })).toBeNull();
    expect(read(PICKED, { source: null }, null)).toBeNull();
    expect(read(PICKED, { origin: "https://app.example.com" })).toBeNull();
  });

  it.each([null, "ran", 1, {}, { ...PICKED, nd: "other" }])("選ぶ部品のものでない知らせ %j を捨てる", (data) => {
    expect(read(data)).toBeNull();
  });

  it.each([
    ["上限ちょうど", { selector: "a".repeat(300), text: "あ".repeat(200), width: 100_000 }],
    ["下限ちょうど", { selector: "a", text: "", width: 0, height: 0, frame_width: 0 }],
  ])("範囲の中の値を受ける: %s", (_name, over) => {
    expect(read({ ...PICKED, ...over })).toEqual({ ...PICKED, ...over });
  });

  it.each([
    ["セレクターが空", { selector: "" }],
    ["セレクターが長い", { selector: "a".repeat(301) }],
    ["セレクターに改行", { selector: "a\nb" }],
    ["セレクターが文字でない", { selector: ["a"] }],
    ["文が長い", { text: "あ".repeat(201) }],
    ["文が無い", { text: undefined }],
    ["幅が負", { width: -1 }],
    ["高さが整数でない", { height: 1.5 }],
    ["高さが数でない", { height: "35" }],
    ["枠の幅が大きい", { frame_width: 100_001 }],
    ["知らない種類", { kind: "attach" }],
  ])("形・長さ・範囲の外れた値は、切り詰めずに 1 つも使わない: %s", (_name, over) => {
    expect(read({ ...PICKED, ...over })).toBe("unusable");
  });
});
