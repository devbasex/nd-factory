import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { agentMarkOf } from "@nd-factory/contracts/hook-notice";
import type { StorageStage } from "@nd-factory/contracts/rows/local";
import { STORAGE_HISTORY_PLACES } from "@nd-factory/contracts/storage-alerts";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import { NOT_DELIVERED, type RelayReading, type RelayResultJobs, relayRequestsOf, type RelayWait, relayAndWait } from "./approval-triages.ts";
import { cut } from "./approvals.ts";
import { RELAY_ROOT } from "./collect.ts";
import type { CommandResult, CommandRunner } from "./command.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import type { LogWriter } from "./logs.ts";
import { containerImage, sessionNames } from "./session-containers.ts";
import { readFlowingIssues } from "./session-queues.ts";
import { type SessionState, sessionActivity } from "./storage-cleanup.ts";
import { parseDockerSize } from "./docker-size.ts";

// 判断の要る片付け（#1764。設計は docs/nd-factory/disk-space.md の「判断する AI」「片付けの判断のコンテナ」）。
// 注意以上の段階で、スクリプトの決まりでは消せない候補（作業場所・目印の無いコンテナ・閉じていない Issue のテスト用コンテナ・ビルドキャッシュ）を集め、
// 動いているセッションには、そのオーガナイザーへ会話の文で 1 通だけ頼む。オーガナイザーはコンテナの中の `nd-storage` で消したもの・残したものを理由とともに返す。
// 30 分のうちに返事が無い候補と、止まっているセッションの候補は、片付けの判断のコンテナに回す。判断のコンテナの AI はツールを 1 つも持たず、
// 決めた操作の一覧から選んだ答えを JSON で出すだけである。nd ランタイムが答えを形で検査し、一覧に無い操作・候補に無い対象・目印の無いコンテナと
// 未保存の変更がある作業場所の削除を捨て、残りを消す直前に事実を読み直してから行う。AI が使えなくても、スクリプトの片付け（storage-cleanup.ts）・抑制・停止は別に働く

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** 動いているセッションの返事を待つ長さ。過ぎたら判断のコンテナに回す */
const ASK_WAIT_MS = 30 * MINUTE_MS;
/** 決まった候補を、頼み直さず判断にも回さない長さ。推移の記録から引けるのは 24 時間までなので、それより長くしない */
const SETTLED_MS = 24 * HOUR_MS;
/** 候補を集め直す間隔 */
const CHECK_EVERY_MS = 5 * MINUTE_MS;
/** 判断のコンテナを起こす間隔の下限 */
const JUDGE_EVERY_MS = HOUR_MS;
/** 判断のコンテナの答えを待つ長さ */
const JUDGE_TIMEOUT_MS = 10 * MINUTE_MS;
const SHORT_MS = MINUTE_MS;
/** 理由の文を記録に残す長さの上限 */
const REASON_MAX = 300;
/** 1 回の判断と依頼に載せる候補の上限 */
const CANDIDATES_MAX = 50;
/** コンテナの中の `nd-storage` が返しを書く、共有の場所の置き場 */
const ANSWERS_DIR = "storage";
const LABEL = "dev.nd-factory";
const ISSUE_LABEL = "ndf.issue";
const SIDECAR_SOCKET = "unix:///work/.nd/run/docker.sock";
const WORK = "/work";
/** セッションのイメージの Claude Code の本体（session/Dockerfile。入口の /usr/local/bin/claude はセッションの始まりに置き換わる） */
const CLAUDE_BIN = "/usr/local/lib/claude/claude";
/** 認証ボリュームの中の Claude のアカウントの置き場（session-containers.ts の AUTH_MOUNTS） */
const CLAUDE_ACCOUNTS = "claude-accounts";

/** 決めた操作の一覧。AI の答えで増やせない */
export const STORAGE_OPERATIONS = ["prune_build_cache", "remove_test_container", "remove_worktree", "ask_session", "ask_user", "keep"] as const;
type StorageOperation = (typeof STORAGE_OPERATIONS)[number];

const candidateKind = z.enum(["worktree", "container", "build_cache"]);
type CandidateKind = z.infer<typeof candidateKind>;

/** 判断の要る候補 1 件の事実。量・名前・Issue の番号だけを持ち、ファイルの中身は持たない */
export type StorageCandidate = {
  /** セッションと種類と名前から決まる、変わらない ID */
  readonly id: string;
  readonly session_id: string;
  readonly kind: CandidateKind;
  /** 作業場所のパス・コンテナの ID・`build_cache` */
  readonly name: string;
  /** 作業場所のクローンのパス（作業場所だけ） */
  readonly clone?: string;
  readonly branch?: string;
  readonly bytes: number | null;
  /** NDF の目印（ラベル `ndf.issue`）がある。作業場所とビルドキャッシュは真 */
  readonly labeled: boolean;
  /** 未コミットか未 push の変更がある。読めなければ真 */
  readonly unsaved: boolean;
  /** 使っているプロセスがある・コンテナが動いている */
  readonly in_use: boolean;
  /** `ndf run` の状態を読めず、流している作業場所かもしれない（作業場所だけ） */
  readonly run_unread?: true;
  readonly issue: string | null;
};

/** 候補の ID。セッション・種類・名前の要約値の頭 */
export const candidateId = (sessionId: string, kind: CandidateKind, name: string): string => `st-${createHash("sha256").update(`${sessionId}\n${kind}\n${name}`).digest("hex").slice(0, 10)}`;

/** 目印の無いコンテナと、未保存の変更がある作業場所。自動では消さず、そのセッションに頼む */
const isProtected = (c: StorageCandidate): boolean => (c.kind === "container" && !c.labeled) || (c.kind === "worktree" && c.unsaved);

