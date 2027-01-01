import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { documentOf } from "@nd-factory/contracts/docs-fragments";

// ルートの文書の「ページ一覧」の表から、ルートごとの操作の名前の生成物を作る（正本は表の 1 か所）。
// まとめの文書は次の版上げまで古いので、断片から読む（docs/nd-factory/detail/repository.md の「まとめの文書と断片」）

export const readScreensDoc = (): string => documentOf(fileURLToPath(new URL("../../../docs/nd-factory", import.meta.url)), "detail/web-routes");
const GENERATED = fileURLToPath(new URL("../src/routes/route-operations.generated.ts", import.meta.url));

const HEADING = "ページ一覧";
const ROUTE_COLUMN = "HTTP のルート";
const OPERATION_COLUMN = "読む・書く API の操作";
const OPERATION_NAME = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
// 今あるルート。R18 はサインイン直後のセットアップ（#630）、R20 はマシンの登録（#668）、R22 は文書ビューア（#721）、R23 は ndf設定（#752）、R24 は仕事のリポジトリのテーマ（#813）、R25 は過去のセッション（#991）、R26 は設定の「SaaS 管理」（#1752）、R27 と R28 は設定の「プロジェクト」の一覧と 1 つのプロジェクトの設定（#2316）、R29 は PC の Chrome の接続専用のページ（#2493）、R30 はヘルプ（#2662）、R31 は Google につなぐページ（#3955）。R7（問い）と R15（オーガナイザーの会話）は欠番で、R8・R10〜R13 は設定の「チーム」（R9）へまとめてやめた（#621）。R21 は、ページを作る前にやめた。
// やめた番号は使い回さず、ほかのページの番号を変えない
const ROUTE_IDS = ["R1", "R2", "R6", "R9", "R14", "R16", "R17", "R18", "R19", "R20", "R22", "R23", "R24", "R25", "R26", "R27", "R28", "R29", "R30", "R31"] as const;

type Node = { type: string; value?: string; depth?: number; children?: Node[] };

const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join("");
const codesOf = (node: Node): string[] =>
  node.type === "inlineCode" ? [node.value ?? ""] : (node.children ?? []).flatMap(codesOf);

export function parseScreensTable(markdown: string): Map<string, string[]> {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as unknown as Node;
  const blocks = tree.children ?? [];
  const start = blocks.findIndex((n) => n.type === "heading" && n.depth === 2 && textOf(n) === HEADING);
  const table = start < 0 ? undefined : blocks.slice(start + 1).find((n) => n.type === "table");
  if (!table) throw new Error(`見出し「## ${HEADING}」の後に表が無い`);
  const [header, ...body] = table.children ?? [];
  const titles = (header?.children ?? []).map(textOf);
  const column = (title: string) => {
    const index = titles.indexOf(title);
    if (index < 0) throw new Error(`表に列「${title}」が無い`);
    return index;
  };
  const routeAt = column(ROUTE_COLUMN);
  const operationAt = column(OPERATION_COLUMN);
  const map = new Map<string, string[]>();
  for (const row of body) {
    const cells = row.children ?? [];
    const id = /^R\d+/.exec(textOf(cells[routeAt] ?? { type: "text" }))?.[0];
    if (id === undefined) continue;
    const cell = cells[operationAt];
    map.set(id, cell ? [...new Set(codesOf(cell).filter((c) => OPERATION_NAME.test(c)))] : []);
  }
  const missing = ROUTE_IDS.filter((id) => !map.has(id));
  if (missing.length > 0 || map.size !== ROUTE_IDS.length) {
    throw new Error(`表のルートが ${ROUTE_IDS.join("・")} とそろわない: ${missing.join(", ")}`);
  }
  return map;
}

export function renderRouteOperations(map: Map<string, string[]>): string {
  const lines = [...map].map(([id, ops]) => `  ${id}: [${ops.map((o) => JSON.stringify(o)).join(", ")}],`);
  return [
    "// ルートの文書の「ページ一覧」の表から scripts/build-route-operations.ts が作る。手で直さない",
    "",
    "export const ROUTE_OPERATIONS = {",
    ...lines,
    "} as const;",
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const next = renderRouteOperations(parseScreensTable(readScreensDoc()));
    if (process.argv[2] !== "check") await writeFile(GENERATED, next);
    else if ((await readFile(GENERATED, "utf8").catch(() => "")) !== next) {
      throw new Error(`生成物が古い: ${GENERATED}（npm run generate で直す）`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
