/**
 * データの形の番号（packages/contracts/data/data-form.json）を、`origin/main` との形の差分から決め直す（#4192。決まりは docs/nd-factory/detail/ci.md の
 * 「データの形の番号を上げる」）。`npm run generate` が、形の要約値の一覧を作り直した後に、リポジトリの根で打つ。
 *
 *     node tools/checks/src/data-form-number.ts
 *
 * `writes` と `reads.to` は、上げる変更があれば `main` の番号 + 1、無ければ `main` の番号にする。`main` を取り込むマージの途中なら、取り込む側の番号から数える。
 * `reads.from` は、どの番号の形まで読めなくしたかを書く人が決めるので、初めの値は作らない。
 * `origin/main` が無い写し（浅い clone・配布した tar）では番号を変えない。上げ忘れは data-form-check.ts が落とす。
 *
 * 終了コード: 0 決め直した・変えなくてよい・比べる相手が無い、1 読めない
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataFormFile } from "@nd-factory/contracts/data-form";
import type { z } from "zod";
import { forkPoint } from "./assembled-docs.ts";
import { type DataFormState, FORMS_FILE, formsFile, NUMBER_FILE, numberRules, stateAt } from "./data-form-check.ts";
import { type GitRun, runGit } from "./e2e-scope.ts";

const MAIN = "refs/remotes/origin/main";

type Numbers = z.infer<typeof dataFormFile>;

/** マージの途中の両側。`fork` は 2 つの分岐点で、`own` がそこから上げた番号は、この変更が上げたもの */
export type MergeSides = { readonly fork: Numbers; readonly own: Numbers; readonly theirs: Numbers };

/** NDF の記録の番号は下がらないので、両側の大きい方を取り込む */
const laterNdf = (a: Numbers["ndf"], b: Numbers["ndf"]): Numbers["ndf"] => ({
  writes: Math.max(a.writes, b.writes),
  reads: { from: Math.max(a.reads.from, b.reads.from), to: Math.max(a.reads.to, b.reads.to) },
});

/** `base`（`main` の側）から `work`（作業場所）への変更に合う番号。マージの途中でなければ `merge` は null */
export function nextNumbers(base: DataFormState, work: DataFormState, merge: MergeSides | null): Numbers {
  const ndf = merge === null ? work.ndf : [merge.own.ndf, merge.theirs.ndf].reduce(laterNdf, work.ndf);
  const changed = new Set(numberRules(base, { ...work, ndf }).flatMap((rule) => (rule.changed.length > 0 ? [rule.number] : [])));
  // 一覧に表れない変更のために書く人が上げた番号も、マージ先の番号の上へ上げ直す
  const raisedByHand = (of: (numbers: Numbers) => number): boolean => of(work) > of(base) || (merge !== null && of(merge.own) > of(merge.fork));
  const next = (number: "writes" | "reads.to", of: (numbers: Numbers) => number): number => (changed.has(number) || raisedByHand(of) ? Math.max(of(work), of(base) + 1) : of(base));

  const writes = next("writes", (numbers) => numbers.writes);
  const to = Math.max(writes, next("reads.to", ({ reads }) => reads.to));
  const ownFrom = merge !== null && merge.own.reads.from > merge.fork.reads.from ? merge.own.reads.from : 0;
  const from = Math.max(base.reads.from, work.reads.from, ownFrom);
  // この変更が上げた値をマージ先が先に越えていれば、読めなくした分をもう 1 つ上げる
  const overtaken = ownFrom > 0 && from === base.reads.from && changed.has("reads.from");
  return dataFormFile.parse({ writes, reads: { from: overtaken ? from + 1 : from, to }, ndf });
}

const rangeText = ({ from, to }: Numbers["reads"]): string => `{ "from": ${String(from)}, "to": ${String(to)} }`;

/** data-form.json の中身 */
export function numbersText({ writes, reads, ndf }: Numbers): string {
  return `{\n  "writes": ${String(writes)},\n  "reads": ${rangeText(reads)},\n  "ndf": { "writes": ${String(ndf.writes)}, "reads": ${rangeText(ndf.reads)} }\n}\n`;
}

/** コミットの名前を引く。無ければ null */
function commitOf(git: GitRun, name: string): string | null {
  const got = git(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
  return got.status === 0 ? got.stdout.trim() : null;
}

/** 今の HEAD（マージの途中なら、マージした後のコミット）と `main` の分岐点。検査が比べる基点と同じになる */
function baseCommit(git: GitRun, main: string, merging: string | null): string {
  const own = forkPoint(git, main, "HEAD");
  if (merging === null) return own;
  const theirs = forkPoint(git, main, merging);
  return git(["merge-base", "--is-ancestor", own, theirs]).status === 0 ? theirs : own;
}

/** マージの途中の両側の番号。どれかに番号のファイルがまだ無ければ null */
function mergeSides(git: GitRun, merging: string): MergeSides | null {
  const fork = stateAt(git, forkPoint(git, "HEAD", merging));
  const own = stateAt(git, "HEAD");
  const theirs = stateAt(git, merging);
  return fork === null || own === null || theirs === null ? null : { fork, own, theirs };
}

/** 作業場所の番号を決め直した中身。比べる相手が無ければ null */
function renumbered(git: GitRun, work: DataFormState): string | null {
  const main = commitOf(git, MAIN);
  if (main === null) return null;
  const merging = commitOf(git, "MERGE_HEAD");
  const base = stateAt(git, baseCommit(git, main, merging));
  return base === null ? null : numbersText(nextNumbers(base, work, merging === null ? null : mergeSides(git, merging)));
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const before = readFileSync(NUMBER_FILE, "utf8");
  const text = renumbered(runGit, { ...dataFormFile.parse(JSON.parse(before)), ...formsFile.parse(JSON.parse(readFileSync(FORMS_FILE, "utf8"))) });
  if (text === null) console.error(`data-form: 比べる origin/main が無いので、${NUMBER_FILE} の番号を変えない`);
  else if (text !== before) {
    writeFileSync(NUMBER_FILE, text);
    console.log(`data-form: ${NUMBER_FILE} の番号を origin/main に合わせて決め直した`);
  }
}
