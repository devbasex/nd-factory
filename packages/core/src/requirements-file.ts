import { z } from "zod";
import { parse, stringify } from "yaml";
import { REQUIREMENT_IDS, requirementsMeta, type RequirementId, type RequirementsBody, type RequirementsMeta } from "@nd-factory/contracts/onboarding";

// オンボーディングの途中の状態のファイル requirements.md を読み書きする（docs/nd-factory/onboarding.md の「途中の状態を残す」）。
// 先頭の YAML が答えの記録で、本文の 4 つの見出し（## で、REQUIREMENT_IDS の順）が決めた要件である

export class RequirementsFileError extends Error {
  override name = "RequirementsFileError";
}

export type RequirementsFile = { meta: RequirementsMeta; body: RequirementsBody };

const FRONT = /^---\n([\s\S]*?)\n---\n/;
const HEADING = /^## (.*)$/;
const ITEM = /^- (.*)$/;
const LISTS: ReadonlySet<RequirementId> = new Set(["first", "later"]);

/** requirements.md の文を読む。先頭の YAML の形が違うか、見出しが 4 つでなければ投げる */
export function readRequirementsFile(text: string): RequirementsFile {
  const front = FRONT.exec(text.replaceAll("\r\n", "\n"));
  if (front === null) throw new RequirementsFileError("requirements.md の先頭に YAML（--- で囲む）が無い");
  let raw: unknown;
  try {
    raw = parse(front[1] ?? "");
  } catch (error) {
    throw new RequirementsFileError("requirements.md の先頭の YAML が読めない", { cause: error });
  }
  const meta = requirementsMeta.safeParse(raw);
  if (!meta.success) throw new RequirementsFileError(`requirements.md の先頭の YAML の形が違う: ${z.prettifyError(meta.error)}`);
  return { meta: meta.data, body: bodyOf(text.replaceAll("\r\n", "\n").slice(front[0].length)) };
}

function bodyOf(text: string): RequirementsBody {
  const sections: string[][] = [];
  for (const line of text.split("\n")) {
    if (HEADING.test(line)) sections.push([]);
    else sections.at(-1)?.push(line);
  }
  if (sections.length !== REQUIREMENT_IDS.length) throw new RequirementsFileError(`requirements.md の見出し（##）が ${sections.length} 個（${REQUIREMENT_IDS.length} 個にする）`);
  const [what = [], usage = [], first = [], later = []] = sections;
  const items = (lines: string[]): string[] => lines.flatMap((line) => ITEM.exec(line)?.[1]?.trim() || []);
  return { what: what.join("\n").trim(), usage: usage.join("\n").trim(), first: items(first), later: items(later) };
}

/** requirements.md の文を書く。見出しの文はシナリオの定義の requirements から渡す。読み直して同じに戻らない中身は投げる */
export function writeRequirementsFile(file: RequirementsFile, headings: Readonly<Record<RequirementId, string>>): string {
  const meta = requirementsMeta.parse(file.meta);
  const sections = REQUIREMENT_IDS.map((id) => {
    const value = file.body[id];
    if (typeof value === "string") {
      if (value.split("\n").some((line) => HEADING.test(line))) throw new RequirementsFileError(`${id} の文に ## で始まる行がある`);
      return `## ${headings[id]}\n\n${value.trim()}\n`;
    }
    if (!LISTS.has(id) || value.some((item) => item.trim() === "" || item.includes("\n"))) throw new RequirementsFileError(`${id} の行が空か、改行を含む`);
    return `## ${headings[id]}\n\n${value.map((item) => `- ${item.trim()}\n`).join("")}`;
  });
  return `---\n${stringify(meta).trimEnd()}\n---\n\n${sections.join("\n")}`;
}
