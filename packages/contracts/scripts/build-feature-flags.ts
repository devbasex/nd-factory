import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { namesIn } from "./build-machine-endpoint.ts";

// フィーチャートグルの定義（data/feature-flags/<名前>.json）を集めた生成物を作る。
// 生成物が衝突で壊れていても作り直せるよう、packages/contracts/src の値を読み込まない

const CONTRACTS_DIR = fileURLToPath(new URL("..", import.meta.url));
const FLAGS = "data/feature-flags";
const OUTPUT = "src/feature-flags.generated.ts";

const base = {
  // 使う側に見える並び順。小さいものが先で、同じ番号は名前の順
  order: z.int().positive(),
  // 何を絞るか
  description: z.string().min(1),
  descriptionKey: z.string().min(1),
  defaultValue: z.boolean(),
  // Off のままにする理由。Off のトグルだけが持つ
  offReason: z.string().min(1).optional(),
  // 先に On でなければならないトグルの名前。Off の間は、このトグルも Off になる
  requires: z.string().min(1).optional(),
  issue: z.string().regex(/^#\d+$/),
};
const flagFile = z
  .discriminatedUnion("kind", [
    z.strictObject({ ...base, kind: z.literal("release"), removeBy: z.iso.date() }),
    z.strictObject({ ...base, kind: z.literal("ops"), removeBy: z.null() }),
  ])
  .refine((flag) => flag.defaultValue === (flag.offReason === undefined), { path: ["offReason"], message: "defaultValue が false のときだけ、Off のままにする理由を書く" });

async function readFlag(dir: string, name: string) {
  const parsed = flagFile.safeParse(JSON.parse(await readFile(join(dir, `${name}.json`), "utf8")));
  if (!parsed.success) throw new Error(`トグルのファイルが形に合わない: ${name}\n${z.prettifyError(parsed.error)}`);
  return { name, ...parsed.data };
}

export async function buildFeatureFlags(mode: "write" | "check", dir = CONTRACTS_DIR): Promise<void> {
  const place = join(dir, FLAGS);
  const names = await namesIn(place, /^([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\.json$/);
  // 名前の順に読むので、番号が同じものは名前の順のまま残る
  const flags = (await Promise.all(names.map((name) => readFlag(place, name)))).sort((a, b) => a.order - b.order);
  for (const { name, requires } of flags) if (requires !== undefined && !names.includes(requires)) throw new Error(`${name} の requires が指すトグルの定義が無い: ${requires}`);
  const next = [
    "// data/feature-flags/ から scripts/build-feature-flags.ts が作る。手で直さない",
    "",
    "export const FLAG_DEFINITIONS = {",
    ...flags.map(
      ({ name, descriptionKey, defaultValue, requires, kind, removeBy, issue }) =>
        `  ${JSON.stringify(name)}: { descriptionKey: ${JSON.stringify(descriptionKey)}, defaultValue: ${defaultValue}, ${requires === undefined ? "" : `requires: ${JSON.stringify(requires)}, `}kind: "${kind}", removeBy: ${JSON.stringify(removeBy)}, issue: "${issue}" },`,
    ),
    "} as const;",
    "",
  ].join("\n");
  const output = join(dir, OUTPUT);
  if (mode === "write") await writeFile(output, next);
  else if ((await readFile(output, "utf8").catch(() => "")) !== next) throw new Error(`生成物が古い: ${output}（npm run generate で直す）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await buildFeatureFlags(process.argv[2] === "check" ? "check" : "write");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
