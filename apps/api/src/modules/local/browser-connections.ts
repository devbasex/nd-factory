import type { AuditBrowser } from "@nd-factory/contracts/rows/audit";
import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { BROWSER_CONNECTIONS_MAX, type BrowserConnectionInstruction, type BrowserConnectionStatus, type BrowserConnectionsCreateRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { BROWSER_CONNECTION_PREFIX, browserConnectionCodec, browserConnectionKey, type BrowserConnectionRow, type BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import { browserPresenceCodec, LOCAL_BROWSER_ORIGINS_MAX, localBrowserCodec } from "@nd-factory/contracts/rows/users";
import { type AuthReaders, type HumanPrincipal, isSelf } from "@nd-factory/core/auth";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS, type EditorLink } from "@nd-factory/core/editor-tickets";
import { type Id, newId, newTokenSecret, parseId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { newEditorTicket } from "../editors/tickets.ts";
import { findOwnBrowser, pendingChoice, presencesOf, presenceState } from "../local-browsers/rows.ts";
import { dropSignInRows } from "../mfa/index.ts";
import { machineAuditItem } from "../machines/machine-auth.ts";
import { readEveryMachine } from "../machines/rows.ts";
import { type Loaded, load, loadAll } from "../projects/rows.ts";
import { developerModeChecks, hasDeveloperMode, whenFlagOn } from "../saas/index.ts";
import { readContainers } from "./consultations.ts";
import { isMissionRow, readContainer } from "./containers.ts";
import { cutLink, signInOf, type EditorAccess, openableSession } from "./editors.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachineLoosely, ownSession } from "./inputs.ts";
import type { LinkClosing, LinkOpener } from "./relay-links.ts";
import { askConversationWrites, conversationOf } from "./queue-asks.ts";
import { isExpired, readSessions } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// 手元の Chrome への接続（docs/nd-factory/detail/browser-connections.md）の、API の側。中継・チケットの表・切る条件は、セッションのエディター（editors.ts）と同じものを使う。
// 接続の行は AI が頼んだときに作り、つなぐたびにチケットの表のエディターを 1 つ作って結ぶ。目的の文・オリジン・チケット・署名は、ログに出さない

/** 頼みと接続の行を残す長さ（秒）。最後に変わってから 7 日 */
const ROW_TTL_SECONDS = 7 * 86_400;

type Connection = Loaded<BrowserConnectionRow>;
type Link = NonNullable<BrowserConnectionRow["link"]>;
type OpenRow = BrowserConnectionRow & { readonly state: "open"; readonly link: Link };

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");

/** 本人・AI・API が終わらせたのではなく、途切れただけの切れ方。フロントが自動でつなぎ直せる */
const INTERRUPTIONS: ReadonlySet<BrowserEndReason | null> = new Set(["lost", "unreachable"]);

/** 本人が終わらせた切れ方。通信が途切れている間に押すと、API が途切れたと書いた後に届く */
const STOPS: ReadonlySet<BrowserEndReason> = new Set(["refused", "page", "icon", "banner"]);

const isOpen = (row: BrowserConnectionRow): row is OpenRow => row.state === "open" && row.link !== null;
/** 最後につないだか延ばしたときに、開発者モードだったか */
const isDeveloper = (row: BrowserConnectionRow): boolean => row.developer_mode === true;
const editorIdOf = (link: Link): Id<"edt"> => link.editor_id as Id<"edt">;

const readConnections = async (db: Db, machineId: string, nowMs: number): Promise<Connection[]> =>
  (await loadAll<BrowserConnectionRow>(db, browserConnectionCodec, `MACHINE#${machineId}`, BROWSER_CONNECTION_PREFIX, "local")).filter(({ row }) => !isExpired(row.expire_at, nowMs));

/** 行を書き換える。書くたびに、残す長さを今から数え直す */
const change = (read: Connection, set: Partial<BrowserConnectionRow>, nowMs: number, onConflict: "rebuild" | "fail"): TransactItem =>
  replaceRead({ table: "local", codec: browserConnectionCodec, read, next: { ...read.row, ...set, updated_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + ROW_TTL_SECONDS }, onConflict });

const disconnected = (row: BrowserConnectionRow, reason: BrowserEndReason): AuditBrowser => ({ event: "disconnected", origins: row.origins, reason, developer_mode: isDeveloper(row) });

/** API が切ったことの記録。切った人の要求とは別の行なので、主体は持ち主のマシンにする */
const disconnectAudit = (row: BrowserConnectionRow, reason: BrowserEndReason, clock: Clock): TransactItem =>
  machineAuditItem(
    { clock },
    { userId: row.user_id as Id<"usr">, machineId: row.machine_id as Id<"mch">, requestId: row.connection_id, operation: "browser_connections.close", status: 200, reasons: [], outcome: "ok", targetIds: { session_id: row.session_id, connection_id: row.connection_id }, browser: disconnected(row, reason) },
  );

/** 開いている接続がもう終わっているなら、その理由。editor はチケットの表の今の値 */
function endedReason({ link }: OpenRow, editor: EditorLink | null, nowMs: number): BrowserEndReason | null {
  // 期限が過ぎるのは、フロントが動いていないか、通信が途切れて延ばせなかったとき。時間で終わらせたのではないので、途切れたのと同じに扱う
  if (editor === null || nowMs >= editor.linkExpiresAtMs) return "lost";
  // フロントのチケットが切れた後は、nd ランタイムだけがつないでも結べない
  if (nowMs - Date.parse(link.linked_at) < EDITOR_TICKET_TTL_MS) return null;
  if (link.runtime_ticket === "pending") return "unreachable";
  // フロントが中継へつなぐ前に、ページを閉じるか読み直した。チケットが切れたので、もうつながらない
  return editor.connections.browser === undefined ? "lost" : null;
}

/** 開いている行だけ、終わった理由を引く。開いていない行と、まだ続いている行は null */
const endOf = async (access: EditorAccess | undefined, row: BrowserConnectionRow, nowMs: number): Promise<BrowserEndReason | null> =>
  access === undefined || !isOpen(row) ? null : endedReason(row, await access.store.editor(editorIdOf(row.link)), nowMs);

/** 本人のマシンの下の、その ID の接続。印の値の形が違うか、本人の接続でなければ undefined */
async function findOwnConnection(db: Db, userId: Id<"usr">, value: string): Promise<BrowserConnectionRow | undefined> {
  const connectionId = parseId("bcn", value);
  if (connectionId === null) return undefined;
  const machines = await readEveryMachine(db, userId);
  const reads = await Promise.all(machines.map(({ machine_id }) => load<BrowserConnectionRow>(db, browserConnectionCodec, browserConnectionKey({ machine_id, connection_id: connectionId }), "local")));
  return reads.find((read) => read !== null)?.row;
}

/** そのサインインから、フロントがつないだ接続の行 */
async function connectionsOfSignIn(db: Db, { userId, cognitoSub, sessionId }: HumanPrincipal, nowMs: number): Promise<BrowserConnectionRow[]> {
  const machines = await readEveryMachine(db, userId);
  const reads = await Promise.all(machines.map(({ machine_id }) => readConnections(db, machine_id, nowMs)));
  return reads.flat().map(({ row }) => row).filter(({ link }) => link?.cognito_sub === cognitoSub && link.login_session_id === sessionId);
}

/** 開いていて、開発者モードが今も効く接続か。ミッションのセッションでは効かせない（docs/nd-factory/mission-freedom.md の Q3） */
async function isLiveDeveloper(access: EditorAccess, db: Db, row: BrowserConnectionRow, nowMs: number): Promise<boolean> {
  if (!isDeveloper(row) || !isOpen(row) || (await endOf(access, row, nowMs)) !== null) return false;
  const container = await readContainer(db, row.machine_id, row.session_id);
  return container !== null && !isMissionRow(container) && (await developerModeChecks(db, row.user_id as Id<"usr">, container.project_id)) !== null;
}

/**
 * 開発者モードが今も効く接続を、要求のたびに引く認証の読み手（docs/nd-factory/local-browser.md の「開発者モード」）。
 * 読めないときは投げずに null を返し、印のある要求を、ミッションの証明と同じに扱わせる
 */
export function createDeveloperConnectionReader({ flags, editors, log }: Pick<LocalDeps, "flags" | "editors" | "log">, db: Db, clock: Clock): NonNullable<AuthReaders["developerConnection"]> {
  return async (principal, value) => {
    try {
      // どの要求でも通るので、開発者モードを入れていない人では、マシンと接続を読まない
      if (editors === undefined || flags === undefined || !(await flags.isOn("local_browser", principal.userId)) || !(await hasDeveloperMode(db, principal.userId))) return null;
      const nowMs = clock.epochMs();
      const rows = value === null ? await connectionsOfSignIn(db, principal, nowMs) : [await findOwnConnection(db, principal.userId, value)];
      for (const row of rows) {
        if (row !== undefined && (await isLiveDeveloper(editors, db, row, nowMs))) return { connectionId: row.connection_id as Id<"bcn">, sessionId: row.session_id as Id<"ses"> };
      }
      return null;
    } catch (error) {
      log?.warn("開発者モードの接続かを確かめられない", { error: error instanceof Error ? error.name : "unknown" });
      return null;
    }
  };
}

/**
 * そのサインインからつないだ Chrome を、AI が今使っているか。追加認証の要る操作でだけ引く（docs/nd-factory/mfa.md の「AI からは通せない」）。
 * 開発者モードとフィーチャートグルによらない。確かめられないときは投げ、操作を断らせる
 */
export async function isSignInConnected(access: EditorAccess | undefined, db: Db, principal: HumanPrincipal, nowMs: number): Promise<boolean> {
  const open = (await connectionsOfSignIn(db, principal, nowMs)).filter(isOpen);
  return (await Promise.all(open.map((row) => endOf(access, row, nowMs)))).includes(null);
}

/** つないだタブの印（接続の ID）から、つないだセッションを引く認証の読み手。切れた直後の要求も引けるよう、接続の状態は見ない。本人の接続でなければ null */
export function createConnectedSessionReader(db: Db): AuthReaders["connectedSession"] {
  return async (userId, value) => ((await findOwnConnection(db, userId, value))?.session_id as Id<"ses"> | undefined) ?? null;
}

/** 登録済みのこの Chrome が、セッションに今つながっているか。登録していないか、つながりを確かめられなければ偽 */
export async function isConnectedBrowser(deps: Pick<LocalDeps, "editors">, db: Db, { machine_id, session_id }: Target, localBrowserId: string | null, nowMs: number): Promise<boolean> {
  if (localBrowserId === null || deps.editors === undefined) return false;
  const open = (await readConnections(db, machine_id, nowMs)).map(({ row }) => row).filter((row) => row.session_id === session_id && isOpen(row) && row.link.runtime_ticket === "issued" && row.link.local_browser_id === localBrowserId);
  return (await Promise.all(open.map((row) => endOf(deps.editors, row, nowMs)))).includes(null);
}

// ---- 持ち主本人の操作 ----

type Target = { readonly machine_id: string; readonly session_id: string };
type ConnectionTarget = Target & { readonly connection_id: string };

/** 持ち主本人の、セッションの接続 1 つ。ほかの人・委任・違うセッションには、無いものとして null */
async function ownConnection(ctx: HandlerContext, item: ConnectionTarget): Promise<Connection | null> {
  const own = isSelf(ctx.principal) ? await ownSession(ctx, item) : null;
  const connectionId = parseId("bcn", item.connection_id);
  if (own === null || connectionId === null) return null;
  const read = await load<BrowserConnectionRow>(ctx.db, browserConnectionCodec, browserConnectionKey({ machine_id: own.machine.machine_id, connection_id: connectionId }), "local");
  return read === null || read.row.session_id !== own.sessionId || isExpired(read.row.expire_at, ctx.clock.epochMs()) ? null : read;
}

const listHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    // 短い間隔で読み直すので、大きいマシンの行を結果整合で読む
    const own = isSelf(ctx.principal) ? await ownSession(ctx, raw as Target, ownMachineLoosely) : null;
    if (own === null) return EMPTY_LIST;
    const nowMs = ctx.clock.epochMs();
    const rows = (await readConnections(ctx.db, own.machine.machine_id, nowMs)).map(({ row }) => row).filter((row) => row.session_id === own.sessionId);
    // つなぐ前の頼みは、つなぐときと同じ判定で返す。ほかの行は、最後につないだか延ばしたときの値を返す
    const container = rows.some((row) => row.state === "requested") ? await readContainer(ctx.db, own.machine.machine_id, own.sessionId) : null;
    const willBeDeveloper = container !== null && (await developerModeChecks(ctx.db, own.machine.user_id as Id<"usr">, container.project_id)) !== null;
    const items = await Promise.all(
      rows
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.connection_id.localeCompare(a.connection_id))
        .map(async (row) => {
          // 切れたことを行に書くのは次のハートビートなので、読むときにも確かめる
          const ended = await endOf(deps.editors, row, nowMs);
          const { machine_id, session_id, connection_id, purpose, origins, dropped_origins: dropped = [], challenge, created_at, updated_at, link } = row;
          return { machine_id, session_id, connection_id, purpose, origins, ...(dropped.length === 0 ? {} : { origins_remaining: dropped.length }), state: ended === null ? row.state : "closed", challenge, end_reason: ended ?? row.end_reason, created_at, updated_at, local_browser_id: link?.local_browser_id ?? null, opened_at: link?.opened_at ?? null, developer_mode: row.state === "requested" ? willBeDeveloper : isDeveloper(row) };
        }),
    );
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };

