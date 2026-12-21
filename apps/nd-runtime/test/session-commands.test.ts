import { SKILL_DESCRIPTION_MAX } from "@nd-factory/contracts/session-commands";
import { describe, expect, it } from "vitest";
import { commandsOf, skillsOfListing, skillsOfLog, skillsOfReads } from "../src/session-commands.ts";

// 会話で使える命令の一覧（docs/nd-factory/detail/machine-inputs.md の「一覧を送る」、#1492）

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
/** Claude Code 2.1.353 の会話ログの `skill_listing` の行と同じ形 */
const listingLine = (content: string): string => JSON.stringify({ parentUuid: "u-0", isSidechain: false, attachment: { type: "skill_listing", content }, type: "attachment" });
const userLine = (text: string): string => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const base64 = (lines: readonly string[]): string => Buffer.from(`${lines.join("\n")}\n`).toString("base64");

describe("skillsOfListing", () => {
  it("`- <名前>: <説明>` の行から名前と説明を読み、説明の無い行は空の説明にする", () => {
    expect(skillsOfListing("- ndf:release: Release a merged change.\n- simplify\n- review: Review the diff: twice.")).toEqual([
      { name: "ndf:release", description: "Release a merged change." },
      { name: "simplify", description: "" },
      { name: "review", description: "Review the diff: twice." },
    ]);
  });

  it("形に合わない行と、同じ名前の 2 つ目は読まず、長い説明は上限の長さで切る", () => {
    const skills = skillsOfListing(`見出し\n- bad/name: x\n- one: ${"あ".repeat(SKILL_DESCRIPTION_MAX + 5)}\n- one: again`);
    expect(skills.map((skill) => skill.name)).toEqual(["one"]);
    expect([...(skills[0]?.description ?? "")]).toHaveLength(SKILL_DESCRIPTION_MAX);
  });
});

describe("skillsOfLog", () => {
  it("最後の `skill_listing` の行を読む。利用者の文に同じ語があっても読まない", () => {
    const text = [listingLine("- old: Old."), userLine('"skill_listing" を説明して'), listingLine("- new: New.")].join("\n");
    expect(skillsOfLog(text)).toEqual([{ name: "new", description: "New." }]);
  });

  it("`skill_listing` の行が無ければ null", () => {
    expect(skillsOfLog(userLine("こんにちは"))).toBeNull();
    expect(skillsOfLog(userLine('"skill_listing"'))).toBeNull();
  });
});

describe("skillsOfReads", () => {
  it("会話ログのパスで本体の会話に結び、別の会話・別のコンテナの Skill を混ぜない。サブエージェントの会話ログは読まない", () => {
    const convs = [
      { path: "/nd-relay/a/one.jsonl", containerId: SES, sessionId: "organizer-1" },
      { path: "/nd-relay/b/two.jsonl", containerId: OTHER, sessionId: "organizer-1" },
      { path: "/nd-relay/a/sub.jsonl", containerId: SES, sessionId: "organizer-1", sub: { agentId: "agent1" } },
    ];
    const reads = [
      { path: "/nd-relay/a/one.jsonl", body: base64([listingLine("- ndf:release: Release.")]) },
      { path: "/nd-relay/b/two.jsonl", body: base64([listingLine("- carul:deploy: Deploy carul.")]) },
      { path: "/nd-relay/a/sub.jsonl", body: base64([listingLine("- sub-only: Sub.")]) },
      { path: "/nd-relay/c/unknown.jsonl", body: base64([listingLine("- stray: Stray.")]) },
    ];
    expect(skillsOfReads(reads, convs)).toEqual([
      { containerId: SES, sessionId: "organizer-1", skills: [{ name: "ndf:release", description: "Release." }] },
      { containerId: OTHER, sessionId: "organizer-1", skills: [{ name: "carul:deploy", description: "Deploy carul." }] },
    ]);
  });

  it("`skill_listing` の行の無い増えた分では、会話の Skill を返さない（前に読んだものを残す）", () => {
    expect(skillsOfReads([{ path: "/nd-relay/a/one.jsonl", body: base64([userLine("続き")]) }], [{ path: "/nd-relay/a/one.jsonl", containerId: SES, sessionId: "organizer-1" }])).toEqual([]);
  });
});

describe("commandsOf", () => {
  const skills = [{ name: "ndf:release", description: "Release." }];

  it("セッションのコンテナの人が話す会話だけに Skill を載せ、組み込みの命令はまだ載せない", () => {
    expect(commandsOf({ containerId: SES, role: "organizer" }, skills)).toEqual({ skills, builtins: [] });
  });

  it.each([
    ["開発コンテナの会話（Skill の起動の案内が届かない）", { containerId: "dev-0", role: "organizer" }, skills],
    ["実行の会話", { containerId: SES, role: "conductor" }, skills],
    ["バトラーの会話", { containerId: SES, role: "butler" }, skills],
    ["まだ `skill_listing` の行を読んでいない会話", { containerId: SES, role: "organizer" }, undefined],
  ])("%s には送らない", (_name, conversation, known) => {
    expect(commandsOf(conversation, known)).toBeNull();
  });
});