/**
 * 候補に選べる操作。目印の無いコンテナ・動いているコンテナ・未保存の変更か使うプロセスのある作業場所・`ndf run` の状態を読めない作業場所は消せない。
 * 作業場所はセッションの中の git で消すので、動いているセッションのものだけを消せる（止まっているものは、NDF の片付けの口ができるまで選ばせない）
 */
function operationsFor(c: StorageCandidate, running: boolean): StorageOperation[] {
  const ops: StorageOperation[] = [];
  if (c.kind === "build_cache" && running) ops.push("prune_build_cache");
  if (c.kind === "container" && c.labeled && !c.in_use && running) ops.push("remove_test_container");
  if (c.kind === "worktree" && !c.unsaved && !c.in_use && c.run_unread !== true && running) ops.push("remove_worktree");
  if (running) ops.push("ask_session");
  ops.push("ask_user", "keep");
  return ops;
}

const decisionSchema = z.object({ candidate: z.string().min(1).max(40), operation: z.string().min(1).max(40), reason: z.string().trim().min(1) });
const judgeAnswerSchema = z.object({ decisions: z.array(decisionSchema).max(CANDIDATES_MAX * 2) });

export type JudgeDecision = { readonly candidate: StorageCandidate; readonly operation: StorageOperation; readonly reason: string };
export type JudgeRefusal = { readonly candidate: string; readonly operation: string; readonly reason: "not_json" | "unknown_candidate" | "unknown_operation" | "not_allowed" | "duplicate" };

/** 理由の文を、記録に残せる形にする。秘密の形は伏せ、長さを切る */
const reasonText = (text: string): string => cut(String(redact(text.replace(/\s+/g, " ").trim())), REASON_MAX);

/**
 * 判断のコンテナの出力を検査する。JSON でなければ全体を捨てる。一覧に無い操作・候補に無い対象・その候補に選べない操作（目印の無いコンテナと
 * 未保存の変更がある作業場所の削除を含む）・同じ候補の 2 つ目は捨て、理由を返す
 */
export function parseJudgeAnswer(stdout: string, candidates: readonly StorageCandidate[], running: ReadonlySet<string>): { decisions: JudgeDecision[]; refused: JudgeRefusal[] } | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  const parsed = judgeAnswerSchema.safeParse(raw);
  if (!parsed.success) return null;
  const decisions: JudgeDecision[] = [];
  const refused: JudgeRefusal[] = [];
  const seen = new Set<string>();
  for (const d of parsed.data.decisions) {
    const refuse = (reason: JudgeRefusal["reason"]): void => void refused.push({ candidate: cut(d.candidate, 40), operation: cut(d.operation, 40), reason });
    const candidate = candidates.find((c) => c.id === d.candidate);
    if (candidate === undefined) refuse("unknown_candidate");
    else if (!(STORAGE_OPERATIONS as readonly string[]).includes(d.operation)) refuse("unknown_operation");
    else if (!operationsFor(candidate, running.has(candidate.session_id)).includes(d.operation as StorageOperation)) refuse("not_allowed");
    else if (seen.has(candidate.id)) refuse("duplicate");
    else {
      seen.add(candidate.id);
      decisions.push({ candidate, operation: d.operation as StorageOperation, reason: reasonText(d.reason) });
    }
  }
  return { decisions, refused };
}

const bytesText = (bytes: number | null): string => (bytes === null ? "量は不明" : `${(bytes / 1_000_000_000).toFixed(1)} GB`);
const KIND_TEXT: Readonly<Record<CandidateKind, string>> = { worktree: "作業場所", container: "Docker のサイドカーの中のコンテナ", build_cache: "Docker のサイドカーのビルドキャッシュ" };

function candidateLine(c: StorageCandidate): string {
  const facts = [bytesText(c.bytes)];
  if (c.kind === "worktree") facts.push(c.unsaved ? "未コミットか未 push の変更あり" : "変更なし", c.in_use ? "使っているプロセスあり" : "使っているプロセスなし", ...(c.run_unread === true ? ["ndf run の状態を読めない"] : []));
  if (c.kind === "container") facts.push(c.labeled ? `Issue ${c.issue ?? "?"} の目印あり` : "目印なし", c.in_use ? "動いている" : "止まっている");
  return `- ${c.id} ${KIND_TEXT[c.kind]} ${c.name}${c.branch === undefined || c.branch === "" ? "" : `（ブランチ ${c.branch}）`}: ${facts.join("・")}`;
}

const ALL_CAUSES = `内訳の全部は、PC の ${STORAGE_HISTORY_PLACES.linux}（macOS は ${STORAGE_HISTORY_PLACES.mac}）にある最新の記録の breakdown の行`;
/** 増えた原因の行（多い順の上位と、残りの数） */
const causesText = ({ items, remaining }: CauseList): string => {
  if (items.length === 0) return "内訳はまだ測れていません";
  const top = items.map((c) => `${c.name} ${bytesText(c.bytes)}`).join("・");
  return remaining === 0 ? top : `${top}・ほか ${remaining} 件（${ALL_CAUSES}）`;
};

/** 候補の全部を見る方法。セッションのコンテナの中で打つ */
const ALL_CANDIDATES = "作業場所はクローンごとの git worktree list、コンテナは docker ps --all、ビルドキャッシュは docker system df";

