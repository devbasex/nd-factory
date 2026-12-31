import type { RequirementsBody, RequirementsMeta } from "@nd-factory/contracts/onboarding";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import type { CommandRunner } from "./command.ts";
import { DevelopmentError, firstLine, runGh } from "./development-github.ts";

// 最初の Issue を、本人の gh のログインで 1 件だけ作る（docs/nd-factory/onboarding.md の「作り始める」と docs/nd-factory/detail/development-start.md）。
// 作る前に印を requirements.md か移行の記録に残し、Issue の文の終わりにも入れる。断られたか応答が無ければ、作り直す前に、その印の Issue が GitHub に無いかを確かめる

/** GitHub の Issue の題の長さの上限 */
const TITLE_MAX = 256;
/** ndf が読む、受け入れ条件の見出し。最初に作る範囲を入れる */
const CRITERIA_HEADING = "受け入れ条件";
/** theme.md の、外へ渡したものの節（形は NDF の theme.json が持つ） */
const HANDED_HEADING = "渡したもの";

type Issue = NonNullable<RequirementsMeta["issue"]>;

/** Issue の今の状態。not_created は、GitHub が作成を断り、できていないことも確かめた */
export type IssueState = { readonly state: "created"; readonly url: string } | { readonly state: "not_created"; readonly reason: string };

type IssueText = { readonly title: string; readonly text: string };

/** オンボーディングの Issue の印 */
export const onboardingMark = (key: string): string => `<!-- nd-onboarding ${key} -->`;
/** GitHub の題の長さの上限で切る */
export const issueTitle = (line: string): string => [...line].slice(0, TITLE_MAX).join("");

/** 題は「作るもの」の 1 行目、本文は 4 つの見出し。最初に作る範囲は、受け入れ条件の - [ ] の行にする */
export function issueTextOf(body: RequirementsBody, headings: Readonly<Record<keyof RequirementsBody, string>>, key: string): IssueText {
  const list = (items: readonly string[], mark: string): string => items.map((item) => `${mark} ${item}`).join("\n");
  const sections: readonly [string, string][] = [
    [headings.what, body.what],
    [headings.usage, body.usage],
    [CRITERIA_HEADING, list(body.first, "- [ ]")],
    [headings.later, list(body.later, "-")],
  ];
  return { title: issueTitle(firstLine(body.what)), text: `${sections.map(([heading, text]) => `## ${heading}\n\n${text}`.trimEnd()).join("\n\n")}\n\n${onboardingMark(key)}\n` };
}

/** その印の Issue の URL。無ければ null。検索の索引は遅れるので、一覧から探す */
async function findIssue(gh: CommandRunner, repository: string, mark: string): Promise<string | null> {
  const { code, stdout, stderr } = await runGh(gh, ["api", "--paginate", `repos/${repository}/issues?state=all&per_page=100`, "--jq", `.[] | select((.body // "") | contains("${mark}")) | .html_url`]);
  if (code !== 0) throw new DevelopmentError(`GitHub で Issue ができたかを確かめられない: ${firstLine(stderr)}。同じコマンドをもう一度実行する（二重には作られない）`);
  return firstLine(stdout) || null;
}

/** Issue を 1 件だけ作る。textOf の文は、終わりに markOf の印を持つ。save は、GitHub へ頼む前に印を残す */
export async function createIssue(
  current: Issue | undefined,
  { repository, markOf, textOf }: { repository: string; markOf: (key: string) => string; textOf: (key: string) => IssueText },
  gh: CommandRunner,
  clock: Clock,
  save: (issue: Issue) => Promise<void>,
): Promise<IssueState & { readonly key: string }> {
  const key = current?.key ?? newIdempotencyKey(clock);
  const before = current === undefined ? null : await findIssue(gh, repository, markOf(key));
  if (before !== null) return { state: "created", url: before, key };
  await save({ key });
  const { title, text } = textOf(key);
  let reason: string;
  try {
    const { code, stdout, stderr } = await runGh(gh, ["issue", "create", "--repo", repository, "--title", title, "--body-file", "-", "--assignee", "@me"], text);
    const url = stdout.trim().split("\n").at(-1) ?? "";
    if (code === 0 && url.startsWith("https://")) return { state: "created", url, key };
    reason = firstLine(stderr);
  } catch (error) {
    // 応答が無い。今は見つからなくても、後からできることがあるので、断られたとは伝えない
    const found = await findIssue(gh, repository, markOf(key));
    if (found !== null) return { state: "created", url: found, key };
    throw new DevelopmentError("Issue ができたか分からない（GitHub の応答が無い）。少し待ってから、同じコマンドをもう一度実行する。できていればそれを使い、二重には作らない", { cause: error });
  }
  const found = await findIssue(gh, repository, markOf(key));
  return found === null ? { state: "not_created", reason, key } : { state: "created", url: found, key };
}

/** theme.md の「渡したもの」に、日付と Issue の URL を足す。もう書いてあれば変えない。節が無ければ終わりに足す */
export function withHandedIssue(theme: string, url: string, date: string): string {
  const lines = theme.split("\n");
  if (lines.some((line) => line.split(/[\s()<>]+/).includes(url))) return theme;
  const row = `- ${date} 最初の Issue: ${url}`;
  const at = lines.findIndex((line) => line.trim() === `## ${HANDED_HEADING}`);
  if (at < 0) return `${theme.trimEnd()}\n\n## ${HANDED_HEADING}\n\n${row}\n`;
  const rest = lines.slice(at + 1).join("\n").trimStart();
  // 続きが箇条なら同じ並びにつなげ、次の見出しなら空行で分ける
  return `${lines.slice(0, at + 1).join("\n")}\n\n${row}\n${rest === "" || rest.startsWith("- ") ? "" : "\n"}${rest}`;
}
