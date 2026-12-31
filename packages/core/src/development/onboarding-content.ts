import type { RequirementId, RequirementsBody } from "@nd-factory/contracts/onboarding";
import { contentDigest, type HandedFile } from "./content-digest.ts";

// オンボーディングで渡すもの（要件の案から作る Issue の文）と、その要約値（docs/nd-factory/onboarding.md の「作り始める」）。
// フロントはカードに見えている要件から、コマンドは会話に届いた文から同じものを作り、「作り始める」の印と照らす

/** GitHub の Issue の題の長さの上限 */
const TITLE_MAX = 256;
/** ndf が読む、受け入れ条件の見出し。最初に作る範囲を入れる */
const CRITERIA_HEADING = "受け入れ条件";

/** 移行の記録のフォルダの中の、Issue の文のパス */
export const ONBOARDING_ISSUE = "issues/1.md";

/** GitHub の題の長さの上限で切る */
export const issueTitle = (line: string): string => [...line].slice(0, TITLE_MAX).join("");

/** 題は「作るもの」の 1 行目、本文は 4 つの見出し。最初に作る範囲は、受け入れ条件の - [ ] の行にする */
export function onboardingIssueText(body: RequirementsBody, headings: Readonly<Record<RequirementId, string>>): string {
  const list = (items: readonly string[], mark: string): string => items.map((item) => `${mark} ${item}`).join("\n");
  const sections: readonly [string, string][] = [
    [headings.what, body.what],
    [headings.usage, body.usage],
    [CRITERIA_HEADING, list(body.first, "- [ ]")],
    [headings.later, list(body.later, "-")],
  ];
  const title = issueTitle(body.what.trim().split("\n")[0]?.trim() ?? "");
  return `# ${title}\n\n${sections.map(([heading, text]) => `## ${heading}\n\n${text}`.trimEnd()).join("\n\n")}\n`;
}

export const onboardingFiles = (issueText: string): HandedFile[] => [{ path: ONBOARDING_ISSUE, bytes: new TextEncoder().encode(issueText) }];

/** リポジトリはあるがプロジェクトがまだ無いときに、渡す先を空にして付ける印の要約値。見たリポジトリと公開の範囲を中身と一緒に縛り、ほかでは使えなくする */
export const repositoryBoundDigest = (files: readonly HandedFile[], repository: { readonly id: number; readonly visibility: string }): string =>
  contentDigest([...files, { path: "repository", bytes: new TextEncoder().encode(`${repository.id} ${repository.visibility}`) }]);
