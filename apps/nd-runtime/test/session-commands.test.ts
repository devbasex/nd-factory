import { SESSION_SKILLS_MAX, SKILL_DESCRIPTION_MAX } from "@nd-factory/contracts/session-commands";
import { describe, expect, it } from "vitest";
import { COMMAND_RESULT_WAIT_MS, commandStep, commandsOf, compactedOfReads, type CommandSituation, skillsOfListing, skillsOfLog, skillsOfReads } from "../src/session-commands.ts";

// 会話で使える命令の一覧（docs/nd-factory/detail/machine-inputs.md の「一覧を送る」、#1492）

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
/** Claude Code 2.1.353 の会話ログの `skill_listing` の行と同じ形 */
const listingLine = (content: string): string => JSON.stringify({ parentUuid: "u-0", isSidechain: false, attachment: { type: "skill_listing", content }, type: "attachment" });
const userLine = (text: string): string => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const base64 = (lines: readonly string[]): string => Buffer.from(`${lines.join("\n")}\n`).toString("base64");

describe("skillsOfListing", () => {
  it("`- <名前>: <説明>` の行から名前と説明を読み、説明の無い行は空の説明にする", () => {
    expect(skillsOfListing("- ndf:release: Release a merged change.\n- simplify\n- review: Review the diff: twice.").skills).toEqual([
      { name: "ndf:release", description: "Release a merged change." },
      { name: "simplify", description: "" },
      { name: "review", description: "Review the diff: twice." },
    ]);
  });

  it("形に合わない行と、同じ名前の 2 つ目は読まず、長い説明は上限の長さで切る", () => {
    const { skills, remaining } = skillsOfListing(`見出し\n- bad/name: x\n- one: ${"あ".repeat(SKILL_DESCRIPTION_MAX + 5)}\n- one: again`);
    expect(skills.map((skill) => skill.name)).toEqual(["one"]);
    expect([...(skills[0]?.description ?? "")]).toHaveLength(SKILL_DESCRIPTION_MAX);
    expect(remaining).toBe(0);
  });

  it("上限を超えた分は、残りの数で返す。形に合わない行と同じ名前の 2 つ目は数えない（#4025）", () => {
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `- skill-${i}: S.`);
    const cut = skillsOfListing([...lines(SESSION_SKILLS_MAX + 2), "- skill-0: again", `- skill-${SESSION_SKILLS_MAX}: again`, "- bad/name: x"].join("\n"));
    expect([cut.skills.length, cut.skills.at(-1)?.name, cut.remaining]).toEqual([SESSION_SKILLS_MAX, `skill-${SESSION_SKILLS_MAX - 1}`, 2]);
    expect(skillsOfListing(lines(SESSION_SKILLS_MAX).join("\n")).remaining).toBe(0);
  });
});

describe("skillsOfLog", () => {
  it("最後の `skill_listing` の行を読む。利用者の文に同じ語があっても読まない", () => {
    const text = [listingLine("- old: Old."), userLine('"skill_listing" を説明して'), listingLine("- new: New.")].join("\n");
    expect(skillsOfLog(text)).toEqual({ skills: [{ name: "new", description: "New." }], remaining: 0 });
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
      { containerId: SES, sessionId: "organizer-1", listing: { skills: [{ name: "ndf:release", description: "Release." }], remaining: 0 } },
      { containerId: OTHER, sessionId: "organizer-1", listing: { skills: [{ name: "carul:deploy", description: "Deploy carul." }], remaining: 0 } },
    ]);
  });

  it("`skill_listing` の行の無い増えた分では、会話の Skill を返さない（前に読んだものを残す）", () => {
    expect(skillsOfReads([{ path: "/nd-relay/a/one.jsonl", body: base64([userLine("続き")]) }], [{ path: "/nd-relay/a/one.jsonl", containerId: SES, sessionId: "organizer-1" }])).toEqual([]);
  });
});

