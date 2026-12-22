import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 翻訳のファイルを言語ごとに合わせる生成物を作る。置き場は、まだ分けていない残り（<言語>.json）と、
// 領域のファイル（messages/<言語>/<領域>/<名前>.json）で、どれも根からのキーの木の一部を持つ。
// 生成物は import と重なる親の合わせ方だけを書くので、文を直すだけなら変わらない

const I18N_DIR = fileURLToPath(new URL("../src/i18n", import.meta.url));
const OUTPUT = "messages.generated.ts";
const REST_FILE = /^([a-z]+)\.json$/;
const AREA_FILE = /^messages\/([a-z]+)\/([a-z0-9-]+\/[a-z0-9-]+)\.json$/;

type Tree = { [key: string]: string | Tree };
type MessageFile = { locale: string; path: string; name: string; tree: Tree };
/** 同じ親へキーを足す木と、生成物の中でその木を指す式 */
type Part = { expression: string; path: string; value: string | Tree };

const camel = (path: string): string => path.replace(/(?:^|[/-])(.)/g, (_, c: string) => c.toUpperCase());

async function readMessageFiles(dir: string): Promise<MessageFile[]> {
  const paths = (await readdir(dir, { recursive: true })).filter((path) => path.endsWith(".json")).sort();
  return Promise.all(
    paths.map(async (path) => {
      const [, locale, area = "rest"] = REST_FILE.exec(path) ?? AREA_FILE.exec(path) ?? [];
      if (locale === undefined) throw new Error(`翻訳のファイルの置き場でない: ${path}（messages/<言語>/<領域>/<名前>.json に置く）`);
      return { locale, path, name: `${locale}${camel(area)}`, tree: JSON.parse(await readFile(join(dir, path), "utf8")) as Tree };
    }),
  );
}

/** 木を合わせた式。1 つの木だけが持つキーは spread に任せ、2 つ以上が持つ親だけを名指しして深く合わせる */
function mergedExpression(parts: readonly Part[], key: string, indent: string): string {
  const leaf = parts.find((part) => typeof part.value === "string");
  if (leaf !== undefined) throw new Error(`翻訳のキー ${key} が重なっている: ${parts.map((part) => part.path).join(", ")}`);
  const byKey = new Map<string, Part[]>();
  for (const { expression, path, value } of parts) {
    for (const [child, childValue] of Object.entries(value)) {
      const part = { expression: `${expression}[${JSON.stringify(child)}]`, path, value: childValue };
      byKey.set(child, [...(byKey.get(child) ?? []), part]);
    }
  }
  const inner = `${indent}  `;
  const shared = [...byKey].filter(([, same]) => same.length > 1);
  return [
    "{",
    ...parts.map(({ expression }) => `${inner}...${expression},`),
    ...shared.map(([child, same]) => `${inner}${JSON.stringify(child)}: ${mergedExpression(same, key === "" ? child : `${key}.${child}`, inner)},`),
    `${indent}}`,
  ].join("\n");
}

function renderMessages(files: readonly MessageFile[]): string {
  const locales = [...new Set(files.map((file) => file.locale))].sort();
  return [
    "// 翻訳のファイルから scripts/build-messages.ts が作る。手で直さない",
    "",
    ...files.map(({ name, path }) => `import ${name} from "./${path}";`),
    ...locales.flatMap((locale) => {
      const parts = files.filter((file) => file.locale === locale).map(({ name, path, tree }) => ({ expression: name, path, value: tree }));
      return ["", `export const ${locale} = ${mergedExpression(parts, "", "")};`];
    }),
    "",
  ].join("\n");
}

export async function buildMessages(mode: "write" | "check", dir = I18N_DIR): Promise<void> {
  const next = renderMessages(await readMessageFiles(dir));
  const output = join(dir, OUTPUT);
  if (mode === "write") await writeFile(output, next);
  else if ((await readFile(output, "utf8").catch(() => "")) !== next) throw new Error(`生成物が古い: ${output}（npm run generate で直す）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await buildMessages(process.argv[2] === "check" ? "check" : "write");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