/** 動いているセッションのオーガナイザーへの依頼の文 */
function askText(stage: StorageStage, causes: CauseList, candidates: readonly StorageCandidate[], remaining: number): string {
  return [
    agentMarkOf("ストレージの片付け"),
    `この PC のストレージの空きが減っています（段階: ${STAGE_TEXT[stage]}）。増えたもの: ${causesText(causes)}。`,
    "このセッションの次のものを、消してよいか確かめ、消せるものは消してください。未コミットか未 push の変更があるもの・使っているプロセスがあるもの・ndf run が流しているもの・作業中のものは消さず、残す理由を返してください。",
    ...candidates.map(candidateLine),
    ...(remaining === 0 ? [] : [`候補はほかに ${remaining} 件あります。上の候補が決まると、続きを次の依頼に載せます。全部は、${ALL_CANDIDATES} で見られます。`]),
    "終えたら 1 件ずつ、nd-storage removed <候補> --reason <理由> か nd-storage kept <候補> --reason <理由> で返してください。",
    `${ASK_WAIT_MS / MINUTE_MS} 分のうちに返事が無い候補は、nd-factory の片付けの判断に回します。`,
  ].join("\n");
}

const STAGE_TEXT: Readonly<Record<StorageStage, string>> = { normal: "平常", attention: "注意", throttle: "抑制", stop: "停止" };

/** 判断のコンテナの AI への指示と事実。事実は量・名前・Issue・時刻だけである */
function judgePrompt(stage: StorageStage, causes: CauseList, candidates: readonly StorageCandidate[], remaining: number, running: ReadonlySet<string>): string {
  const facts = candidates.map((c) => ({
    candidate: c.id,
    kind: c.kind,
    name: c.name,
    ...(c.branch === undefined ? {} : { branch: c.branch }),
    bytes: c.bytes,
    labeled: c.labeled,
    unsaved: c.unsaved,
    in_use: c.in_use,
    ...(c.run_unread === true ? { run_unread: true } : {}),
    issue: c.issue,
    session_running: running.has(c.session_id),
    operations: operationsFor(c, running.has(c.session_id)),
  }));
  return [
    "あなたは PC のストレージの片付けを判断する。ツールは使えない。下の候補ごとに、operations に挙げた操作から 1 つを選ぶ。",
    "迷うものは消さず ask_user を選ぶ。どの操作にも理由を 1 文で添える。出力は次の形の JSON だけにし、ほかの文を書かない。",
    '{"decisions":[{"candidate":"<候補>","operation":"<操作>","reason":"<理由>"}]}',
    ...(causes.remaining === 0 ? [] : [`causes に載せていないものが、ほかに ${causes.remaining} 件ある。${ALL_CAUSES} にある。`]),
    ...(remaining === 0 ? [] : [`candidates に載せていない候補が、ほかに ${remaining} 件ある。下の候補が決まると、続きを次の判断に載せる。全部は、セッションのコンテナの中の、${ALL_CANDIDATES} で見られる。`]),
    JSON.stringify({ stage, causes: causes.items, candidates: facts }),
  ].join("\n");
}

/** 増えた原因。内訳の名前と、1 時間に増えた量（測れていなければ今の量） */
type Cause = { readonly name: string; readonly bytes: number };
/** 増えた原因の上位と、上位に入れなかった残りの数 */
export type CauseList = { readonly items: readonly Cause[]; readonly remaining: number };

/** 推移の記録に残す、片付けの判断の 1 件 */
export type StorageDecisionLine = {
  readonly type: "decision";
  readonly at: string;
  /** だれが決めたか。session はオーガナイザー、judge は判断のコンテナ、runtime は nd ランタイムが捨てた答えか、AI を使えなかったこと */
  readonly by: "session" | "judge" | "runtime";
  readonly session_id: string | null;
  readonly kind: CandidateKind | null;
  readonly name: string | null;
  readonly bytes: number | null;
  readonly operation: StorageOperation | "removed" | "kept" | "refused" | "judge_unavailable";
  /** done は行った・changed は読み直した事実が変わって行わなかった・failed は行えなかった・asked は頼んだ・recorded は返事を受けた */
  readonly outcome: "done" | "changed" | "failed" | "asked" | "recorded";
  readonly reason: string;
  readonly causes: readonly Cause[];
};

/** 操作の結果 */
type ActionOutcome = "done" | "changed" | "failed";

export type StorageAsksDeps = {
  now: () => number;
  logger: Pick<LogWriter, "info" | "warn">;
  /** このマシンのセッション。止まっているものと一時停止のものも含む */
  sessions: () => Promise<readonly SessionState[]>;
  /** セッションの候補を集める。読めなければ null */
  facts: (session: SessionState) => Promise<StorageCandidate[] | null>;
  /** 動いているセッションのオーガナイザーへ文を送る。置けなければ偽 */
  send: (sessionId: string, text: string) => Promise<boolean>;
  /** 判断のコンテナを起こし、AI の出力を返す。起こせない・認証が無い・時間切れなら null */
  judge: (prompt: string) => Promise<string | null>;
  /** 決めた操作を、消す直前に事実を読み直してから行う */
  execute: (candidate: StorageCandidate, operation: "prune_build_cache" | "remove_test_container" | "remove_worktree") => Promise<ActionOutcome>;
  /** 推移の記録に足す */
  record: (line: StorageDecisionLine) => Promise<void>;
  /** 推移の記録から、指定の時刻より後の片付けの判断の行を読む */
  decisions: (sinceMs: number) => Promise<readonly unknown[]>;
  /** 増えた原因 */
  causes: () => CauseList;
};

/** 推移の記録の行のうち、候補が決まったもの（セッションの返事と、判断のコンテナの答え） */
const settledLine = z.object({ at: z.iso.datetime(), by: z.enum(["session", "judge"]), session_id: z.string(), kind: candidateKind, name: z.string() });

