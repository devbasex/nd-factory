import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { GenerateError } from "../scripts/generate-error.ts";
import { missionScenarioList, readPluginFiles } from "../scripts/mission-scenarios.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { sessionSettingChange, settingChange } from "../src/rows/local/setting-proposals.ts";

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

  // 手順書を足したときにも効くよう、文でなく、手順書が名指しする案の種類と操作を見る（#2429。docs/nd-factory/mission-freedom.md の K6 と K7）
  it("利用者の確定を待つと書く所は、割り当てと見られる範囲を変える案か、消すと戻せない案だけを名指しする", () => {
    const kindsOf = (shape: typeof sessionSettingChange | typeof settingChange): string[] => shape.options.map((option) => option.shape.kind.value);
    const confirmed = new Set(kindsOf(sessionSettingChange).filter((kind) => kind !== "secret_entry"));
    const known = new Set(kindsOf(settingChange));
    for (const [path, body] of Object.entries(files).filter(([name]) => name.endsWith("/SKILL.md"))) {
      const waiting = body.split("\n").filter((line) => line.includes("確定"));
      for (const line of waiting) {
        const named = [...line.matchAll(/`([a-z_]+)`/g)].map(([, name = ""]) => name).filter((name) => known.has(name));
        expect(named, `${path}: ${line}`).not.toEqual([]);
        expect(named.filter((name) => !confirmed.has(name)), `${path}: ${line}`).toEqual([]);
      }
    }
  });

  it("AI が直に変えると書く操作は、ミッションの証明で通る。シークレットの登録を含む", () => {
    const called = Object.values(files).flatMap((body) => [...body.matchAll(/`([a-z_]+)\/([a-z_]+)`/g)].map(([, entity, verb]) => `${entity}.${verb}`));
    expect(called).toContain("secrets.create");
    for (const name of called) expect(OPERATIONS.find((op) => op.name === name), name).toMatchObject({ missionClosed: null });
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
