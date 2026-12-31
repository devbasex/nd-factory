import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { type FeatureFlagName, isFeatureFlagName } from "../src/feature-flags.ts";
import type { SecretTool } from "../src/secret-tools.ts";
import { GenerateError } from "./generate-error.ts";

// ミッションシナリオ（docs/nd-factory/mission-scenarios.md の「配り方」）の Skill のフォルダから、一覧とファイルの中身を作る。
// 正本は data/mission-scenarios/（Claude Code のプラグインの形）で、フォルダを 1 つ足せば一覧に出る

type Texts = { readonly ja: string; readonly en: string };

/** フロントの一覧の 1 件。並びが出す順。feature は、On のときだけ置いて一覧に出すフィーチャートグルで、無ければ null */
type MissionScenario = { readonly id: string; readonly feature: FeatureFlagName | null; readonly name: Texts; readonly summary: Texts };
/** プラグインの根からのパスと、ファイルの中身 */
type PluginFiles = Readonly<Record<string, string>>;

const text = z.string().min(1);
const frontMatter = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  description: text,
  metadata: z.strictObject({ order: z.string().regex(/^[1-9][0-9]*$/), feature: z.string().refine(isFeatureFlagName, "フィーチャートグルの定義に無い").optional(), "title-ja": text, "title-en": text, "summary-ja": text, "summary-en": text }),
});

const SKILL_PATH = /^skills\/([^/]+)\/SKILL\.md$/;

function readFrontMatter(path: string, folder: string, body: string): z.infer<typeof frontMatter> {
  const head = /^---\n([\s\S]*?)\n---\n/.exec(body)?.[1];
  if (head === undefined) throw new GenerateError(`${path} に頭の値が無い`);
  let raw: unknown;
  try {
    raw = parse(head);
  } catch {
    throw new GenerateError(`${path} の頭の値を YAML として読めない`);
  }
  const result = frontMatter.safeParse(raw);
  if (!result.success) throw new GenerateError(`${path} の頭の値の形が違う: ${z.prettifyError(result.error)}`);
  if (result.data.name !== folder) throw new GenerateError(`${path} の name が ${result.data.name}（フォルダの名前と同じにする）`);
  return result.data;
}

/** 一覧。順の重なりは断る */
export function missionScenarioList(files: PluginFiles): MissionScenario[] {
  const found = Object.entries(files).flatMap(([path, body]) => {
    const folder = SKILL_PATH.exec(path)?.[1];
    return folder === undefined ? [] : [readFrontMatter(path, folder, body)];
  });
  const orders = found.map(({ metadata }) => Number(metadata.order));
  if (new Set(orders).size !== orders.length) throw new GenerateError("ミッションシナリオの order が重なる");
  return found
    .sort((a, b) => Number(a.metadata.order) - Number(b.metadata.order))
    .map(({ name, metadata: m }) => ({ id: name, feature: m.feature ?? null, name: { ja: m["title-ja"], en: m["title-en"] }, summary: { ja: m["summary-ja"], en: m["summary-en"] } }));
}

/** プラグインのフォルダのファイルを、パスの順に読む */
export async function readPluginFiles(dir: string): Promise<PluginFiles> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const paths = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort();
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await readFile(join(dir, path), "utf8")] as const)));
}

type Locale = keyof Texts;
const LOCALES: readonly Locale[] = ["ja", "en"];

/** 「シークレットの登録とテスト」が読む、ツールの一覧の置き場（プラグインの根から）。会話の AI が使う言語の分だけを読むよう、言語ごとに分ける */
export const secretToolsGuidePath = (locale: Locale): string => `skills/register-secret/tools.${locale}.json`;

const guideText = z.object({ how: text.optional(), scope: text.optional(), reason: text.optional() });
const toolMessages = z.object({ screens: z.object({ secrets: z.object({ tools: z.object({ items: z.record(z.string(), guideText) }) }) }) });

/**
 * 会話の AI が案内に使う、1 つの言語のツールの一覧。名前と種類は secret-tools.json、発行の手順などの文はフロントの翻訳のファイルから写す。
 * 登録するツールに手順か権限の文が、断るツールに理由か代わりの方法の文が無ければ止める
 */
export function secretToolsGuide(tools: readonly SecretTool[], locale: Locale, messages: unknown): Array<Record<string, unknown>> {
  const { items } = toolMessages.parse(messages).screens.secrets.tools;
  return tools.map((tool) => {
    const { id, group, aliases } = tool;
    const common = { id, group, name: tool.name[locale], ...(aliases === undefined ? {} : { aliases }) };
    const said = (key: keyof z.infer<typeof guideText>): string => {
      const found = items[id]?.[key];
      if (found === undefined) throw new GenerateError(`ツール ${id} の案内の文 ${key} が、翻訳のファイル（${locale}）に無い`);
      return found;
    };
    if (tool.group === "login") return common;
    if (tool.group === "refused") return { ...common, url: tool.url, reason: said("reason"), how: said("how") };
    const { url, names, labels, kind, delivery, check } = tool;
    return { ...common, url, names, labels: labels.map((label) => label[locale]), kind, delivery, checkable: check.by !== "none", how: said("how"), scope: said("scope") };
  });
}

/** 言語ごとのツールの一覧のファイル。`messagesOf` は、その言語の翻訳のファイルを読む */
export async function secretToolsGuideFiles(tools: readonly SecretTool[], messagesOf: (locale: Locale) => Promise<unknown>): Promise<PluginFiles> {
  return Object.fromEntries(await Promise.all(LOCALES.map(async (locale) => [secretToolsGuidePath(locale), `${JSON.stringify(secretToolsGuide(tools, locale, await messagesOf(locale)), null, 1)}\n`] as const)));
}
