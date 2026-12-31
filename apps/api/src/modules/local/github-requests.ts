import type { GithubAsk, GithubAskResult, GithubCheck, GithubRequestsRequest, GithubRequestsResponse, GithubSend, GithubSendResult } from "@nd-factory/contracts/machine-endpoint";
import { GITHUB_ASK_BATCH_MAX, GITHUB_ASK_CAUSES, githubAskResult } from "@nd-factory/contracts/machine-endpoint";
import type { RefusalCause } from "@nd-factory/contracts/refusal";
import { GITHUB_REQUEST_TTL_SECONDS, type GithubPublication, githubRequestCodec, githubRequestKey, type GithubRequestRow, type GithubVisibility, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { handoverFindings } from "@nd-factory/core/handover-check";
import type { Id } from "@nd-factory/core/ids";
import { mayExist, readingOf } from "@nd-factory/core/reading";
import { supportsFeature } from "../machines/features.ts";
import { checkRequest, type Refusal } from "../machines/refusals.ts";
import { load, loadAll, workRepositoryNameOf } from "../projects/rows.ts";
import { isMissionRow, readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachineLoosely, ownSession } from "./inputs.ts";
import { type AskAudit, askConversationWrites, conversationOf } from "./queue-asks.ts";
import { isExpired, type ListedSessionRow, readSessions } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// ミッションのセッションが GitHub へ書く前の、本人への依頼と答え（#1597。docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）。
// 依頼を作るのはマシンの仲立ちだけ、答えるのは持ち主本人のログインだけ（I39・I44）。公開の文は、本人が読んで送った文をそのまま 1 回だけマシンへ渡す。
// 文と宛先の名前は、ログにも操作の記録にも出さない。記録に残す宛先は GitHub のリポジトリの数値の ID だけ

/** セッション 1 つで、本人が答えられる依頼の数。超えた依頼は待たせる。読んだ文の指示が依頼を積んでも、本人の会話が埋まらないようにする */
export const GITHUB_OPEN_ASKS_MAX = 20;
/** 出した結果がこの長さ届かなければ、GitHub に出ているかを nd ランタイムに探させる（ミリ秒） */
const SEND_CHECK_MS = 60_000;
/** 出した結果がこの長さ届かなければ、出せたか分からないとフロントに出す（ミリ秒）。送り直さない */
const SEND_UNKNOWN_MS = 10 * 60_000;

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
const refuse = (reason: string): HandlerOutput => ({ result: { ok: false, status: 409, reason }, writes: [] });

const readRequests = async (db: Db, machineId: string, nowMs: number, sessionId?: string): Promise<GithubRequestRow[]> =>
  (await loadAll<GithubRequestRow>(db, githubRequestCodec, `MACHINE#${machineId}`, sessionId === undefined ? "GITHUB#" : `GITHUB#${sessionId}#`, "local")).map((l) => l.row).filter((row) => !isExpired(row.expire_at, nowMs));

/** 期限の内の依頼 1 件。無ければ null */
async function readRequest(db: Db, machineId: GithubRequestRow["machine_id"], sessionId: GithubRequestRow["session_id"], requestId: string, nowMs: number): Promise<GithubRequestRow | null> {
  const row = (await load<GithubRequestRow>(db, githubRequestCodec, githubRequestKey({ machine_id: machineId, session_id: sessionId, request_id: requestId }), "local"))?.row ?? null;
  return row === null || isExpired(row.expire_at, nowMs) ? null : row;
}

/** セッションの答えていない依頼を、古い順に並べる */
const askedOf = (rows: readonly GithubRequestRow[], sessionId: string): GithubRequestRow[] =>
  rows.filter((row) => row.session_id === sessionId && row.state === "asked").sort((a, b) => a.created_at.localeCompare(b.created_at) || a.request_id.localeCompare(b.request_id));

/** 答えていない依頼のうち、上限を超えて待たせているか。印を行に残さず並びから決めるので、前の依頼に答えるか期限が切れると、何も書かずに答えられるようになる */
const isHeld = (rows: readonly GithubRequestRow[], row: Pick<GithubRequestRow, "session_id" | "request_id">): boolean =>
  askedOf(rows, row.session_id).findIndex(({ request_id }) => request_id === row.request_id) >= GITHUB_OPEN_ASKS_MAX;

type Shown = Pick<GithubRequestRow, "state" | "problem" | "updated_at">;
const shownState = (row: GithubRequestRow, nowMs: number): Shown =>
  row.state === "sending" && nowMs - Date.parse(row.updated_at) >= SEND_UNKNOWN_MS ? { state: "failed", problem: "unknown", updated_at: row.updated_at } : { state: row.state, problem: row.problem, updated_at: row.updated_at };

const viewOf = (row: GithubRequestRow, nowMs: number) => ({
  machine_id: row.machine_id,
  session_id: row.session_id,
  request_id: row.request_id,
  repository: row.repository,
  visibility: row.visibility,
  publication: row.publication,
  url: row.url,
  created_at: row.created_at,
  dismissed: row.dismissed === true,
  ...shownState(row, nowMs),
});

type Change = { readonly next: GithubRequestRow; readonly write: TransactItem };

/** 依頼を進める。書くたびに、残す長さを今から数え直す */
const change = (row: GithubRequestRow, set: Partial<GithubRequestRow>, nowMs: number): Change =>
  patchRow(row, { ...set, updated_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + GITHUB_REQUEST_TTL_SECONDS });

/** 読んだ版を条件に、渡した列だけを書き換える。undefined の列は消す */
function patchRow(row: GithubRequestRow, patch: Partial<GithubRequestRow>): Change {
  const write: TransactItem = {
    table: "local",
    op: "update",
    key: githubRequestKey(row),
    update: [...Object.entries(patch).map(([path, value]) => (value === undefined ? { kind: "remove" as const, path } : { kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
    condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
    onConflict: "state_mismatch",
  };
  return { next: { ...row, ...patch, version: row.version + 1 }, write };
}

const listHandler: Handler = async (raw, ctx) => {
  const own = await ownSession(ctx, raw as { readonly machine_id: string; readonly session_id: string }, ownMachineLoosely);
  if (own === null) return EMPTY_LIST;
  const nowMs = ctx.clock.epochMs();
  const rows = await readRequests(ctx.db, own.machine.machine_id, nowMs, own.sessionId);
  const items = rows.filter((row) => !isHeld(rows, row)).sort((a, b) => b.created_at.localeCompare(a.created_at) || b.request_id.localeCompare(a.request_id)).map((row) => viewOf(row, nowMs));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

type Answer = { readonly machine_id: string; readonly session_id: string; readonly request_id: string; readonly decision: "allow" | "deny" | "posted" | "not_posted"; readonly read: { readonly visibility: GithubVisibility; readonly publication: GithubPublication } | null };

/** 同じ宛先（新しい Issue か、同じ番号へのコメントか）の文か */
const isSamePlace = (a: GithubPublication, b: GithubPublication): boolean => a.action === b.action && (a.action !== "comment" || b.action !== "comment" || a.number === b.number);

/** 公開の文を出してよいか。だめなら断る理由。本人が読んだ公開の範囲と宛先が依頼と同じで、ndf-home の手掛かりと秘密の形が無いときだけ通す */
async function publicationRefusal(db: Db, userId: string, row: GithubRequestRow, read: Answer["read"]): Promise<"read_changed" | "publication_blocked" | null> {
  if (row.publication === null || read === null || read.visibility !== row.visibility || !isSamePlace(read.publication, row.publication)) return "read_changed";
  const { publication } = read;
  const workRepository = (await workRepositoryNameOf(db, userId)) ?? (await readContainer(db, row.machine_id, row.session_id))?.repository;
  // ndf-home が分からなければ、その手掛かりが無いと確かめられないので出さない
  if (workRepository === undefined) return "publication_blocked";
  const issue = { title: publication.action === "issue" ? publication.title : "", body: publication.body };
  const findings = handoverFindings({ issues: [issue], mvv: null }, { workRepository, paths: [] });
  return findings.blocked.length > 0 ? "publication_blocked" : null;
}

/** 答えの後の状態。今の状態では答えられなければ null */
function answeredState(row: GithubRequestRow, decision: Answer["decision"], nowMs: number): "allowed" | "denied" | "sent" | "asked" | null {
  if (decision === "allow" || decision === "deny") return row.state === "asked" || row.state === "allowed" || row.state === "denied" ? (decision === "allow" ? "allowed" : "denied") : null;
  // 出せたか分からない文だけに、確かめた結果を受ける。出たと分かった後の posted の押し直しは、何も変えない
  if (decision === "posted" && row.state === "sent") return "sent";
  return shownState(row, nowMs).problem !== "unknown" ? null : decision === "posted" ? "sent" : "asked";
}
/** 答えを操作の記録に残す結果 */
const ANSWER_OUTCOMES = { allow: "allowed", deny: "denied", posted: "done", not_posted: "failed" } as const;

/** 答えと閉じる操作が当たる依頼。操作の表の human_only に加えて、ここでも委任を断つ（I39）。無ければ null */
async function ownRequest(ctx: HandlerContext, item: Pick<Answer, "machine_id" | "session_id" | "request_id">) {
  const own = ctx.principal.kind === "human" ? await ownSession(ctx, item) : null;
  if (own === null) return null;
  const nowMs = ctx.clock.epochMs();
  const row = await readRequest(ctx.db, own.machine.machine_id, own.sessionId, item.request_id, nowMs);
  return row === null ? null : { machine: own.machine, row, nowMs };
}

const answerHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Answer;
    const own = await ownRequest(ctx, item);
    if (own === null) return NOT_FOUND;
    const { machine, row, nowMs } = own;
    const state = answeredState(row, item.decision, nowMs);
    if (state === null) return refuse("state_mismatch");
    // 待たせている依頼は一覧に出していないので、本人が読んだ答えではない
    if (row.state === "asked" && isHeld(await readRequests(ctx.db, row.machine_id, nowMs, row.session_id), row)) return refuse("state_mismatch");
    if (row.publication === null && item.read !== null) return refuse("read_changed");
    if (row.publication !== null && state === "allowed") {
      const reason = await publicationRefusal(ctx.db, machine.user_id, row, item.read);
      if (reason !== null) return refuse(reason);
    }
    // 許可の行と出した文は、同じ答えなら何も変えない。ほかの公開の文は、直した文を受けるために書き直す
    if (row.state === state && (row.publication === null || state === "sent")) return { result: { ok: true, item: viewOf(row, nowMs) }, writes: [] };
    const publication = state === "allowed" && item.read !== null ? item.read.publication : row.publication;
    // 閉じた印も外す。残すと、もう一度出した文が出せなかったときに、会話の末尾に出ない
    const { next, write } = change(row, { state, publication, delivered: false, problem: null, dismissed: undefined }, nowMs);
    return {
      result: { ok: true, item: viewOf(next, nowMs) },
      writes: [write],
      auditGithub: { repository_id: row.repository_id, kind: row.publication === null ? "grant" : "publication", outcome: ANSWER_OUTCOMES[item.decision] },
      afterCommit: async () => void (await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "wake", machineId: machine.machine_id })),
    };
  };

const dismissHandler: Handler = async (raw, ctx) => {
  const own = await ownRequest(ctx, raw as Pick<Answer, "machine_id" | "session_id" | "request_id">);
  if (own === null) return NOT_FOUND;
  const { row, nowMs } = own;
  if (shownState(row, nowMs).state !== "failed") return refuse("state_mismatch");
  if (row.dismissed === true) return { result: { ok: true, item: viewOf(row, nowMs) }, writes: [] };
  // updated_at は変えない。残す長さが延び、結果の届かない文が送信中に戻って見えるため
  const { next, write } = patchRow(row, { dismissed: true });
  return { result: { ok: true, item: viewOf(next, nowMs) }, writes: [write] };
};

export const githubRequestHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "github_requests.list": listHandler,
  "github_requests.answer": answerHandler(deps),
  "github_requests.dismiss": dismissHandler,
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** マシンの、照合と使える機能の判定に要る列 */
type Asking = Pick<MachineRow, "machine_id" | "runtime_version" | "runtime_features">;

// 渡していない sent は、本人が GitHub で確かめて「出ていた」と答えた文
const isUndelivered = (row: GithubRequestRow): boolean => !row.delivered && (row.state === "allowed" || row.state === "denied" || row.state === "sent");
/** 渡した文の結果が届かず、GitHub で探させるか */
const isLost = (row: GithubRequestRow, nowMs: number): boolean => row.state === "sending" && nowMs - Date.parse(row.updated_at) >= SEND_CHECK_MS;

/** まだマシンへ渡していない答えか、GitHub で探させる文があるか。読めなければ、あるものとして読みに行かせる */
export async function hasGithubRequests(db: Db, machine: Asking, nowMs: number): Promise<boolean> {
  const canCheck = supportsFeature(machine, "github_check");
  return mayExist(await readingOf(async () => (await readRequests(db, machine.machine_id, nowMs)).find((row) => isUndelivered(row) || (canCheck && isLost(row, nowMs)))));
}

/** 会話へ結果を知らせるのに要るもの */
export type GithubNotice = { readonly clock: Clock; readonly audit: AskAudit };

const isPublic = (row: GithubRequestRow): boolean => row.publication !== null;

/** 会話へ送る 1 行。公開の文の中身は書かない */
function githubNoticeText(row: GithubRequestRow): string {
  if (!isPublic(row)) {
    return row.state === "allowed"
      ? `持ち主が ${row.repository} への書き込みを、このセッションの間だけ許可しました。既定のブランチへの push とマージはできません。止まっていた書き込みを、もう一度実行してください。`
      : `持ち主が ${row.repository} への書き込みを許可しませんでした。同じ書き込みを頼み直さず、ほかの進め方を持ち主と相談してください。`;
  }
  if (row.state === "sent") return `持ち主が読んで確定した文を、${row.repository} へ出しました。${row.url ?? ""}`;
  if (row.state === "denied") return `持ち主が ${row.repository} へ文を出すのを断りました。同じ文を頼み直さず、持ち主と相談してください。`;
  if (row.problem === "repository_changed") return `${row.repository} の公開の範囲か宛先が、持ち主が読んだときから変わったので、文を出しませんでした。`;
  if (row.problem === "unknown") return `${row.repository} へ文を出せたかを確かめられませんでした。持ち主がフロントで確かめるので、同じ文を頼み直さないでください。`;
  return `${row.repository} へ文を出せませんでした。GitHub が受け付けなかった理由を持ち主と確かめてから、頼み直してください。`;
}

const samePublication = (a: GithubPublication | null, b: GithubPublication | null): boolean => (a === null || b === null ? a === b : isSamePlace(a, b) && a.body === b.body && (a.action !== "issue" || b.action !== "issue" || a.title === b.title));

/** もう同じことを頼んでいるか。断った依頼も数え、同じことを頼み直させない（許可は、フロントで許可に替えられる）。出せなかった文だけ頼み直せる。出せたか分からない文は、本人が確かめるまで頼み直させない */
const isAsked = (rows: readonly GithubRequestRow[], ask: GithubAsk): boolean =>
  rows.some((row) => row.session_id === ask.session_id && row.repository_id === ask.repository_id && (row.state !== "failed" || row.problem === "unknown") && samePublication(row.publication, ask.publication));

/** 依頼を受けるセッション。動いているミッションのセッションだけ */
const isMission = (row: SessionContainerRow): boolean => isMissionRow(row) && row.state === "running";

const sendOf = ({ session_id, request_id, repository, repository_id, visibility }: GithubRequestRow, publication: GithubPublication): GithubSend => ({ session_id, request_id, repository, repository_id, visibility, publication });

/** 依頼と、出した結果を行に書き、答えを渡す。grants は今効いている許可の全部、publications は初めて渡す、本人が確定した文、checks は結果が届かず GitHub で探させる文、ask_results は断ったか待たせている依頼 */
export async function githubRequestsUpdate(db: Db, machine: Asking, request: GithubRequestsRequest, nowMs: number, notice: GithubNotice): Promise<Omit<GithubRequestsResponse, "request_interval_seconds">> {
  const machineId = machine.machine_id as Id<"mch">;
  const rows = await readRequests(db, machineId, nowMs);
  const sessions = await readSessions(db, machineId);
  const askResults = await receiveAsks(db, machine, request.asks, rows, nowMs);
  const write = (row: GithubRequestRow, set: Partial<GithubRequestRow>): Promise<GithubRequestRow | null> => settle(db, { machineId, sessions, notice, nowMs }, row, set);
  for (const result of request.results) await recordResult(rows, result, write);
  // 読むだけなので、結果が届くまで何度渡してもよい
  const checks: GithubCheck[] = supportsFeature(machine, "github_check") ? rows.flatMap((row) => (isLost(row, nowMs) && row.publication !== null ? [{ ...sendOf(row, row.publication), since: row.updated_at }] : [])).slice(0, GITHUB_ASK_BATCH_MAX) : [];
  const publications: GithubSend[] = [];
  for (const [at, row] of rows.entries()) {
    if (!isUndelivered(row) || (row.state === "allowed" && isPublic(row) && publications.length >= GITHUB_ASK_BATCH_MAX)) continue;
    // 渡した印を先に書く。応答が届かなくても渡し直さないので、同じ文が 2 回出ない
    const next = await write(row, { delivered: true, ...(row.state === "allowed" && isPublic(row) ? { state: "sending" as const } : {}) });
    if (next === null) continue;
    rows[at] = next;
    if (next.state === "sending" && next.publication !== null) publications.push(sendOf(next, next.publication));
  }
  return { grants: rows.filter((row) => row.state === "allowed" && !isPublic(row)).map(({ session_id, repository_id }) => ({ session_id, repository_id })), publications, ...(checks.length === 0 ? {} : { checks }), ...(askResults.length === 0 ? {} : { ask_results: askResults }) };
}

/** 送り直された依頼か。応答が届かなかったときの送り直しは、断らずに今の状態を返す */
const isResent = (rows: readonly GithubRequestRow[], ask: GithubAsk): boolean => rows.some((row) => row.session_id === ask.session_id && row.request_id === ask.request_id && row.repository_id === ask.repository_id);

/** 見てよいセッションの依頼を断る理由。受けるなら null */
function askRefusal(rows: readonly GithubRequestRow[], ask: GithubAsk, container: SessionContainerRow): RefusalCause | null {
  if (!isMission(container)) return GITHUB_ASK_CAUSES.session_closed;
  if (isResent(rows, ask)) return null;
  // private でない宛先へは、許可では書けない。private の宛先へは、文の確定では出さない
  if ((ask.visibility === "private") !== (ask.publication === null)) return GITHUB_ASK_CAUSES.visibility_mismatch;
  return isAsked(rows, ask) ? GITHUB_ASK_CAUSES.already_asked : null;
}

/** 依頼を受けて行（rows）に足し、断ったものと待たせているものの結果を返す。新しい形を読める印を知らせない版には、どちらも返さない */
async function receiveAsks(db: Db, machine: Asking, asks: readonly GithubAsk[], rows: GithubRequestRow[], nowMs: number): Promise<GithubAskResult[]> {
  const refused = new Map<GithubAsk, Refusal | { readonly result: "closed" }>();
  for (const ask of asks) {
    const { answer } = await checkRequest({
      read: () => readContainer(db, machine.machine_id, ask.session_id),
      canSee: (container) => container.machine_id === machine.machine_id,
      judge: async (container) => {
        const cause = askRefusal(rows, ask, container);
        if (cause !== null || isResent(rows, ask)) return cause;
        const created = await createAsk(db, machine.machine_id, ask, nowMs);
        if (created === null) return GITHUB_ASK_CAUSES.already_asked;
        rows.push(created);
        return null;
      },
    });
    if (answer !== null) refused.set(ask, answer);
  }
  if (!supportsFeature(machine, "refusal_result")) return [];
  // 待たせているかは、この要求の依頼がすべて並んでから決める
  return asks.flatMap((ask) => {
    const { result, reason, next } = GITHUB_ASK_CAUSES.asks_full;
    const held = { result, reason: reason.code, next, detail: { now: askedOf(rows, ask.session_id).length, limit: GITHUB_OPEN_ASKS_MAX, unit: "items" } };
    const answer = refused.get(ask) ?? (isHeld(rows, ask) ? held : null);
    return answer === null ? [] : [githubAskResult.parse({ session_id: ask.session_id, request_id: ask.request_id, ...answer })];
  });
}

async function createAsk(db: Db, machineId: string, ask: GithubAsk, nowMs: number): Promise<GithubRequestRow | null> {
  const now = new Date(nowMs).toISOString();
  const row: Omit<GithubRequestRow, "incarnation" | "schema_version"> = { version: 1, machine_id: machineId as GithubRequestRow["machine_id"], ...ask, state: "asked", delivered: false, url: null, problem: null, created_at: now, updated_at: now, expire_at: Math.floor(nowMs / 1000) + GITHUB_REQUEST_TTL_SECONDS };
  const item = rowToCreate(githubRequestCodec, row);
  // 同じ ID の行があれば作らない
  return (await writeAtomically(db, [putIfAbsent({ table: "local", item, onConflict: "fail" })])).ok ? (item as unknown as GithubRequestRow) : null;
}

async function recordResult(rows: GithubRequestRow[], result: GithubSendResult, write: (row: GithubRequestRow, set: Partial<GithubRequestRow>) => Promise<GithubRequestRow | null>): Promise<void> {
  const at = rows.findIndex((row) => row.session_id === result.session_id && row.request_id === result.request_id && row.state === "sending");
  const row = rows[at];
  if (row === undefined) return;
  rows[at] = (await write(row, { state: result.problem === null ? "sent" : "failed", url: result.url, problem: result.problem })) ?? row;
}

type Settling = { readonly machineId: Id<"mch">; readonly sessions: readonly ListedSessionRow[]; readonly notice: GithubNotice; readonly nowMs: number };

/** 行を書き換え、決まったことを会話へ 1 行で知らせる。並んだ答えに外れたら null（次の回に渡す） */
async function settle(db: Db, { machineId, sessions, notice, nowMs }: Settling, row: GithubRequestRow, set: Partial<GithubRequestRow>): Promise<GithubRequestRow | null> {
  const { next, write } = change(row, set, nowMs);
  const container = next.state === "sending" ? null : await readContainer(db, machineId, next.session_id);
  const conversation = container === null ? null : conversationOf(container, sessions, nowMs);
  const told = conversation === null ? [] : askConversationWrites({ machineId, conversation, text: githubNoticeText(next), origin: "github_request", clock: notice.clock, audit: notice.audit });
  return (await writeAtomically(db, [write, ...told])).ok ? next : null;
}