/** `nd-storage` の返し 1 件 */
const answerRequest = z.strictObject({
  request_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  candidate: z.string().regex(/^st-[0-9a-f]{10}$/),
  result: z.enum(["removed", "kept"]),
  reason: z.string().min(1).max(2_000),
});
type AnswerRequest = z.infer<typeof answerRequest>;
const answerOutcome = z.discriminatedUnion("result", [z.strictObject({ result: z.literal("recorded") }), z.strictObject({ result: z.literal("refused"), reason: z.enum(["unknown_candidate"]) })]);
type AnswerOutcome = z.infer<typeof answerOutcome>;

export type StorageAsks = {
  /** 注意以上なら、候補を集めて頼み、返事の無いものと止まっているセッションのものを判断のコンテナに回す。前の回が終わっていなければ何もしない */
  tick(stage: StorageStage | null): Promise<void>;
  /** セッションの `nd-storage` の返しを受ける */
  receive(sessionId: string, answer: Pick<AnswerRequest, "candidate" | "result" | "reason">): Promise<AnswerOutcome>;
};

type Asked = { readonly candidate: StorageCandidate; readonly askedAtMs: number };

/** 判断の要る片付けを、セッションへの依頼と判断のコンテナで進める */
export function createStorageAsks(deps: StorageAsksDeps): StorageAsks {
  let running = false;
  let lastCheckAtMs: number | null = null;
  let lastJudgeAtMs: number | null = null;
  /** 頼んだ候補（ID ごと）。返事か判断で決まるまで、同じ候補を重ねて頼まない */
  const asked = new Map<string, Asked>();
  /** 決まった候補（ID ごとの決まった時刻）。SETTLED_MS の間は、段階が平常に戻っても頼まず判断にも回さない。起こした後の初めの回に、推移の記録から引く */
  const settled = new Map<string, number>();
  let settledLoaded = false;

  const at = (): string => new Date(deps.now()).toISOString();
  const record = async (line: Omit<StorageDecisionLine, "type" | "at" | "causes">): Promise<void> => {
    const full: StorageDecisionLine = { type: "decision", at: at(), causes: deps.causes().items, ...line };
    deps.logger.info("storage_decision", { by: full.by, session_id: full.session_id ?? "", kind: full.kind ?? "", operation: full.operation, outcome: full.outcome });
    await deps.record(full).catch(() => deps.logger.warn("storage_decision_not_recorded", { operation: full.operation }));
  };
  const loadSettled = async (nowMs: number): Promise<void> => {
    if (settledLoaded) return;
    for (const row of await deps.decisions(nowMs - SETTLED_MS)) {
      const line = settledLine.safeParse(row).data;
      if (line !== undefined) settled.set(candidateId(line.session_id, line.kind, line.name), Date.parse(line.at));
    }
    settledLoaded = true;
  };
  const isSettled = (id: string, nowMs: number): boolean => {
    const settledAtMs = settled.get(id);
    return settledAtMs !== undefined && nowMs - settledAtMs < SETTLED_MS;
  };
  const target = (c: StorageCandidate) => ({ session_id: c.session_id, kind: c.kind, name: c.name, bytes: c.bytes });

  const judgeNow = async (stage: StorageStage, candidates: readonly StorageCandidate[], remaining: number, runningIds: ReadonlySet<string>): Promise<void> => {
    const stdout = await deps.judge(judgePrompt(stage, deps.causes(), candidates, remaining, runningIds)).catch(() => null);
    const parsed = stdout === null ? null : parseJudgeAnswer(stdout, candidates, runningIds);
    if (parsed === null) {
      // AI が使えないときは何も消さず、次の判断の時刻まで待つ。スクリプトの片付け・抑制・停止は別に働く
      deps.logger.warn("storage_judge_unavailable", { reason: stdout === null ? "not_started" : "not_json" });
      await record({ by: "runtime", session_id: null, kind: null, name: null, bytes: null, operation: "judge_unavailable", outcome: "failed", reason: stdout === null ? "not_started" : "not_json" });
      return;
    }
    for (const r of parsed.refused) await record({ by: "runtime", session_id: null, kind: null, name: r.candidate, bytes: null, operation: "refused", outcome: "changed", reason: `${r.operation}: ${r.reason}` });
    const sends = new Map<string, StorageCandidate[]>();
    for (const { candidate, operation, reason } of parsed.decisions) {
      asked.delete(candidate.id);
      if (operation === "ask_session") {
        sends.set(candidate.session_id, [...(sends.get(candidate.session_id) ?? []), candidate]);
        continue;
      }
      settled.set(candidate.id, deps.now());
      const outcome = operation === "ask_user" || operation === "keep" ? "recorded" : await deps.execute(candidate, operation).catch((): ActionOutcome => "failed");
      await record({ by: "judge", ...target(candidate), operation, outcome, reason });
    }
    for (const [sessionId, list] of sends) await askSession(stage, sessionId, list, 0);
  };

  const askSession = async (stage: StorageStage, sessionId: string, list: readonly StorageCandidate[], remaining: number): Promise<void> => {
    if (list.length === 0) return;
    const nowMs = deps.now();
    // 置けなくても、頼んだ時刻から数えて返事を待つ。会話が受けられないままなら、30 分の後に判断に回る
    const placed = await deps.send(sessionId, askText(stage, deps.causes(), list, remaining)).catch(() => false);
    for (const c of list) {
      asked.set(c.id, { candidate: c, askedAtMs: nowMs });
      await record({ by: "runtime", ...target(c), operation: "ask_session", outcome: placed ? "asked" : "failed", reason: placed ? "session_running" : "message_not_placed" });
    }
  };

  /** セッションごとに候補を集め、動いているセッションには頼み、判断に回す候補と、上限で切って載せない候補の数を返す */
  const collect = async (stage: StorageStage, sessions: readonly SessionState[], nowMs: number): Promise<{ toJudge: StorageCandidate[]; remaining: number }> => {
    const toJudge: StorageCandidate[] = [];
    let remaining = 0;
    const isAsked = (c: StorageCandidate): boolean => asked.has(c.id);
    const isOverdue = (c: StorageCandidate): boolean => nowMs - (asked.get(c.id)?.askedAtMs ?? nowMs) >= ASK_WAIT_MS;
    for (const session of sessions) {
      // 一時停止のセッションは、再開するまで候補を集めず、頼まず、判断にも回さない
      if (session.state === "paused") continue;
      const open = ((await deps.facts(session).catch(() => null)) ?? []).filter((c) => !isSettled(c.id, nowMs));
      const found = open.slice(0, CANDIDATES_MAX);
      const rest = open.slice(CANDIDATES_MAX);
      if (session.state === "running") {
        await askSession(
          stage,
          session.session_id,
          found.filter((c) => !isAsked(c)),
          rest.filter((c) => !isAsked(c)).length,
        );
        toJudge.push(...found.filter(isOverdue));
        remaining += rest.filter(isOverdue).length;
      } else {
        // 止まっているセッションは起こさない。目印の無いコンテナと未保存の変更がある作業場所は、そのセッションが動いたときに頼む
        for (const c of found) asked.delete(c.id);
        toJudge.push(...found.filter((c) => !isProtected(c)));
        remaining += rest.filter((c) => !isProtected(c)).length;
      }
    }
    return { toJudge, remaining };
  };

  return {
    tick: async (stage) => {
      if (running) return;
      if (stage === null || stage === "normal") {
        // 満杯の 1 回が終わった。次に注意に入ったら、決まっていない候補はまた頼む
        asked.clear();
        lastCheckAtMs = null;
        return;
      }
      const nowMs = deps.now();
      if (lastCheckAtMs !== null && nowMs - lastCheckAtMs < CHECK_EVERY_MS) return;
      lastCheckAtMs = nowMs;
      running = true;
      try {
        await loadSettled(nowMs);
        const sessions = await deps.sessions();
        const runningIds = new Set(sessions.filter((s) => s.state === "running").map((s) => s.session_id));
        const { toJudge, remaining } = await collect(stage, sessions, nowMs);
        if (toJudge.length > 0 && (lastJudgeAtMs === null || nowMs - lastJudgeAtMs >= JUDGE_EVERY_MS)) {
          lastJudgeAtMs = nowMs;
          const judged = toJudge.slice(0, CANDIDATES_MAX);
          await judgeNow(stage, judged, remaining + toJudge.length - judged.length, runningIds);
        }
      } catch {
        deps.logger.warn("storage_asks_failed", { target: "sessions" });
      } finally {
        running = false;
      }
    },
    receive: async (sessionId, answer) => {
      const a = asked.get(answer.candidate);
      if (a === undefined || a.candidate.session_id !== sessionId) return { result: "refused", reason: "unknown_candidate" };
      asked.delete(answer.candidate);
      settled.set(answer.candidate, deps.now());
      await record({ by: "session", ...target(a.candidate), operation: answer.result, outcome: "recorded", reason: reasonText(answer.reason) });
      return { result: "recorded" };
    },
  };
}

