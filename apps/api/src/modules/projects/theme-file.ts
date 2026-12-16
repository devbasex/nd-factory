import { idOf } from "@nd-factory/contracts/ids";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { Nodes, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { frontMatterOf, plain } from "@nd-factory/core/document-title";

// theme.md を読む（形の決まりは docs/nd-factory/detail/work-repository.md の「theme.md」）。人が手で直せる文書なので、形の違いで止めない

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "themes.get" }>;
export type ThemeDetail = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Section = ThemeDetail["sections"][number];
type Kind = NonNullable<Section["kind"]>;

// 見出しから節を引く表。言語を足すときは、ここに並びを足す
const HEADINGS: ReadonlyMap<string, Kind> = new Map([
  ["ねらい", "aim"],
  ["決めたことと理由", "decisions"],
  ["まだ決めていないこと", "undecided"],
  ["次に考えること", "next"],
  ["渡したもの", "handed"],
]);
const STATUSES = ["active", "paused", "done"] as const;
const MAX_LINE = 300;

const themeId = idOf("thm");

export type ThemeFile = {
  readonly id: string | null;
  readonly name: string | null;
  readonly status: (typeof STATUSES)[number];
  readonly sections: readonly Section[];
  readonly latestDecision: string | null;
  readonly next: string | null;
  // 本文のリンクの先（theme.md からの相対か URL）
  readonly links: readonly string[];
};

const valueOf = (values: string, name: string): string | undefined => new RegExp(`^${name}:[ \\t]*["']?([^\\s"'#]+)`, "m").exec(values)?.[1];

function lineOf(node: Nodes | undefined): string | null {
  const text = node === undefined ? "" : plain(node).replace(/\s+/g, " ").trim();
  return text === "" ? null : text.slice(0, MAX_LINE);
}

// 節の一番上の 1 行。箇条書きなら最初の項目の、下の段（理由など）を除いた文
function firstLineOf(nodes: readonly RootContent[]): string | null {
  const first = nodes[0];
  return lineOf(first?.type === "list" ? first.children[0]?.children[0] : first);
}

function linksIn(node: Nodes): string[] {
  const own = node.type === "link" || node.type === "definition" ? [node.url] : [];
  return "children" in node ? [...own, ...(node.children as Nodes[]).flatMap(linksIn)] : own;
}

type Part = { readonly heading: string | null; readonly start: number; readonly nodes: RootContent[] };

// 題（最初の見出し）と、その後ろを 1・2 段目の見出しで分けた節
function partsOf(tree: Root): { readonly name: string | null; readonly parts: readonly Part[] } {
  const title = tree.children.find((node) => node.type === "heading");
  const parts: Part[] = [{ heading: null, start: 0, nodes: [] }];
  for (const node of tree.children) {
    if (node === title) parts.push({ heading: null, start: node.position!.end.offset!, nodes: [] });
    else if (node.type === "heading" && node.depth <= 2) parts.push({ heading: plain(node).trim(), start: node.position!.end.offset!, nodes: [] });
    else parts.at(-1)!.nodes.push(node);
  }
  return { name: lineOf(title), parts };
}

export function readThemeFile(text: string): ThemeFile {
  const { values, body } = frontMatterOf(text);
  const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const { name, parts } = partsOf(tree);
  const nodes = new Map<Kind, readonly RootContent[]>();
  const sections = parts.flatMap(({ heading, start, nodes: inside }): Section[] => {
    if (heading === null && inside.length === 0) return [];
    const found = HEADINGS.get(heading ?? "");
    // 同じ見出しの 2 つ目は、決まった節にせずにそのまま出す
    const kind = found === undefined || nodes.has(found) ? null : found;
    if (kind !== null) nodes.set(kind, inside);
    return [{ kind, heading, body: body.slice(start, inside.at(-1)?.position!.end.offset ?? start).trim() }];
  });
  const id = valueOf(values, "id");
  const status = valueOf(values, "status");
  return {
    id: themeId.safeParse(id).success ? id! : null,
    name,
    status: STATUSES.find((s) => s === status) ?? "active",
    sections,
    latestDecision: firstLineOf(nodes.get("decisions") ?? []),
    next: firstLineOf(nodes.get("next") ?? []),
    links: linksIn(tree),
  };
}
