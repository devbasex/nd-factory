import { join } from "node:path";
import { PC_CAUSES, PC_DIAGNOSIS_END, PC_DIAGNOSIS_START, type PcCause } from "@nd-factory/contracts/pc-diagnosis";
import { keyStorage } from "@nd-factory/contracts/rows/local";
import { displayVersion } from "@nd-factory/contracts/version";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { readOutdated, readSendTimes, REREGISTER_FLAG_FILE } from "./client.ts";
import { readShownLines, type ShownLine } from "./diagnosis-reading.ts";
import type { Io } from "./io.ts";
import type { KeyStoreKind } from "./keystore.ts";
import { NETWORK_FAILURES } from "./network-failure.ts";
import { readStopMark } from "./pc-stops.ts";
import { type ProbeDeps, type ProbeResult, probeService } from "./service-probe.ts";
import { isErrno, lockOwnerAlive, readState, readTextOrNull, type RuntimeState, STATE_FILE } from "./state.ts";
import { readRuntimeStatus } from "./status.ts";

// つながらない PC の診断 `nd-runtime diagnose`（docs/nd-factory/pc-diagnosis.md）。状態ディレクトリの記録と、接続先への 1 回の確かめから、
// 原因の番号・原因・直し方・状態を出す。出力は AI や公開の Issue へ渡るので、下で形を確かめた値だけを出し、名前・パス・ID・接続先は出さない。
// 読むだけで、ファイルを書かず、ロックを取らず、ほかのプログラムを起動しない。端末キーでの署名も試さない（ターミナルからは通ってしまい、常駐の失敗を見落とす）

const SKEW_MAX_MS = 5 * 60_000;
const REACHED_WITHIN_MS = 3 * 60_000;
const LOG_DAYS_MS = 7 * 86_400_000;
const LOG_LINES = 5;
/** 原因に関わるログの種類（サーバーへの要求・版の入れ替え・起動と停止） */
const LOG_KINDS = ["connection", "update", "service"];
/** 理由の名前・バージョン・時刻の形。空白・`/`・`~` を含む値（文とパス）は当たらない */
const PLAIN = /^[A-Za-z0-9_.:+-]{1,64}$/;

const plain = z.string().regex(PLAIN);
const time = z.iso.datetime({ offset: true });
/** 状態の写しのうち、出してよい項目。写しは形を照らさずに読むので、合わない項目は無いものとして扱う */
const shownSnapshot = z.object({
  version: plain.nullable().catch(null),
  started_at: time.nullable().catch(null),
  last_request_at: time.nullable().catch(null),
  last_ok_at: time.nullable().catch(null),
  signing_failed: z.object({ at: time, key_storage: keyStorage }).nullable().catch(null),
  last_failure: z.object({ at: time, reason: plain, network: z.enum(NETWORK_FAILURES).optional() }).nullable().catch(null),
  stopped: z.object({ reason: plain, exit_code: z.int() }).nullable().catch(null),
});

type Facts = {
  readonly nowMs: number;
  readonly registration: "none" | "unreadable" | "usable" | "pending" | "suspended" | "deleted" | "reregister";
  readonly keyStorage: KeyStoreKind | null;
  readonly isResting: boolean;
  readonly isOutdated: boolean;
  readonly isRunning: boolean;
  readonly snapshot: z.infer<typeof shownSnapshot>;
  readonly lastRequestAt: string | null;
  /** 接続先が分からなければ null */
  readonly probe: ProbeResult | null;
  /** 読めなければ null */
  readonly log: readonly ShownLine[] | null;
};

const signingFailed =
  (kind: KeyStoreKind) =>
  ({ snapshot }: Facts): boolean =>
    snapshot.signing_failed?.key_storage === kind;
const hasReached = (probe: ProbeResult | null): boolean => probe?.stage === "done" && probe.status < 500;

