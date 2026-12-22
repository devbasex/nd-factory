import { localSessionKey, SESSION_NAME_MAX, type SessionContainerRow, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { ListedSessionRow } from "./rows.ts";

// セッションの名前の決め方（docs/nd-factory/detail/local-conversation.md の「名前と短いセッション ID」）。
// 人が名前を決めずに始めたセッションには、リポジトリの名前と始めた時刻を一度だけ付け、その後は自動で変えない

// 時刻の部分「YYYY-MM-DD HH:mm」の字数と、前の区切りの空白
const STARTED_AT_LENGTH = 17;

/** 始めたときに付ける名前。「<リポジトリの名前> <始めた時刻（利用者の時刻帯の YYYY-MM-DD HH:mm）>」。長いリポジトリの名前は、時刻を残して切る */
export function startedName(repository: string, startedAt: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(startedAt));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  const repo = repository.slice(repository.lastIndexOf("/") + 1).slice(0, SESSION_NAME_MAX - STARTED_AT_LENGTH);
  return `${repo} ${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
}

/**
 * 名前を付ける前に作ったセッションの名前。前の版の nd ランタイムがそのセッションのオーガナイザーの会話の行に残した会話のタイトル（フロントが名前として出していたもの）を、
 * 人が決めた名前としてそのまま使う。会話の行が無いかタイトルが無ければ、始めたときの名前にする。
 * タイトルはもう形に無いので、会話の行を保存の形のまま読む
 */
export async function legacyName(db: Db, row: SessionContainerRow, conversations: readonly ListedSessionRow[], timeZone: string): Promise<string> {
  const organizers = conversations
    .filter((c) => c.container_id === row.session_id && c.role === "organizer" && c.agent_id === undefined)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  for (const conversation of organizers) {
    const raw = await db.get("local", localSessionKey(conversation), true);
    const title = typeof raw?.["title"] === "string" ? raw["title"].trim().slice(0, SESSION_NAME_MAX).trim() : "";
    if (title !== "") return title;
  }
  return startedName(row.repository, row.created_at, timeZone);
}

/** 名前の無い行へ名前を付ける書き込み。まだ名前が無いことを条件にし、並んだ補いと人の変更で付いた名前を変えない */
export const nameWrite = (row: SessionContainerRow, name: string): TransactItem => ({
  table: "local",
  op: "update",
  key: sessionContainerKey(row),
  update: [{ kind: "set", path: "name", value: name }, { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.notExists("name")),
  onConflict: "fail",
});