describe("commandsOf", () => {
  const skills = [{ name: "ndf:release", description: "Release." }];

  it("セッションのコンテナの人が話す会話だけに、Skill と許す命令を載せる", () => {
    expect(commandsOf({ containerId: SES, role: "organizer" }, skills)).toEqual({ skills, builtins: ["compact", "clear"] });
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

describe("compactedOfReads", () => {
  /** Claude Code 2.1.353 の会話ログの要約の区切りの行と同じ形 */
  const boundary = JSON.stringify({ parentUuid: null, isSidechain: false, type: "system", subtype: "compact_boundary", content: "Conversation compacted" });

  it("要約の区切りの行が載った本体の会話だけを返し、利用者の文の同じ語やサブエージェントの会話ログでは返さない", () => {
    const convs = [
      { path: "/nd-relay/a/one.jsonl", containerId: SES, sessionId: "organizer-1" },
      { path: "/nd-relay/a/two.jsonl", containerId: SES, sessionId: "organizer-2" },
      { path: "/nd-relay/a/sub.jsonl", containerId: SES, sessionId: "organizer-1", sub: { agentId: "agent1" } },
    ];
    const reads = [
      { path: "/nd-relay/a/one.jsonl", body: base64([userLine("続き"), boundary]) },
      { path: "/nd-relay/a/two.jsonl", body: base64([userLine("compact_boundary を説明して")]) },
      { path: "/nd-relay/a/sub.jsonl", body: base64([boundary]) },
    ];
    expect(compactedOfReads(reads, convs)).toEqual([{ containerId: SES, sessionId: "organizer-1" }]);
  });
});

describe("commandStep（端末へ打ち込む決まり）", () => {
  const at = 1_000_000;
  const base: CommandSituation = { terminal: "ready", claimed: false, typed: undefined, compactedAt: undefined, clearedAt: undefined, now: at };

  it("渡す前の命令は、打てる端末なら claimed を記し、選択肢を出している間・作業の途中などは待つ", () => {
    expect(commandStep({ state: "pending" }, base)).toEqual({ kind: "report", result: { state: "claimed" } });
    expect(commandStep({ state: "pending" }, { ...base, terminal: "wait" })).toEqual({ kind: "wait" });
  });

  it("渡す先の会話が無ければ届いていないと返し、端末に書きかけの文があれば、理由を付けて渡す前のまま待たせる", () => {
    expect(commandStep({ state: "pending" }, { ...base, terminal: "gone" })).toEqual({ kind: "report", result: { state: "failed", failure: "not_delivered" } });
    expect(commandStep({ state: "pending" }, { ...base, terminal: "draft" })).toEqual({ kind: "report", result: { state: "pending", held: { result: "held", reason: "terminal_draft", next: "unblock" } } });
  });

  it("claimed を記した後に 1 度だけ打ち、打った後は打ち直さない", () => {
    expect(commandStep({ state: "claimed" }, { ...base, claimed: true })).toEqual({ kind: "type" });
    expect(commandStep({ state: "claimed" }, { ...base, claimed: true, typed: { command: "compact", at } })).toEqual({ kind: "wait" });
  });

  it("起こし直して、打ったかの分からない claimed の命令は、打たずに確かめられないと返す", () => {
    expect(commandStep({ state: "claimed" }, base)).toEqual({ kind: "report", result: { state: "failed", failure: "unconfirmed" } });
  });

  it("`/compact` は打った後に要約の区切りが載ったら、`/clear` は同じコンテナで新しい会話が始まったら delivered", () => {
    const compact = { ...base, typed: { command: "compact" as const, at } };
    expect(commandStep({ state: "claimed" }, { ...compact, compactedAt: at - 1 })).toEqual({ kind: "wait" });
    expect(commandStep({ state: "claimed" }, { ...compact, compactedAt: at + 5_000, clearedAt: at - 1 })).toEqual({ kind: "report", result: { state: "delivered" } });
    const clear = { ...base, typed: { command: "clear" as const, at } };
    expect(commandStep({ state: "claimed" }, { ...clear, compactedAt: at + 1 })).toEqual({ kind: "wait" });
    expect(commandStep({ state: "claimed" }, { ...clear, clearedAt: at + 1 })).toEqual({ kind: "report", result: { state: "delivered" } });
  });

  it("打った後 10 分のうちに結果が見えなければ、確かめられないと返す", () => {
    const typed = { command: "compact" as const, at };
    expect(commandStep({ state: "claimed" }, { ...base, typed, now: at + COMMAND_RESULT_WAIT_MS - 1 })).toEqual({ kind: "wait" });
    expect(commandStep({ state: "claimed" }, { ...base, typed, now: at + COMMAND_RESULT_WAIT_MS })).toEqual({ kind: "report", result: { state: "failed", failure: "unconfirmed" } });
  });
});
