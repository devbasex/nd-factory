import { REQUIREMENT_IDS, type RequirementId, type RequirementsBody } from "@nd-factory/contracts/onboarding";

// 要件の 4 つの見出し（## で、REQUIREMENT_IDS の順）の文の読み書き（docs/nd-factory/onboarding.md の「途中の状態を残す」）。
// requirements.md の本文と、要件の案のカードが会話へ送る文が、同じ形を使う。フロントも読むので、YAML の部品をここへ入れない

export class RequirementsFileError extends Error {
  override name = "RequirementsFileError";
}

const HEADING = /^## (.*)$/;
const ITEM = /^- (.*)$/;

/** 見出しと読まれる行（## で始まる）があるか。文章の欄には書けない */
export const hasHeadingLine = (text: string): boolean => text.split("\n").some((line) => HEADING.test(line));

/** 4 つの見出しの文を読む。最初の見出しより前の文は数えない。見出しが 4 つでなければ投げる */
export function readRequirementsBody(text: string): RequirementsBody {
  const sections: string[][] = [];
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    if (HEADING.test(line)) sections.push([]);
    else sections.at(-1)?.push(line);
  }
  if (sections.length !== REQUIREMENT_IDS.length) throw new RequirementsFileError(`要件の見出し（##）が ${sections.length} 個（${REQUIREMENT_IDS.length} 個にする）`);
  const [what = [], usage = [], first = [], later = []] = sections;
  const items = (lines: string[]): string[] => lines.flatMap((line) => ITEM.exec(line)?.[1]?.trim() || []);
  return { what: what.join("\n").trim(), usage: usage.join("\n").trim(), first: items(first), later: items(later) };
}

/** 4 つの見出しの文を書く。見出しの文はシナリオの定義の requirements から渡す。読み直して同じに戻らない中身は投げる */
export function writeRequirementsBody(body: RequirementsBody, headings: Readonly<Record<RequirementId, string>>): string {
  const sections = REQUIREMENT_IDS.map((id) => {
    const value = body[id];
    if (typeof value === "string") {
      if (hasHeadingLine(value)) throw new RequirementsFileError(`${id} の文に ## で始まる行がある`);
      return `## ${headings[id]}\n\n${value.trim()}\n`;
    }
    if (value.some((item) => item.trim() === "" || item.includes("\n"))) throw new RequirementsFileError(`${id} の行が空か、改行を含む`);
    return `## ${headings[id]}\n\n${value.map((item) => `- ${item.trim()}\n`).join("")}`;
  });
  return sections.join("\n");
}
