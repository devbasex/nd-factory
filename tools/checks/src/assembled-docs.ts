/**
 * まとめの文書（断片から組み立てる文書と、用語集のもとのデータから作る用語集の文書）を、Pull Request が Git に足していないかの検査
 * （#1825・#1838・#1914。決まりは docs/nd-factory/detail/repository.md の「まとめの文書と断片」）。
 *
 *     node tools/checks/src/assembled-docs.ts <基点のコミット> <先端のコミット>
 *
 * まとめの文書は、先端に断片（docs/<対象>/fragments/<文書のパス>/）がある文書と、先端の `.ndf/glossary.json` の `document` と
 * その名前のディレクトリの直下の `.md` である。Git で追わないので、足した・変えた Pull Request を落とし、消した Pull Request は落とさない。
 * 用語集の `source`（1 つの JSON）へ新しい語を足すことも、並行する Pull Request が衝突するので落とす（#1916）。今ある語を直す・消すのは落とさない。
 *
 * 終了コード: 0 足していない、1 足した・git が読めない
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles, type GitRun, runGit } from "./e2e-scope.ts";

/** 断片のパスから、組み立てた文書のパス（`docs/<対象>/<文書のパス>.md`）を返す。断片でなければ null */
export function assembledOf(path: string): string | null {
  const found = /^(docs\/[^/]+)\/fragments\/(.+)\/[^/]+\.md$/.exec(path);
  return found === null ? null : `${found[1]}/${found[2]}.md`;
}

/** 用語集の文書か。`document` は `.ndf/glossary.json` の `document`（例 `docs/app/glossary.md`）で、その文書と、拡張子を除いた名前のディレクトリの直下の `.md` */
export function glossaryDocument(path: string, document: string): boolean {
  const dir = document.replace(/\.md$/, "");
  return path === document || (path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/") && path.endsWith(".md"));
}

/** `.ndf/glossary.json` のうち、この検査が使う保存先 */
type GlossaryLayout = { source: string; terms_dir: string; document: string };

/** コミット `at` の用語集の保存先。用語集の設定が無ければ null */
function glossaryAt(git: GitRun, at: string): GlossaryLayout | null {
  const got = git(["show", `${at}:.ndf/glossary.json`]);
  return got.status === 0 ? (JSON.parse(got.stdout) as GlossaryLayout) : null;
}

/** コミット `at` の用語集の `source` にある語の名前。ファイルが無ければ空 */
function termsAt(git: GitRun, at: string, source: string): string[] {
  const got = git(["show", `${at}:${source}`]);
  return got.status === 0 ? (JSON.parse(got.stdout) as { terms: { term: string }[] }).terms.map(({ term }) => term) : [];
}

/** 基点と先端の分岐点。語を足したかを比べる元にする */
export function forkPoint(git: GitRun, base: string, head: string): string {
  const got = git(["merge-base", base, head]);
  if (got.status !== 0) throw new Error(`git merge-base が終了コード ${String(got.status)} で失敗した（${base} ${head}）`);
  return got.stdout.trim();
}

/** 足したもの 1 件と、代わりに書く場所 */
export type Finding = { path: string; writeTo: string };

/** 検査の結果。`documents` は Git に足したまとめの文書、`terms` は用語集の `source` へ直に足した語 */
export type Findings = { documents: Finding[]; terms: Finding[] };

/** Pull Request が Git に足したまとめの文書と、用語集の `source` へ直に足した語。どちらも無ければ null */
export function assembledFindings(git: GitRun, base: string, head: string): Findings | null {
  const listed = git(["ls-tree", "-r", "-z", "--name-only", head, "--", "docs/"]);
  if (listed.status !== 0) throw new Error(`git ls-tree が終了コード ${String(listed.status)} で失敗した（${head}）`);
  const atHead = listed.stdout.split("\0");
  // 組み立てた文書 → 断片の置き場
  const fragments = new Map(atHead.map((path) => [assembledOf(path), path.slice(0, path.lastIndexOf("/"))]));
  const glossary = glossaryAt(git, head);
  const changed = changedFiles(git, base, head);

  const documents = changed.filter((path) => atHead.includes(path)).flatMap((path): Finding[] => {
    const dir = fragments.get(path);
    if (dir !== undefined) return [{ path, writeTo: `${dir}/<順番>-<Issue の番号>.md` }];
    return glossary !== null && glossaryDocument(path, glossary.document) ? [{ path, writeTo: `${glossary.terms_dir}/<語>.json` }] : [];
  });
  const terms: Finding[] = [];
  if (glossary !== null && changed.includes(glossary.source)) {
    const before = new Set(termsAt(git, forkPoint(git, base, head), glossary.source));
    for (const term of termsAt(git, head, glossary.source)) {
      if (!before.has(term)) terms.push({ path: `${glossary.source} の「${term}」`, writeTo: `${glossary.terms_dir}/${term}.json` });
    }
  }
  return documents.length + terms.length === 0 ? null : { documents, terms };
}

/** 落ちたときに出す文。足したもの → 代わりに書く場所と、Git から外すコマンド */
export function reportOf({ documents, terms }: Findings): string {
  const lines = (found: readonly Finding[]) => found.map(({ path, writeTo }) => `  ${path} → ${writeTo}`);
  return [
    "assembled-docs: 並行する Pull Request が衝突するファイルを変えている。→ の先に書き、変えた分を外す（docs/nd-factory/detail/repository.md の「まとめの文書と断片」）",
    ...(documents.length === 0
      ? []
      : ["Git で追わないまとめの文書を足した。中身を断片へ移してから、次のコマンドで外す（初めて断片に分けた文書は .gitignore にも足す）", ...lines(documents), `  git rm --cached -- ${documents.map(({ path }) => path).join(" ")}`]),
    ...(terms.length === 0 ? [] : ["用語集の 1 つのファイルへ新しい語を足した。1 語 1 ファイルへ移し、元のファイルから消す", ...lines(terms)]),
  ].join("\n");
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base = "", head = ""] = process.argv.slice(2);
  const findings = assembledFindings(runGit, base, head);
  if (findings !== null) {
    console.error(reportOf(findings));
    process.exitCode = 1;
  }
}
