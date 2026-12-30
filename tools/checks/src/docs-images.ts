/**
 * Pull Request が `docs/` に足した画像が、リポジトリを大きくする形になっていないかの検査
 * （#3415。決まりは docs/nd-factory/detail/repository.md の「文書の画像」）。
 *
 *     node tools/checks/src/docs-images.ts <基点のコミット> <先端のコミット>
 *     node tools/checks/src/docs-images.ts
 *
 * 引数が無ければ手元の確かめ（`npm run check`）として、`origin/main` との分岐点と、コミットの前のものを含む今のファイルを比べる（#3636）。
 * `origin/main` との分岐点が引けなければ、確かめられなかったことを出して 0 で終わる。Pull Request では CI が確かめる。
 *
 * 足した画像と中身を変えた画像だけを見る。前からある画像と、中身を変えずに移した画像は落とさない。
 *
 * 終了コード: 0 当たりが無い・手元で分岐点が引けない、1 当たりがある・git が読めない
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { forkPoint } from "./assembled-docs.ts";
import { type GitRun, runGit } from "./e2e-scope.ts";

const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;
/** Chrome ウェブストアへ出す画像。ストアが WebP を受け取らないので見ない */
const STORE_IMAGES = "docs/operations/browser-extension-store/";

/** 手元の確かめで比べる起点のブランチ。手元にある最後に取ったものを見る */
const MAIN = "origin/main";

/** 当たり 1 件。`sameAs` は、同じ中身の画像のパス。null なら WebP でない画像 */
export type ImageFinding = { path: string; sameAs: string | null };

/** 検査が見る画像のパスか */
const isChecked = (path: string) => IMAGE.test(path) && !path.startsWith(STORE_IMAGES);

/** コミット `at` の `docs/` の画像のパスから、中身の blob を引く */
function imagesAt(git: GitRun, at: string): Map<string, string> {
  const listed = git(["ls-tree", "-r", "-z", at, "--", "docs/"]);
  if (listed.status !== 0) throw new Error(`git ls-tree が終了コード ${String(listed.status)} で失敗した（${at}）`);
  const images = new Map<string, string>();
  for (const line of listed.stdout.split("\0")) {
    // `<種別> blob <blob>\t<パス>`
    const [meta = "", path = ""] = line.split("\t");
    if (isChecked(path)) images.set(path, meta.split(" ")[2] ?? "");
  }
  return images;
}

/** 今のファイルの `docs/` の画像のパスから、中身の blob を引く。コミットの前の画像も入り、消した画像と git が無視する画像は入らない */
function imagesInWorkTree(git: GitRun): Map<string, string> {
  const pathsOf = (...options: string[]) => {
    const listed = git(["ls-files", "-z", ...options, "--", "docs/"]);
    if (listed.status !== 0) throw new Error(`git ls-files が終了コード ${String(listed.status)} で失敗した`);
    return listed.stdout.split("\0").filter(isChecked);
  };
  const deleted = new Set(pathsOf("--deleted"));
  const paths = pathsOf("--cached", "--others", "--exclude-standard", "--deduplicate").filter((path) => !deleted.has(path));
  if (paths.length === 0) return new Map();
  const hashed = git(["hash-object", "--", ...paths]);
  if (hashed.status !== 0) throw new Error(`git hash-object が終了コード ${String(hashed.status)} で失敗した`);
  const blobs = hashed.stdout.split("\n");
  // コミットの一覧（git ls-tree）と同じパスの順にそろえ、同じ中身の 2 枚のどちらを残すかを CI と同じにする
  return new Map(paths.map((path, at): [string, string] => [path, blobs[at] ?? ""]).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
}

/** Pull Request が足したか中身を変えた画像のうち、ほかの画像と同じ中身のものと、WebP でないもの */
export function imageFindings(git: GitRun, base: string, head: string): ImageFinding[] {
  return findingsBetween(imagesAt(git, forkPoint(git, base, head)), imagesAt(git, head));
}

/** 手元で足したか中身を変えた画像の当たり。`origin/main` との分岐点が引けなければ null */
export function localImageFindings(git: GitRun): ImageFinding[] | null {
  const fork = git(["merge-base", MAIN, "HEAD"]);
  return fork.status === 0 ? findingsBetween(imagesAt(git, fork.stdout.trim()), imagesInWorkTree(git)) : null;
}

/** 前後の画像（パス → 中身の blob）から、当たりを選ぶ */
function findingsBetween(before: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): ImageFinding[] {
  const after = [...now];
  const isKept = ([path, blob]: [string, string]) => before.get(path) === blob;
  const added = after.filter((image) => !isKept(image));
  // 中身 → 残す 1 枚。前からある画像を先に選ぶ
  const first = new Map<string, string>();
  for (const [path, blob] of [...after.filter(isKept), ...added]) if (!first.has(blob)) first.set(blob, path);
  const known = new Set(before.values());

  return added.flatMap(([path, blob]): ImageFinding[] => {
    const sameAs = first.get(blob) ?? path;
    if (sameAs !== path) return [{ path, sameAs }];
    return path.toLowerCase().endsWith(".webp") || known.has(blob) ? [] : [{ path, sameAs: null }];
  });
}

/** 落ちたときに出す文 */
export function reportOf(findings: readonly ImageFinding[]): string {
  return [
    "docs-images: リポジトリを大きくする画像を docs/ に足した（docs/nd-factory/detail/repository.md の「文書の画像」）",
    ...findings.map(({ path, sameAs }) => (sameAs === null ? `  ${path} → 可逆の WebP に替え、参照も直す` : `  ${path} → 消して、同じ中身の ${sameAs} を参照する`)),
  ].join("\n");
}

/** 引数を読んで検査し、終了コードを返す */
export function main(args: readonly string[], git: GitRun, print: (text: string) => void): number {
  const [base = "", head = ""] = args;
  const findings = args.length === 0 ? localImageFindings(git) : imageFindings(git, base, head);
  if (findings === null) {
    print(`docs-images: ${MAIN} との分岐点が引けないので、docs/ に足した画像の重なりと形式を確かめられなかった。確かめるには git fetch origin main の後に打ち直す（Pull Request では CI が確かめる）`);
    return 0;
  }
  if (findings.length === 0) return 0;
  print(reportOf(findings));
  return 1;
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), runGit, console.error);
}