/** 番号ごとの見分け方。`isFirst` は、上のどれにも当たっていないか */
const CHECKS: Readonly<Record<PcCause["code"], (facts: Facts, isFirst: boolean) => boolean>> = {
  "PC-01": ({ registration }) => registration === "none",
  "PC-02": ({ registration }) => registration === "unreadable",
  "PC-03": ({ registration }) => registration === "suspended" || registration === "deleted" || registration === "reregister",
  "PC-04": ({ isResting }) => isResting,
  "PC-05": ({ isOutdated }) => isOutdated,
  "PC-06": ({ probe, isRunning, snapshot }) => (probe?.stage === "done" && (probe.skewMs ?? 0) > SKEW_MAX_MS) || (!isRunning && snapshot.stopped?.reason === "clock_skew"),
  "PC-11": signingFailed("secure_enclave"),
  "PC-12": signingFailed("tpm"),
  "PC-13": signingFailed("file"),
  "PC-21": ({ probe }) => probe?.stage === "lookup",
  "PC-22": ({ probe }) => (probe?.stage === "connect" || probe?.stage === "response") && probe.failure !== "tls",
  "PC-23": ({ probe }) => (probe?.stage === "connect" || probe?.stage === "response") && probe.failure === "tls",
  // 接続先の入口が応えても、常駐の要求には失敗を返していることがある
  "PC-24": ({ probe, isRunning, snapshot }) => (probe?.stage === "done" && probe.status >= 500) || (isRunning && /^5\d\d$/.test(snapshot.last_failure?.reason ?? "")),
  "PC-31": ({ isRunning }, isFirst) => isFirst && !isRunning,
  "PC-32": ({ probe, isRunning, snapshot }) => isRunning && hasReached(probe) && snapshot.last_failure?.reason === "network",
  "PC-41": ({ nowMs, snapshot }) => snapshot.last_ok_at !== null && Math.abs(nowMs - Date.parse(snapshot.last_ok_at)) <= REACHED_WITHIN_MS,
  "PC-99": (_facts, isFirst) => isFirst,
};

/** 当たった原因を、表の順に返す。PC-99 があるので、空にならない */
function causesOf(facts: Facts): PcCause[] {
  const found: PcCause[] = [];
  for (const cause of PC_CAUSES) if (CHECKS[cause.code](facts, found.length === 0)) found.push(cause);
  return found;
}

/** 登録の様子。記録があるのに読めないことを、無いことと分ける */
async function registrationOf(dir: string): Promise<{ registration: Facts["registration"]; state: RuntimeState | null }> {
  try {
    const state = await readState(dir);
    if (state === null) return { registration: (await readTextOrNull(join(dir, STATE_FILE))) === null ? "none" : "unreadable", state };
    if (state.machine_id === undefined) return { registration: "none", state };
    if (state.machine_state === "suspended" || state.machine_state === "deleted") return { registration: state.machine_state, state };
    if ((await readTextOrNull(join(dir, REREGISTER_FLAG_FILE))) !== null) return { registration: "reregister", state };
    return { registration: state.machine_state === "pending" ? "pending" : "usable", state };
  } catch {
    // 権限が無くて読めない。読めないことは「登録」の行と PC-02 が出す
    return { registration: "unreadable", state: null };
  }
}

/** 休ませているか。戻している途中は休ませていない。壊れた印は、常駐と同じく、休ませている側に倒す */
async function isRestingNow(dir: string): Promise<boolean> {
  try {
    const mark = await readStopMark(dir);
    return mark !== null && mark.phase !== "starting";
  } catch (error) {
    return !isErrno(error, "EACCES") && !isErrno(error, "EPERM");
  }
}

async function readFacts(dir: string, deps: ProbeDeps): Promise<Facts> {
  const nowMs = deps.nowMs();
  const { registration, state } = await registrationOf(dir);
  const api = state?.api !== undefined && URL.canParse(state.api) ? state.api : null;
  const snapshot = shownSnapshot.parse({ ...(await readRuntimeStatus(dir)) });
  const lastSentMs = (await readSendTimes(dir).catch(() => null))?.at(-1);
  const range = { since: new Date(nowMs - LOG_DAYS_MS).toISOString(), until: new Date(nowMs + 1).toISOString(), kinds: LOG_KINDS };
  const hidden = [state?.machine_id ?? "", api === null ? "" : new URL(api).host];
  return {
    nowMs,
    registration,
    keyStorage: snapshot.signing_failed?.key_storage ?? state?.key_storage ?? null,
    isResting: await isRestingNow(dir),
    isOutdated: (await readOutdated(dir)) !== null,
    isRunning: await lockOwnerAlive(dir).catch(() => false),
    snapshot,
    lastRequestAt: lastSentMs === undefined || Number.isNaN(new Date(lastSentMs).getTime()) ? snapshot.last_request_at : new Date(lastSentMs).toISOString(),
    probe: api === null ? null : await probeService(api, deps),
    log: await readShownLines(dir, range, { containerId: null, hidden }).then(
      ({ lines }) => lines.slice(-LOG_LINES),
      () => null,
    ),
  };
}