// ---- 候補を集める・操作を行う（PC の Docker） ----

/**
 * セッションのクローンの作業場所（メインの作業ディレクトリのほか）を、1 行ずつ
 * `w<TAB>クローン<TAB>パス<TAB>KB<TAB>変更(0/1)<TAB>未 push(0/1)<TAB>使用(0/1)<TAB>ブランチ` で出す。読めないものは変更あり・未 push とみなす
 */
const WORKTREE_SCRIPT = `for g in ${WORK}/*/.git; do
  [ -e "$g" ] || continue
  c=\${g%/.git}
  git -C "$c" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | while IFS= read -r p; do
    [ "$p" = "$c" ] && continue
    [ -d "$p" ] || continue
    b=$(git -C "$p" symbolic-ref --short -q HEAD 2>/dev/null || true)
    d=1; s=$(git -C "$p" status --porcelain 2>/dev/null) && [ -z "$s" ] && d=0
    u=1; n=$(git -C "$p" rev-list --count HEAD --not --remotes 2>/dev/null) && [ "$n" = 0 ] && u=0
    i=0; for q in /proc/[0-9]*; do case "$(readlink "$q/cwd" 2>/dev/null)/" in "$p"/*) i=1; break;; esac; done
    k=$(du -sk "$p" 2>/dev/null | cut -f1)
    printf 'w\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$c" "$p" "$k" "$d" "$u" "$i" "$b"
  done
done`;

/** 作業場所の行を候補にする */
export function parseWorktrees(sessionId: string, stdout: string): StorageCandidate[] {
  return stdout.split("\n").flatMap((line): StorageCandidate[] => {
    const [tag, clone = "", path = "", kb = "", dirty, unpushed, inUse, branch = ""] = line.split("\t");
    if (tag !== "w" || !clone.startsWith(`${WORK}/`) || !path.startsWith("/")) return [];
    return [
      {
        id: candidateId(sessionId, "worktree", path),
        session_id: sessionId,
        kind: "worktree",
        name: path,
        clone,
        branch,
        bytes: /^\d+$/.test(kb) ? Number(kb) * 1024 : null,
        labeled: true,
        unsaved: dirty !== "0" || unpushed !== "0",
        in_use: inUse === "1",
        issue: null,
      },
    ];
  });
}

