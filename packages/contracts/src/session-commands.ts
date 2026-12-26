import { z } from "zod";

// 会話で使える命令の一覧（docs/nd-factory/detail/machine-inputs.md の「一覧を送る」・local-conversation.md の「命令の候補」）。
// nd ランタイムが会話ごとに作ってハートビートで送り、サーバーは会話ごとの別の行に最新の 1 つだけを持ち、フロントは会話を読むときに受けて候補に出す

/** 1 つの会話の Skill の数の上限 */
export const SESSION_SKILLS_MAX = 300;
/** Skill の説明の長さ（字）の上限。長いものは nd ランタイムが切る */
export const SKILL_DESCRIPTION_MAX = 200;

/**
 * 端末へ打ち込んでよい組み込みの命令（machine-inputs.md の「許す命令」）。許可・ログイン・設定を変える命令と、端末で選ばせる命令は載せない。
 * 足すときは、設計の表と承認を改める
 */
export const BUILTIN_COMMANDS = ["compact", "clear"] as const;
export const builtinCommand = z.enum(BUILTIN_COMMANDS);
export type BuiltinCommand = z.infer<typeof builtinCommand>;

/** Skill の名前。プラグインの Skill は `<プラグイン>:<名前>`。空白と `/` を含まない */
export const skillName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s/]+$/);

export const sessionSkill = z.strictObject({ name: skillName, description: z.string().max(SKILL_DESCRIPTION_MAX) });
export type SessionSkill = z.infer<typeof sessionSkill>;

/**
 * 会話で使える命令。skills は会話ログの最新の `skill_listing` の行の名前と説明（Skill の起動の案内が届く、セッションのコンテナの会話だけ）。
 * builtins は許す命令のうち、その会話で端末へ打ち込めるもの
 */
export const sessionCommands = z.strictObject({
  skills: z.array(sessionSkill).max(SESSION_SKILLS_MAX),
  builtins: z.array(builtinCommand).max(BUILTIN_COMMANDS.length),
});
export type SessionCommands = z.infer<typeof sessionCommands>;

/** `/compact` の引数（まとめ方の指示）の長さ（字）の上限 */
export const COMMAND_ARGUMENT_MAX = 500;

/** 打ち込む組み込みの命令と、その引数（無ければ空） */
export type ParsedCommand = { readonly command: BuiltinCommand; readonly argument: string };

/** 引数を取る命令。ほかの命令は引数を付けると命令として読まない */
const TAKES_ARGUMENT: ReadonlySet<BuiltinCommand> = new Set(["compact"]);
/** 改行と制御文字 */
const CONTROL = /\p{Cc}/u;

/**
 * 文が許す命令（machine-inputs.md の「許す命令」）の形か。形なら命令と引数を、ほかは null を返す。
 * 引数は 1 行（改行と制御文字を含まない）で上限の長さまで。引数を取らない命令に引数があれば null（ふつうの文として渡す）
 */
export function parseBuiltinCommand(text: string): ParsedCommand | null {
  const trimmed = text.trim();
  if (CONTROL.test(trimmed)) return null;
  const match = /^\/(\S+)(?: +(.*))?$/u.exec(trimmed);
  const parsed = builtinCommand.safeParse(match?.[1]);
  if (!parsed.success) return null;
  const argument = (match?.[2] ?? "").trim();
  if (argument !== "" && (!TAKES_ARGUMENT.has(parsed.data) || [...argument].length > COMMAND_ARGUMENT_MAX)) return null;
  return { command: parsed.data, argument };
}

/** 端末へ打ち込む 1 行。受けた文をそのまま打たず、命令と引数から組み直す */
export const commandLineOf = ({ command, argument }: ParsedCommand): string => (argument === "" ? `/${command}` : `/${command} ${argument}`);
