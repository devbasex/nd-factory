/**
 * 保存する形を変えたのに、データの形の番号を上げ忘れた Pull Request の検査（#3070。決まりは docs/nd-factory/release-channels.md の
 * 「替えられるかの決め方」）。
 *
 *     node tools/checks/src/data-form-check.ts <基点のコミット> <先端のコミット>
 *
 * 番号（packages/contracts/data/data-form.json）と、形の要約値の一覧（packages/contracts/generated/data-forms.json。古ければ生成物の検査が落とす）を、
 * 分岐点と先端で比べる。
 *
 * 終了コード: 0 上げ忘れが無い、1 上げ忘れがある・読めない
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataFormFile } from "@nd-factory/contracts/data-form";
import { z } from "zod";
import { forkPoint } from "./assembled-docs.ts";
import { type GitRun, runGit } from "./e2e-scope.ts";

export const NUMBER_FILE = "packages/contracts/data/data-form.json";
export const FORMS_FILE = "packages/contracts/generated/data-forms.json";

export const formsFile = z.object({ forms: z.record(z.string(), z.object({ written: z.string(), readable: z.array(z.string()) })) });

export type DataFormState = z.infer<typeof dataFormFile> & z.infer<typeof formsFile>;

/** 番号 1 つの、前後の値と、上げる理由になる変更（`changed`。無ければ上げなくてよい） */
type NumberRule = { readonly number: "writes" | "reads.to" | "reads.from"; readonly from: number; readonly to: number; readonly why: string; readonly changed: readonly string[] };

/** 形の変更から、どの番号を上げるかを決める。番号を決め直す data-form-number.ts も同じ決まりを使う */
export function numberRules(before: DataFormState, after: DataFormState): NumberRule[] {
  const names = [...new Set([...Object.keys(before.forms), ...Object.keys(after.forms)])].sort();
  const readable = ({ forms }: DataFormState, name: string): string[] => forms[name]?.readable ?? [];
  const gains = (name: string): boolean => readable(after, name).some((digest) => !readable(before, name).includes(digest));
  const loses = (name: string): boolean => readable(before, name).some((digest) => !readable(after, name).includes(digest));
  const ndf = (raised: boolean): string[] => (raised ? ["NDF の記録"] : []);

  return [
    {
      number: "writes",
      from: before.writes,
      to: after.writes,
      why: "書く形が変わった",
      changed: [...names.filter((name) => after.forms[name] !== undefined && after.forms[name].written !== before.forms[name]?.written), ...ndf(after.ndf.writes > before.ndf.writes)],
    },
    { number: "reads.to", from: before.reads.to, to: after.reads.to, why: "読める形が増えた", changed: [...names.filter(gains), ...ndf(after.ndf.reads.to > before.ndf.reads.to)] },
    {
      number: "reads.from",
      from: before.reads.from,
      to: after.reads.from,
      why: "古い形を読めなくした",
      // 同じ版のまま形を直したときは、前の形も読めるかを一覧から決められないので、増えた形だけを見る
      changed: [...names.filter((name) => loses(name) && !gains(name)), ...ndf(after.ndf.reads.from > before.ndf.reads.from)],
    },
  ];
}

/** 上げ忘れを 1 つ 1 行で返す。無ければ空 */
export function missedBumps(before: DataFormState, after: DataFormState): string[] {
  return numberRules(before, after).flatMap(({ number, from, to, why, changed }) => {
    if (to < from) return [`${number} が ${from} から ${to} へ下がっている。番号は下げない`];
    return changed.length > 0 && to === from ? [`${number} が ${from} のまま。${why}: ${changed.join("・")}`] : [];
  });
}

/** コミット `at` の JSON のファイル。読めなければ投げる */
export function readJsonAt(git: GitRun, at: string, path: string): unknown {
  const got = git(["show", `${at}:${path}`]);
  if (got.status !== 0) throw new Error(`${path} を読めない（${at}）`);
  return JSON.parse(got.stdout);
}

/** コミット `at` の番号と形。番号のファイルがまだ無ければ null */
export function stateAt(git: GitRun, at: string): DataFormState | null {
  const listed = git(["ls-tree", "--name-only", at, "--", NUMBER_FILE]);
  if (listed.status !== 0) throw new Error(`git ls-tree が終了コード ${String(listed.status)} で失敗した（${at}）`);
  if (listed.stdout.trim() === "") return null;
  return { ...dataFormFile.parse(readJsonAt(git, at, NUMBER_FILE)), ...formsFile.parse(readJsonAt(git, at, FORMS_FILE)) };
}

/** 基点と先端の分岐点から、先端までの上げ忘れ。番号の仕組みがまだ無い分岐点とは比べない */
export function dataFormFindings(git: GitRun, base: string, head: string): string[] {
  const before = stateAt(git, forkPoint(git, base, head));
  const after = stateAt(git, head);
  if (before === null) return [];
  if (after === null) throw new Error(`${NUMBER_FILE} が先端に無い`);
  return missedBumps(before, after);
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base = "", head = ""] = process.argv.slice(2);
  const findings = dataFormFindings(runGit, base, head);
  if (findings.length > 0) {
    console.error([`data-form: 保存する形を変えたら ${NUMBER_FILE} の番号を 1 つ上げる。origin/main を取得して取り込み、npm run generate を打つと、writes と reads.to が決まる（docs/nd-factory/detail/ci.md の「データの形の番号を上げる」）`, ...findings.map((line) => `  ${line}`)].join("\n"));
    process.exitCode = 1;
  }
}