/** 作業場所が、NDF が Issue ごとに作る `run/<番号>` のものなら、その Issue が流している中にあるか。衝突を解く間はブランチが外れるので、パスでも見る */
const isFlowing = (c: StorageCandidate, flowing: ReadonlySet<number>): boolean =>
  [/\/run\/(\d+)$/.exec(c.name), /^run\/(\d+)$/.exec(c.branch ?? "")].some((found) => found !== null && flowing.has(Number(found[1])));

/** サイドカーの中のコンテナの行（`ID<TAB>状態<TAB>Issue のラベル`）を候補にする。動いている目印付きのものは NDF の作業中なので候補にしない */
export function parseContainers(sessionId: string, stdout: string): StorageCandidate[] {
  return stdout.split("\n").flatMap((line): StorageCandidate[] => {
    const [id = "", state = "", issue = ""] = line.trim().split("\t");
    if (!/^[0-9a-f]{6,64}$/.test(id)) return [];
    const labeled = issue !== "";
    const inUse = state === "running" || state === "restarting" || state === "paused";
    if (labeled && inUse) return [];
    return [{ id: candidateId(sessionId, "container", id), session_id: sessionId, kind: "container", name: id, bytes: null, labeled, unsaved: false, in_use: inUse, issue: labeled ? issue : null }];
  });
}

export type StorageActionsDeps = {
  docker: CommandRunner;
  machineId: string;
  /** 動いているセッションのコンテナで、セッションの利用者としてコマンドを打つ */
  runnerOf: (sessionId: string, command: string) => CommandRunner;
};

