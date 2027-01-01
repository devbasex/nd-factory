import { readFile } from "node:fs/promises";
import { type SessionNumberEntry, type SessionNumbers, sessionNumbers } from "@nd-factory/contracts/machine-endpoint";
import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { remainingLines } from "./session-project.ts";

// セッションのコンテナの中の AI に、自分の短いセッション ID と、利用者が書く S<番号> がどのセッションかを伝える（docs/nd-factory/detail/session-claude.md の「短いセッション ID」）。
// 一覧は API がハートビートの応答で渡し、nd ランタイムが root でコンテナへ置く（session-manager/placed-lists.ts）。hook はそれを読み、会話の文脈（additionalContext）として渡す

/** 一覧を置くファイル。共有文書の置き場と同じく、コンテナの中の利用者は書き換えられない */
export const SESSION_NUMBERS_FILE = "/opt/nd-session/session-numbers.json";

/** 置いた一覧を読む。無い・読めない・形が違えば null（開発コンテナと、まだ受け取っていないコンテナ） */
export async function readSessionNumbers(path: string = SESSION_NUMBERS_FILE): Promise<SessionNumbers | null> {
  try {
    return sessionNumbers.safeParse(JSON.parse(await readFile(path, "utf8"))).data ?? null;
  } catch {
    return null;
  }
}

/** 一覧の 1 行。人が付けた名前が無ければ、リポジトリとブランチで見分ける */
const lineOf = ({ short_id, name, repository, branch, state }: SessionNumberEntry): string =>
  `- ${shortSessionId(short_id)}: ${name === null ? "" : `「${name}」 `}${repository}${branch === null ? "" : ` (${branch})`} [${state}]`;

/** 会話の始まりに渡す文脈。自分の短いセッション ID と、利用者が指せるほかのセッションの一覧 */
export function startContext({ short_id, sessions, sessions_remaining }: SessionNumbers): string {
  const self = `nd-factory: このセッションの短いセッション ID は ${shortSessionId(short_id)} です。利用者が S<番号>（例: ${shortSessionId(short_id)}）と書いたら、nd-factory のセッションを指します。Issue と Pull Request の #<番号> とは別のものです。`;
  if (sessions.length === 0) return self;
  return [self, "ほかのセッション（新しい順。名前は人が付けたもの、[] は状態）:", ...sessions.map(lineOf), ...remainingLines(sessions_remaining, "全部は、nd-factory のフロントのセッションの一覧で見られる")].join("\n");
}

/** 書かれた S<番号>。`#S1` や `ABS12` のような語の一部は取らない */
const MENTION = /(?<![\p{L}\p{N}_#])[Ss]([1-9]\d{0,8})(?![\p{L}\p{N}_])/gu;

/**
 * 利用者の発言に、一覧にある S<番号> があれば、それぞれがどのセッションかの文脈。無ければ null。
 * 一覧に無い番号は書かない（「Amazon S3」のような別の語に、セッションの話を足さない）
 */
export function mentionContext({ short_id, sessions }: SessionNumbers, prompt: string): string | null {
  const mentioned = [...new Set([...prompt.matchAll(MENTION)].map((found) => Number(found[1])))];
  const lines = mentioned.flatMap((n) => {
    if (n === short_id) return [`- ${shortSessionId(n)}: このセッション自身`];
    const entry = sessions.find((s) => s.short_id === n);
    return entry === undefined ? [] : [lineOf(entry)];
  });
  return lines.length === 0 ? null : ["nd-factory: 発言の中の短いセッション ID:", ...lines].join("\n");
}
