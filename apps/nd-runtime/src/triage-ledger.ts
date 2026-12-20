import { appendFile, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import type { TriageReturn } from "@nd-factory/contracts/machine-endpoint";
import { TRIAGE_WINDOW_MS } from "@nd-factory/contracts/rows/decisions";
import { TRIAGE_COMMANDS, triageAskDigest, triageAskTriager } from "@nd-factory/contracts/triage";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { cut } from "./approvals.ts";
import type { CommandRunner } from "./command.ts";
import type { Io } from "./io.ts";

// 捌きの控えと、その集計（docs/nd-factory/detail/decisions.md の「バトラーに替える」、#1447）。
// `nd-approvals answer|escalate|withdraw` が受けられたら、時刻・digest・Issue・返し・理由の 1 行を、コンテナの中の控えに足す。
// `nd-approvals stats` は、控えとバトラーの会話の記録から、捌きの数・人へ出した数・期限切れの数・頼み 1 つあたりの費用を出す

/** コンテナの中の捌きの控え。会話を区切っても、前の答えと経緯を失わないように、会話の外に置く */
export const LEDGER_PATH = "/work/.nd/triage/ledger.jsonl";
/** 理由の文の長さの上限。経緯を知るための要約なので、資料の全部は書かない */
const REASON_MAX = 500;

const ledgerEntry = z.looseObject({
  at: z.iso.datetime(),
  digest: z.string(),
  // 依頼の Issue（`owner/name#番号`）。分からなければ null
  issue: z.string().nullable(),
  // 返し（answer・escalate・withdraw・escalate-failure）と、自分で答えたときの回答の語
  action: z.enum(TRIAGE_COMMANDS),
  word: z.string().nullable(),
  reason: z.string().nullable(),
});
export type LedgerEntry = z.infer<typeof ledgerEntry>;

/** 返しの理由。自分で答えたら文か選択肢、人へ出したら取り次ぎの資料の決めること（前の版の資料は要約）、取り下げたか失敗を人へ回したらその理由 */
function reasonOf(item: TriageReturn): string | null {
  if (item.action === "answer") return item.text ?? item.option ?? null;
  if (item.action === "escalate") return item.relay.decide ?? item.relay.summary ?? item.relay.title;
  return item.reason;
}

/** 控えの 1 行。理由は秘密らしい値を伏せてから切る（切ってから伏せると、秘密の形が崩れて伏せ字に当たらない） */
export function ledgerEntryOf(item: TriageReturn, issue: string | null, at: Date): LedgerEntry {
  const reason = reasonOf(item);
  return {
    at: at.toISOString(),
    digest: item.digest,
    issue,
    action: item.action,
    word: item.action === "answer" ? item.word : null,
    reason: reason === null ? null : cut(redact(reason) as string, REASON_MAX),
  };
}

/** 控えに 1 行足す。書けなければ理由の文、書けたら null */
export async function appendLedger(path: string, entry: LedgerEntry): Promise<string | null> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await appendFile(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** 控えの行。無ければ空。読めない行は飛ばす */
async function readLedger(path: string): Promise<LedgerEntry[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text.split("\n").flatMap((line) => {
    try {
      const entry = ledgerEntry.safeParse(JSON.parse(line)).data;
      return entry === undefined ? [] : [entry];
    } catch {
      return [];
    }
  });
}

// ---- バトラーの会話の記録 ----

const USAGE_KEYS = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"] as const;
type Usage = Record<(typeof USAGE_KEYS)[number], number>;
const USAGE_NAMES: Readonly<Record<(typeof USAGE_KEYS)[number], string>> = {
  input_tokens: "入力",
  cache_creation_input_tokens: "キャッシュの書き込み",
  cache_read_input_tokens: "キャッシュの読み取り",
  output_tokens: "出力",
};
const count = z.number().nonnegative().catch(0).default(0);
const transcriptLine = z.looseObject({
  type: z.string(),
  timestamp: z.string().nullish().catch(null),
  message: z
    .looseObject({
      id: z.string().nullish().catch(null),
      content: z.unknown(),
      usage: z.looseObject(Object.fromEntries(USAGE_KEYS.map((key) => [key, count])) as Record<(typeof USAGE_KEYS)[number], typeof count>).nullish().catch(null),
    })
    .nullish()
    .catch(null),
});

/** 頼み 1 つ。頼む文を受けた時刻と、次の頼みまでの応答の使用量の和 */
type Request = { digest: string; atMs: number; usage: Usage };

/** 人の発言（頼む文）の本文 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : "")).join("\n");
}

/**
 * 会話の記録（JSONL）から、バトラーへの頼み 1 つずつと、その応答の使用量。同じ応答が内容のかたまりごとに何行も出るので、応答の ID で 1 回だけ数える。
 * オーガナイザーの会話も同じ作業フォルダに記録されるので、頼む先がバトラーの頼む文だけを数える
 */
function requestsOf(transcript: string): Request[] {
  const requests: Request[] = [];
  const seen = new Set<string>();
  for (const raw of transcript.split("\n")) {
    let line;
    try {
      line = transcriptLine.safeParse(JSON.parse(raw)).data;
    } catch {
      continue;
    }
    if (line?.message == null) continue;
    if (line.type === "user") {
      const text = textOf(line.message.content);
      const digest = triageAskDigest(text);
      const atMs = Date.parse(line.timestamp ?? "");
      if (digest !== null && triageAskTriager(text) === "butler" && Number.isFinite(atMs)) requests.push({ digest, atMs, usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } });
      continue;
    }
    const current = requests.at(-1);
    const { id, usage } = line.message;
    if (line.type !== "assistant" || current === undefined || usage == null || (id != null && seen.has(id))) continue;
    if (id != null) seen.add(id);
    for (const key of USAGE_KEYS) current.usage[key] += usage[key];
  }
  return requests;
}

const relayList = z.looseObject({ items: z.array(z.looseObject({ name: z.string().nullish(), role: z.string().nullish(), session_id: z.string().nullish(), cwd: z.string().nullish() }).catch({})) });
/** 会話の ID。パスに使うので、形の違うものは捨てる */
const SESSION_ID = /^[\w-]+$/;

/** バトラーの会話。`ndf relay ls` の行の名前か役が butler のもの（今の会話の ID と作業フォルダ） */
type Butler = { sessionId: string; cwd: string | null };

/** `ndf relay ls` のバトラーの行。まだ無いか読めなければ空 */
async function butlers(ndf: CommandRunner): Promise<Butler[]> {
  try {
    const result = await ndf(["--output-format=json", "relay", "ls"], { timeoutMs: 30_000 });
    if (result.code !== 0) return [];
    const items = relayList.safeParse(JSON.parse(result.stdout)).data?.items ?? [];
    return items.flatMap(({ name, role, session_id, cwd }) =>
      (name === "butler" || role === "butler") && typeof session_id === "string" && SESSION_ID.test(session_id) ? [{ sessionId: session_id, cwd: typeof cwd === "string" && cwd !== "" ? cwd : null }] : [],
    );
  } catch {
    return [];
  }
}

/** 会話の記録の置き場（`projects`）の候補。既定の `~/.claude`・`CLAUDE_CONFIG_DIR`・`NDF_SHARED_CONFIG_DIR` と、それぞれの下の NDF のアカウント */
async function claudeProjectsDirs(home: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const roots = [join(home, ".claude"), env["CLAUDE_CONFIG_DIR"], env["NDF_SHARED_CONFIG_DIR"]].filter((dir): dir is string => dir !== undefined && isAbsolute(dir));
  const dirs: string[] = [];
  for (const root of roots) {
    dirs.push(join(root, "projects"));
    const accounts = join(root, "ndf", "accounts");
    dirs.push(...(await readdir(accounts).catch(() => [])).map((name) => join(accounts, name, "projects")));
  }
  return dirs;
}

/** Claude Code が作業フォルダから作る、会話の記録のフォルダの名前 */
const folderOf = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/**
 * バトラーの会話の記録のパス。今の会話の ID の記録があるフォルダ（無ければ作業フォルダから作る名前）の記録のうち、期間の中に書かれたものをみな返す。
 * 中継が新しい会話へ切り替えると `ndf relay ls` は今の会話しか出さないので、同じフォルダの前の会話も読む（オーガナイザーの会話は requestsOf が除く）。
 * バトラーがいなければ null
 */
async function butlerTranscripts(ndf: CommandRunner, projectsDirs: readonly string[], sinceMs: number): Promise<string[] | null> {
  const found = await butlers(ndf);
  if (found.length === 0) return null;
  const folders = new Set(found.flatMap(({ cwd }) => (cwd === null ? [] : [folderOf(cwd)])));
  for (const projects of projectsDirs) {
    for (const folder of await readdir(projects).catch(() => [])) {
      for (const { sessionId } of found) if (await stat(join(projects, folder, `${sessionId}.jsonl`)).catch(() => null)) folders.add(folder);
    }
  }
  const paths = new Set<string>();
  for (const projects of projectsDirs) {
    for (const folder of folders) {
      const dir = join(projects, folder);
      for (const name of await readdir(dir).catch(() => [])) {
        if (!name.endsWith(".jsonl")) continue;
        const info = await stat(join(dir, name)).catch(() => null);
        if (info === null || !info.isFile() || info.mtimeMs < sinceMs) continue;
        // 同じ記録へリンクで何通りにも届くので、実パスで 1 つにする
        paths.add(await realpath(join(dir, name)).catch(() => join(dir, name)));
      }
    }
  }
  return [...paths].sort();
}

// ---- 集計 ----

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

/** 集計の材料。requests は、バトラーがいなければ null */
type StatsInput = { entries: readonly LedgerEntry[]; requests: readonly Request[] | null; sinceMs: number; nowMs: number };

/** 4 つの数を、人の読む行にする */
function statsLines({ entries, requests, sinceMs, nowMs }: StatsInput): string[] {
  const inWindow = entries.filter((entry) => Date.parse(entry.at) >= sinceMs);
  const by = (action: LedgerEntry["action"]): number => inWindow.filter((entry) => entry.action === action).length;
  const escalated = by("escalate") + by("escalate-failure");
  const lines = [
    `期間: ${new Date(sinceMs).toISOString()} から ${new Date(nowMs).toISOString()} まで`,
    `捌いた数: ${inWindow.length}（自分で回答 ${by("answer")}・人へ出した ${escalated}・取り下げ ${by("withdraw")}）`,
  ];
  if (requests === null) {
    lines.push(`人へ出した数: ${escalated}（期限切れはまだ数えられない）`, "期限切れの数: まだ無い（バトラーがいない）", "頼み 1 つあたりの費用: まだ無い（バトラーがいない）");
  } else {
    // 控えに返しの無い頼みのうち、期限を過ぎたものを期限切れに数える
    const answered = new Set(entries.map(({ digest }) => digest));
    const asked = requests.filter(({ atMs }) => atMs >= sinceMs);
    const timedOut = new Set(asked.filter(({ digest, atMs }) => !answered.has(digest) && atMs + TRIAGE_WINDOW_MS.butler <= nowMs).map(({ digest }) => digest)).size;
    lines.push(`人へ出した数: ${escalated + timedOut}（取り次ぎ ${escalated}・期限切れ ${timedOut}）`, `期限切れの数: ${timedOut}`);
    if (asked.length === 0) {
      lines.push("頼み 1 つあたりの費用: まだ無い（この期間にバトラーへの頼みが無い）");
    } else {
      const part = (pick: (values: number[]) => number): string => USAGE_KEYS.map((key) => `${USAGE_NAMES[key]} ${Math.round(pick(asked.map(({ usage }) => usage[key])))}`).join("・");
      lines.push(`頼み 1 つあたりの費用（トークン。頼み ${asked.length} 件）: 中央値 ${part(median)}／最大 ${part((values) => Math.max(...values))}`);
    }
  }
  lines.push("人へ出した数と期限切れの数は、サーバーの依頼の行と食い違えば、サーバーの行を採ります");
  return lines;
}

type StatsDeps = { ledgerPath?: string; clock?: Clock; projectsDirs?: readonly string[] };

/** `nd-approvals stats [--days <日数>]`。終了コード: 0 出した・2 引数の誤り */
export async function ndApprovalsStatsCommand(args: readonly string[], io: Io, ndf: CommandRunner, deps: StatsDeps = {}): Promise<number> {
  let days: number;
  try {
    const { values } = parseArgs({ args: [...args], options: { days: { type: "string", default: "7" } }, strict: true });
    days = Number(values.days);
  } catch {
    days = Number.NaN;
  }
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    io.err("使い方: nd-approvals stats [--days <日数>]（日数は 1〜365。既定は 7）");
    return 2;
  }
  const nowMs = (deps.clock ?? createClock()).epochMs();
  const sinceMs = nowMs - days * 86_400_000;
  const transcripts = await butlerTranscripts(ndf, deps.projectsDirs ?? (await claudeProjectsDirs(io.home, io.env)), sinceMs);
  // バトラーはいるが記録がまだ無い（頼みがまだ届いていない）ときは、頼みが 0 件として出す
  const requests = transcripts === null ? null : (await Promise.all(transcripts.map((path) => readFile(path, "utf8").catch(() => "")))).flatMap(requestsOf);
  const entries = await readLedger(deps.ledgerPath ?? LEDGER_PATH);
  for (const line of statsLines({ entries, requests, sinceMs, nowMs })) io.out(line);
  return 0;
}
