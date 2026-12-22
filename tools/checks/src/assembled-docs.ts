/**
 * まとめの文書（断片から組み立てる文書）を、ふだんの Pull Request が直に変えていないかの検査（#1825。
 * 決まりは docs/nd-factory/detail/repository.md の「まとめの文書と断片」）。
 *
 *     node tools/checks/src/assembled-docs.ts <基点のコミット> <先端のコミット> <先端のブランチの名前>
 *
 * まとめの文書は、基点に断片（docs/<対象>/fragments/<文書のパス>/）がある文書である。初めて断片に分ける Pull Request は、
 * 基点に断片が無いので落ちない。まとめの文書が断片より古いことは見ない（次の組み立てまで古いのがふだんの姿である）。
 *
 * 終了コード: 0 直に変えていない・除く Pull Request、1 直に変えた・git が読めない
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles, type GitRun, runGit } from "./e2e-scope.ts";

/** 断片のパスから、組み立てた文書のパス（`docs/<対象>/<文書のパス>.md`）を返す。断片でなければ null */
export function assembledOf(path: string): string | null {
  const found = /^(docs\/[^/]+)\/fragments\/(.+)\/[^/]+\.md$/.exec(path);
  return found === null ? null : `${found[1]}/${found[2]}.md`;
}

/** まとめの文書を変えてよい Pull Request のブランチか: 版上げ（`release/v…`）・`main` を戻す・組み立て（`assemble/…`） */
export function mayAssemble(branch: string): boolean {
  return branch === "main" || /^(release\/v|assemble\/)./.test(branch);
}

/** Pull Request が直に変えたまとめの文書 */
export function assembledFindings(git: GitRun, base: string, head: string, branch: string): string[] {
  if (mayAssemble(branch)) return [];
  const listed = git(["ls-tree", "-r", "-z", "--name-only", base, "--", "docs/"]);
  if (listed.status !== 0) throw new Error(`git ls-tree が終了コード ${String(listed.status)} で失敗した（${base}）`);
  const assembled = new Set(listed.stdout.split("\0").map(assembledOf));
  return changedFiles(git, base, head).filter((path) => assembled.has(path));
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base = "", head = "", branch = ""] = process.argv.slice(2);
  const findings = assembledFindings(runGit, base, head, branch);
  if (findings.length > 0) {
    console.error("assembled-docs: まとめの文書を直に変えている。断片（docs/<対象>/fragments/）を直し、次のファイルは起点のブランチの中身へ戻す");
    for (const path of findings) console.error(`  ${path}`);
    process.exitCode = 1;
  }
}
