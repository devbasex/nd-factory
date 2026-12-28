import { z } from "zod";
import { parse, stringify } from "yaml";
import { requirementsMeta, type RequirementId, type RequirementsBody, type RequirementsMeta } from "@nd-factory/contracts/onboarding";
import { readRequirementsBody, RequirementsFileError, writeRequirementsBody } from "./requirements-body.ts";

// オンボーディングの途中の状態のファイル requirements.md を読み書きする（docs/nd-factory/onboarding.md の「途中の状態を残す」）。
// 先頭の YAML が答えの記録で、本文の 4 つの見出し（## で、REQUIREMENT_IDS の順）が決めた要件である

export type RequirementsFile = { meta: RequirementsMeta; body: RequirementsBody };

const FRONT = /^---\n([\s\S]*?)\n---\n/;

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
  return { meta: meta.data, body: readRequirementsBody(text.replaceAll("\r\n", "\n").slice(front[0].length)) };
}

/** requirements.md の文を書く。見出しの文はシナリオの定義の requirements から渡す。読み直して同じに戻らない中身は投げる */
export function writeRequirementsFile(file: RequirementsFile, headings: Readonly<Record<RequirementId, string>>): string {
  const meta = requirementsMeta.parse(file.meta);
  return `---\n${stringify(meta).trimEnd()}\n---\n\n${writeRequirementsBody(file.body, headings)}`;
}
