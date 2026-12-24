import { parseAst, type Plugin } from "vite";

// 本番の成果物から、操作の定義の見本（examples）を外す。見本は生成とテストだけが読み、本番のフロントは読まない。
// 値を null に置き換え、最上位の定数の初期値を副作用の無いものと印すと、見本だけが使う作り物の値
// （samples.ts と各操作のファイルの定数）が、使われないので最適化で落ちる。使われる定数は今までどおり評価する

const OPERATIONS_DIR = "/packages/contracts/src/operations/";

type Node = { type: string; start: number; end: number; [key: string]: unknown };

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";

// examples という名の項目の値の範囲を、外側のものだけ集める
function exampleRanges(node: Node, ranges: [number, number][]): void {
  if (node.type === "Property" && !node["computed"] && isNode(node["key"]) && node["key"]["name"] === "examples" && isNode(node["value"])) {
    ranges.push([node["value"].start, node["value"].end]);
    return;
  }
  for (const child of Object.values(node)) {
    for (const item of Array.isArray(child) ? child : [child]) if (isNode(item)) exampleRanges(item, ranges);
  }
}

// 最上位の定数（書き出すものも含む）の初期値の範囲
function topLevelInits(program: Node): Node[] {
  const statements = (program["body"] as Node[]).map((s) => (s.type === "ExportNamedDeclaration" && isNode(s["declaration"]) ? s["declaration"] : s));
  return statements
    .filter((s) => s.type === "VariableDeclaration")
    .flatMap((s) => (s["declarations"] as Node[]).map((d) => d["init"]).filter(isNode));
}

// 書き換え。[start, end) を text に置き換える。差し込みは start と end が同じ
type Edit = { start: number; end: number; text: string };

export function stripExamples(code: string): string {
  const program = parseAst(code) as unknown as Node;
  const ranges: [number, number][] = [];
  exampleRanges(program, ranges);
  const edits: Edit[] = [
    ...ranges.map(([start, end]) => ({ start, end, text: "null" })),
    ...topLevelInits(program).flatMap(({ start, end }) => [
      { start, end: start, text: "/* @__PURE__ */ (() => (" },
      { start: end, end, text: "))()" },
    ]),
  ];
  // 後ろから当てて、前の位置をずらさない。見本の値は互いに重ならず、差し込みは初期値の両端なので、見本の値の中に入らない
  return edits
    .sort((x, y) => y.start - x.start || y.end - x.end)
    .reduce((out, { start, end, text }) => `${out.slice(0, start)}${text}${out.slice(end)}`, code);
}

export function stripExamplesPlugin(): Plugin {
  return {
    name: "nd-strip-examples",
    apply: "build",
    // TypeScript を JavaScript へ直した後に当てる
    enforce: "post",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").includes(OPERATIONS_DIR)) return null;
      return { code: stripExamples(code), map: null };
    },
  };
}
