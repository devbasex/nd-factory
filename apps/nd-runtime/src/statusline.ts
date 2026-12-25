import { rm } from "node:fs/promises";
import { join } from "node:path";
import { contextUsage, type LocalSessionStatus, parseLocalSessionStatus, usageLevel } from "@nd-factory/contracts/local-session-status";
import { WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import type { IssueTracker } from "@nd-factory/contracts/values";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { RELAY_ROOT } from "./collect.ts";
import { createCommandRunner } from "./command.ts";
import { containerPlace, NO_RELAY_ENV } from "./hook.ts";
import type { Io } from "./io.ts";
import { exists } from "./questions.ts";
import { trackerOfProject } from "./session-queues.ts";
import { statusPath, thresholdsPath } from "./sessions.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// Claude Code の statusLine から呼ばれ、標準入力の JSON からセッションの状態（LocalSessionStatus）のファイルを書き、端末に 1 行を出す部分。
// 会話の中身・フルパス・メールアドレスは書かない。取れない値は、書きも出しもしない

/** リポジトリの値。どれも、分からなければ無い */
type Workspace = { repository?: string; branch?: string; commit?: string; tracker?: IssueTracker };

/** NDF が会話を切り替える量。`decide_from` は判断開始の値、`limit` は運用上限 */
const thresholdsSchema = z.object({ decide_from: z.int().min(1), limit: z.int().min(1) });
type Thresholds = z.infer<typeof thresholdsSchema>;
/** 控えの中身。`tried_at` は最後に読もうとした時刻。読めなければ、前に読めた値を残す */
const thresholdsFile = z.object({ tried_at: z.number(), value: thresholdsSchema.optional() });
type ThresholdsFile = z.infer<typeof thresholdsFile>;
/** 読み直すまでの長さ。`ndf` の起動に約 1 秒かかるので、表示のたびには読まない */
const THRESHOLDS_REREAD_MS = 60_000;
const THRESHOLDS_TIMEOUT_MS = 10_000;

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
function statusOf(input: unknown, more: { updatedAt: string; workspace: Workspace; accountLabel: string | null; metered: boolean; thresholds: Thresholds | undefined }): LocalSessionStatus | null {
  return parseLocalSessionStatus({
    schema: 1,
    updated_at: more.updatedAt,
    model: { id: at(input, "model", "id"), display_name: at(input, "model", "display_name") },
    effort: at(input, "effort", "level"),
    context: {
      used_tokens: usedTokens(input),
      used_percentage: at(input, "context_window", "used_percentage"),
      window_size: at(input, "context_window", "context_window_size"),
      ...more.thresholds,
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

const LEVEL_TEXT = { plain: "", note: "（注意）", warn: "（警告）", reached: "（上限）" } as const;

/** 端末に出す 1 行。フロントの入力欄の下と同じ値を、同じ並びで出す */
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

// フロントは GitHub へのリンクに使うので、ほかのホストは名乗らない。手元のパスを指す取得元も、ここで外れる
export const GITHUB_REMOTE = /^(?:https:\/\/(?:[^@/]+@)?|(?:ssh:\/\/)?git@)github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/;

async function readWorkspace(io: Io, cwd: unknown): Promise<Workspace> {
  if (typeof cwd !== "string") return {};
  const git = async (...args: readonly string[]): Promise<string[]> => {
    const result = await io.exec("git", ["-C", cwd, ...args]).catch(() => null);
    return result?.code === 0 ? result.output.trim().split("\n") : [];
  };
  const [[commit, branch, root], [remote]] = await Promise.all([git("rev-parse", "HEAD", "--abbrev-ref", "HEAD", "--show-toplevel"), git("remote", "get-url", "origin")]);
  const repository = GITHUB_REMOTE.exec(remote ?? "")?.[1];
  // 設定を読めなければ、NDF と同じく管理先を GitHub とみなす
  const tracker = root === undefined ? null : trackerOfProject((await readTextOrNull(join(root, ".ndf", "project.json")).catch(() => null)) ?? "");
  return {
    ...(repository === undefined ? {} : { repository }),
    // ブランチの上にいなければ HEAD と返る
    ...(branch === undefined || branch === "HEAD" ? {} : { branch }),
    ...(commit === undefined ? {} : { commit }),
    ...(tracker === null ? {} : { tracker }),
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
  const line = shown ?? own.line;
  if (line) io.out(line);
  await own.session?.refreshThresholds().catch(() => io.err(WRITE_FAILED));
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

// 例外の文には入力の一部が入り得るので出さない
const WRITE_FAILED = "nd ランタイム: セッションの状態を書けませんでした";

/** 入力から状態のファイルを書き、端末の 1 行と、書いた先の会話を返す。形が読めなければ 1 行は null、書かなければ会話は無い */
async function recordStatus(io: Io, relayRoot: string, text: string): Promise<{ line: string | null; session?: StatusSession }> {
  let line: string | null = null;
  try {
    const input: unknown = JSON.parse(text);
    const cwd = at(input, "workspace", "current_dir") ?? at(input, "cwd");
    const session = await statusSession(io, relayRoot, at(input, "session_id"), cwd);
    const status = statusOf(input, {
      updatedAt: createClock().iso(),
      workspace: await readWorkspace(io, cwd),
      accountLabel: accountLabel(io.env.CLAUDE_CONFIG_DIR),
      metered: isMetered(input, io.env),
      thresholds: (await session?.readThresholds())?.value,
    });
    if (status === null) return { line };
    line = statusLineText(status);
    if (session === null) return { line };
    await session.writeStatus(status);
    return { line, session };
  } catch {
    io.err(WRITE_FAILED);
    return { line };
  }
}

type StatusSession = {
  writeStatus(status: LocalSessionStatus): Promise<void>;
  readThresholds(): Promise<ThresholdsFile | null>;
  /** 控えが古ければ NDF に聞き直し、変わっていれば状態のファイルにも足す */
  refreshThresholds(): Promise<void>;
};

/** 状態を書く会話。送る会話（セッションファイルのあるもの）でなければ null */
async function statusSession(io: Io, relayRoot: string, id: unknown, cwd: unknown): Promise<StatusSession | null> {
  if (typeof id !== "string" || !WRAPPER_ID_PATTERN.test(id) || (io.env[NO_RELAY_ENV] ?? "") !== "") return null;
  const place = await containerPlace(io.home, relayRoot);
  if (place === null) return null;
  const { dir } = place;
  const sessionFile = join(dir, "sessions", `${id}.json`);
  if (!(await exists(sessionFile))) return null;
  const write = async (path: string, value: unknown): Promise<void> => {
    await writeFileAtomic(path, JSON.stringify(value), 0o600);
    // 書いている間に会話が終わっていたら、このファイルだけを残さない
    if (!(await exists(sessionFile))) await rm(path, { force: true });
  };
  const writeStatus = (status: LocalSessionStatus): Promise<void> => write(statusPath(dir, id), status);
  const readThresholds = async (): Promise<ThresholdsFile | null> => {
    // 控えが読めなくても、状態は書く
    try {
      return thresholdsFile.parse(JSON.parse((await readTextOrNull(thresholdsPath(dir, id))) ?? "null"));
    } catch {
      return null;
    }
  };
  return {
    writeStatus,
    readThresholds,
    refreshThresholds: async () => {
      if (typeof cwd !== "string") return;
      const known = await readThresholds();
      const now = createClock().epochMs();
      if (known !== null && now - known.tried_at < THRESHOLDS_REREAD_MS) return;
      // 次の更新が来ると打ち切られる。打ち切りが続いて表示まで止まらないよう、聞く前に時刻を残す
      await write(thresholdsPath(dir, id), { ...known, tried_at: now });
      const value = await resolveThresholds(io, id, cwd);
      if (value === null || (value.decide_from === known?.value?.decide_from && value.limit === known.value.limit)) return;
      await write(thresholdsPath(dir, id), { tried_at: now, value });
      // 聞いている間に次の更新が書いていることがあるので、今のファイルに足す
      const status = parseLocalSessionStatus(JSON.parse((await readTextOrNull(statusPath(dir, id))) ?? "null"));
      if (status !== null) await writeStatus({ ...status, context: { ...status.context, ...value } });
    },
  };
}

/** この会話の作業場所と環境変数で効く値を NDF に聞く。上限を延ばした会話かを NDF が見分けられるよう、会話の ID も渡す。`ndf` が無い・前の版で読めなければ null */
async function resolveThresholds(io: Io, id: string, cwd: string): Promise<Thresholds | null> {
  try {
    const { stdout } = await createCommandRunner("ndf", { ...io.env, CLAUDE_CODE_SESSION_ID: id })(["relay", "context", "resolve"], { cwd, timeoutMs: THRESHOLDS_TIMEOUT_MS });
    return thresholdsSchema.safeParse(at(JSON.parse(stdout), "metrics")).data ?? null;
  } catch {
    return null;
  }
}
