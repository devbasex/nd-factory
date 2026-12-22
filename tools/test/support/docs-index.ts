import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// 断片から組み立てる文書を、まとめのファイルでなく断片から読む部品（#1825）。まとめのファイルは次の組み立てまで古いことがある

/** 断片 1 つ。`name` はファイルの名前 */
export type Fragment = { name: string; text: string };

/** 索引の表の見出し。この見出しの表は、名前とリンクだけを持つ */
const INDEX_HEADS = ["| 知りたいこと | 文書 |", "| 機能 | 詳細設計書 |", "| 主題 | 文書 |", "| モック | 場所 |"];

/** 進み具合と承認の状態の言い方。索引の行の名前に書かない */
const PROGRESS = /でき(た|て)|作った(?=[。、）]|$)|作っている|これから|途中|未着手|入れた|確かめる前|承認(済|待|を(受|待))/;

/** 索引の表のリンクの列。リンクと、つなぎの「・」だけ */
const LINKS_ONLY = /^\[[^\]]+\]\([^)]+\)(・\[[^\]]+\]\([^)]+\))*$/;

/** 文書（`docs` からの相対。拡張子なし）の断片を、組み立てる順（順番の数・名前）で読む。断片の無い文書は空 */
export function fragmentsOf(docs: string, document: string): Fragment[] {
  const dir = join(docs, "fragments", document);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => name.endsWith(".md"));
  return names
    .toSorted((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10) || (a < b ? -1 : 1))
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

/** 断片から組み立てた文書の全体。表の行どうしは続け、ほかの塊の間は 1 行空ける。生成とテストは、次の版上げまで古いまとめの文書でなくこれを読む */
export function assembledText(docs: string, document: string): string {
  const texts = fragmentsOf(docs, document).map(({ text }) => text);
  if (texts.length === 0) throw new Error(`断片が無い: ${document}`);
  return texts.reduce((all, text, i) => `${all}${text.startsWith("|") && texts[i - 1]?.startsWith("|") === true ? "" : "\n"}${text}`);
}

/** 索引の表の行と、その表の見出しの断片の順番の数 */
type IndexRow = Fragment & { head: number };

/** 索引の表の行の断片 */
export function indexRows(fragments: readonly Fragment[]): IndexRow[] {
  const rows: IndexRow[] = [];
  let head: number | null = null;
  for (const fragment of fragments) {
    if (INDEX_HEADS.some((line) => fragment.text.startsWith(line))) head = Number.parseInt(fragment.name, 10);
    else if (!fragment.text.startsWith("|")) head = null;
    else if (head !== null) rows.push({ ...fragment, head });
  }
  return rows;
}

/** 行の先頭のリンクの先 */
export function linkOf(row: Pick<Fragment, "text">): string {
  return /\]\(([^)]+)\)/.exec(row.text)?.[1] ?? "";
}

/** 行の断片のファイルの名前の、順番の後ろ。先頭のリンクのパスから決まるので、行はパスの順に並ぶ */
function slugOf(link: string): string {
  return link.replace(".md", "").replace(/[/#]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
}

/** 索引の表の行の誤り（名前とリンクのほかの文・並びを決めるファイルの名前の違い）を「ファイルの名前: 直し方」で返す */
export function indexFindings(fragments: readonly Fragment[]): string[] {
  return indexRows(fragments).flatMap((row) => {
    const found: string[] = [];
    const cells = /^\| (.+) \| (.+) \|\n$/.exec(row.text);
    if (cells === null || PROGRESS.test(cells[1] ?? "") || !LINKS_ONLY.test(cells[2] ?? "")) {
      found.push("1 行の名前とリンクだけにする。進み具合と承認の状態は、受け持つ文書の先頭に書く");
    }
    // 表の行はどれも同じ順番の数にし、後ろのパスの順に並べる。同じ場所に足した 2 本のブランチが合わさっても、順が崩れない
    const wanted = `${String(row.head + 100).padStart(5, "0")}-${slugOf(linkOf(row))}.md`;
    if (row.name !== wanted) found.push(`リンクのパスの順に並ぶよう、ファイルの名前を ${wanted} にする`);
    return found.map((reason) => `${row.name}: ${reason}`);
  });
}
