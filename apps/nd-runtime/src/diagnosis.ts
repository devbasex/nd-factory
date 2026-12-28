import { join } from "node:path";
import { parseArgs } from "node:util";
import { RUNTIME_LOG_KINDS } from "@nd-factory/contracts/runtime-log";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { type RelayReading, relayAndWait, relayRequestsOf, type RelayWait, writeRelayResult } from "./approval-triages.ts";
import { RELAY_ROOT } from "./collect.ts";
import { type DiagnosedStatus, diagnosedStatus, logPage, type LogRange, type ShownLine } from "./diagnosis-reading.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import type { SessionPlace } from "./session-approvals.ts";

// nd ランタイムのログと状態をセッションの中で読む（docs/nd-factory/runtime-log-reading.md）。セッションの中の `nd-diagnose` が
// 共有の場所へ依頼を書き、nd ランタイムが選んだ行と項目を書き戻す。サーバーは通らない。
// コンテナの中のコマンドは信用しない。出してよいものは nd ランタイムの側（diagnosis-reading.ts）が選び、ここは頼むことと表示だけを受け持つ

const DIAGNOSIS_DIR = "diagnosis";
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const DURATION = /^([1-9]\d{0,3})([mhd])$/;

const isoTime = z.iso.datetime({ offset: true });
/** 依頼のファイル。どのセッションのものかは、書いた場所で nd ランタイムが決める。形に合わないものと、知らない項目を持つものは捨てる */
const requestFile = z.discriminatedUnion("command", [
  z.strictObject({
    request_id: z.uuid(),
    command: z.literal("logs"),
    /** 今からの長さか、時刻 */
    since: z.string().regex(DURATION).or(isoTime),
    until: isoTime.optional(),
    /** 空なら、すべての種類 */
    kinds: z.array(z.enum(RUNTIME_LOG_KINDS)).max(RUNTIME_LOG_KINDS.length),
  }),
  z.strictObject({ request_id: z.uuid(), command: z.literal("status") }),
]);
export type DiagnosisAsk = z.infer<typeof requestFile>;

