import type { BuiltinCommand, SessionCommands } from "@nd-factory/contracts/session-commands";

// 会話の入力欄の命令の候補（docs/nd-factory/detail/local-conversation.md の「命令の候補」）。出すものと、絞り込みと並びを決める部分。
// Claude Code の当て方に合わせ、名前の頭か、名前の中の語の頭で当てる。`:`・`_`・`-` は無視する

export type CommandCandidate =
  | { readonly kind: "builtin"; readonly name: BuiltinCommand }
  | { readonly kind: "skill"; readonly name: string; readonly description: string };

/** 会話で使える命令を、候補の並びにする。組み込みの命令を先に、あとは名前の順 */
export function candidatesOf(commands: SessionCommands | null): CommandCandidate[] {
  if (commands === null) return [];
  const builtins = [...commands.builtins].sort().map((name): CommandCandidate => ({ kind: "builtin", name }));
  const skills = [...commands.skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((skill): CommandCandidate => ({ kind: "skill", ...skill }));
  return [...builtins, ...skills];
}

/**
 * 候補を出す、打っている途中の名前。文の先頭の `/` に続き、空白をまだ打っていないときだけ。ほかは null。
 * 途中の `/`（パスや URL）は命令にならないので出さない
 */
export function commandQueryOf(text: string): string | null {
  if (!text.startsWith("/")) return null;
  const rest = text.slice(1);
  return /\s/.test(rest) ? null : rest;
}

const SEPARATORS = /[:_-]/g;
const plain = (text: string): string => text.toLowerCase().replace(SEPARATORS, "");

/** 名前の中の語の頭から後ろ（`ndf:cross-review` なら `crossreview`・`review`）。名前の頭からのものは含めない */
function wordTails(name: string): string[] {
  const words = name.toLowerCase().split(SEPARATORS);
  return words.slice(1).map((_, i) => words.slice(i + 1).join(""));
}

/** 打っている名前に当たる候補。名前の頭で当たるものを先に、語の頭で当たるものを後に、それぞれ元の並びのまま */
export function matchCommands(candidates: readonly CommandCandidate[], query: string): CommandCandidate[] {
  const wanted = plain(query);
  const head = candidates.filter((candidate) => plain(candidate.name).startsWith(wanted));
  const word = candidates.filter((candidate) => !head.includes(candidate) && wordTails(candidate.name).some((tail) => tail.startsWith(wanted)));
  return [...head, ...word];
}

/** 選んだ候補を欄に入れる形。続けて引数を書けるよう、後ろに空白を置く */
export const commandTextOf = (candidate: CommandCandidate): string => `/${candidate.name} `;
