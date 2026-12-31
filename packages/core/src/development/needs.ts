import { REQUIREMENTS_HEADINGS } from "@nd-factory/contracts/development/documents";
import { secretName } from "@nd-factory/contracts/rows/secrets";
import { githubRepo } from "@nd-factory/contracts/values";
import { sectionOf } from "../document-title.ts";

// 要求の文書の「開発に要るもの」から、シークレットの名前とほかのリポジトリを読む（docs/nd-factory/detail/development-start.md の「足りないもの」）

type Need = { readonly name: string; readonly purpose: string };
export type DevelopmentNeeds = { readonly secrets: readonly Need[]; readonly repositories: readonly Need[] };

/** 箇条か表の行の、先頭の `名前` と、続く用途 */
const ROW = /^\s*[-*+|]\s*`([^`]+)`(.*)$/u;

export function developmentNeeds(requirements: string): DevelopmentNeeds {
  const section = Object.values(REQUIREMENTS_HEADINGS.needs).map((heading) => sectionOf(requirements, heading).body).find((body) => body !== null) ?? "";
  const rows = section.split("\n").flatMap((line): Need[] => {
    const [, name, rest = ""] = ROW.exec(line) ?? [];
    return name === undefined ? [] : [{ name, purpose: rest.replace(/^[\s:：|]+|[\s|]+$/gu, "") }];
  });
  return { secrets: rows.filter(({ name }) => secretName.safeParse(name).success), repositories: rows.filter(({ name }) => githubRepo.safeParse(name).success) };
}
