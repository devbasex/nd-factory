import { SESSION_EDITORS_MAX, type SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { readRow } from "@nd-factory/contracts/row-codec";
import { isPausedContainer, type MachineRow, SESSION_EDITOR_PREFIX, sessionContainerKey, sessionEditorCodec, sessionEditorKey, type SessionContainerRow, type SessionEditorRow } from "@nd-factory/contracts/rows/local";
import { isSelf, type SelfPrincipal } from "@nd-factory/core/auth";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS, type EditorStore } from "@nd-factory/core/editor-tickets";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { newEditorTicket } from "../editors/tickets.ts";
import { supportsFeature } from "../machines/features.ts";
import { stateOf } from "../machines/limits.ts";
import { allowedRepository, readContainer } from "./containers.ts";
import { hiddenContainers, readContainers } from "./consultations.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine } from "./inputs.ts";
import { isMoveOn } from "./session-carries.ts";
import { keepTerminals } from "./terminal-rows.ts";
import { type ConnectionApi, wakeMachines } from "./wake.ts";

// セッションのエディター（docs/nd-factory/detail/session-editor.md の「セッションのエディター」）の、API の側。
// 開く操作はブラウザー用の接続チケットだけを作って返し、nd ランタイム用のチケットは、nd ランタイムが指示を受け取るときに作って渡す。
// どちらのチケットも、チケットの表に SHA-256 の要約値だけを置く。表 local の行（MACHINE#<マシン> / EDITOR#<エディター>）は、
// まだ nd ランタイムへ渡していないかと、切るときにマシン・セッション・チームから開いているエディターを引くためだけに持つ

/** 中継の設置。環境変数がそろわない設置（中継を作る前のスタック）と、テストで渡さないときは無く、開く操作は editors_unavailable で断る */
export type EditorAccess = {
  readonly store: EditorStore;
  /** 中継の API の接続の管理（DeleteConnection） */
  readonly relay: ConnectionApi;
  /** 中継の WebSocket の URL（wss://…/<ステージ>） */
  readonly relayUrl: string;
};

// 表 local の行は、結んだ接続の期限の後に消える。期限を延ばす操作（session_editors.extend）は、行の期限も同じだけ延ばす
const ROW_GRACE_SECONDS = 3_600;
/** 今から延ばした中継の期限に合わせた、表 local の行の期限（秒） */
export const linkRowExpiry = (nowMs: number): number => Math.ceil((nowMs + EDITOR_LINK_TTL_MS) / 1000) + ROW_GRACE_SECONDS;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");

/** マシンの、開いたエディターの行 */
export async function readEditors(db: Db, machineId: string): Promise<SessionEditorRow[]> {
  const rows: SessionEditorRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: `MACHINE#${machineId}` }, sort: { column: "sk", op: "begins_with", value: SESSION_EDITOR_PREFIX } }, { consistent: true, startKey });
    for (const raw of page.items) {
      const read = readRow(sessionEditorCodec, raw);
      if (read.ok) rows.push(read.row);
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return rows;
}

/** チケットの表の行を閉じ、中継の両方の接続を切る（DeleteConnection）。もう閉じていれば何もしない */
export async function cutLink(access: EditorAccess, editorId: Id<"edt">): Promise<void> {
  const link = await access.store.close(editorId);
  for (const connectionId of Object.values(link?.connections ?? {})) await access.relay.delete(connectionId);
}

/**
 * マシンの、条件に合うエディターを閉じる。チケットの表の行を閉じ、中継の両方の接続を切り（DeleteConnection）、表 local の行を消す。
 * 確定の後か、確定と関わらずに呼ぶ。障害は投げずにログへ残す（切れなかった接続も、結んだ接続の 15 分の期限で中継が止める）
 */
export const closeEditors = (access: EditorAccess | undefined, db: Db, machineId: string, match: (row: SessionEditorRow) => boolean, log?: Logger): Promise<number> =>
  closeRelayRows(access, db, async () => (await readEditors(db, machineId)).filter(match), sessionEditorKey, "エディターを閉じられない", log);

/** 中継の 1 本ごとに持つ、表 local の行（エディターと「ステータス」パネル）の、共通の列 */
type RelayRow = Pick<SessionEditorRow, "machine_id" | "editor_id" | "version" | "runtime_ticket" | "created_at">;

