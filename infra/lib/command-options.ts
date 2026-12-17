import { type ParseArgsOptionsConfig, parseArgs } from "node:util";

// 設置と運用のコマンドの引数の読み方。知らない引数・値の無い引数・位置だけの引数は受けず、直し方の文を返す

type OptionsConfig<T extends ParseArgsOptionsConfig> = { args: string[]; strict: true; allowPositionals: false; options: T };
export type ReadOptions<T extends ParseArgsOptionsConfig> = { ok: true; values: ReturnType<typeof parseArgs<OptionsConfig<T>>>["values"] } | { ok: false; message: string };

export function readOptions<const T extends ParseArgsOptionsConfig>(args: string[], options: T): ReadOptions<T> {
  try {
    return { ok: true, values: parseArgs<OptionsConfig<T>>({ args, strict: true, allowPositionals: false, options }).values };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