/** つなぐ相手のセッションの名前だけを返す。本人でない人と、無いセッションには、同じ 404 を返す */
const getSessionHandler: Handler = async (raw, ctx) => {
  const own = isSelf(ctx.principal) ? await ownSession(ctx, raw as Target) : null;
  const container = own === null ? null : await readContainer(ctx.db, own.machine.machine_id, own.sessionId);
  return container === null ? NOT_FOUND : { result: { ok: true, item: { session_id: container.session_id, name: container.name ?? null } }, writes: [] };
};

/** 登録した公開鍵の署名か。鍵か署名の形が壊れていても、合わないものとして扱う */
async function isSignedBy(publicKey: string, text: string, signature: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", Buffer.from(publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature, "base64url"), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/** 途切れただけのつなぎ直しで引き継ぐ、前のつながり。無ければ null */
const continuedLink = ({ state, link, end_reason }: BrowserConnectionRow): Link | null => (state === "open" || INTERRUPTIONS.has(end_reason) ? link : null);

/** 開発者モードでつながった会話へ送る、承認の決まり（docs/nd-factory/local-browser.md の「記録の残り方」） */
const DEVELOPER_RULE_TEXT =
  "手元の Chrome に、開発者モードでつながりました。nd-factory のページの承認などの操作も止まりませんが、承認するかを決めるのは利用者です。本番へのマージ・リリース・版上げの承認と、NDF の共通原則が人の承認を求める操作は、利用者が会話で名指しして頼んだときだけ押してください。頼まれていなければ押さず、利用者の答えを待ってください。";

/**
 * 承認の決まりを、オーガナイザーとバトラーの今の会話へ送る書き込み。会話が無ければ空で、次に延ばすときに送る。
 * 承認を今までどおり断るミッションのセッションには送らない
 */
async function developerRuleWrites(db: Db, container: SessionContainerRow, clock: Clock): Promise<TransactItem[]> {
  if (isMissionRow(container)) return [];
  const machineId = container.machine_id as Id<"mch">;
  const sessions = await readSessions(db, machineId);
  return (["organizer", "butler"] as const).flatMap((role) => {
    const conversation = conversationOf(container, sessions, clock.epochMs(), role);
    return conversation === null ? [] : askConversationWrites({ machineId, conversation, text: DEVELOPER_RULE_TEXT, clock });
  });
}

type OpenItem = ConnectionTarget & { readonly local_browser_id: string; readonly challenge: string; readonly signature: string; readonly resume?: true };
type SignedOpen = { readonly ok: true; readonly browser: NonNullable<Awaited<ReturnType<typeof findOwnBrowser>>> } | { readonly ok: false; readonly refused: HandlerOutput };

/** 登録済みの本人の Chrome が、今の値に署名したか。値は 1 回しか使えない */
async function signedOpen({ webOrigin }: LocalDeps, db: Db, userId: Id<"usr">, row: BrowserConnectionRow, item: OpenItem): Promise<SignedOpen> {
  const refused = (reason: string): SignedOpen => ({ ok: false, refused: refuse(409, reason) });
  if (webOrigin === undefined || webOrigin === null) return refused("browser_relay_unavailable");
  const browser = await findOwnBrowser(db, userId, item.local_browser_id);
  if (browser === undefined) return refused("local_browser_not_registered");
  if (item.challenge !== row.challenge) return refused("browser_challenge_used");
  if (!(await isSignedBy(browser.row.public_key, connectionSignatureText(webOrigin, row.connection_id, row.challenge), item.signature))) return refused("browser_signature_invalid");
  return { ok: true, browser };
}

/** 自動でつなぎ直せるか。続いている接続か、途切れただけの接続に限る。ended は、開いている接続がもう終わっているときの理由 */
const isResumable = (row: BrowserConnectionRow, ended: BrowserEndReason | null): boolean => (isOpen(row) ? ended === null || INTERRUPTIONS.has(ended) : INTERRUPTIONS.has(row.end_reason));

/** 前のページの接続が残っていれば切り、切れた理由を返す。残っていなければ null。同じ接続の両端は、いつも 1 組だけにする */
async function cutPrevious(access: EditorAccess, row: BrowserConnectionRow, ended: BrowserEndReason | null): Promise<BrowserEndReason | null> {
  if (!isOpen(row)) return null;
  await cutLink(access, editorIdOf(row.link));
  return ended ?? "replaced";
}

/** フロント用のチケットを作ってチケットの表へ置き、接続の行に書く結びと一緒に返す */
async function issueLink({ access, principal }: { readonly access: EditorAccess; readonly principal: Parameters<typeof signInOf>[0] }, joined: Pick<Link, "local_browser_id" | "opened_at" | "linked_at">, nowMs: number, clock: Clock) {
  const linkExpiresAtMs = nowMs + EDITOR_LINK_TTL_MS;
  const editorId = newId("edt", clock);
  const ticket = newEditorTicket(nowMs);
  // チケットの表へ先に置く。確定が外れても、表の行は 60 秒で使えなくなり、15 分で止まる
  await access.store.create({ editorId, hashes: { browser: ticket.hash }, ticketExpiresAtMs: ticket.expiresAtMs, linkExpiresAtMs });
  const link: Link = { editor_id: editorId, ...joined, ...signInOf(principal), runtime_ticket: "pending" };
  return { link, item: { relay_url: access.relayUrl, ticket: ticket.ticket, ticket_expires_at: new Date(ticket.expiresAtMs).toISOString(), link_expires_at: new Date(linkExpiresAtMs).toISOString() } };
}

/** 頼みを、本人が選んだ Chrome とつなぎ、フロント用のチケットを 1 回だけ返す */
function openHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const item = raw as OpenItem;
    const session = await openableSession(deps, ctx, item, "browser_relay_unavailable");
    if (!session.ok) return session.refused;
    const { principal, machine, container, access } = session;
    const read = await ownConnection(ctx, item);
    if (read === null) return NOT_FOUND;
    const { row } = read;
    const signed = await signedOpen(deps, ctx.db, principal.userId, row, item);
    if (!signed.ok) return signed.refused;
    const { browser } = signed;

    // 開発者モードかは、コンテナの頼みによらず、つなぐたびに判定する
    const developer = await developerModeChecks(ctx.db, principal.userId, container.project_id);
    const developer_mode = developer !== null;
    const nowMs = ctx.clock.epochMs();
    const now = ctx.clock.iso();
    const ended = await endOf(access, row, nowMs);
    if (item.resume === true && !isResumable(row, ended)) return refuse(409, "browser_connection_closed");
    const replaced = await cutPrevious(access, row, ended);
    const continued = continuedLink(row);
    const wasTold = continued !== null && row.developer_rule_told === true;
    const rule = developer_mode && !wasTold ? await developerRuleWrites(ctx.db, container, ctx.clock) : [];
    const issued = await issueLink(session, { local_browser_id: browser.row.local_browser_id, opened_at: continued?.opened_at ?? now, linked_at: now }, nowMs, ctx.clock);
    return {
      result: { ok: true, item: { connection_id: row.connection_id, session_id: row.session_id, origins: row.origins, ...issued.item, developer_mode } },
      writes: [
        // 並んだ要求に外れたら読み直す。先の要求が値を替えているので、同じ署名は 2 回通らない
        change(read, { state: "open", challenge: newTokenSecret(), link: issued.link, end_reason: null, developer_mode, developer_rule_told: wasTold || rule.length > 0 }, nowMs, "rebuild"),
        ...rule,
        ...(developer ?? []),
        // AI がこのサインインのページを使い始めるので、本人の確かめをやり直させる。登録し直しの途中も終わらせる
        ...(principal.kind === "human" ? dropSignInRows(principal) : []),
        // 登録の削除と並んでつながない
        replaceRead({ table: "users", codec: localBrowserCodec, read: browser, next: { ...browser.row, last_used_at: now }, onConflict: "rebuild" }),
        { table: "local", op: "check", key: sessionContainerKey(container), condition: cond.and(cond.eq("version", container.version), cond.eq("state", "running")), onConflict: "state_mismatch" },
        ...(replaced === null ? [] : [disconnectAudit(row, replaced, ctx.clock)]),
      ],
      auditBrowser: { event: "connected", origins: row.origins, reason: null, developer_mode },
      afterCommit: async () => {
        await wakeMachines(deps, ctx.db, principal.userId, { type: "session", machineId: machine.machine_id });
        if (rule.length > 0) await wakeMachines(deps, ctx.db, principal.userId, { type: "input", machineId: machine.machine_id });
      },
    };
  };
}

