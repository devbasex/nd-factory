import { open } from "node:fs/promises";
import { RUNTIME_LOG_KINDS, RUNTIME_LOG_LINES, RUNTIME_LOG_PC_REQUESTS, type RuntimeLogLine } from "@nd-factory/contracts/runtime-log";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { logFiles } from "./logs.ts";
import { treeCpuMs } from "./processes.ts";
import { orMissing, readState } from "./state.ts";
import { statusReport } from "./status.ts";

// nd ランタイムのログと状態から、1 つのセッションに出してよいものだけを選ぶ（docs/nd-factory/runtime-log-reading.md）。
// 許すものは、ログは行の対応表（packages/contracts/src/runtime-log.ts）、状態は下の diagnosedStatus が決める。
// ほかのセッションの行は、件数も、省いたことも出さない。続きがあるかも、出せる行だけで決める

/** 1 回に返す行の数と大きさの上限。結果はコマンドの引数 1 つでコンテナへ渡すので、Linux の引数 1 つの上限（128 KiB）に収める */
const LINES_MAX = 300;
const LINES_MAX_BYTES = 96 * 1024;
const MASK = "[redacted]";

const fieldValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]);
const shownLine = z.object({
  /** 時刻（UTC の ISO 8601） */
  at: z.string(),
  level: z.string(),
  kind: z.enum(RUNTIME_LOG_KINDS),
  name: z.string(),
  fields: z.record(z.string(), fieldValue),
});
export type ShownLine = z.infer<typeof shownLine>;

export const logPage = z.object({
  lines: z.array(shownLine),
  /** 出せる行が残っていれば、続きを読む `--until` の値 */
  next_until: z.string().nullable(),
});
type LogPage = z.infer<typeof logPage>;

/** 読む範囲。since を含み、until を含まない */
export type LogRange = { readonly since: string; readonly until: string; readonly kinds: readonly string[] };

/** だれに出すか（セッションでないときは null で、セッションに結び付く行を出さない）と、値の中にあれば伏せる、PC を特定できる文字列 */
export type Viewer = { readonly containerId: string | null; readonly hidden: readonly string[] };

const withoutHidden = (text: string, hidden: readonly string[]): string => hidden.reduce((rest, value) => (value === "" ? rest : rest.replaceAll(value, MASK)), text);

function parsedLine(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    // 突然切れて、途中までしか書けなかった行
    return null;
  }
}

/** 対応表の出す範囲で決める。範囲が「全体」でも、ほかのセッションの ID を持つ行は出さない */
function isVisible({ scope }: RuntimeLogLine, raw: Readonly<Record<string, unknown>>, containerId: string | null): boolean {
  if (scope === "none") return false;
  const sessionId = raw["session_id"];
  if (containerId !== null && sessionId === containerId) return true;
  const isPcWide = scope === "all" || (scope === "request" && RUNTIME_LOG_PC_REQUESTS.some((kind) => kind === raw["kind"]));
  return isPcWide && (sessionId === undefined || sessionId === null);
}

/** ログの 1 行を、出してよい項目だけにする。出さない行は null */
function shownOf(text: string, { since, until, kinds }: LogRange, { containerId, hidden }: Viewer): ShownLine | null {
  const raw = parsedLine(text);
  if (raw === null) return null;
  const { time, level, msg } = raw;
  if (typeof time !== "string" || time < since || time >= until) return null;
  if (typeof msg !== "string" || !Object.hasOwn(RUNTIME_LOG_LINES, msg)) return null;
  const rule: RuntimeLogLine = RUNTIME_LOG_LINES[msg as keyof typeof RUNTIME_LOG_LINES];
  if ((kinds.length > 0 && !kinds.includes(rule.kind)) || !isVisible(rule, raw, containerId)) return null;
  const fields = (rule.shown ?? []).flatMap((name) => {
    const value = fieldValue.safeParse(raw[name]).data;
    if (value === undefined) return [];
    const masked = typeof value === "string" ? withoutHidden(value, hidden) : Array.isArray(value) ? value.map((item) => withoutHidden(item, hidden)) : value;
    return [[name, masked] as const];
  });
  return { at: time, level: String(level), kind: rule.kind, name: msg, fields: Object.fromEntries(fields) };
}

/** 新しい方から 1 行だけ余分に残す。余分の 1 行で、続きがあるかが分かる。時計が戻ると行の順が入れ替わるので、時刻で並べる */
const newestOf = (lines: readonly ShownLine[]): ShownLine[] => lines.toSorted((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1)).slice(-(LINES_MAX + 1));

/** 1 回に返す分を、新しい方から取る。同じ時刻の行の途中で切ると、続きの `--until` で残りを読めないので、その時刻の行は次に回す */
function pageOf(lines: readonly ShownLine[]): LogPage {
  let [start, bytes] = [lines.length, 0];
  for (const line of lines.toReversed()) {
    bytes += Buffer.byteLength(JSON.stringify(line)) + 1;
    if (lines.length - start >= LINES_MAX || bytes > LINES_MAX_BYTES) break;
    start -= 1;
  }
  const taken = lines.slice(start);
  const cut = lines[start - 1];
  if (cut === undefined) return { lines: taken, next_until: null };
  const whole = taken.filter(({ at }) => at !== cut.at);
  const shown = whole.length > 0 ? whole : taken;
  return { lines: shown, next_until: shown[0]?.at ?? cut.at };
}

