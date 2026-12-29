/**
 * Pull Request が `docs/` に足した画像が、リポジトリを大きくする形になっていないかの検査
 * （#3415。決まりは docs/nd-factory/detail/repository.md の「文書の画像」）。
 *
 *     node tools/checks/src/docs-images.ts <基点のコミット> <先端のコミット>
 *
 * 足した画像と中身を変えた画像だけを見る。前からある画像と、中身を変えずに移した画像は落とさない。
 *
 * 終了コード: 0 当たりが無い、1 当たりがある・git が読めない
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { forkPoint } from "./assembled-docs.ts";
import { type GitRun, runGit } from "./e2e-scope.ts";

const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;
/** Chrome ウェブストアへ出す画像。ストアが WebP を受け取らないので見ない */
const STORE_IMAGES = "docs/operations/browser-extension-store/";

/** 当たり 1 件。`sameAs` は、同じ中身の画像のパス。null なら WebP でない画像 */
export type ImageFinding = { path: string; sameAs: string | null };

/** コミット `at` の `docs/` の画像のパスから、中身の blob を引く */
function imagesAt(git: GitRun, at: string): Map<string, string> {
  const listed = git(["ls-tree", "-r", "-z", at, "--", "docs/"]);
  if (listed.status !== 0) throw new Error(`git ls-tree が終了コード ${String(listed.status)} で失敗した（${at}）`);
  const images = new Map<string, string>();
  for (const line of listed.stdout.split("\0")) {
    // `<種別> blob <blob>\t<パス>`
    const [meta = "", path = ""] = line.split("\t");
    if (IMAGE.test(path) && !path.startsWith(STORE_IMAGES)) images.set(path, meta.split(" ")[2] ?? "");
  }
  return images;
}

/** Pull Request が足したか中身を変えた画像のうち、ほかの画像と同じ中身のものと、WebP でないもの */
export function imageFindings(git: GitRun, base: string, head: string): ImageFinding[] {
  const before = imagesAt(git, forkPoint(git, base, head));
  const after = [...imagesAt(git, head)];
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

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base = "", head = ""] = process.argv.slice(2);
  const findings = imageFindings(runGit, base, head);
  if (findings.length > 0) {
    console.error(reportOf(findings));
    process.exitCode = 1;
  }
}
