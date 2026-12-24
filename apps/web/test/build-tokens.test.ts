// @vitest-environment node
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTokens, TOKENS_DIR } from "../scripts/build-tokens.ts";
import { THEME_SCHEMES } from "../src/ui/themes.ts";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function copy(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "tokens-"));
  for (const name of ["tokens.json", "tokens.dark.json", "tokens.generated.css"]) {
    await writeFile(join(dir, name), await readFile(join(TOKENS_DIR, name), "utf8"));
  }
  await cp(join(TOKENS_DIR, "themes"), join(dir, "themes"), { recursive: true });
  return dir;
}

describe("buildTokens", () => {
  it("コミットした生成物と一致し、ダークの値は prefers-color-scheme の中に出る", async () => {
    await expect(buildTokens("check")).resolves.toBeUndefined();
    const css = await readFile(join(TOKENS_DIR, "tokens.generated.css"), "utf8");
    const [light, dark] = css.split("@media (prefers-color-scheme: dark)");
    expect(light).toContain("--size-target-min: 44px;");
    expect(dark).toContain("--color-ground: #262624;");
  });

  it("配色テーマは data-theme の組に出て、OS の明暗の組より後に置かれ、テーマの明暗を color-scheme に書く（#1586）", async () => {
    const css = await readFile(join(TOKENS_DIR, "tokens.generated.css"), "utf8");
    const dark = css.indexOf("@media (prefers-color-scheme: dark)");
    for (const [theme, scheme] of Object.entries(THEME_SCHEMES)) {
      const at = css.indexOf(`:root[data-theme="${theme}"] {`);
      expect(at).toBeGreaterThan(dark);
      expect(css.slice(at).split("}")[0]).toContain(`color-scheme: ${scheme};`);
    }
  });

  it("配色テーマの JSON の値を変えても check が落ちる", async () => {
    const work = await copy();
    const path = join(work, "themes", "monokai.json");
    await writeFile(path, (await readFile(path, "utf8")).replace('"#272822"', '"#000000"'));
    await expect(buildTokens("check", work)).rejects.toThrow("tokens.generated.css");
  });

  it("JSON の値を変えると check が落ちる", async () => {
    const work = await copy();
    const json = (await readFile(join(work, "tokens.json"), "utf8")).replace('"44px"', '"40px"');
    await writeFile(join(work, "tokens.json"), json);
    await expect(buildTokens("check", work)).rejects.toThrow("tokens.generated.css");
  });
});

