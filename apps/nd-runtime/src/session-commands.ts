import { SESSION_SKILLS_MAX, SKILL_DESCRIPTION_MAX, type SessionCommands, type SessionSkill, skillName } from "@nd-factory/contracts/session-commands";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import { z } from "zod";

// 会話で使える命令の一覧を作る部分（docs/nd-factory/detail/machine-inputs.md の「一覧を送る」）。
// Skill は、会話ログの `skill_listing` の行（Claude Code が会話の始まりに書く、Skill の名前と説明の並び）から読む。
// 読むのは、送るために集めた会話ログの増えた分だけで、会話ログを読み直さない。行の中身は、名前と説明のほかは持たない

/** 行の目印。JSON を読む前に、当たる行だけに絞る */
const MARK = '"skill_listing"';
const listingLine = z.object({ attachment: z.object({ type: z.literal("skill_listing"), content: z.string() }) });
/** 並びの 1 行。`- <名前>: <説明>` か、説明の無い `- <名前>` */
const ENTRY = /^- (\S+?)(?::\s+(.*))?$/;

/** `skill_listing` の本文から、名前と説明の並びを作る。形に合わない行と、同じ名前の 2 つ目からは読まない。説明は上限の長さで切る */
export function skillsOfListing(content: string): SessionSkill[] {
  const skills = new Map<string, SessionSkill>();
  for (const line of content.split("\n")) {
    const match = ENTRY.exec(line.trim());
    const name = match?.[1];
    if (name === undefined || skills.has(name) || !skillName.safeParse(name).success) continue;
    skills.set(name, { name, description: [...(match?.[2] ?? "").trim()].slice(0, SKILL_DESCRIPTION_MAX).join("") });
    if (skills.size === SESSION_SKILLS_MAX) break;
  }
  return [...skills.values()];
}

/** 会話ログの行の並びのうち、最後の `skill_listing` の行の Skill。その行が無ければ null */
export function skillsOfLog(text: string): SessionSkill[] | null {
  if (!text.includes(MARK)) return null;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!line.includes(MARK)) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = listingLine.safeParse(value);
    if (parsed.success) return skillsOfListing(parsed.data.attachment.content);
  }
  return null;
}

type ReadLog = { readonly path: string; readonly body: string };
type LogOwner = { readonly path: string; readonly containerId: string; readonly sessionId: string; readonly sub?: unknown };

/**
 * 読めた会話ログの増えた分（本文は base64）から、会話ごとの最後の Skill を読む。後に読んだものほど後ろに並ぶ。
 * 会話ログのパスで、その会話ログを持つ本体の会話に結ぶので、別の会話・別のコンテナの Skill は混ざらない。サブエージェントの会話ログと、持ち主の分からない会話ログは読まない
 */
export function skillsOfReads(reads: readonly ReadLog[], convs: readonly LogOwner[]): { containerId: string; sessionId: string; skills: SessionSkill[] }[] {
  return reads.flatMap((read) => {
    const conv = convs.find((one) => one.path === read.path && one.sub === undefined);
    const skills = conv === undefined ? null : skillsOfLog(Buffer.from(read.body, "base64").toString("utf8"));
    return conv === undefined || skills === null ? [] : [{ containerId: conv.containerId, sessionId: conv.sessionId, skills }];
  });
}

type Listed = { readonly containerId: string; readonly role: string };

/**
 * 会話の使える命令。Skill の起動の案内が届くのは、セッションのコンテナの人が話す会話だけなので、ほかの会話と、
 * まだ `skill_listing` の行を読んでいない会話は null（送らない）。組み込みの命令は、端末へ打ち込む道ができるまで載せない
 */
export function commandsOf({ containerId, role }: Listed, skills: readonly SessionSkill[] | undefined): SessionCommands | null {
  if (skills === undefined || role !== "organizer" || !isSessionContainer(containerId)) return null;
  return { skills: [...skills], builtins: [] };
}
