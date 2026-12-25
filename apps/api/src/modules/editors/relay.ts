import type { Clock } from "@nd-factory/core/clock";
import type { EditorSide, EditorStore } from "@nd-factory/core/editor-tickets";
import type { Logger } from "@nd-factory/core/log";
import type { ConnectionApi } from "../local/wake.ts";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { hashTicket, linkAlive, otherSide } from "./tickets.ts";

// 中継の Lambda の中身（docs/nd-factory/detail/session-editor.md の「中継の運び方」「接続チケット」）。
// $connect はチケットを使い終えてブラウザーと nd ランタイムの 2 つの接続を結び、$default は通の中身を開かずに相手の接続へ渡し、
// $disconnect は相手の接続も切る。通の中身・チケット・接続の ID は、ログにも操作の記録にも出さない（操作の記録は書かない）

export type RelayDeps = {
  readonly store: EditorStore;
  readonly connections: ConnectionApi;
  /** フロントのオリジン（WEB_ORIGIN）。エディターのパネルはフロントのオリジンから中継へつなぐので、ブラウザーの `Origin` と照らす */
  readonly appOrigin: string;
  readonly clock: Clock;
  readonly log: Logger;
};

export type RelayEvent = {
  readonly route: string;
  readonly connectionId: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string | null;
};

export type RelayResult = { readonly statusCode: number; readonly headers?: Readonly<Record<string, string>> };

/** 接続の ID からエディターと側を引いた結果の控え。結んだ後は変わらないので、実行環境の中で使い回す */
const linked = new Map<string, { readonly editorId: Parameters<EditorStore["editor"]>[0]; readonly side: EditorSide }>();
const LINKED_MAX = 1_000;

const headerOf = (headers: RelayEvent["headers"], name: string): string | undefined => {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
  return undefined;
};

/** どちらの側で、どのチケットを出したか。ブラウザーは `Sec-WebSocket-Protocol`、nd ランタイムはヘッダー。両方か、どちらも無ければ null */
export function presentedTicket(headers: RelayEvent["headers"]): { readonly side: EditorSide; readonly ticket: string } | null {
  const protocols = (headerOf(headers, "sec-websocket-protocol") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");
  const header = headerOf(headers, EDITOR_TICKET_HEADER)?.trim() ?? "";
  if (protocols.length > 0) {
    if (header !== "" || !protocols.includes(EDITOR_PROTOCOL)) return null;
    const tickets = protocols.filter((value) => value.startsWith(EDITOR_TICKET_PROTOCOL_PREFIX));
    const ticket = tickets.length === 1 ? (tickets[0] ?? "").slice(EDITOR_TICKET_PROTOCOL_PREFIX.length) : "";
    return ticket === "" ? null : { side: "browser", ticket };
  }
  return header === "" ? null : { side: "runtime", ticket: header };
}

async function connect(event: RelayEvent, deps: RelayDeps): Promise<RelayResult> {
  const presented = presentedTicket(event.headers);
  if (presented === null) {
    deps.log.warn("チケットの無い接続を断った", { reason: "no_ticket" });
    return { statusCode: 401 };
  }
  // ほかのサイトのページから、拾ったチケットでつながせない。nd ランタイムはブラウザーではないので Origin を送らない
  const origin = headerOf(event.headers, "origin");
  if (presented.side === "browser" ? origin !== deps.appOrigin : origin !== undefined) {
    deps.log.warn("フロントのオリジンでない接続を断った", { reason: "origin", side: presented.side });
    return { statusCode: 403 };
  }
  const used = await deps.store.consume({ hash: hashTicket(presented.ticket), side: presented.side, connectionId: event.connectionId, nowMs: deps.clock.epochMs() });
  if (used === null) {
    // 知らない・期限切れ・使い終えた・側の違うチケットを同じに扱い、どれかを返さない
    deps.log.warn("使えないチケットの接続を断った", { reason: "ticket", side: presented.side });
    return { statusCode: 401 };
  }
  remember(event.connectionId, { editorId: used.editorId, side: presented.side });
  return presented.side === "browser" ? { statusCode: 200, headers: { "Sec-WebSocket-Protocol": EDITOR_PROTOCOL } } : { statusCode: 200 };
}

function remember(connectionId: string, value: { readonly editorId: Parameters<EditorStore["editor"]>[0]; readonly side: EditorSide }): void {
  if (linked.size >= LINKED_MAX) linked.clear();
  linked.set(connectionId, value);
}

/**
 * エディターを閉じ、結んでいた接続をすべて切る。期限を過ぎたエディターは、表の行を残す（TTL が消す）。
 * 手元の Chrome への接続は、行の期限から、切れた理由が操作なしか中継の切断かを見分ける（local/browser-connections.ts の endedReason）
 */
async function closeAll(deps: RelayDeps, editorId: Parameters<EditorStore["editor"]>[0], also: string | null): Promise<void> {
  const editor = await deps.store.editor(editorId);
  const closed = editor !== null && !linkAlive(editor, deps.clock.epochMs()) ? editor : await deps.store.close(editorId);
  const ids = new Set([...Object.values(closed?.connections ?? {}), ...(also === null ? [] : [also])]);
  for (const id of ids) {
    linked.delete(id);
    await deps.connections.delete(id);
  }
}

async function forward(event: RelayEvent, deps: RelayDeps): Promise<RelayResult> {
  const self = linked.get(event.connectionId) ?? (await deps.store.connection(event.connectionId));
  if (self === null) {
    await deps.connections.delete(event.connectionId);
    return { statusCode: 200 };
  }
  remember(event.connectionId, self);
  const editor = await deps.store.editor(self.editorId);
  if (editor === null || !linkAlive(editor, deps.clock.epochMs())) {
    deps.log.info("期限を過ぎたエディターの接続を切った", { reason: "expired" });
    await closeAll(deps, self.editorId, event.connectionId);
    return { statusCode: 200 };
  }
  const peer = editor.connections[otherSide(self.side)];
  // 相手がまだつないでいなければ捨てる（両端は相手の最初の通を受けてから送る）
  if (peer === undefined || event.body === null) return { statusCode: 200 };
  if ((await deps.connections.post(peer, event.body)) === "gone") await closeAll(deps, self.editorId, event.connectionId);
  return { statusCode: 200 };
}

async function disconnect(event: RelayEvent, deps: RelayDeps): Promise<RelayResult> {
  const self = linked.get(event.connectionId) ?? (await deps.store.connection(event.connectionId));
  linked.delete(event.connectionId);
  // 片方が切れたら、もう片方も切る。nd ランタイムは自分の接続が切れたら docker exec を止め、フロントは新しいチケットでつなぎ直す
  if (self !== null) await closeAll(deps, self.editorId, null);
  return { statusCode: 200 };
}

/** 中継の 1 回の呼び出し。想定の外の障害は、中身を書かずに 500 にする */
export async function relay(event: RelayEvent, deps: RelayDeps): Promise<RelayResult> {
  try {
    if (event.route === "$connect") return await connect(event, deps);
    if (event.route === "$disconnect") return await disconnect(event, deps);
    return await forward(event, deps);
  } catch (error) {
    deps.log.error("中継に失敗した", { route: event.route, error: error instanceof Error ? error.name : "unknown" });
    return { statusCode: 500 };
  }
}

/** テストの間で控えを空にする */
export function forgetLinkedForTest(): void {
  linked.clear();
}