/** 本人が選んだ Chrome の行に、つなぐ接続を書く。チケットは作らず、つなぐのは、選ばれた Chrome が署名を付けて open を呼んだときである */
const chooseHandler: Handler = async (raw, ctx) => {
  const item = raw as ConnectionTarget & { readonly local_browser_id: string };
  const read = await ownConnection(ctx, item);
  if (read === null) return NOT_FOUND;
  const { user_id, machine_id, session_id, connection_id, state } = read.row;
  if (state !== "requested") return refuse(409, "browser_connection_closed");
  if ((await findOwnBrowser(ctx.db, user_id, item.local_browser_id)) === undefined) return refuse(409, "local_browser_not_registered");
  const nowMs = ctx.clock.epochMs();
  const presences = await presencesOf(ctx.db, user_id);
  const chosen = presences.find(({ row }) => row.local_browser_id === item.local_browser_id);
  if (chosen === undefined || presenceState(chosen.row, nowMs) !== "ready") return refuse(409, "local_browser_not_open");
  // 選び直したら、前に選んだ Chrome からはつながせない
  const others = presences.filter((other) => other !== chosen && pendingChoice(other.row, nowMs)?.connection_id === connection_id);
  const choice = { machine_id, session_id, connection_id, chosen_at: ctx.clock.iso() };
  return {
    result: { ok: true, item: { connection_id, local_browser_id: chosen.row.local_browser_id } },
    writes: [
      replaceRead({ table: "users", codec: browserPresenceCodec, read: chosen, next: { ...chosen.row, choice }, onConflict: "rebuild" }),
      ...others.map((other) => replaceRead({ table: "users", codec: browserPresenceCodec, read: other, next: { ...other.row, choice: null }, onConflict: "rebuild" })),
    ],
  };
};

const extendHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const read = await ownConnection(ctx, raw as ConnectionTarget);
    if (read === null) return NOT_FOUND;
    const { row } = read;
    const nowMs = ctx.clock.epochMs();
    const closed = refuse(409, "browser_connection_closed");
    if (!isOpen(row) || deps.editors === undefined) return closed;
    // 登録を消した後に切りそこねた接続を、延ばして使わせない
    if ((await findOwnBrowser(ctx.db, row.user_id, row.link.local_browser_id)) === undefined) return closed;
    const container = await readContainer(ctx.db, row.machine_id, row.session_id);
    const developer = container === null ? null : await developerModeChecks(ctx.db, row.user_id as Id<"usr">, container.project_id);
    const developer_mode = developer !== null;
    // 開発者モードでなくなったときに切りそこねた接続を、ここで切る
    if (isDeveloper(row) && !developer_mode) {
      await endBrowserConnections({ access: deps.editors, db: ctx.db, nowMs, log: deps.log }, row.machine_id, (opener) => opener.connection_id === row.connection_id, "developer");
      return closed;
    }
    const untilMs = nowMs + EDITOR_LINK_TTL_MS;
    if (!(await deps.editors.store.extend(editorIdOf(row.link), nowMs, untilMs))) return closed;
    // つないだ後に開発者モードになったか、つないだときに会話が無かった
    const rule = container !== null && developer_mode && row.developer_rule_told !== true ? await developerRuleWrites(ctx.db, container, ctx.clock) : [];
    const isChanged = isDeveloper(row) !== developer_mode || rule.length > 0;
    return {
      result: { ok: true, item: { connection_id: row.connection_id, link_expires_at: new Date(untilMs).toISOString(), developer_mode } },
      writes: isChanged ? [change(read, { developer_mode, ...(rule.length > 0 ? { developer_rule_told: true } : {}) }, nowMs, "rebuild"), ...rule, ...(developer ?? [])] : [],
      ...(rule.length > 0 ? { afterCommit: async () => void (await wakeMachines(deps, ctx.db, row.user_id as Id<"usr">, { type: "input", machineId: row.machine_id })) } : {}),
    };
  };

const closeHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ConnectionTarget & { readonly reason: BrowserEndReason };
    const read = await ownConnection(ctx, item);
    if (read === null) return NOT_FOUND;
    const { row } = read;
    const result = { ok: true as const, item: { connection_id: row.connection_id } };
    if (row.state === "closed") {
      if (!INTERRUPTIONS.has(row.end_reason) || !STOPS.has(item.reason)) return { result, writes: [] };
      // 切れた時刻と残す長さは変えず、自動でつなぎ直せないよう、理由だけを替える
      return { result, writes: [replaceRead({ table: "local", codec: browserConnectionCodec, read, next: { ...row, end_reason: item.reason }, onConflict: "rebuild" })] };
    }
    // 中継を先に切る。確定が外れても、接続は残らない
    if (isOpen(row) && deps.editors !== undefined) await cutLink(deps.editors, editorIdOf(row.link));
    return { result, writes: [change(read, { state: "closed", end_reason: item.reason }, ctx.clock.epochMs(), "rebuild")], ...(isOpen(row) ? { auditBrowser: disconnected(row, item.reason) } : {}) };
  };

export function browserConnectionHandlers(deps: LocalDeps): Readonly<Record<string, Handler>> {
  const guarded = (handler: Handler): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "local_browser", handler);
  return {
    "browser_connections.list": guarded(listHandler(deps)),
    "browser_connections.get_session": guarded(getSessionHandler),
    "browser_connections.open": guarded(openHandler(deps)),
    "browser_connections.choose": guarded(chooseHandler),
    "browser_connections.extend": guarded(extendHandler(deps)),
    "browser_connections.close": guarded(closeHandler(deps)),
  };
}