/** 候補を集める・決めた操作を行う、PC の Docker の側 */
export function createStorageActions(deps: StorageActionsDeps): { facts: StorageAsksDeps["facts"]; execute: StorageAsksDeps["execute"] } {
  const run = async (runner: CommandRunner, args: readonly string[], timeoutMs = SHORT_MS): Promise<CommandResult | null> => await runner(args, { timeoutMs }).catch(() => null);
  const activityOf = async (sessionId: string) => await sessionActivity(deps.docker, sessionId, deps.machineId);
  /** サイドカーの中の Docker。打つたびに状態を読み、サイドカーが動いていないか、セッションが一時停止していれば、打たずに `asleep` を返す */
  const inner = (sessionId: string) => async (args: readonly string[], timeoutMs = SHORT_MS): Promise<CommandResult | "asleep" | null> => {
    const { paused, sidecar } = await activityOf(sessionId);
    if (paused !== false || sidecar !== "running") return "asleep";
    return await run(deps.docker, ["exec", sessionNames(sessionId, deps.machineId).sidecar, "docker", "--host", SIDECAR_SOCKET, ...args], timeoutMs);
  };
  /** セッションのコンテナの中の実行。打つたびに状態を読み、動いていないか一時停止していれば、打たずに失敗を返す */
  const inSession =
    (sessionId: string, command: string): CommandRunner =>
    async (args, opts) => {
      const { paused, container } = await activityOf(sessionId);
      return paused === false && container === "running" ? await deps.runnerOf(sessionId, command)(args, opts) : { code: 1, stdout: "", stderr: "" };
    };

  /** 止まっているセッションの作業場所は、作業場所のボリュームを読むだけでマウントした、ネットワークの無い一時のコンテナで読む。セッションは起こさない */
  const stoppedWorktrees = async (sessionId: string): Promise<string | null> => {
    const names = sessionNames(sessionId, deps.machineId);
    const image = await containerImage(deps.docker, names.container, SHORT_MS);
    if (image === null) return null;
    const result = await run(
      deps.docker,
      [
        "run",
        "--rm",
        "--label",
        `${LABEL}.machine=${deps.machineId}`,
        "--label",
        `${LABEL}.role=cleanup`,
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--mount",
        `type=volume,src=${names.work},dst=${WORK},readonly`,
        ...["GIT_OPTIONAL_LOCKS=0", "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=*"].flatMap((env) => ["--env", env]),
        "--entrypoint",
        "sh",
        image,
        "-c",
        WORKTREE_SCRIPT,
      ],
      10 * MINUTE_MS,
    );
    return result?.code === 0 ? result.stdout : null;
  };

  const buildCache = async (sessionId: string): Promise<StorageCandidate | null> => {
    const df = await inner(sessionId)(["system", "df", "--format", "{{.Type}}\t{{.Size}}"]);
    const size = df !== "asleep" && df?.code === 0 ? df.stdout.split("\n").find((line) => line.startsWith("Build Cache\t"))?.split("\t")[1] : undefined;
    if (size === undefined) return null;
    const bytes = parseDockerSize(size);
    // 空のキャッシュは、消しても空きが増えない
    if (bytes === 0) return null;
    return { id: candidateId(sessionId, "build_cache", "build_cache"), session_id: sessionId, kind: "build_cache", name: "build_cache", bytes, labeled: true, unsaved: false, in_use: false, issue: null };
  };

  /**
   * 動いているセッションの作業場所のうち、`ndf run` が流していないもの。読めなければ null。
   * 実行の状態は、時間のかかる作業場所の読み取りの後に読み、その間に流し始めたものも除く
   */
  const idleWorktrees = async (sessionId: string): Promise<StorageCandidate[] | null> => {
    const sh = inSession(sessionId, "sh");
    const listed = await run(sh, ["-c", WORKTREE_SCRIPT], 10 * MINUTE_MS);
    if (listed?.code !== 0) return null;
    const found = parseWorktrees(sessionId, listed.stdout);
    const clones = [...new Set(found.flatMap((c) => c.clone ?? []))];
    const flowing = new Map(await Promise.all(clones.map(async (clone) => [clone, await readFlowingIssues(sh, clone)] as const)));
    return found.flatMap((c): StorageCandidate[] => {
      const issues = flowing.get(c.clone ?? "") ?? null;
      if (issues === null) return [{ ...c, run_unread: true }];
      return isFlowing(c, issues) ? [] : [c];
    });
  };

  const facts: StorageAsksDeps["facts"] = async (session) => {
    // 一覧では止まっているか動いているセッションでも、今は一時停止していることがある
    if ((await activityOf(session.session_id)).paused === true) return null;
    const found: StorageCandidate[] = [];
    if (session.state === "running") {
      found.push(...((await idleWorktrees(session.session_id)) ?? []));
      const ps = await inner(session.session_id)(["ps", "--all", "--format", `{{.ID}}\t{{.State}}\t{{.Label "${ISSUE_LABEL}"}}`]);
      if (ps !== "asleep" && ps?.code === 0) found.push(...parseContainers(session.session_id, ps.stdout));
      const cache = await buildCache(session.session_id);
      if (cache !== null) found.push(cache);
    } else {
      // 止まっているセッションでは `ndf run` のプロセスも止まっているので、実行の状態を読まない。作業場所を消す操作も選べない
      const listed = await stoppedWorktrees(session.session_id);
      if (listed !== null) found.push(...parseWorktrees(session.session_id, listed));
    }
    // 集める間に一時停止したセッションは、読みかけの事実で頼まず、判断にも回さない
    return (await activityOf(session.session_id)).paused === true ? null : found;
  };

  const pruneBuildCache = async (c: StorageCandidate): Promise<ActionOutcome> => {
    const pruned = await inner(c.session_id)(["builder", "prune", "--force"], 10 * MINUTE_MS);
    if (pruned === "asleep") return "changed";
    return pruned?.code === 0 ? "done" : "failed";
  };

  const removeTestContainer = async (c: StorageCandidate): Promise<ActionOutcome> => {
    const now = await inner(c.session_id)(["container", "inspect", "--format", `{{.State.Running}}\t{{index .Config.Labels "${ISSUE_LABEL}"}}`, c.name]);
    if (now === "asleep") return "changed";
    const [isRunning, issue = ""] = (now?.stdout.trim() ?? "").split("\t");
    if (now?.code !== 0 || isRunning !== "false" || issue === "") return "changed";
    // --force を付けないので、消す直前に動き出したものは Docker が断る
    const removed = await inner(c.session_id)(["rm", c.name]);
    if (removed === "asleep") return "changed";
    return removed?.code === 0 ? "done" : "failed";
  };

  // 作業場所: 読み直して、まだ変更も使うプロセスも無く、`ndf run` が流していないと分かるときだけ、セッションの git で消す。--force を付けないので、変更があれば git が断る
  const removeWorktree = async (c: StorageCandidate): Promise<ActionOutcome> => {
    if (c.clone === undefined) return "changed";
    const now = (await idleWorktrees(c.session_id))?.find((w) => w.name === c.name);
    if (now === undefined || now.unsaved || now.in_use || now.run_unread === true) return "changed";
    return (await run(inSession(c.session_id, "git"), ["-C", c.clone, "worktree", "remove", c.name], 10 * MINUTE_MS))?.code === 0 ? "done" : "failed";
  };

  const actions: Readonly<Record<Parameters<StorageAsksDeps["execute"]>[1], (c: StorageCandidate) => Promise<ActionOutcome>>> = {
    prune_build_cache: pruneBuildCache,
    remove_test_container: removeTestContainer,
    remove_worktree: removeWorktree,
  };
  const execute: StorageAsksDeps["execute"] = async (c, operation) => {
    const outcome = await actions[operation](c);
    // 打つ直前か打っている間に一時停止したものは、失敗として残さない
    return outcome === "failed" && (await activityOf(c.session_id)).paused === true ? "changed" : outcome;
  };

  return { facts, execute };
}

// ---- 片付けの判断のコンテナ ----

export type JudgeRunnerDeps = {
  docker: CommandRunner;
  machineId: string;
  /** Claude Code の入ったイメージ（セッションのイメージ）。無ければ null */
  image: () => Promise<string | null>;
};

/** 判断のコンテナの名前と、Claude の access token だけを置く一時のボリュームの名前 */
export const judgeNames = (machineId: string) => ({ container: `nd-storage-judge-${machineId.slice(-12)}`, volume: `nd-storage-judge-${machineId.slice(-12)}` });

/**
 * 期限が判断の時間より先まで残る Claude のアカウントを 1 つ選び、access token だけを取り出す。無ければ 3 で終わる。
 * refresh token は出さない。判断のコンテナが更新すると、認証ボリュームに残る元の refresh token が使用済みになり、セッションのログインが切れる
 */
const ACCESS_TOKEN_SCRIPT = `umask 077
for f in /auth/*/.credentials.json; do
  t=$(jq -er '.claudeAiOauth | select((.expiresAt | type) == "number" and .expiresAt > now * 1000 + ${JUDGE_TIMEOUT_MS + 5 * MINUTE_MS}) | .accessToken | strings | select(. != "")' "$f" 2>/dev/null) || continue
  printf '%s' "$t" > /judge/access-token && chmod 444 /judge/access-token && exit 0
  exit 1
done
exit 3`;

