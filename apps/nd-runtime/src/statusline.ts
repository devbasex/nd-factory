import { rm } from "node:fs/promises";
import { join } from "node:path";
import { contextUsage, type LocalSessionStatus, parseLocalSessionStatus, usageLevel } from "@nd-factory/contracts/local-session-status";
import { WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { RELAY_ROOT } from "./collect.ts";
import { createCommandRunner } from "./command.ts";
import { containerPlace, NO_RELAY_ENV } from "./hook.ts";
import type { Io } from "./io.ts";
import { exists } from "./questions.ts";
import { statusPath } from "./sessions.ts";
import { writeFileAtomic } from "./state.ts";

// Claude Code の statusLine から呼ばれ、標準入力の JSON からセッションの状態（LocalSessionStatus）のファイルを書き、端末に 1 行を出す部分。
// 会話の中身・フルパス・メールアドレスは書かない。取れない値は、書きも出しもしない

/** リポジトリの値。どれも、分からなければ無い */
type Workspace = { repository?: string; branch?: string; commit?: string };

/** 物の中の項目。途中が無いか物でなければ undefined */
function at(value: unknown, ...keys: readonly string[]): unknown {
  return keys.reduce<unknown>((found, key) => (typeof found === "object" && found !== null ? (found as Record<string, unknown>)[key] : undefined), value);
}

/** 使っているコンテキストの token の量。`ndf relay` と同じく、直近の応答の入力と cache の和にする。どれかが無ければ undefined */
function usedTokens(input: unknown): number | undefined {
  const counts = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].map((key) => at(input, "context_window", "current_usage", key));
  return counts.every((count) => typeof count === "number") ? counts.reduce((sum, count) => sum + count, 0) : undefined;
}

const CLOUD_PROVIDERS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"] as const;

/**
 * 従量で払うと分かるセッションか。利用上限は月額固定のときだけ渡るので、あれば従量としない。
 * NDF の中継は、従量の接続で起動した会話の `NDF_CLAUDE_ACCOUNT` を `metered` か `key:<名前>` にし、API キーを環境変数に残さない
 */
function isMetered(input: unknown, env: NodeJS.ProcessEnv): boolean {
  if (at(input, "rate_limits") != null) return false;
  const cloud = CLOUD_PROVIDERS.some((name) => /^(?:1|true|yes|on)$/i.test(env[name] ?? ""));
  return cloud || (env.ANTHROPIC_API_KEY ?? "").trim() !== "" || /^(?:metered$|key:)/.test(env.NDF_CLAUDE_ACCOUNT ?? "");
}

/** Claude Code が渡した値から、契約の形の状態を作る。形に外れた項目と知らない項目は落とす */
function statusOf(input: unknown, more: { updatedAt: string; workspace: Workspace; accountLabel: string | null; metered: boolean }): LocalSessionStatus | null {
  return parseLocalSessionStatus({
    schema: 1,
    updated_at: more.updatedAt,
    model: { id: at(input, "model", "id"), display_name: at(input, "model", "display_name") },
    effort: at(input, "effort", "level"),
    context: {
      used_tokens: usedTokens(input),
      used_percentage: at(input, "context_window", "used_percentage"),
      window_size: at(input, "context_window", "context_window_size"),
    },
    // Claude Code は、月額固定でも API 換算の額を渡す
    usd_metered: more.metered ? at(input, "cost", "total_cost_usd") : undefined,
    rate_limits: {
      five_hour_used_percentage: at(input, "rate_limits", "five_hour", "used_percentage"),
      seven_day_used_percentage: at(input, "rate_limits", "seven_day", "used_percentage"),
    },
    claude_code_version: at(input, "version"),
    workspace: more.workspace,
    account_label: more.accountLabel ?? undefined,
  });
}

const LEVEL_TEXT = { plain: "", note: "（注意）", warn: "（警告）" } as const;

/** 端末に出す 1 行。画面の入力欄の下と同じ値を、同じ並びで出す */
export function statusLineText(status: LocalSessionStatus): string {
  const usage = (label: string, value: number | undefined): string | null => {
    const used = usageLevel(value);
    return used === null ? null : `${label} ${used.percent}%${LEVEL_TEXT[used.level]}`;
  };
  const context = contextUsage(status.context);
  return [
    status.model?.display_name,
    status.effort ? `effort ${status.effort}` : null,
    context === null ? null : `コンテキスト ${context.text}${LEVEL_TEXT[context.level]}`,
    status.usd_metered === undefined ? null : `$${status.usd_metered.toFixed(2)}`,
    usage("5 時間", status.rate_limits?.five_hour_used_percentage),
    usage("7 日", status.rate_limits?.seven_day_used_percentage),
  ]
    .filter(Boolean)
    .join(" · ");
}