// ---- 切る条件が呼ぶ部品 ----

/** 切れたことを行と操作の記録に残す。並んだ書き込みに外れた行は、次のハートビートが切れたものとして片付ける */
async function recordEnd({ db, nowMs }: Pick<LinkClosing, "db" | "nowMs">, read: Connection & { readonly row: OpenRow }, reason: BrowserEndReason): Promise<void> {
  await writeAtomically(db, [change(read, { state: "closed", end_reason: reason }, nowMs, "fail"), disconnectAudit(read.row, reason, createClock(() => nowMs))]);
}

const isOpenConnection = (read: Connection): read is Connection & { readonly row: OpenRow } => isOpen(read.row);

/** マシンの、条件に合う開いている接続を切る。障害は投げずにログへ残す（切れなかった接続も、15 分の期限で中継が止める） */
export async function endBrowserConnections({ access, db, nowMs, log }: LinkClosing, machineId: string, match: (opener: LinkOpener & { readonly local_browser_id: string; readonly connection_id: string }) => boolean, reason: BrowserEndReason): Promise<number> {
  if (access === undefined) return 0;
  let ended = 0;
  try {
    const targets = (await readConnections(db, machineId, nowMs)).filter(isOpenConnection).filter(({ row }) => match({ ...row, ...row.link }));
    // 書く前にすべて切る。定期ジョブの関数は操作の記録を書けないので、1 件目の書き込みの失敗で残りを開いたままにしない
    for (const { row } of targets) {
      await cutLink(access, editorIdOf(row.link));
      ended += 1;
    }
    for (const read of targets) await recordEnd({ db, nowMs }, read, reason);
  } catch (error) {
    log?.warn("手元の Chrome への接続を切るか、切れたことを書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
  return ended;
}

/** マシンの、開発者モードの接続のうち、もう開発者モードでないものを切る（切る・SaaS オーナーを外れる・プロジェクトを見られなくなる） */
export async function endStaleDeveloperConnections(closing: LinkClosing, machineId: string): Promise<number> {
  const { db, nowMs } = closing;
  const open = (await readConnections(db, machineId, nowMs)).map(({ row }) => row).filter((row) => isOpen(row) && isDeveloper(row));
  const stale = new Set<string>();
  for (const row of open) {
    const container = await readContainer(db, machineId, row.session_id);
    if (container === null || (await developerModeChecks(db, row.user_id as Id<"usr">, container.project_id)) === null) stale.add(row.connection_id);
  }
  return stale.size === 0 ? 0 : await endBrowserConnections(closing, machineId, (opener) => stale.has(opener.connection_id), "developer");
}

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

export type BrowserConnectionRequested = { readonly ok: true; readonly connectionId: string; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly status: number; readonly reason: string };

/**
 * セッションの AI の頼みを受ける。書き込みを返し、要求の照合と 1 回のトランザクションで書く。つなぐのは本人なので、行を作るだけである。
 * セッションに頼みか開いている接続があれば、その接続のオリジンに足す（カードを増やさない）
 */
export async function browserConnectionsCreate(deps: LocalDeps, db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: BrowserConnectionsCreateRequest, clock: Clock): Promise<BrowserConnectionRequested> {
  const refused = (status: number, reason: string): BrowserConnectionRequested => ({ ok: false, status, reason });
  if (!((await deps.flags?.isOn("local_browser", machine.user_id as Id<"usr">)) ?? false)) return refused(404, "feature_disabled");
  const container = await readContainer(db, machine.machine_id, request.session_id);
  if (container === null || container.generation !== request.generation || container.state !== "running") return refused(404, "not_found");
  const nowMs = clock.epochMs();
  const { purpose } = request;
  for (const read of await readConnections(db, machine.machine_id, nowMs)) {
    if (read.row.session_id !== request.session_id || read.row.state === "closed" || (await endOf(deps.editors, read.row, nowMs)) !== null) continue;
    // オリジンは見せるだけで、操作できる範囲を決めない。上限を超えたら、頼みを断らずに古いものから外す
    const all = [...new Set([...read.row.origins, ...request.origins])];
    const origins = all.slice(-LOCAL_BROWSER_ORIGINS_MAX);
    const dropped = [...new Set([...(read.row.dropped_origins ?? []), ...all.slice(0, -LOCAL_BROWSER_ORIGINS_MAX)])].filter((origin) => !origins.includes(origin));
    return { ok: true, connectionId: read.row.connection_id, writes: [change(read, { purpose, origins, dropped_origins: dropped.length === 0 ? undefined : dropped }, nowMs, "fail")] };
  }
  const now = clock.iso();
  const row: Omit<BrowserConnectionRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    connection_id: newId("bcn", clock),
    session_id: request.session_id,
    team_id: container.team_id,
    user_id: machine.user_id,
    purpose,
    origins: request.origins,
    state: "requested",
    challenge: newTokenSecret(),
    link: null,
    end_reason: null,
    created_at: now,
    updated_at: now,
    expire_at: Math.floor(nowMs / 1000) + ROW_TTL_SECONDS,
  };
  return { ok: true, connectionId: row.connection_id, writes: [putIfAbsent({ table: "local", item: rowToCreate(browserConnectionCodec, row), onConflict: "fail" })] };
}

/**
 * セッションの、直前の接続が切れた理由と時刻と、許可を待つ頼みの有無。フィーチャートグルが Off なら null。行には書かない（書くのはハートビート）。
 * 開発者モードでなくなって切れたことは、本人が切ったのと同じ page で返す。readsFinished が偽の前の版の nd ランタイムは、理由 finished を読めないので、前と同じ page で返す
 */
export async function browserConnectionStatus(deps: LocalDeps, db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, sessionId: string, nowMs: number, readsFinished: boolean): Promise<BrowserConnectionStatus | null> {
  if (!((await deps.flags?.isOn("local_browser", machine.user_id as Id<"usr">)) ?? false)) return null;
  const rows = (await readConnections(db, machine.machine_id, nowMs)).map(({ row }) => row).filter((row) => row.session_id === sessionId);
  const toldReason = (reason: BrowserEndReason) => (reason === "developer" || (reason === "finished" && !readsFinished) ? "page" : reason);
  const ends = await Promise.all(
    rows.map(async (row) => {
      if (row.end_reason !== null) return { reason: toldReason(row.end_reason), ended_at: row.updated_at };
      const reason = await endOf(deps.editors, row, nowMs);
      return reason === null ? null : { reason: toldReason(reason), ended_at: new Date(nowMs).toISOString() };
    }),
  );
  const [ended = null] = ends.filter((end) => end !== null).sort((a, b) => b.ended_at.localeCompare(a.ended_at));
  return { ended, waiting: rows.some((row) => row.state === "requested") };
}

/** 終わった接続（中継の切断・延ばされなかった期限・受け取られないチケット）を片付け、nd ランタイムへ渡すチケットが残っているかを返す（ハートビート） */
export async function settleBrowserConnections(access: EditorAccess | undefined, db: Db, machineId: string, nowMs: number): Promise<boolean> {
  if (access === undefined) return false;
  let isPending = false;
  for (const read of (await readConnections(db, machineId, nowMs)).filter(isOpenConnection)) {
    const reason = await endOf(access, read.row, nowMs);
    if (reason !== null) {
      await cutLink(access, editorIdOf(read.row.link));
      await recordEnd({ db, nowMs }, read, reason);
    } else isPending ||= read.row.link.runtime_ticket === "pending";
  }
  return isPending;
}

/** まだ渡していない接続へ、nd ランタイム用のチケットを作って 1 回だけ渡す。渡した印を先に書き、並んだ受け取りの片方だけを通す */
export async function browserInstructions(access: EditorAccess | undefined, db: Db, machineId: string, nowMs: number, log?: Logger): Promise<BrowserConnectionInstruction[]> {
  if (access === undefined || !(await settleBrowserConnections(access, db, machineId, nowMs))) return [];
  const running = new Set((await readContainers(db, machineId)).filter((row) => row.state === "running").map((row) => row.session_id));
  const pending = (await readConnections(db, machineId, nowMs)).filter(isOpenConnection).filter(({ row }) => row.link.runtime_ticket === "pending" && running.has(row.session_id));
  const out: BrowserConnectionInstruction[] = [];
  for (const read of pending.slice(0, BROWSER_CONNECTIONS_MAX)) {
    const { row } = read;
    if (!(await writeAtomically(db, [change(read, { link: { ...row.link, runtime_ticket: "issued" } }, nowMs, "fail")], log)).ok) continue;
    const runtime = newEditorTicket(nowMs);
    if (!(await access.store.issue({ editorId: editorIdOf(row.link), side: "runtime", hash: runtime.hash, expiresAtMs: runtime.expiresAtMs, nowMs }))) continue;
    out.push({ session_id: row.session_id, connection_id: row.connection_id, relay_url: access.relayUrl, ticket: runtime.ticket });
  }
  return out;
}
