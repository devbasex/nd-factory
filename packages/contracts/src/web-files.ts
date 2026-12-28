import { z } from "zod";

// フロントの置き場から古い版のファイルを消すための、2 つの一覧の形とキー（docs/nd-factory/detail/app-stack.md の
// 「フロントの古い版のファイルを消す」）。どちらも配信と同じ置き場にあるので、公開してよい名前と時刻だけを持つ

/** 今の版のファイルの一覧。アプリのスタックが、フロントと同じ反映で置く */
export const WEB_FILES_KEY = "web-files.json";
/** 次の版に置き換わったファイルと、その時刻の一覧。消す関数が書く */
export const SUPERSEDED_WEB_FILES_KEY = "superseded-web-files.json";

/** 次の版に置き換わってから消すまでの日数 */
export const WEB_FILE_RETENTION_DAYS = 7;

// index.html の無い一覧は壊れている。信じると今の版を消すので、形の誤りにする
export const webFilesSchema = z.object({ files: z.array(z.string().min(1)).refine((files) => files.includes("index.html"), "index.html が無い") });
export type WebFiles = z.infer<typeof webFilesSchema>;

/** STEPPING_STONE_KEY の中身。一覧にあるファイルは、置き換わっても消さない */
export const steppingStoneSchema = z.object({ files: z.array(z.string().min(1)).min(1) });
export type SteppingStone = z.infer<typeof steppingStoneSchema>;

/** キーはファイル、値は置き換わったと見つけた時刻（epoch のミリ秒） */
export const supersededWebFilesSchema = z.record(z.string(), z.number().int());
export type SupersededWebFiles = z.infer<typeof supersededWebFilesSchema>;
