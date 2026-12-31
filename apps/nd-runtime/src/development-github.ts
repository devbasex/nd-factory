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

type Write = { readonly method: "POST" | "PUT" | "PATCH"; readonly body: object };
type Answer = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly status: number | null; readonly reason: string };

/** gh api の答えを JSON で読む。jq は、答えを 1 つの値にする式。write があれば、その要求で送る。断られたら、HTTP の状態（分からなければ null）と理由を返す。理由が複数行の断りでは、状態は最後の行にある */
export async function callGh(gh: CommandRunner, path: string, jq: string, write?: Write): Promise<Answer> {
  const { code, stdout, stderr } = await runGh(gh, ["api", ...(write === undefined ? [] : ["-X", write.method, "--input", "-"]), path, "--jq", `${jq} | tojson`], write === undefined ? undefined : JSON.stringify(write.body));
  return code === 0 ? { ok: true, value: JSON.parse(stdout) } : { ok: false, status: Number(/\(HTTP (\d{3})\)/.exec(stderr)?.[1]) || null, reason: firstLine(stderr) };
}

/** 断られたら、できなかったこと（what）と理由で投げる callGh */
export async function mustGh(gh: CommandRunner, what: string, path: string, jq: string, write?: Write): Promise<unknown> {
  const answer = await callGh(gh, path, jq, write);
  if (!answer.ok) throw new DevelopmentError(`${what}: ${answer.reason}`);
  return answer.value;
}

/** 名前の頭が prefix の、フォークのものでない Pull Request のうち最も新しいものの番号。無ければ null */
export async function findPull(gh: CommandRunner, repository: string, prefix: string): Promise<number | null> {
  const { code, stdout, stderr } = await runGh(gh, ["pr", "list", "--repo", repository, "--state", "all", "--limit", "1000", "--json", "number,headRefName,isCrossRepository", "--jq", `[.[] | select((.isCrossRepository | not) and (.headRefName | startswith("${prefix}"))) | .number] | max | tojson`]);
  if (code !== 0) throw new DevelopmentError(`${repository} の Pull Request を確かめられない: ${firstLine(stderr)}`);
  return JSON.parse(stdout) as number | null;
}

export const pullUrl = (repository: string, number: number): string => `https://github.com/${repository}/pull/${number}`;
