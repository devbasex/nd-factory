import { z } from "zod";
import dataFormData from "../data/data-form.json" with { type: "json" };

// データの形の番号（docs/nd-factory/release-channels.md の「替えられるかの決め方」）。サービスの行・nd ランタイムの状態ディレクトリ・
// NDF の記録を通して 1 つだけ持つ。保存する形を変えたら npm run generate が data/data-form.json の番号を上げる（tools/checks/src/data-form-number.ts）。上げ忘れは tools/checks/src/data-form-check.ts が落とす

const formNumber = z.int().min(1);
/** 書く形の番号と、読める形の番号の範囲（from 以上 to 以下） */
export const dataForms = z.object({ writes: formNumber, reads: z.object({ from: formNumber, to: formNumber }) });
export type DataForms = z.infer<typeof dataForms>;

/** 書く形は、自分で読める形でなければならない */
const readable = dataForms.refine(({ writes, reads }) => reads.from <= writes && writes <= reads.to, "writes が reads の範囲の外にある");

/** `ndf` は、この番号に取り込んだ NDF の記録の番号。NDF が上げたら、`ndf` を合わせて 1 つの番号も上げる */
export const dataFormFile = z.intersection(readable, z.object({ ndf: readable }));

const DATA_FORM = dataFormFile.parse(dataFormData);
/** 今のコードが保存する形の番号と、読める範囲。nd ランタイムが、渡された版が状態ディレクトリを読めるかを決めるのに使う */
export const DATA_FORMS: DataForms = { writes: DATA_FORM.writes, reads: DATA_FORM.reads };

/**
 * Release Manifest の `data`。`ndf` は、組み立てのときに NDF の配布物から読んだ記録の番号（plugins/ndf/contracts/record-format.json）。
 * 2 つの番号の足し算では、片方だけが先に読めるようになった版で「読める」と誤るので、番号を分けて照らし、取り込んでいなければ投げる
 */
export function releaseDataForms(ndf: unknown, form: z.infer<typeof dataFormFile> = DATA_FORM): DataForms {
  const { writes, reads } = readable.parse(ndf);
  const taken = form.ndf;
  if (writes !== taken.writes || reads.from !== taken.reads.from || reads.to !== taken.reads.to) {
    throw new Error(
      `NDF の記録の形の番号（書く ${writes}・読む ${reads.from}〜${reads.to}）が、データの形の番号に取り込んだもの（書く ${taken.writes}・読む ${taken.reads.from}〜${taken.reads.to}）と違う。packages/contracts/data/data-form.json の ndf を合わせ、npm run generate で 1 つの番号も上げる`,
    );
  }
  return { writes: form.writes, reads: form.reads };
}