// 文字と背景の対比（WCAG 2.2 の AA）。フロントで重ねる組を並べ、明暗の両方の値で測る（#616 の受け入れ条件 4）
describe("色の対比", () => {
  const TONES = ["waiting", "running", "done", "stopped", "failed", "neutral", "pending", "approve"];
  // primary.soft は設定の開いた項目の見出しの帯（#709）
  const GROUNDS = ["ground", "surface", "side", "selected", "hover", "primary.soft"];
  const TEXTS: [string, string][] = [
    ...GROUNDS.flatMap((bg): [string, string][] => [["text", bg], ["muted", bg], ["link", bg]]),
    ["header.text", "header.bg"],
    ["header.muted", "header.bg"],
    ["primary.text", "primary.bg"],
    ["danger.text", "danger.bg"],
    ["muted", "tone.neutral.bg"],
    // 要対応の項目を開いたときの、帯の上の状態の印と文字
    ["tone.failed.text", "primary.soft"],
    ...TONES.map((tone): [string, string] => [`tone.${tone}.text`, `tone.${tone}.bg`]),
    // サインインのボタンの各社の色（#718）
    ["brand.google.text", "brand.google.bg"],
    ["brand.github.text", "brand.github.bg"],
  ];
  type Node = { $value?: string; [key: string]: unknown };
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (light! + 0.05) / (dark! + 0.05);
  };

  // 配色テーマはテーマの明暗の土台に重ねて測る（土台から受けるのは IdP のブランドの色だけ）
  const colorsOf = async (file: string): Promise<Node> => {
    const read = async (name: string) => (JSON.parse(await readFile(join(TOKENS_DIR, name), "utf8")) as { color: Node }).color;
    const theme = Object.entries(THEME_SCHEMES).find(([name]) => file === `themes/${name}.json`);
    if (theme === undefined) return read(file);
    return { ...(await read(theme[1] === "light" ? "tokens.json" : "tokens.dark.json")), ...(await read(file)) };
  };
  const FILES = ["tokens.json", "tokens.dark.json", ...Object.keys(THEME_SCHEMES).map((name) => `themes/${name}.json`)];

  it.each(FILES)("%s の文字は 4.5:1 以上、フォーカスの枠と危険な操作の枠線は 3:1 以上", async (file) => {
    const color = await colorsOf(file);
    const valueOf = (path: string) => {
      const value = path.split(".").reduce<Node | undefined>((node, key) => node?.[key] as Node | undefined, color)?.$value;
      if (value === undefined) throw new Error(`色が無い: ${path}`);
      return value;
    };
    const low = (pairs: [string, string][], min: number) => pairs.map(([fg, bg]) => `${fg} / ${bg} ${contrast(valueOf(fg), valueOf(bg)).toFixed(2)}`).filter((line) => Number(line.split(" ").at(-1)) < min);
    expect(low(TEXTS, 4.5)).toEqual([]);
    expect(low(GROUNDS.map((bg) => ["focus", bg]), 3)).toEqual([]);
    // 危険な操作の枠線と、その外側・内側の背景（#730）
    expect(low([["danger.border", "ground"], ["danger.border", "surface"]], 3)).toEqual([]);
    // 危険の文字と、文書のコードの色分け（コードの枠は surface、引用や表の中では ground と side の上にも出る。#1586）
    const CODES = ["comment", "keyword", "string", "number", "title", "deletion"];
    expect(low(["ground", "surface", "side"].flatMap((bg): [string, string][] => [["danger.ink", bg], ...CODES.map((code): [string, string] => [`code.${code}`, bg])]), 4.5)).toEqual([]);
  });
});

// 配色テーマのトークンの抜け（#1586）。テーマの JSON は、土台の色のうち IdP のブランドの色のほかをすべて持つ。
// 抜けると土台の配色の色が混ざるので、名前の一覧が土台と同じであることを確かめる
describe("配色テーマのトークン", () => {
  type Tree = { [key: string]: unknown };
  const leaves = (node: Tree, prefix = ""): string[] =>
    Object.entries(node).flatMap(([key, value]) =>
      typeof value === "object" && value !== null && !("$value" in value) ? leaves(value as Tree, `${prefix}${key}.`) : [`${prefix}${key}`],
    );
  const colorNames = async (file: string) => leaves((JSON.parse(await readFile(join(TOKENS_DIR, file), "utf8")) as { color: Tree }).color).sort();

  it("themes/ のファイルと、テーマの明暗の表が同じテーマを持つ", async () => {
    const files = (await readdir(join(TOKENS_DIR, "themes"))).filter((name) => name.endsWith(".json")).map((name) => name.replace(/\.json$/, ""));
    expect(files.sort()).toEqual(Object.keys(THEME_SCHEMES).sort());
  });

  it.each(Object.keys(THEME_SCHEMES))("%s は、土台の色のうちブランドの色のほかをすべて持ち、余分な色を持たない", async (theme) => {
    const base = (await colorNames("tokens.json")).filter((name) => !name.startsWith("brand."));
    expect(await colorNames(`themes/${theme}.json`)).toEqual(base);
    expect(await colorNames("tokens.dark.json")).toEqual(await colorNames("tokens.json"));
  });

  it.each(Object.keys(THEME_SCHEMES))("%s の CSS の組は、標準の組と同じ色の変数をすべて持つ", async (theme) => {
    const css = await readFile(join(TOKENS_DIR, "tokens.generated.css"), "utf8");
    const names = (block: string) => [...block.matchAll(/(--color-[a-z0-9-]+):/g)].map((match) => match[1]).sort();
    const standard = css.split("@media")[0]!;
    const block = css.slice(css.indexOf(`:root[data-theme="${theme}"] {`)).split("}")[0]!;
    expect(names(block)).toEqual(names(standard));
  });
});