/** 判断のコンテナの引数。Docker のソケット・セッションのボリューム・会話の記録・シークレット・GitHub の token を渡さず、ツールを 1 つも許さない */
export function judgeArgs(machineId: string, image: string): string[] {
  const names = judgeNames(machineId);
  return [
    "run",
    "--rm",
    "--interactive",
    "--name",
    names.container,
    "--label",
    `${LABEL}.machine=${machineId}`,
    "--label",
    `${LABEL}.role=storage-judge`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,size=64m",
    "--mount",
    `type=volume,src=${names.volume},dst=/judge,readonly`,
    "--env",
    "HOME=/tmp",
    "--entrypoint",
    "sh",
    image,
    "-c",
    `CLAUDE_CODE_OAUTH_TOKEN=$(cat /judge/access-token) && export CLAUDE_CODE_OAUTH_TOKEN && mkdir -p /tmp/claude && CLAUDE_CONFIG_DIR=/tmp/claude exec ${CLAUDE_BIN} -p --tools "" --strict-mcp-config --no-session-persistence --output-format text`,
  ];
}

/**
 * 判断のコンテナを起こし、指示を標準入力で渡して AI の出力を返す。認証ボリュームからは Claude のアカウント 1 つの access token だけを、
 * ネットワークの無い一時のコンテナで一時のボリュームに取り出して渡す（refresh token と会話の記録は渡さない）。期限の残る access token が無ければ起こさない。終わったら一時のボリュームを消す
 */
export function createJudgeRunner(deps: JudgeRunnerDeps): (prompt: string) => Promise<string | null> {
  const run = async (args: readonly string[], opts: { timeoutMs: number; input?: string }): Promise<CommandResult | null> => await deps.docker(args, opts).catch(() => null);
  return async (prompt) => {
    const image = await deps.image();
    if (image === null) return null;
    const names = judgeNames(deps.machineId);
    const auth = sessionNames("", deps.machineId).auth;
    await run(["rm", "--force", names.container], { timeoutMs: SHORT_MS });
    await run(["volume", "rm", "--force", names.volume], { timeoutMs: SHORT_MS });
    try {
      const copied = await run(
        [
          "run",
          "--rm",
          "--label",
          `${LABEL}.machine=${deps.machineId}`,
          "--label",
          `${LABEL}.role=storage-judge`,
          "--network",
          "none",
          "--user",
          "0",
          "--mount",
          `type=volume,src=${auth},dst=/auth,volume-subpath=${CLAUDE_ACCOUNTS},readonly`,
          "--mount",
          `type=volume,src=${names.volume},dst=/judge`,
          "--entrypoint",
          "sh",
          image,
          "-c",
          ACCESS_TOKEN_SCRIPT,
        ],
        { timeoutMs: SHORT_MS },
      );
      if (copied?.code !== 0) return null;
      const answered = await run(judgeArgs(deps.machineId, image), { timeoutMs: JUDGE_TIMEOUT_MS, input: prompt });
      return answered?.code === 0 ? answered.stdout : null;
    } finally {
      await run(["rm", "--force", names.container], { timeoutMs: SHORT_MS });
      await run(["volume", "rm", "--force", names.volume], { timeoutMs: SHORT_MS });
    }
  };
}

// ---- セッションの返し（コンテナの中の nd-storage と、nd ランタイムの側） ----

const USAGE = `使い方:
  nd-storage removed <候補> --reason <理由>
      nd-factory の片付けの依頼の候補を消した
  nd-storage kept <候補> --reason <理由>
      残した（未コミットか未 push の変更がある・使っている・作業中など）
  <候補> は、片付けの依頼の文に書かれた st- で始まる名前`;

/**
 * `nd-storage removed|kept`。共有の場所へ返しを書き、nd ランタイムが書き戻す結果を待って出す。
 * 終了コード: 0 受けた・1 断られたか届かなかった・2 引数の誤り
 */
export async function ndStorageCommand(args: readonly string[], io: Io, deps: RelayWait & { relayRoot?: string } = {}): Promise<number> {
  let parsed: { positionals: string[]; reason: string | undefined };
  try {
    const { positionals, values } = parseArgs({ args: [...args], options: { reason: { type: "string" } }, allowPositionals: true, strict: true });
    parsed = { positionals, reason: values.reason };
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(USAGE);
    return 2;
  }
  const [action, candidate, ...rest] = parsed.positionals;
  const item = answerRequest.safeParse({ request_id: newIdempotencyKey(createClock()), candidate, result: action, reason: parsed.reason });
  if (rest.length > 0 || !item.success) {
    io.err(USAGE);
    return 2;
  }
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-storage は、セッションのコンテナの中で実行します");
    return 1;
  }
  const outcome = await relayAndWait(join(place.dir, ANSWERS_DIR), item.data, answerOutcome, deps);
  if (outcome === null) {
    io.err(NOT_DELIVERED);
    return 1;
  }
  if (outcome.result === "refused") {
    io.err(`${item.data.candidate} は、このセッションへの片付けの依頼の候補にありません（もう決まったか、依頼の前の名前です）`);
    return 1;
  }
  io.out("返しを受けました");
  return 0;
}

/** 読んだもののうち、まだ結果の無い返し */
export function storageAnswersOf(reading: RelayReading): AnswerRequest[] {
  return relayRequestsOf(reading, ANSWERS_DIR, answerRequest);
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeStorageOutcome(jobs: RelayResultJobs, sessionId: string, requestId: string, outcome: AnswerOutcome): Promise<boolean> {
  return await jobs.write_relay_result({ session_id: sessionId, dir: ANSWERS_DIR, request_id: requestId, outcome });
}
