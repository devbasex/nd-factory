import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import generatedFiles from "../generated/mission-scenario-files.json" with { type: "json" };
import { GenerateError } from "../scripts/generate-error.ts";
import { missionScenarioList, readPluginFiles, secretToolsGuide, secretToolsGuidePath } from "../scripts/mission-scenarios.ts";
import { DECISIONS_HEADINGS, DRAFT_STATUS, REQUIREMENTS_HEADINGS } from "../src/development/documents.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { secretCheckResult } from "../src/rows/local/secret-checks.ts";
import { sessionSettingChange, settingChange } from "../src/rows/local/setting-proposals.ts";
import { SECRET_TOOLS } from "../src/secret-tools.ts";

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

describe("「シークレットの登録とテスト」の手順書", () => {
  let body: string;
  beforeAll(async () => {
    body = (await readPluginFiles(DIR))["skills/register-secret/SKILL.md"] ?? "";
  });

  it("「初期設定」と「プロジェクトの追加」の後に出て、「初期設定」のシークレットの案内から呼ばれる", async () => {
    const files = await readPluginFiles(DIR);
    expect(missionScenarioList(files).map(({ id }) => id)).toEqual(["setup", "add-project", "register-secret", "start-development"]);
    expect(files["skills/setup/SKILL.md"]).toContain("nd-factory:register-secret");
  });

  // `nd-settings --help` に書き方の無い操作なので、手順書に書いた要素が API の受ける形と食い違えば、AI の要求が断られる
  it.each([["session_secrets/give", "session_secrets.give"], ["secret_checks/create", "secret_checks.create"]])("%s に渡すと書く要素の項目が、API の受ける項目と同じ", (path, name) => {
    const written = body.split("\n").find((line) => line.includes(`\`${path}\` に`));
    const sample = /`(\{.*\})`/.exec(written?.replaceAll(/<[^>]+>/g, '"x"') ?? "")?.[1] ?? "{}";
    const { item } = OPERATIONS.find((op) => op.name === name) as unknown as { item: { shape: Record<string, unknown> } };
    expect(Object.keys(JSON.parse(sample) as object).sort()).toEqual(Object.keys(item.shape).sort());
  });

  it("接続の確認の結果の種類ごとに、次にすることが 1 行ずつある", () => {
    const rows = [...body.matchAll(/^\| [^|]*（`([a-z_]+)`） \| [^|]+ \| [^|]+ \|$/gm)].map(([, result]) => result);
    expect(rows.sort()).toEqual([...secretCheckResult.options].sort());
  });
});

describe("「プロジェクトの追加」の手順書", () => {
  let files: Readonly<Record<string, string>>;
  let body: string;
  beforeAll(async () => {
    files = await readPluginFiles(DIR);
    body = files["skills/add-project/SKILL.md"] ?? "";
  });

  it("日本語と英語の名前と説明を持って一覧に出て、「初期設定」から呼ばれ、シークレットは登録の手順書を呼ぶ", () => {
    expect(missionScenarioList(files).find(({ id }) => id === "add-project")).toMatchObject({ name: { ja: "プロジェクトの追加", en: "Add a project" }, summary: { ja: expect.stringMatching(/./), en: expect.stringMatching(/./) } });
    expect(files["skills/setup/SKILL.md"]).toContain("nd-factory:add-project");
    expect(body).toContain("nd-factory:register-secret");
  });

  // 割り当てるチームと、共有文書を見られる人は、本人がカードで決める（P2）。ほかは AI が直に進める
  it("カードで待つのは、プロジェクトの作成と共有文書の置き場だけにする", () => {
    const kinds = new Set<string>(settingChange.options.map((option) => option.shape.kind.value));
    const named = [...body.matchAll(/`([a-z_]+)`/g)].map(([, name = ""]) => name).filter((name) => kinds.has(name));
    expect([...new Set(named)].sort()).toEqual(["project_create", "shared_document_place"]);
  });

  it("最初のセッションを始める要素が、API の受ける形に合う", () => {
    const values: Record<string, string> = { project_id: "prj_01935b4e-7c2a-7d10-8f3e-000000000001", machine_id: "mch_01935b4e-7c2a-7d10-8f3e-000000000001", repository: "acme/web", idempotency_key: "01935b4e-7c2a-4d10-8f3e-000000000001" };
    const written = body.split("\n").find((line) => line.includes("`session_containers/create` に"));
    const sample = JSON.parse(/`(\{.*\})`/.exec(written?.replaceAll(/"?<[^>]+>"?/g, '"x"') ?? "")?.[1] ?? "{}") as Record<string, string>;
    expect(Object.keys(sample)).toContain("first_message");
    const { item } = OPERATIONS.find((op) => op.name === "session_containers.create") as unknown as { item: { safeParse: (value: unknown) => { success: boolean; error?: unknown } } };
    expect(item.safeParse(Object.fromEntries(Object.keys(sample).map((key) => [key, values[key] ?? "x"]))).error).toBeUndefined();
  });
});

