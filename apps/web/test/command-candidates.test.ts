import { describe, expect, it } from "vitest";
import { candidatesOf, commandQueryOf, commandTextOf, matchCommands } from "../src/screens/local/command-candidates.ts";

// 会話の入力欄の命令の候補の絞り込み（docs/nd-factory/detail/local-conversation.md の「命令の候補」、#1492）

const COMMANDS = {
  skills: [
    { name: "ndf:release", description: "Release." },
    { name: "add-dir", description: "Add a directory." },
    { name: "ndf:cross-review", description: "Review." },
  ],
  builtins: ["compact", "clear"] as const,
};
const names = (items: readonly { name: string }[]): string[] => items.map((item) => item.name);

describe("candidatesOf", () => {
  it("組み込みの命令を先に、あとは Skill を名前の順に並べる", () => {
    expect(names(candidatesOf({ ...COMMANDS, builtins: [...COMMANDS.builtins] }))).toEqual(["clear", "compact", "add-dir", "ndf:cross-review", "ndf:release"]);
  });

  it("一覧を受け取れない会話（null）は候補が無い", () => {
    expect(candidatesOf(null)).toEqual([]);
  });
});

describe("commandQueryOf", () => {
  it.each([
    ["/", ""],
    ["/com", "com"],
    ["/ndf:re", "ndf:re"],
  ])("文の先頭の / に続く名前を返す: %s", (text, query) => {
    expect(commandQueryOf(text)).toBe(query);
  });

  it.each(["見て /tmp/x", "https://example.com/a", "/compact ", "/compact 指示", "1 行目\n/clear", ""])("名前の後ろに空白があるか、先頭が / でない文には出さない: %s", (text) => {
    expect(commandQueryOf(text)).toBeNull();
  });
});

describe("matchCommands", () => {
  const all = candidatesOf({ ...COMMANDS, builtins: [...COMMANDS.builtins] });

  it("名前の頭で当たるものを先に、名前の中の語の頭で当たるものを後に並べる", () => {
    expect(names(matchCommands(all, "re"))).toEqual(["ndf:cross-review", "ndf:release"]);
    expect(names(matchCommands(all, "c"))).toEqual(["clear", "compact", "ndf:cross-review"]);
  });

  it(":・_・- を無視し、大文字と小文字を区別しない", () => {
    expect(names(matchCommands(all, "adddir"))).toEqual(["add-dir"]);
    expect(names(matchCommands(all, "NDFCross"))).toEqual(["ndf:cross-review"]);
  });

  it("当たりが無ければ空", () => {
    expect(matchCommands(all, "tmp/notes.md")).toEqual([]);
  });
});

it("選んだ命令は、続けて引数を書けるよう後ろに空白を置いて入れる", () => {
  expect(commandTextOf({ kind: "builtin", name: "compact" })).toBe("/compact ");
});