// 画面は GitHub へのリンクに使うので、ほかのホストは名乗らない。手元のパスを指す取得元も、ここで外れる
const GITHUB_REMOTE = /^(?:https:\/\/(?:[^@/]+@)?|(?:ssh:\/\/)?git@)github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/;

async function readWorkspace(io: Io, cwd: unknown): Promise<Workspace> {
  if (typeof cwd !== "string") return {};
  const git = async (...args: readonly string[]): Promise<string[]> => {
    const result = await io.exec("git", ["-C", cwd, ...args]).catch(() => null);
    return result?.code === 0 ? result.output.trim().split("\n") : [];
  };
  const [[commit, branch], [remote]] = await Promise.all([git("rev-parse", "HEAD", "--abbrev-ref", "HEAD"), git("remote", "get-url", "origin")]);
  const repository = GITHUB_REMOTE.exec(remote ?? "")?.[1];
  return {
    ...(repository === undefined ? {} : { repository }),
    // ブランチの上にいなければ HEAD と返る
    ...(branch === undefined || branch === "HEAD" ? {} : { branch }),
    ...(commit === undefined ? {} : { commit }),
  };
}

/** NDF のアカウントの設定で動いていれば、利用者が付けたその名前。メールアドレスの形なら名乗らない */
function accountLabel(configDir: string | undefined): string | null {
  const match = /\/ndf\/accounts\/([^/@]+)\/?$/.exec(configDir ?? "");
  return match?.[1] ?? null;
}

/**
 * statusLine の本体。会話を止めないよう、何が起きても 0 を返す。書けなくても、端末の 1 行は出す。
 * `display` は、包んだ表示（NDF の表示）のコマンドと引数。あれば同じ入力を渡して、その出力をそのまま端末に出す。動かせなければ自分の 1 行を出す
 */
export async function statuslineCommand(io: Io, relayRoot: string = RELAY_ROOT, display: readonly string[] = []): Promise<number> {
  // 読めなければ空になり、壊れた入力と同じ扱いになる
  const text = await readAll(io.stdin).catch(() => "");
  // Claude Code は次の更新で前の実行を打ち切るので、表示の終わりを待たずに書く
  const [shown, own] = await Promise.all([runDisplay(display, text), recordStatus(io, relayRoot, text)]);
  const line = shown ?? own;
  if (line) io.out(line);
  return 0;
}

async function readAll(stdin: Io["stdin"]): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** 包んだ表示の出力。表示が無いか、動かせなければ null */
async function runDisplay([command, ...args]: readonly string[], input: string): Promise<string | null> {
  if (command === undefined) return null;
  const result = await createCommandRunner(command)(args, { input }).catch(() => null);
  return result?.code === 0 ? result.stdout.replace(/\n$/, "") : null;
}

/** 入力から状態のファイルを書き、端末の 1 行を返す。形が読めなければ null */
async function recordStatus(io: Io, relayRoot: string, text: string): Promise<string | null> {
  let line: string | null = null;
  try {
    const input: unknown = JSON.parse(text);
    const status = statusOf(input, {
      updatedAt: createClock().iso(),
      workspace: await readWorkspace(io, at(input, "workspace", "current_dir") ?? at(input, "cwd")),
      accountLabel: accountLabel(io.env.CLAUDE_CONFIG_DIR),
      metered: isMetered(input, io.env),
    });
    if (status === null) return null;
    line = statusLineText(status);
    await writeStatus(io, relayRoot, at(input, "session_id"), status);
  } catch {
    // 例外の文には入力の一部が入り得るので出さない
    io.err("nd ランタイム: セッションの状態を書けませんでした");
  }
  return line;
}

/** 送る会話（セッションファイルのあるもの）の状態だけを書く */
async function writeStatus(io: Io, relayRoot: string, sessionId: unknown, status: LocalSessionStatus): Promise<void> {
  if (typeof sessionId !== "string" || !WRAPPER_ID_PATTERN.test(sessionId) || (io.env[NO_RELAY_ENV] ?? "") !== "") return;
  const place = await containerPlace(io.home, relayRoot);
  if (place === null) return;
  const session = join(place.dir, "sessions", `${sessionId}.json`);
  if (!(await exists(session))) return;
  const path = statusPath(place.dir, sessionId);
  await writeFileAtomic(path, JSON.stringify(status), 0o600);
  // 書いている間に会話が終わっていたら、状態だけを残さない
  if (!(await exists(session))) await rm(path, { force: true });
}