/** 読んだ行の中継をどれも切り、表 local の行を消す。閉じた数を返し、障害は投げずに failure の文でログへ残す */
export async function closeRelayRows<Row extends RelayRow>(access: EditorAccess | undefined, db: Db, read: () => Promise<readonly Row[]>, keyOf: (row: Row) => RowKey, failure: string, log?: Logger): Promise<number> {
  if (access === undefined) return 0;
  let closed = 0;
  try {
    for (const row of await read()) {
      await cutLink(access, row.editor_id as Id<"edt">);
      await writeAtomically(db, [{ table: "local", op: "delete", key: keyOf(row), condition: cond.exists("pk"), onConflict: "fail" }]);
      closed += 1;
    }
  } catch (error) {
    log?.warn(failure, { error: error instanceof Error ? error.name : "unknown" });
  }
  return closed;
}

type Target = { readonly machine_id: string; readonly session_id: string };

type Openable =
  | { readonly ok: false; readonly refused: HandlerOutput }
  | { readonly ok: true; readonly principal: SelfPrincipal; readonly machine: MachineRow; readonly container: SessionContainerRow; readonly access: EditorAccess };

/** つないだ人のサインイン。行に残し、サインアウトと連携の解除で切る。ミッションの証明はサインインを持たず、つないだセッションが止まると接続も切れる */
export const signInOf = (principal: SelfPrincipal): Pick<SessionEditorRow, "cognito_sub" | "login_session_id"> => (principal.kind === "human" ? { cognito_sub: principal.cognitoSub, login_session_id: principal.sessionId } : {});

/** 中継でつないでよいセッションか（エディターと、手元の Chrome への接続）。持ち主本人のサインインかミッションの証明で、マシンが動いていて、セッションが states のどれかのときだけ通す。unavailable は、中継の無い設置で断る理由 */
export async function openableSession(deps: LocalDeps, ctx: HandlerContext, item: Target, unavailable: string, states: readonly SessionContainerRow["state"][] = ["running"]): Promise<Openable> {
  const refused = (output: HandlerOutput): Openable => ({ ok: false, refused: output });
  const { principal } = ctx;
  if (!isSelf(principal)) return refused(NOT_FOUND);
  const machine = await ownMachine(ctx, item.machine_id);
  const sessionId = parseId("ses", item.session_id);
  const container = machine === null || sessionId === null ? null : await readContainer(ctx.db, machine.machine_id, sessionId);
  if (machine === null || container === null || (await hiddenContainers(ctx)).has(container.session_id)) return refused(NOT_FOUND);
  const access = deps.editors;
  if (access === undefined) return refused(refuse(409, unavailable));
  // 始めるときと同じに、持ち主がセッションのチームに今も席を持ち、そのチームをこのマシンで使用することを確かめる
  const allowed = await allowedRepository(ctx.db, machine, container.project_id, container.repository);
  if ("reason" in allowed) return refused(refuse(allowed.status, allowed.reason));
  if (allowed.teamId !== container.team_id) return refused(NOT_FOUND);
  if (!states.includes(container.state)) return refused(refuse(409, isPausedContainer(container) ? "session_paused" : "state_mismatch"));
  if (stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true) return refused(refuse(409, "containers_unavailable"));
  return { ok: true, principal, machine, container, access };
}

/** セッションの状態が、読んだときから変わっていないことの照らし */
export const sessionCheck = (row: SessionContainerRow): TransactItem => ({ table: "local", op: "check", key: sessionContainerKey(row), condition: cond.and(cond.eq("version", row.version), cond.eq("state", row.state)), onConflict: "state_mismatch" });

/** 中継の 1 本の、ブラウザー用のチケットを作り、チケットの表へ要約値を置く。返す値は、開く操作の応答に 1 回だけ載せる */
export async function issueBrowserTicket(access: EditorAccess, clock: HandlerContext["clock"]): Promise<{ readonly editor_id: Id<"edt">; readonly relay_url: string; readonly ticket: string; readonly ticket_expires_at: string }> {
  const nowMs = clock.epochMs();
  const editorId = newId("edt", clock);
  const browser = newEditorTicket(nowMs);
  // チケットの表へ先に置く。確定が外れても、表の行は 60 秒で使えなくなり、15 分で止まる
  await access.store.create({ editorId, hashes: { browser: browser.hash }, ticketExpiresAtMs: browser.expiresAtMs, linkExpiresAtMs: nowMs + EDITOR_LINK_TTL_MS });
  return { editor_id: editorId, relay_url: access.relayUrl, ticket: browser.ticket, ticket_expires_at: new Date(browser.expiresAtMs).toISOString() };
}

