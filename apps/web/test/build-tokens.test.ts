// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTokens, TOKENS_DIR } from "../scripts/build-tokens.ts";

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

  it("JSON の値を変えると check が落ちる", async () => {
    const work = await copy();
    const json = (await readFile(join(work, "tokens.json"), "utf8")).replace('"44px"', '"40px"');
    await writeFile(join(work, "tokens.json"), json);
    await expect(buildTokens("check", work)).rejects.toThrow("tokens.generated.css");
  });
});

// 文字と背景の対比（WCAG 2.2 の AA）。画面で重ねる組を並べ、明暗の両方の値で測る（#616 の受け入れ条件 4）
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

  it.each(["tokens.json", "tokens.dark.json"])("%s の文字は 4.5:1 以上、フォーカスの枠と危険な操作の枠線は 3:1 以上", async (file) => {
    const { color } = JSON.parse(await readFile(join(TOKENS_DIR, file), "utf8")) as { color: Node };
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
  });
});
