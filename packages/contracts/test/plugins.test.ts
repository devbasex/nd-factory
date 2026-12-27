import { describe, expect, it } from "vitest";
import missionPlugin from "../data/mission-scenarios/.claude-plugin/plugin.json" with { type: "json" };
import { pluginName, pluginPath, RESERVED_PLUGIN_NAMES } from "../src/plugins.ts";

// 入れるプラグインの名前と場所の決まり（docs/nd-factory/plugins.md の「1 つを置くまで」「名前の重なり」）

describe("プラグインの名前", () => {
  it.each(["release-notes", "a", "skill2", "a".repeat(64)])("受ける: %s", (name) => {
    expect(pluginName.safeParse(name).success).toBe(true);
  });

  it.each(["", ".hidden", "..", "a/b", "../a", "NDF", "a b", "a_b", "-a", "a-", "a--b", "a\n", "名前", "a".repeat(65)])("断る: %j", (name) => {
    expect(pluginName.safeParse(name).success).toBe(false);
  });

  it("渡さない名前に、NDF と、nd-factory が渡すプラグインの名前がある", () => {
    expect(RESERVED_PLUGIN_NAMES).toEqual(expect.arrayContaining(["ndf", missionPlugin.name]));
  });
});

describe("リポジトリの中のフォルダ", () => {
  it.each(["", "skills", "plugins/release notes", ".claude/skills/a", "..a/b"])("受ける: %j", (path) => {
    expect(pluginPath.safeParse(path).success).toBe(true);
  });

  it.each(["/etc", "..", "../a", "a/../b", "a/..", ".", "./a", "a//b", "a/", "a\\b", "a\nb"])("断る: %j", (path) => {
    expect(pluginPath.safeParse(path).success).toBe(false);
  });
});
