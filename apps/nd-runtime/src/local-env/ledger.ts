import { join } from "node:path";
import { z } from "zod";
import { readTextOrNull, writeSmall } from "../state.ts";

// 検証環境のために PC の Docker に増やしたものの台帳（状態ディレクトリの `local-env-storage.json`）。片付けで消してよいのは、ここにあるものだけ

const LEDGER_FILE = "local-env-storage.json";

export const localEnvLedger = z.object({
  /** 取る前にこの PC に無かったイメージと、組み立てたイメージ。同じ ref が 2 つあれば、後ろが今の版 */
  images: z.array(z.object({ ref: z.string(), id: z.string(), added_at: z.int().min(0) })),
  /** 検証環境の組み立てが作ったビルドキャッシュの記録の ID と、検証環境の名前。組み立ての履歴は Docker が古いものから消すので、ここに残す */
  build_cache: z.record(z.string(), z.string()),
});
type LedgerFile = z.infer<typeof localEnvLedger>;
export type LedgerImage = LedgerFile["images"][number];

const ledgerText = async (dir: string): Promise<string | null> => await readTextOrNull(join(dir, LEDGER_FILE));
const parseLedger = (text: string): LedgerFile => localEnvLedger.parse(JSON.parse(text));

/** 台帳のイメージ。台帳が無ければ null、あるのに読めなければ投げる */
export async function readLedgerImages(dir: string): Promise<readonly LedgerImage[] | null> {
  const text = await ledgerText(dir);
  return text === null ? null : parseLedger(text).images;
}

/** 無いか読めなければ空にする。空なら、何も消さない */
async function readLedger(dir: string): Promise<LedgerFile> {
  const text = await ledgerText(dir);
  try {
    if (text !== null) return parseLedger(text);
  } catch {
    // 下で空にする
  }
  return { images: [], build_cache: {} };
}

export type Ledger = Awaited<ReturnType<typeof openLedger>>;
/** 変えるたびに `dir` へ書く。書けなくても、動いている間はメモリの値を使う */
export async function openLedger(dir: string, now: () => number) {
  let { images, build_cache } = await readLedger(dir);
  let saving: Promise<unknown> = Promise.resolve();
  const save = async (): Promise<void> => {
    saving = saving.then(async () => await writeSmall(join(dir, LEDGER_FILE), `${JSON.stringify({ images, build_cache } satisfies LedgerFile)}\n`));
    await saving;
  };
  return {
    images: (): readonly LedgerImage[] => images,
    addImage: async ({ ref, id }: Pick<LedgerImage, "ref" | "id">): Promise<void> => {
      images = [...images.filter((image) => image.ref !== ref || image.id !== id), { ref, id, added_at: now() }];
      await save();
    },
    forgetImage: async (gone: LedgerImage): Promise<void> => {
      images = images.filter((image) => image !== gone);
      await save();
    },
    /** ビルドキャッシュの記録の ID から、検証環境の名前 */
    cache: (): ReadonlyMap<string, string> => new Map(Object.entries(build_cache)),
    setCache: async (records: ReadonlyMap<string, string>): Promise<void> => {
      build_cache = Object.fromEntries(records);
      await save();
    },
  };
}
