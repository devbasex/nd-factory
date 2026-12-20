import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import StyleDictionary from "style-dictionary";
import type { DesignTokens } from "style-dictionary/types";
import { THEME_SCHEMES } from "../src/ui/themes.ts";

// 見た目の値の JSON（Design Tokens Format）から CSS の変数を作る。write は書き出し、check はコミットした生成物と比べる。
// 配色テーマ（themes/<テーマ>.json）は明暗の土台に重ねて色だけを出し、<html data-theme="<テーマ>"> のときに OS の明暗より先に効かせる

export const TOKENS_DIR = resolve(fileURLToPath(new URL("../src/ui", import.meta.url)));
const OUTPUT = "tokens.generated.css";

const BASES = { light: "tokens.json", dark: "tokens.dark.json" } as const;

const readTokens = async (path: string): Promise<DesignTokens> => JSON.parse(await readFile(path, "utf8")) as DesignTokens;

const isGroup = (node: unknown): node is DesignTokens => typeof node === "object" && node !== null && !("$value" in node);

// 土台にテーマの値を重ねる。値（$value を持つ節）は丸ごと置き換え、群は名前ごとに重ねる
function overlay(base: DesignTokens, top: DesignTokens): DesignTokens {
  const merged: DesignTokens = { ...base };
  for (const [key, value] of Object.entries(top)) {
    const under = merged[key];
    merged[key] = isGroup(under) && isGroup(value) ? overlay(under, value) : value;
  }
  return merged;
}

async function variables(tokens: DesignTokens): Promise<string[]> {
  const dictionary = new StyleDictionary({
    tokens,
    platforms: {
      css: {
        // 値は JSON に書いた単位と色の字のまま写すので、名前の変換だけを掛ける
        transforms: ["name/kebab"],
        files: [{ destination: OUTPUT, format: "css/variables" }],
      },
    },
    log: { warnings: "error", verbosity: "silent", errors: { brokenReferences: "throw" } },
  });
  const [file] = await dictionary.formatPlatform("css");
  return String(file?.output ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("--"));
}

async function render(dir: string): Promise<string> {
  const bases = { light: await readTokens(join(dir, BASES.light)), dark: await readTokens(join(dir, BASES.dark)) };
  const light = await variables(bases.light);
  const dark = await variables(bases.dark);
  const block = (lines: string[], indent: string) => lines.map((l) => `${indent}${l}`).join("\n");
  const themes: string[] = [];
  for (const [theme, scheme] of Object.entries(THEME_SCHEMES)) {
    const colors = (await variables(overlay(bases[scheme], await readTokens(join(dir, "themes", `${theme}.json`))))).filter((line) => line.startsWith("--color-"));
    themes.push(`:root[data-theme="${theme}"] {`, `  color-scheme: ${scheme};`, block(colors, "  "), "}");
  }
  return [
    "/* tokens.json・tokens.dark.json・themes/*.json から scripts/build-tokens.ts が作る。手で直さない */",
    ":root {",
    block(light, "  "),
    "}",
    "@media (prefers-color-scheme: dark) {",
    "  :root {",
    block(dark, "    "),
    "  }",
    "}",
    ...themes,
    "",
  ].join("\n");
}

export async function buildTokens(mode: "write" | "check", dir: string = TOKENS_DIR): Promise<void> {
  const css = await render(dir);
  const path = join(dir, OUTPUT);
  if (mode === "write") {
    await writeFile(path, css);
    return;
  }
  const current = await readFile(path, "utf8").catch(() => "");
  if (current !== css) throw new Error(`生成物が古い: ${path}（npm run generate で直す）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] === "check" ? "check" : "write";
  try {
    await buildTokens(mode);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