/** セッションの中継の 1 本を開く。表 local の行は、返した writes で確定する */
export async function createLink({ principal, machine, container, access }: Extract<Openable, { ok: true }>, ctx: HandlerContext): Promise<{ readonly item: { readonly editor_id: string; readonly relay_url: string; readonly ticket: string; readonly ticket_expires_at: string }; readonly writes: readonly TransactItem[] }> {
  const item = await issueBrowserTicket(access, ctx.clock);
  const editor: Omit<SessionEditorRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    editor_id: item.editor_id,
    session_id: container.session_id,
    team_id: container.team_id,
    ...signInOf(principal),
    runtime_ticket: "pending",
    created_at: ctx.clock.iso(),
    expire_at: linkRowExpiry(ctx.clock.epochMs()),
  };
  return {
    item,
    writes: [putIfAbsent({ table: "local", item: rowToCreate(sessionEditorCodec, editor), onConflict: "fail" })],
  };
}

/** セッションの、結んだ接続の期限を過ぎていないエディターの行。無ければ null */
export async function readLiveEditor(db: Db, item: Target & { readonly editor_id: string }, nowMs: number): Promise<SessionEditorRow | null> {
  const stored = await db.get("local", sessionEditorKey(item), true);
  const read = stored === null ? null : readRow(sessionEditorCodec, stored);
  return read?.ok === true && read.row.session_id === item.session_id && (read.row.expire_at - ROW_GRACE_SECONDS) * 1000 > nowMs ? read.row : null;
}

/** 動いているセッションのエディターか、移動済みのセッションの一覧だけの接続を開き、ブラウザー用のチケットを 1 回だけ返す */
function openHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const session = await openableSession(deps, ctx, raw as Target, "editors_unavailable", ["running", "moved"]);
    if (!session.ok) return session.refused;
    const { machine, container: row } = session;
    const isMoved = row.state === "moved";
    if (isMoved && !(await isMoveOn(deps, machine))) return refuse(409, "state_mismatch");
    if (!supportsFeature(machine, isMoved ? "carry_list" : "editor")) return refuse(409, "runtime_outdated");
    const link = await createLink(session, ctx);
    const owner = machine.user_id as Id<"usr">;
    return {
      result: { ok: true, item: { ...link.item, session_id: row.session_id } },
      // 停止・削除の指示と並んで開かない
      writes: [...link.writes, sessionCheck(row)],
      // nd ランタイムを起こし、指示を読ませる（受け取りのときに nd ランタイムのチケットを作る）
      afterCommit: async () => {
        await wakeMachines(deps, ctx.db, owner, { type: "session", machineId: machine.machine_id });
      },
    };
  };
}

/** エディターを閉じ、中継の両方の接続を切る。もう閉じたエディターも同じ結果を返す */
function closeHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as Target & { readonly editor_id: string };
    const machine = await ownMachine(ctx, item.machine_id);
    const editorId = parseId("edt", item.editor_id);
    if (machine === null || editorId === null) return NOT_FOUND;
    const stored = await ctx.db.get("local", sessionEditorKey({ machine_id: machine.machine_id, editor_id: editorId }), true);
    const read = stored === null ? null : readRow(sessionEditorCodec, stored);
    if (read?.ok === true && read.row.session_id !== item.session_id) return NOT_FOUND;
    await closeEditors(deps.editors, ctx.db, machine.machine_id, (row) => row.editor_id === editorId, deps.log);
    return { result: { ok: true, item: { editor_id: editorId } }, writes: [] };
  };
}

/**
 * フロントがパネルを開いている間、結んだ接続の期限を今から 15 分へ延ばす（10 分ごとに呼ぶ）。表 local の行も、同じだけ長く残す。
 * もう閉じたか期限を過ぎたエディターは延ばさない（フロントは切れた知らせを受けて開き直す）。移動済みのセッションの一覧だけの接続も延ばさない。
 * 席を外れたときに切る対象（動いているセッション）に入らないので、15 分で必ず終わらせる
 */
function extendHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as Target & { readonly editor_id: string };
    const machine = await ownMachine(ctx, item.machine_id);
    const editorId = parseId("edt", item.editor_id);
    if (machine === null || editorId === null) return NOT_FOUND;
    const key = sessionEditorKey({ machine_id: machine.machine_id, editor_id: editorId });
    const stored = await ctx.db.get("local", key, true);
    const read = stored === null ? null : readRow(sessionEditorCodec, stored);
    if (read?.ok === true && read.row.session_id !== item.session_id) return NOT_FOUND;
    const access = deps.editors;
    const nowMs = ctx.clock.epochMs();
    if (read?.ok === true && (await readContainer(ctx.db, machine.machine_id, read.row.session_id))?.state === "moved") return refuse(409, "editor_closed");
    if (read?.ok !== true || access === undefined || !(await access.store.extend(editorId, nowMs))) return refuse(409, "editor_closed");
    const untilMs = nowMs + EDITOR_LINK_TTL_MS;
    const writes: TransactItem[] = [{ table: "local", op: "update", key, update: [{ kind: "set", path: "expire_at", value: linkRowExpiry(nowMs) }], condition: cond.exists("pk"), onConflict: "fail" }];
    return {
      result: { ok: true, item: { editor_id: editorId, link_expires_at: new Date(untilMs).toISOString() } },
      writes,
      // 同じ中継で使うターミナルの行も一緒に延ばす
      afterCommit: () => keepTerminals(ctx.db, machine.machine_id, item.session_id, linkRowExpiry(nowMs)),
    };
  };
}

