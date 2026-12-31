import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// nd ランタイムのコンテナの部分が、起き直した後に続きから始めるための状態の置き場（docs/nd-factory/runtime-split.md）。
// ボリュームはコンテナを作り直しても残る。指示の状態（session-manager/instruction-state.ts）が使うが、まだどちらも動いていない

/** コンテナの部分の状態のボリューム */
export const RUNTIME_STATE_VOLUME = "nd-runtime-state";
/** nd ランタイムのコンテナの中で、状態のボリュームをマウントする場所 */
export const RUNTIME_STATE_ROOT = "/nd-runtime-state";

const TMP_SUFFIX = ".tmp";

/** 状態 1 つの名前と形。`<名前>.json` に置く */
type ContainerStateForm<T extends z.ZodType> = { readonly name: string; readonly schema: T };

export type ContainerState = {
  /** 読み直す。まだ無いか、壊れているか、形が違えば null（初めから始める） */
  read<T extends z.ZodType>(form: ContainerStateForm<T>): Promise<z.output<T> | null>;
  /** 書き替える。途中で切れても、前の中身か新しい中身のどちらかが残る */
  write<T extends z.ZodType>(form: ContainerStateForm<T>, value: z.output<T>): Promise<void>;
};

/** 状態の置き場を開く。書く途中で切れて残った一時ファイルは消す（コンテナを作り直すとプロセスの番号が戻り、同じ名前に当たって書けなくなる） */
export async function openContainerState(root: string = RUNTIME_STATE_ROOT): Promise<ContainerState> {
  await mkdir(root, { recursive: true });
  for (const name of await readdir(root)) if (name.endsWith(TMP_SUFFIX)) await rm(join(root, name), { force: true });
  const fileOf = (name: string): string => join(root, `${name}.json`);
  return {
    read: async ({ name, schema }) => {
      const text = await readTextOrNull(fileOf(name));
      if (text === null) return null;
      try {
        return schema.parse(JSON.parse(text));
      } catch {
        return null;
      }
    },
    write: async ({ name, schema }, value) => await writeFileAtomic(fileOf(name), `${JSON.stringify(z.encode(schema, value))}\n`, 0o600),
  };
}
