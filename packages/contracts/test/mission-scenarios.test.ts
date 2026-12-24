import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { GenerateError } from "../scripts/generate-error.ts";
import { missionScenarioList, readPluginFiles } from "../scripts/mission-scenarios.ts";

// ミッションシナリオの正本と、一覧の作り方（docs/nd-factory/mission-scenarios.md の「配り方」）

const DIR = fileURLToPath(new URL("../data/mission-scenarios", import.meta.url));
const skill = (name: string, order: string, drop = ""): string =>
  ["---", `name: ${name}`, "description: 案内する", "metadata:", `  order: "${order}"`, `  title-ja: ${name}の名前`, "  title-en: Title", "  summary-ja: 要約", "  summary-en: Summary", "---", "", "# 手順", ""].filter((line) => drop === "" || !line.includes(drop)).join("\n");

describe("ミッションシナリオの正本", () => {
  let files: Readonly<Record<string, string>>;
  beforeAll(async () => {
    files = await readPluginFiles(DIR);
  });

  it("プラグインの名前は nd-factory で、/nd-factory:<ID> で呼べる", () => {
    expect(JSON.parse(files[".claude-plugin/plugin.json"] ?? "")).toMatchObject({ name: "nd-factory" });
  });

  it("「初期設定」が、日本語と英語の名前と説明を持って一覧に出る", () => {
    const [setup] = missionScenarioList(files);
    expect(setup).toMatchObject({ id: "setup", name: { ja: "初期設定", en: "Initial setup" } });
    for (const text of Object.values(setup?.summary ?? {})) expect(text).not.toBe("");
  });
});

describe("missionScenarioList", () => {
  it("フォルダの名前の順でなく order の数の順に並べ、Skill でないファイルは載せない", () => {
    const list = missionScenarioList({ "skills/a/SKILL.md": skill("a", "10"), "skills/b/SKILL.md": skill("b", "2"), "skills/b/notes.md": "控え" });
    expect(list.map(({ id }) => id)).toEqual(["b", "a"]);
    expect(list[0]).toEqual({ id: "b", name: { ja: "bの名前", en: "Title" }, summary: { ja: "要約", en: "Summary" } });
  });

  it.each([
    ["頭の値が無い", { "skills/a/SKILL.md": "# 手順\n" }],
    ["YAML として読めない", { "skills/a/SKILL.md": "---\nname: [\n---\n" }],
    ["英語の名前が無い", { "skills/a/SKILL.md": skill("a", "1", "title-en") }],
    ["日本語の説明が無い", { "skills/a/SKILL.md": skill("a", "1", "summary-ja") }],
    ["name がフォルダの名前と違う", { "skills/b/SKILL.md": skill("a", "1") }],
    ["order が重なる", { "skills/a/SKILL.md": skill("a", "1"), "skills/b/SKILL.md": skill("b", "1") }],
  ])("%s なら、生成を止める", (_name, files) => {
    expect(() => missionScenarioList(files)).toThrow(GenerateError);
  });
});
