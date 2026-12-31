import type { CommandResult, CommandRunner } from "./command.ts";

// 開発への移行の部品（development-*.ts）が、本人の gh のログインで GitHub に頼む口

const TIMEOUT_MS = 30_000;

/** 移行を進められない理由。文は会話の AI が読み、次にすることを決める */
export class DevelopmentError extends Error {
  override name = "DevelopmentError";
}

/** gh を実行する。起動できないか、時間内に応答が無ければ投げる */
export async function runGh(gh: CommandRunner, args: readonly string[], input?: string): Promise<CommandResult> {
  try {
    return await gh(args, { timeoutMs: TIMEOUT_MS, ...(input === undefined ? {} : { input }) });
  } catch (error) {
    throw new DevelopmentError(`gh を実行できない（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
  }
}

export const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";