/** 状態ディレクトリ dir のログから、範囲と種類に当たり、viewer に出してよい行を古い順に返す。流しながら絞り、ログの全体をメモリに載せない */
export async function readShownLines(dir: string, range: LogRange, viewer: Viewer): Promise<LogPage> {
  let found: ShownLine[] = [];
  for (const { path, date } of await logFiles(dir)) {
    if (date < range.since.slice(0, 10) || date > range.until.slice(0, 10)) continue;
    // 一覧を読んだ後に、古いファイルが片付くことがある
    const file = await orMissing(open(path), null);
    if (file === null) continue;
    for await (const text of file.readLines()) {
      const line = shownOf(text, range, viewer);
      if (line !== null) found.push(line);
      if (found.length > LINES_MAX * 10) found = newestOf(found);
    }
  }
  return pageOf(newestOf(found));
}

export const lastTrouble = z.object({ at: z.string(), step: z.string(), problem: z.string(), text: z.string(), relaunched: z.boolean() });
export type LastTrouble = z.infer<typeof lastTrouble>;
const TROUBLE = "session_start_trouble";
const ALL_LINES: LogRange = { since: "", until: "\uffff", kinds: [] };

/** セッション sessionId の、始められなかったか起こし直した最後の行。残っていなければ null */
export async function readLastTrouble(dir: string, sessionId: string, hidden: readonly string[]): Promise<LastTrouble | null> {
  for (const { path } of (await logFiles(dir)).toReversed()) {
    // 一覧を読んだ後に、古いファイルが片付くことがある
    const file = await orMissing(open(path), null);
    if (file === null) continue;
    let last: LastTrouble | null = null;
    for await (const text of file.readLines()) {
      if (!text.includes(TROUBLE) || !text.includes(sessionId)) continue;
      const line = shownOf(text, ALL_LINES, { containerId: sessionId, hidden });
      if (line?.name === TROUBLE) last = lastTrouble.safeParse({ ...line.fields, at: line.at }).data ?? last;
    }
    if (last !== null) return last;
  }
  return null;
}

/** この nd ランタイムの回の印。起き直すと変わる */
const RUN_ID = newIdempotencyKey(createClock());

/** nd ランタイムとその子のプロセスの CPU の使用時間の累計。プロセスの数は、ほかのセッションの様子が分かるので持たない */
const runtimeCpu = z.object({
  run_id: z.string(),
  /** 起きてからの長さ。時計の補正で動かない */
  uptime_ms: z.number(),
  used_ms: z.number(),
});
export type RuntimeCpu = z.infer<typeof runtimeCpu>;

/** 読めなければ null。0 とは区別する */
const readRuntimeCpu = async (): Promise<RuntimeCpu | null> =>
  await treeCpuMs(process.pid).then(
    (used_ms) => ({ run_id: RUN_ID, uptime_ms: Math.round(process.uptime() * 1000), used_ms }),
    () => null,
  );

export const diagnosedStatus = z.object({
  version: z.string().nullable(),
  started_at: z.string().nullable(),
  paused_at: z.string().nullable(),
  /** 休ませているか。印を読めなければ unreadable */
  rest: z.object({ kind: z.string(), phase: z.string(), stopped_at: z.string() }).or(z.literal("unreadable")).nullable(),
  last_request_at: z.string().nullable(),
  last_ok_at: z.string().nullable(),
  limited: z.object({ kind: z.string(), until: z.string() }).nullable(),
  min_version: z.string().nullable(),
  machine_state: z.string().nullable(),
  /** 端末キーで署名できなかった時刻。詳しい文は、キーの保存先が分かるので出さない */
  signing_failed_at: z.string().nullable(),
  log_error: z.boolean(),
  collector: z.string().nullable(),
  /** 読めなければ null。この項目を知らない版の nd ランタイムの答えも null にする */
  cpu: runtimeCpu.nullable().default(null),
  /** 自分のセッションの会話の受け渡し */
  conversations: z.array(z.object({ conversation_id: z.string(), name: z.string().optional(), role: z.string().optional(), state: z.string(), reason: z.string().optional() })),
});
export type DiagnosedStatus = z.infer<typeof diagnosedStatus>;

/** `nd-runtime status` と同じ中身から、出してよい項目だけを選ぶ（設計書の「状態に出す項目」） */
export async function readDiagnosedStatus(dir: string, machineId: string, containerId: string): Promise<DiagnosedStatus> {
  const report = await statusReport(dir, { ...(await readState(dir)), machine_id: machineId });
  const { rest } = report;
  return {
    version: report.runtime.version,
    started_at: report.runtime.started_at,
    paused_at: report.paused?.paused_at ?? null,
    rest: rest === null ? null : "unreadable" in rest ? "unreadable" : { kind: rest.kind, phase: rest.phase, stopped_at: rest.stopped_at },
    last_request_at: report.last_request_at,
    last_ok_at: report.last_ok_at,
    limited: report.limited === null ? null : { kind: report.limited.kind, until: report.limited.until },
    min_version: report.outdated?.min_version ?? null,
    machine_state: report.registration.machine_state,
    signing_failed_at: report.signing_failed?.at ?? null,
    log_error: report.log_error,
    collector: report.collector.state,
    cpu: await readRuntimeCpu(),
    conversations: report.sessions
      .filter(({ container_id }) => container_id === containerId)
      .map(({ session_id, name, role, state, reason }) => ({
        conversation_id: session_id,
        ...(name === undefined ? {} : { name }),
        ...(role === undefined ? {} : { role }),
        state,
        ...(reason === undefined ? {} : { reason }),
      })),
  };
}
