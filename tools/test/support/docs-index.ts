import type { Fragment } from "@nd-factory/contracts/docs-fragments";

// 索引の文書（断片から組み立てる）の表の行を照らす部品（#1825）

/** 索引の表の見出し。この見出しの表は、名前とリンクだけを持つ */
const INDEX_HEADS = ["| 知りたいこと | 文書 |", "| 機能 | 詳細設計書 |", "| 主題 | 文書 |", "| モック | 場所 |"];

/** 進み具合と承認の状態の言い方。索引の行の名前に書かない */
const PROGRESS = /でき(た|て)|作った(?=[。、）]|$)|作っている|これから|途中|未着手|入れた|確かめる前|承認(済|待|を(受|待))/;

/** 索引の表のリンクの列。リンクと、つなぎの「・」だけ */
const LINKS_ONLY = /^\[[^\]]+\]\([^)]+\)(・\[[^\]]+\]\([^)]+\))*$/;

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
