/**
 * 次の stable が読める形の範囲が、前の stable より狭まっていないかの、リリースの前の検査（#3147。決まりは docs/nd-factory/release-channels.md の
 * 「1 組だけの仕事が書く形」）。狭まると、前の stable に合わせて書いた行を、次の stable が読めない。
 *
 *     node tools/checks/src/stable-reads-check.ts <リリースするコミット>
 *
 * 前の stable は、origin の `X.Y.Z` の形のタグのうち最も大きいもの。手元のタグは古いことがあるので使わない。
 *
 * 終了コード: 0 狭まっていないか stable がまだ無い、1 狭まっている・読めない
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataFormFile } from "@nd-factory/contracts/data-form";
import { NUMBER_FILE, readJsonAt } from "./data-form-check.ts";
import { type GitRun, runGit } from "./e2e-scope.ts";

type Stable = { readonly tag: string; readonly commit: string };

/** 前の stable のタグとコミット。まだ無ければ null。年月日の形のタグ（`2026.12.28-0524`）は stable でない */
function previousStable(git: GitRun): Stable | null {
  const listed = git(["ls-remote", "--tags", "origin"]);
  if (listed.status !== 0) throw new Error(`origin のタグを読めない（git ls-remote の終了コード ${String(listed.status)}）`);
  const stables = [...listed.stdout.matchAll(/^([0-9a-f]+)\trefs\/tags\/(\d+\.\d+\.\d+)$/gm)].map(([, commit = "", tag = ""]) => ({ tag, commit }));
  return stables.sort((a, b) => a.tag.localeCompare(b.tag, "en", { numeric: true })).at(-1) ?? null;
}

/** 狭まっていれば、その理由。狭まっていないか、stable がまだ無ければ null */
export function narrowedStableReads(git: GitRun, next: string): string | null {
  const readsTo = (at: string): number => dataFormFile.parse(readJsonAt(git, at, NUMBER_FILE)).reads.to;
  const to = readsTo(next);
  const previous = previousStable(git);
  if (previous === null) return null;
  const from = readsTo(previous.commit);
  return to < from ? `次の stable の data.reads.to（${to}）が、前の stable ${previous.tag} の ${from} より小さい` : null;
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [next = ""] = process.argv.slice(2);
  if (next === "") throw new Error("リリースするコミットの指定が無い");
  const narrowed = narrowedStableReads(runGit, next);
  if (narrowed !== null) {
    console.error(`stable-reads: ${narrowed}。リリースしない（docs/nd-factory/release-channels.md の「1 組だけの仕事が書く形」）`);
    process.exitCode = 1;
  }
}