export const sessionEditorsHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_editors.open": openHandler(deps),
  "session_editors.close": closeHandler(deps),
  "session_editors.extend": extendHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** まだ nd ランタイムへチケットを渡していないエディターがあるか（ハートビートの応答で、指示を読ませる） */
export async function hasPendingEditors(db: Db, machineId: string, nowMs: number): Promise<boolean> {
  return (await readEditors(db, machineId)).some((row) => isAwaitingRuntime(row, nowMs));
}

/** 指示を受け取るマシンと、その nd ランタイムが使える機能 */
export type EditorMachine = Pick<MachineRow, "machine_id" | "runtime_version" | "runtime_features">;

// ブラウザーのチケットが切れた後は、nd ランタイムだけがつないでも結べない
const fresh = (row: RelayRow, nowMs: number): boolean => nowMs - Date.parse(row.created_at) < EDITOR_TICKET_TTL_MS;

/** まだ nd ランタイムへ渡していず、渡せば結べる中継か */
export const isAwaitingRuntime = (row: RelayRow, nowMs: number): boolean => row.runtime_ticket === "pending" && fresh(row, nowMs);

/** 行を渡した印へ書き換え、nd ランタイム用のチケットを作る。並んだ受け取りに負けたか、もう閉じた中継なら null */
export async function claimRuntimeTicket(access: EditorAccess, db: Db, row: RelayRow, key: RowKey, nowMs: number): Promise<string | null> {
  const claimed = await writeAtomically(db, [
    { table: "local", op: "update", key, update: [{ kind: "set", path: "runtime_ticket", value: "issued" }, { kind: "increment", path: "version", by: 1 }], condition: cond.and(cond.eq("version", row.version), cond.eq("runtime_ticket", "pending")), onConflict: "fail" },
  ]);
  if (!claimed.ok) return null;
  const runtime = newEditorTicket(nowMs);
  return (await access.store.issue({ editorId: row.editor_id as Id<"edt">, side: "runtime", hash: runtime.hash, expiresAtMs: runtime.expiresAtMs, nowMs })) ? runtime.ticket : null;
}

/**
 * まだ渡していないエディターへ、nd ランタイム用のチケットを作って 1 回だけ渡す。行を渡した印へ書き換えてから（並んだ受け取りの片方だけが通る）、
 * チケットの表へ要約値を置く。動いていないセッションと、ブラウザーのチケットが切れたエディターは閉じる。
 * 移動済みのセッションの分は、一覧だけに答えられる nd ランタイム（carry_list）にだけ、その印を付けて渡す
 */
export async function editorInstructions(access: EditorAccess | undefined, db: Db, machine: EditorMachine, nowMs: number, log?: Logger): Promise<SessionEditorInstruction[]> {
  if (access === undefined) return [];
  const pending = (await readEditors(db, machine.machine_id)).filter((row) => row.runtime_ticket === "pending");
  if (pending.length === 0) return [];
  const sessions = new Map((await readContainers(db, machine.machine_id)).map((row) => [row.session_id, row]));
  const states: readonly (SessionContainerRow["state"] | undefined)[] = supportsFeature(machine, "carry_list") ? ["running", "moved"] : ["running"];
  const usable = (row: SessionEditorRow): boolean => fresh(row, nowMs) && states.includes(sessions.get(row.session_id)?.state);
  const stale = new Set(pending.filter((row) => !usable(row)).map((row) => row.editor_id));
  if (stale.size > 0) await closeEditors(access, db, machine.machine_id, (row) => stale.has(row.editor_id), log);
  const out: SessionEditorInstruction[] = [];
  for (const row of pending.filter(usable).slice(0, SESSION_EDITORS_MAX)) {
    const ticket = await claimRuntimeTicket(access, db, row, sessionEditorKey(row), nowMs);
    const session = sessions.get(row.session_id);
    if (ticket === null || session === undefined) continue;
    out.push({ session_id: row.session_id as Id<"ses">, editor_id: row.editor_id as Id<"edt">, repository: session.repository, relay_url: access.relayUrl, ticket, ...(session.state === "moved" ? { carry_only: true as const } : {}) });
  }
  return out;
}