const KEY_LABELS: Readonly<Record<KeyStoreKind, string>> = { secure_enclave: "Secure Enclave", tpm: "TPM", file: "ファイル" };
const REGISTRATION_LABELS: Readonly<Record<Facts["registration"], string>> = {
  none: "なし",
  unreadable: "記録を読めない",
  usable: "使える",
  pending: "まだ一度も届いていない",
  suspended: "停止されている",
  deleted: "解除されている",
  reregister: "登録し直しが必要",
};
const PROBE_LABELS: Readonly<Record<Exclude<ProbeResult["stage"], "done">, string>> = { lookup: "名前を引けない", connect: "名前を引ける・接続できない", response: "名前を引ける・接続できる・応答がない" };

const shownTime = (iso: string): string => new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z");

function runtimeText({ isRunning, snapshot: { version, started_at, stopped } }: Facts): string {
  const details = [
    ...(version === null ? [] : [`バージョン ${displayVersion(version)}`]),
    ...(started_at === null ? [] : [`起動 ${shownTime(started_at)}`]),
    ...(isRunning || stopped === null ? [] : [`止まった理由 ${stopped.reason}`, `終了コード ${stopped.exit_code}`]),
  ];
  return `${isRunning ? "動いている" : "止まっている"}${details.length === 0 ? "" : `（${details.join("、")}）`}`;
}

function signingText({ keyStorage, snapshot: { signing_failed } }: Facts): string {
  const details = [...(keyStorage === null ? [] : [KEY_LABELS[keyStorage]]), ...(signing_failed === null ? [] : [shownTime(signing_failed.at)])];
  return `${signing_failed === null ? "失敗の記録なし" : "失敗"}${details.length === 0 ? "" : `（${details.join("、")}）`}`;
}

function probeText(probe: ProbeResult | null): string {
  if (probe === null) return "調べていない（接続先の記録なし）";
  if (probe.stage === "done") return `名前を引ける・接続できる・応答がある${probe.status >= 500 ? `（状態コード ${probe.status}）` : ""}`;
  return `${PROBE_LABELS[probe.stage]}（${probe.failure}）`;
}

function logText({ at, name, fields }: ShownLine): string {
  const shown = Object.entries(fields).flatMap(([key, value]) => (value !== null && PLAIN.test(String(value)) ? [`${key}=${String(value)}`] : []));
  return [shownTime(at), name, ...shown].join(" ");
}

function reportLines(facts: Facts): string[] {
  const { nowMs, registration, snapshot, lastRequestAt, probe, log } = facts;
  const [first, ...others] = causesOf(facts);
  const failure = snapshot.last_failure;
  return [
    PC_DIAGNOSIS_START,
    ...(first === undefined ? [] : [`原因: ${first.code} ${first.cause}`, `直し方: ${first.fix}`]),
    `ほかに見つかったこと: ${others.length === 0 ? "なし" : others.map(({ code, cause }) => `${code} ${cause}`).join("・")}`,
    `調べた時刻: ${shownTime(new Date(nowMs).toISOString())}`,
    `常駐: ${runtimeText(facts)}`,
    `最後に送ろうとした時刻: ${lastRequestAt === null ? "記録なし" : shownTime(lastRequestAt)}`,
    `最後に届いた時刻: ${snapshot.last_ok_at === null ? "最後の起動からはなし" : shownTime(snapshot.last_ok_at)}`,
    ...(failure === null ? [] : [`常駐の最後の失敗: ${failure.reason}${failure.network === undefined ? "" : `・${failure.network}`}（${shownTime(failure.at)}）`]),
    `署名: ${signingText(facts)}`,
    `登録: ${REGISTRATION_LABELS[registration]}`,
    `サービスへの接続: ${probeText(probe)}`,
    `時計のずれ: ${probe?.stage === "done" && probe.skewMs !== null ? `${Math.round(probe.skewMs / 1000)} 秒` : "分からない"}`,
    ...(log === null ? ["直近のログ: 読めない"] : log.length === 0 ? ["直近のログ: なし"] : ["直近のログ:", ...log.map((line) => `  ${logText(line)}`)]),
    PC_DIAGNOSIS_END,
  ];
}

/** `diagnose`: 異常が見つかっても、診断を出せたら 0 */
export async function diagnoseCommand(dir: string, io: Io, deps: Partial<ProbeDeps> = {}): Promise<number> {
  const facts = await readFacts(dir, { nowMs: createClock().epochMs, ...deps });
  for (const line of reportLines(facts)) io.out(line);
  return 0;
}
