import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { orMissing } from "../state.ts";
import type { RunArea } from "./area.ts";
import type { RunContext } from "./context.ts";

// run/areas/ に置いた領域のファイルを集める。一覧をコードに書かないので、領域を足す Pull Request は自分のファイルだけを足す

// esbuild の define が、束ねるときにあった領域の名前を入れる（scripts/bundle.ts）。束ねない実行（テスト）では、置き場を読む
declare const __ND_RUN_AREAS__: readonly string[] | undefined;

/** 領域のファイルの名前（拡張子を除く。名前の順）。`src` は nd ランタイムのソースの置き場 */
export async function readAreaNames(src: string): Promise<string[]> {
  const files = await orMissing(readdir(join(src, "run", "areas")), []);
  return files.filter((file) => file.endsWith(".ts")).map((file) => file.slice(0, -".ts".length)).sort();
}

/** 置いてある領域をすべて作る。どのファイルも、領域を作る関数を `createArea` の名前で書き出す */
export async function createAreas(run: RunContext): Promise<RunArea[]> {
  const names = typeof __ND_RUN_AREAS__ === "undefined" ? await readAreaNames(join(import.meta.dirname, "..")) : __ND_RUN_AREAS__;
  // esbuild は、このパスの形に合うファイルをすべて束ねる
  const modules = await Promise.all(names.map(async (name) => (await import(`./areas/${name}.ts`)) as { createArea: (run: RunContext) => RunArea | Promise<RunArea> }));
  return await Promise.all(modules.map(async ({ createArea }) => await createArea(run)));
}
