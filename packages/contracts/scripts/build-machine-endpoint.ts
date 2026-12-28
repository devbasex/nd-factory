import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// マシンの経路の領域（src/operations/machine/<領域>.ts）と、nd ランタイムが使える機能（data/runtime-features/<名前>.json）を集めた生成物を作る。
// 生成物が衝突で壊れていても作り直せるよう、packages/contracts/src の値を読み込まない

const CONTRACTS_DIR = fileURLToPath(new URL("..", import.meta.url));
const AREAS = "src/operations/machine";
const FEATURES = "data/runtime-features";
const OUTPUT = "src/operations/machine-endpoint.generated.ts";

type Feature = { name: string; announced: boolean };

/** 置き場のファイルの名前から、一覧に入れる名前を引く。形に合わないファイルがあれば止める */
export async function namesIn(dir: string, form: RegExp): Promise<string[]> {
  return (await readdir(dir)).sort().map((file) => {
    const name = form.exec(file)?.[1];
    if (name === undefined) throw new Error(`置き場に合わない名前のファイル: ${join(dir, file)}`);
    return name;
  });
}

async function readFeature(dir: string, name: string): Promise<Feature> {
  const { announced, description } = JSON.parse(await readFile(join(dir, `${name}.json`), "utf8")) as Record<string, unknown>;
  if (typeof announced !== "boolean" || typeof description !== "string" || description === "") throw new Error(`機能のファイルに announced（真偽）と description（空でない文）が無い: ${name}`);
  return { name, announced };
}

export async function buildMachineEndpoint(mode: "write" | "check", dir = CONTRACTS_DIR): Promise<void> {
  const areas = await namesIn(join(dir, AREAS), /^([a-z][a-z0-9-]*)\.ts$/);
  const features = await Promise.all((await namesIn(join(dir, FEATURES), /^([a-z_]{1,64})\.json$/)).map((name) => readFeature(join(dir, FEATURES), name)));
  const operations: { area: string; name: string }[] = [];
  for (const area of areas) {
    const name = `${area.toUpperCase().replaceAll("-", "_")}_OPERATIONS`;
    const text = await readFile(join(dir, AREAS, `${area}.ts`), "utf8");
    if (text.includes(`export const ${name} = `)) operations.push({ area, name });
    else if (text.includes("ownedBy(")) throw new Error(`操作の並びの名前が領域の名前と合わない: ${area}（${name} にする）`);
  }
  const next = [
    "// src/operations/machine/ と data/runtime-features/ から scripts/build-machine-endpoint.ts が作る。手で直さない",
    "",
    ...operations.map(({ area, name }) => `import { ${name} } from "./machine/${area}.ts";`),
    "",
    ...areas.map((area) => `export * from "./machine/${area}.ts";`),
    "",
    "export const MACHINE_ENDPOINT_OPERATIONS = [",
    ...operations.map(({ name }) => `  ...${name},`),
    "] as const;",
    "",
    "/** nd ランタイムが知らせる、使える機能の名前 */",
    "export const RUNTIME_FEATURES = [",
    ...features.filter(({ announced }) => announced).map(({ name }) => `  "${name}",`),
    "] as const;",
    "",
    "/** API が見る機能の名前。今の nd ランタイムが知らせない名前も入る */",
    "export type RuntimeFeature =",
    "  | (typeof RUNTIME_FEATURES)[number]",
    ...features.filter(({ announced }) => !announced).map(({ name }) => `  | "${name}"`),
  ].join("\n");
  const output = join(dir, OUTPUT);
  if (mode === "write") await writeFile(output, `${next};\n`);
  else if ((await readFile(output, "utf8").catch(() => "")) !== `${next};\n`) throw new Error(`生成物が古い: ${output}（npm run generate で直す）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await buildMachineEndpoint(process.argv[2] === "check" ? "check" : "write");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
