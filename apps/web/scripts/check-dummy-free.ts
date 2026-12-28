import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readHelp } from "@nd-factory/contracts/help-docs";
import { IMAGE_MEDIA_TYPES } from "@nd-factory/contracts/image-type";

// 本番の成果物にダミーが入っていないことを、モジュールの一覧・残った書き出し・目印・操作の見本の値の 4 つで検査する

export type ModuleEntry = { id: string; renderedExports: string[] };

const DUMMY_DIRS = ["/apps/web/src/dummy/", "/packages/contracts/generated/dummy/"];
const CLIENT = "/packages/contracts/src/client.ts";
const MARK = "nd-factory:dummy-client";

export const MODULE_LIST = resolve(fileURLToPath(new URL("../../../node_modules/.cache/nd-web/modules.json", import.meta.url)));
// Service Worker は別のビルドなので、モジュールの一覧を分ける
export const SW_MODULE_LIST = resolve(fileURLToPath(new URL("../../../node_modules/.cache/nd-web/sw-modules.json", import.meta.url)));
const DIST = resolve(fileURLToPath(new URL("../dist", import.meta.url)));

// 列挙の値のうち「/」を含むもの。画像の種類は、本番のコードも画像を開くか決めるのに使う
const ENUM_VALUES: ReadonlySet<string> = new Set(IMAGE_MEDIA_TYPES);

// 操作の見本（examples）の文字列のうち、形に特徴のあるもの（空白・/・#・: を含む。日時・リポジトリ・課題・URL・文など）。
// 列挙の値や短い語は本番のコードと翻訳の文にも現れるので、照らさない
export function sampleValues(examples: readonly unknown[]): string[] {
  const values = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (/[\s/#:]/.test(value) && !ENUM_VALUES.has(value)) values.add(value);
    } else if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(walk);
    }
  };
  examples.forEach(walk);
  return [...values];
}

// 文字列のリテラルの全体として現れるかで照らす（部分の一致では、本番の文の一部に当たる）。
// ヘルプの文書（prose）が「`」で囲んで書くコードの表記は、リテラルと同じ形になるので照らさない
const QUOTES = ['"', "'", "`"];

export function findDummyLeaks(modules: ModuleEntry[], files: { path: string; text: string }[], samples: readonly string[] = [], prose = ""): string[] {
  // 一覧が空のときは、プラグインが働いていないので通さない
  if (modules.length === 0) return ["モジュールの一覧が空である"];
  const leaks: string[] = [];
  for (const { id, renderedExports } of modules) {
    const path = id.replaceAll("\\", "/");
    if (DUMMY_DIRS.some((d) => path.includes(d))) leaks.push(`ダミーのモジュールが成果物にある: ${path}`);
    if (path.endsWith(CLIENT) && renderedExports.includes("createDummyTransport")) {
      leaks.push(`createDummyTransport が成果物に残っている: ${path}`);
    }
  }
  for (const file of files) {
    if (file.text.includes(MARK)) leaks.push(`目印 ${MARK} が成果物にある: ${file.path}`);
    const found = samples.filter((value) => QUOTES.some((q) => file.text.includes(`${q}${value}${q}`) && !(q === "`" && prose.includes(`\`${value}\``))));
    if (found.length > 0) leaks.push(`操作の見本の値が成果物にある: ${file.path}: ${found.slice(0, 5).map((v) => JSON.stringify(v)).join(", ")}`);
  }
  return leaks;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const lists = await Promise.all(
      [MODULE_LIST, SW_MODULE_LIST].map(async (path) => JSON.parse(await readFile(path, "utf8")) as ModuleEntry[]),
    );
    // どちらかが空なら、検査の漏れとして扱う
    const modules = lists.some((list) => list.length === 0) ? [] : lists.flat();
    const entries = await readdir(DIST, { recursive: true, withFileTypes: true });
    const files = await Promise.all(
      entries
        .filter((e) => e.isFile())
        .map(async (e) => ({ path: join(e.parentPath, e.name), text: await readFile(join(e.parentPath, e.name), "utf8") })),
    );
    const { OPERATIONS } = await import("@nd-factory/contracts/operations");
    const { bodies } = readHelp(resolve(import.meta.dirname, "../../.."));
    const leaks = findDummyLeaks(modules, files, sampleValues(OPERATIONS.map((op) => op.examples)), Object.values(bodies).join("\n"));
    if (leaks.length > 0) throw new Error(leaks.join("\n"));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