/** 結果のファイル。disabled はトグルが Off、log_unwritable は使ったことをログに書けない、failed は読めなかった（reason は誤りの名前） */
const resultFile = z.discriminatedUnion("result", [
  z.object({ result: z.literal("logs"), page: logPage }),
  z.object({ result: z.literal("status"), status: diagnosedStatus }),
  z.object({ result: z.literal("disabled") }),
  z.object({ result: z.literal("log_unwritable") }),
  z.object({ result: z.literal("failed"), reason: z.string() }),
]);
export type DiagnosisOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方: nd-diagnose logs [--since <長さか時刻>] [--until <時刻>] [--kind <種類>]... [--json]
       nd-diagnose status [--json]
  このセッションを動かしている PC の、nd ランタイムのログと今の状態を読む。
  --since は 30m・2h・3d の形の長さか ISO 8601 の時刻で、既定は 1h（ログは 7 日で消える）。--until は ISO 8601 の時刻で、その時刻は含まない
  <種類> は ${RUNTIME_LOG_KINDS.join("・")}`;
const SCOPE_NOTE = "出るのは自分のセッションと nd ランタイム全体の行だけです";

/** 引数から依頼を作る。形に合わなければ null */
function askOf([command, ...rest]: readonly string[]): { readonly ask: DiagnosisAsk; readonly isJson: boolean } | null {
  const json = { type: "boolean", default: false } as const;
  const time = { type: "string" } as const;
  const request_id = newIdempotencyKey(createClock());
  try {
    if (command === "status") return { ask: { request_id, command }, isJson: parseArgs({ args: rest, options: { json } }).values.json };
    const { values } = parseArgs({ args: rest, options: { json, since: { ...time, default: "1h" }, until: time, kind: { type: "string", multiple: true, default: [] } } });
    const { data } = requestFile.safeParse({ request_id, command, since: values.since, ...(values.until === undefined ? {} : { until: values.until }), kinds: [...new Set(values.kind)] });
    return data === undefined ? null : { ask: data, isJson: values.json };
  } catch {
    // parseArgs は、知らない引数を投げて知らせる
    return null;
  }
}

const lineText = ({ at, level, kind, name, fields }: ShownLine): string => [at, level, kind, name, JSON.stringify(fields)].join("\t");

const NONE = "（無し）";
const statusLines = (status: DiagnosedStatus): string[] => [
  `nd ランタイム: ${status.version ?? NONE}（起きた時刻 ${status.started_at ?? NONE}）`,
  `送信の一時停止: ${status.paused_at === null ? "していません" : `しています（${status.paused_at}）`}`,
  `休ませる: ${status.rest === null ? "していません" : status.rest === "unreadable" ? "止めた印を読めません" : `${status.rest.kind}・${status.rest.phase}（${status.rest.stopped_at}）`}`,
  `最後に送った時刻: ${status.last_request_at ?? NONE}・最後に通った時刻: ${status.last_ok_at ?? NONE}`,
  `量の上限の待ち: ${status.limited === null ? NONE : `${status.limited.kind}（再開 ${status.limited.until}）`}`,
  `求められている最小のバージョン: ${status.min_version ?? NONE}`,
  `登録の状態: ${status.machine_state ?? NONE}`,
  `端末キーで署名できなかった時刻: ${status.signing_failed_at ?? NONE}`,
  `ログ: ${status.log_error ? "書けません" : "書けています"}`,
  `会話を集めるコンテナ: ${status.collector ?? NONE}`,
  ...status.conversations.map(({ conversation_id, name, role, state, reason }) => `このセッションの会話: ${[conversation_id, name, role, state, reason].filter((one) => one !== undefined).join("・")}`),
];

/** 読めなかった理由の文 */
function problemText(outcome: Exclude<DiagnosisOutcome, { result: "logs" | "status" }> | null): string {
  if (outcome === null) return "nd ランタイムが止まっているか、このコマンドを知らない版です";
  if (outcome.result === "disabled") return "この環境では使えません";
  if (outcome.result === "log_unwritable") return "PC がログを書けません（空きか権限を確かめてください）";
  return `nd ランタイムがログか状態を読めませんでした（${outcome.reason}）`;
}

/** `nd-diagnose logs|status`。終了コード: 0 読めた・1 読めない・2 引数の誤り */
export async function ndDiagnoseCommand(args: readonly string[], io: Io, deps: RelayWait & { relayRoot?: string } = {}): Promise<number> {
  const asked = askOf(args);
  if (asked === null) {
    io.err(USAGE);
    return 2;
  }
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-diagnose は、セッションのコンテナの中で実行します");
    return 1;
  }
  const outcome = await relayAndWait(join(place.dir, DIAGNOSIS_DIR), asked.ask, resultFile, deps);
  if (outcome?.result !== "logs" && outcome?.result !== "status") {
    io.err(problemText(outcome));
    return 1;
  }
  // --json の標準出力は、機械が読む JSON だけにする
  if (asked.isJson) {
    io.err(SCOPE_NOTE);
    io.out(JSON.stringify(outcome.result === "logs" ? outcome.page : outcome.status, null, 2));
    return 0;
  }
  io.out(SCOPE_NOTE);
  if (outcome.result === "status") {
    for (const line of statusLines(outcome.status)) io.out(line);
    return 0;
  }
  const { lines, next_until } = outcome.page;
  for (const line of lines) io.out(lineText(line));
  if (lines.length === 0) io.out("当たる行はありません");
  if (next_until !== null) io.out(`これより前の行を読むには、--until ${next_until} を付けてください（--since も合わせて広げます）`);
  return 0;
}

// ---- nd ランタイムの側 ----

/** 読んだもののうち、まだ結果の無い依頼 */
export const diagnosisAsksOf = (reading: RelayReading): DiagnosisAsk[] => relayRequestsOf(reading, DIAGNOSIS_DIR, requestFile);

/** 依頼の範囲を時刻にする。終わりを省くか先の時刻なら、今までにする */
export function rangeOf({ since, until, kinds }: Extract<DiagnosisAsk, { command: "logs" }>, nowMs: number): LogRange {
  const [, count, unit] = DURATION.exec(since) ?? [];
  const sinceMs = unit === undefined ? Date.parse(since) : nowMs - Number(count) * UNIT_MS[unit as keyof typeof UNIT_MS];
  const untilMs = until === undefined ? nowMs : Math.min(Date.parse(until), nowMs);
  return { since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString(), kinds };
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽（次の見回りで、まだ結果の無い依頼としてもう一度答える） */
export async function writeDiagnosisOutcome(place: SessionPlace, requestId: string, outcome: DiagnosisOutcome, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayResult(place, DIAGNOSIS_DIR, requestId, outcome, signal);
}
