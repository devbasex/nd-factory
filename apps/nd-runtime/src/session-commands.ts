import type { InputResult, MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { BUILTIN_COMMANDS, type BuiltinCommand, SESSION_SKILLS_MAX, SKILL_DESCRIPTION_MAX, type SessionCommands, type SessionSkill, skillName } from "@nd-factory/contracts/session-commands";
import { heldInput, isSessionContainer } from "@nd-factory/contracts/rows/local";
import { z } from "zod";

// 会話で使える命令の一覧を作る部分（docs/nd-factory/detail/machine-inputs.md の「一覧を送る」）。
// Skill は、会話ログの `skill_listing` の行（Claude Code が会話の始まりに書く、Skill の名前と説明の並び）から読む。
// 読むのは、送るために集めた会話ログの増えた分だけで、会話ログを読み直さない。行の中身は、名前と説明のほかは持たない

/** 行の目印。JSON を読む前に、当たる行だけに絞る */
const MARK = '"skill_listing"';
const listingLine = z.object({ attachment: z.object({ type: z.literal("skill_listing"), content: z.string() }) });
/** 並びの 1 行。`- <名前>: <説明>` か、説明の無い `- <名前>` */
const ENTRY = /^- (\S+?)(?::\s+(.*))?$/;

/** 読んだ Skill の並びと、上限で切って入れなかった残りの数（切っていなければ 0） */
export type SkillListing = { readonly skills: readonly SessionSkill[]; readonly remaining: number };

/** `skill_listing` の本文から、名前と説明の並びを作る。形に合わない行と、同じ名前の 2 つ目からは読まず、残りの数にも入れない。説明は上限の長さで切る */
export function skillsOfListing(content: string): SkillListing {
  const skills = new Map<string, SessionSkill>();
  for (const line of content.split("\n")) {
    const match = ENTRY.exec(line.trim());
    const name = match?.[1];
    if (name === undefined || skills.has(name) || !skillName.safeParse(name).success) continue;
    skills.set(name, { name, description: [...(match?.[2] ?? "").trim()].slice(0, SKILL_DESCRIPTION_MAX).join("") });
  }
  const listed = [...skills.values()].slice(0, SESSION_SKILLS_MAX);
  return { skills: listed, remaining: skills.size - listed.length };
}

/** 会話ログの行の並びのうち、最後の `skill_listing` の行の Skill。その行が無ければ null */
export function skillsOfLog(text: string): SkillListing | null {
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
export function skillsOfReads(reads: readonly ReadLog[], convs: readonly LogOwner[]): { containerId: string; sessionId: string; listing: SkillListing }[] {
  return reads.flatMap((read) => {
    const conv = convs.find((one) => one.path === read.path && one.sub === undefined);
    const listing = conv === undefined ? null : skillsOfLog(Buffer.from(read.body, "base64").toString("utf8"));
    return conv === undefined || listing === null ? [] : [{ containerId: conv.containerId, sessionId: conv.sessionId, listing }];
  });
}

type Listed = { readonly containerId: string; readonly role: string };

/**
 * 会話の使える命令。Skill の起動の案内が届き、端末へ打ち込めるのは、セッションのコンテナの人が話す会話だけなので、ほかの会話と、
 * まだ `skill_listing` の行を読んでいない会話は null（送らない）。組み込みの命令は、許す命令のすべて
 */
export function commandsOf({ containerId, role }: Listed, skills: readonly SessionSkill[] | undefined): SessionCommands | null {
  if (skills === undefined || role !== "organizer" || !isSessionContainer(containerId)) return null;
  return { skills: [...skills], builtins: [...BUILTIN_COMMANDS] };
}

// ---- 許す命令を端末へ打ち込む（machine-inputs.md の「端末へ打ち込む決まり」） ----

/** 会話ログの要約の区切りの行の目印 */
const COMPACTED = '"subtype":"compact_boundary"';

/** 読めた会話ログの増えた分のうち、要約の区切りの行が載った本体の会話。持ち主の結び方は skillsOfReads と同じ */
export function compactedOfReads(reads: readonly ReadLog[], convs: readonly LogOwner[]): { containerId: string; sessionId: string }[] {
  return reads.flatMap((read) => {
    const conv = convs.find((one) => one.path === read.path && one.sub === undefined);
    return conv === undefined || !Buffer.from(read.body, "base64").toString("utf8").includes(COMPACTED) ? [] : [{ containerId: conv.containerId, sessionId: conv.sessionId }];
  });
}

/** 打った命令。at は打った時刻（ミリ秒） */
export type TypedCommand = { readonly command: BuiltinCommand; readonly at: number };

/** 打った後、動いたと見えるまで待つ長さ（ミリ秒）。要約は長くかかる */
export const COMMAND_RESULT_WAIT_MS = 600_000;

/**
 * 命令の入力 1 つの今の様子。terminal は渡す前の入力の端末の様子（gone は渡す先の会話が無い）。claimed は、この nd ランタイムが claimed を記した入力か。
 * compactedAt は打った会話に要約の区切りが最後に載った時刻、clearedAt は同じコンテナで新しいオーガナイザーの会話が最後に始まった時刻
 */
export type CommandSituation = {
  readonly terminal: "ready" | "wait" | "draft" | "gone";
  readonly claimed: boolean;
  readonly typed: TypedCommand | undefined;
  readonly compactedAt: number | undefined;
  readonly clearedAt: number | undefined;
  readonly now: number;
};

/** 端末に人の書きかけの文があるので、渡す前のまま待たせている結果 */
export const HELD_BY_DRAFT = { state: "pending", held: heldInput("terminal_draft") } as const satisfies Omit<InputResult, "input_id">;

/**
 * 命令の入力の次の一歩。report はサーバーへ返す結果、type は端末へ打つ、wait は何もしない。
 * 渡す前は、打てる端末なら claimed を記す。書きかけがあれば、理由を付けて渡す前のまま待たせる。claimed を記した後に 1 度だけ打ち、打った後は打ち直さない。
 * 起こし直して、打ったかが分からない claimed の入力は、届いたか確かめられないと返す
 */
export function commandStep(input: Pick<MachineInput, "state">, s: CommandSituation): { kind: "report"; result: Omit<InputResult, "input_id"> } | { kind: "type" } | { kind: "wait" } {
  const report = (state: InputResult["state"], failure?: InputResult["failure"]) => ({ kind: "report" as const, result: { state, ...(failure === undefined ? {} : { failure }) } });
  if (input.state === "pending") {
    if (s.terminal === "gone") return report("failed", "not_delivered");
    if (s.terminal === "draft") return { kind: "report", result: HELD_BY_DRAFT };
    return s.terminal === "ready" ? report("claimed") : { kind: "wait" };
  }
  if (s.typed === undefined) return s.claimed ? { kind: "type" } : report("failed", "unconfirmed");
  const seen = s.typed.command === "compact" ? s.compactedAt : s.clearedAt;
  if (seen !== undefined && seen >= s.typed.at) return report("delivered");
  return s.now - s.typed.at >= COMMAND_RESULT_WAIT_MS ? report("failed", "unconfirmed") : { kind: "wait" };
}