describe("「開発を始める」の手順書", () => {
  let files: Readonly<Record<string, string>>;
  let body: string;
  beforeAll(async () => {
    files = await readPluginFiles(DIR);
    body = files["skills/start-development/SKILL.md"] ?? "";
  });

  it("トグル development_start の下で、日本語と英語の名前と説明を持って一覧に出る", () => {
    expect(missionScenarioList(files).find(({ id }) => id === "start-development")).toMatchObject({ feature: "development_start", name: { ja: "開発を始める", en: "Start development" }, summary: { ja: expect.stringMatching(/./), en: expect.stringMatching(/./) } });
  });

  it("外へ書くときは、gh で直に写さず、必ずコマンド development を使うと書き、4 つのサブコマンドを順に案内する", () => {
    expect(body).toMatch(/外へ書くときは、必ずコマンド `development` を使う/);
    expect(body).toMatch(/`gh` で直に写さない/);
    const steps = body.slice(body.indexOf("## 1. "));
    const at = ["start", "repository", "next", "progress"].map((name) => steps.indexOf(`\`development ${name} <`));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("人の操作を待つのは、プロジェクトの作成・渡すものの確かめ・Pull Request のマージの 3 つだけで、GitHub App の接続はプロジェクトの作成のカードで行う", () => {
    const rows = body.slice(body.indexOf("| 待つもの |"), body.indexOf("待つときは")).trim().split("\n").slice(2);
    expect(rows.map((row) => /project_create.*GitHub App.*接続|この内容で渡す|コードのあるリポジトリか、ブランチの保護.*マージする/.exec(row) !== null)).toEqual([true, true, true]);
  });

  // 検査が求める見出しと先頭の文が手順書に無いと、AI の書いた文書がいつも 1 回は断られる
  it("渡す文書の見出しと先頭の文が、検査の求めるものと同じである", () => {
    for (const locale of ["ja", "en"] as const) {
      for (const text of [DRAFT_STATUS, ...Object.values(REQUIREMENTS_HEADINGS), ...Object.values(DECISIONS_HEADINGS)]) expect(body).toContain(text[locale]);
    }
  });
});

// 走査そのものは、プロジェクトのセッションの nd-ticket-scan が行う（apps/nd-runtime/test/ticket-scan.test.ts。#2494）
describe("Redmine の対象のチケットの案内", () => {
  it.each(["setup", "add-project"])("%s は、メインのリポジトリの管理先が Redmine で抽出条件が無いときだけ案内し、GitHub なら何も伝えない", async (id) => {
    const body = (await readPluginFiles(DIR))[`skills/${id}/SKILL.md`] ?? "";
    expect(body).toMatch(/contents\/\.ndf\/project\.json/);
    expect(body).toMatch(/`issues\.primary` が `redmine`/);
    expect(body).toMatch(/`issues\.redmine\.filter` が無/);
    expect(body.split("\n").filter((line) => /`redmine`/.test(line) && /何も伝えない/.test(line))).toHaveLength(1);
  });

  it("「プロジェクトの追加」は、足りない資格情報を 1 回だけ伝える", async () => {
    const line = (await readPluginFiles(DIR))["skills/add-project/SKILL.md"]?.split("\n").find((text) => text.includes("REDMINE_API_KEY"));
    expect(line).toMatch(/足りないものを 1 回だけ伝え/);
  });
});

describe("手順書に渡すツールの一覧", () => {
  const text = { how: "手順", scope: "権限", reason: "理由" };
  const messages = (items: Record<string, object>) => ({ screens: { secrets: { tools: { items } } } });
  const all = messages(Object.fromEntries(SECRET_TOOLS.map(({ id }) => [id, text])));

  it.each(["ja", "en"] as const)("すべてのツールを、生成物の %s の一覧に載せる。登録するツールには名前と案内が、断るツールには理由がある", (locale) => {
    const files: Readonly<Record<string, string>> = generatedFiles;
    const guide = JSON.parse(files[secretToolsGuidePath(locale)] ?? "[]") as Array<Record<string, unknown>>;
    expect(guide.map(({ id }) => id)).toEqual(SECRET_TOOLS.map(({ id }) => id));
    const filled = expect.stringMatching(/./);
    expect(guide.find(({ id }) => id === "slack")).toMatchObject({ names: ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_TEAM_ID"], kind: "env", checkable: true, how: filled, scope: filled });
    expect(guide.find(({ id }) => id === "aws_access_key")).toMatchObject({ group: "refused", reason: filled, how: filled });
  });

  it("確認の操作が無いツールだけを、確認できないものにする", () => {
    const unchecked = secretToolsGuide(SECRET_TOOLS, "ja", all).filter(({ checkable }) => checkable === false);
    expect(unchecked.map(({ id }) => id)).toEqual(["pypi", "packagist"]);
  });

  it("その言語に案内の文が無ければ、生成を止める", () => {
    expect(() => secretToolsGuide(SECRET_TOOLS, "en", messages({}))).toThrow(GenerateError);
  });
});

describe("missionScenarioList", () => {
  it("フォルダの名前の順でなく order の数の順に並べ、Skill でないファイルは載せない", () => {
    const list = missionScenarioList({ "skills/a/SKILL.md": skill("a", "10"), "skills/b/SKILL.md": skill("b", "2"), "skills/b/notes.md": "控え" });
    expect(list.map(({ id }) => id)).toEqual(["b", "a"]);
    expect(list[0]).toEqual({ id: "b", feature: null, name: { ja: "bの名前", en: "Title" }, summary: { ja: "要約", en: "Summary" } });
  });

  it.each([
    ["頭の値が無い", { "skills/a/SKILL.md": "# 手順\n" }],
    ["YAML として読めない", { "skills/a/SKILL.md": "---\nname: [\n---\n" }],
    ["英語の名前が無い", { "skills/a/SKILL.md": skill("a", "1", "title-en") }],
    ["日本語の説明が無い", { "skills/a/SKILL.md": skill("a", "1", "summary-ja") }],
    ["トグルの定義が無い", { "skills/a/SKILL.md": skill("a", "1").replace("metadata:", "metadata:\n  feature: no_such_flag") }],
    ["name がフォルダの名前と違う", { "skills/b/SKILL.md": skill("a", "1") }],
    ["order が重なる", { "skills/a/SKILL.md": skill("a", "1"), "skills/b/SKILL.md": skill("b", "1") }],
  ])("%s なら、生成を止める", (_name, files) => {
    expect(() => missionScenarioList(files)).toThrow(GenerateError);
  });
});
