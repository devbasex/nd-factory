import { createHash } from "node:crypto";
import type { Clock } from "@nd-factory/core/clock";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS, type EditorLink, type EditorSide, type EditorTicketRows } from "@nd-factory/core/editor-tickets";
import { newId, newTokenSecret } from "@nd-factory/core/ids";

// セッションのエディターの接続チケット（docs/nd-factory/detail/session-editor.md の「接続チケット」）。
// 32 バイトの乱数で、ブラウザー用と nd ランタイム用を別に作る。サーバーは SHA-256 の要約値だけを置き、60 秒で切れ、1 回だけ使える。
// 2 つを結んだエディターには 15 分の期限を持たせ、中継の Lambda は期限を過ぎた接続の通を渡さずに切る

export const otherSide = (side: EditorSide): EditorSide => (side === "browser" ? "runtime" : "browser");

/** ブラウザーが `Sec-WebSocket-Protocol` に載せる、運び方の名前。中継はこれを選んで返す */
export const EDITOR_PROTOCOL = "nd-editor.v1";
/** ブラウザーが `Sec-WebSocket-Protocol` に載せるチケットの頭（`nd-ticket.<チケット>`）。URL には入れない */
export const EDITOR_TICKET_PROTOCOL_PREFIX = "nd-ticket.";
/** nd ランタイムがチケットを載せるヘッダー */
export const EDITOR_TICKET_HEADER = "nd-editor-ticket";

/** チケットの要約値（SHA-256 の 16 進）。表と照らしにはこれだけを使う */
export function hashTicket(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex");
}

export type NewEditorTickets = EditorTicketRows & {
  /** 返すのは、ブラウザーと nd ランタイムへ渡すときだけ。表とログには置かない */
  readonly tickets: Readonly<Record<EditorSide, string>>;
};

/** 片側のチケット 1 つ。ticket は相手へ渡すときだけ使い、表とログには hash だけを置く */
export type NewEditorTicket = { readonly ticket: string; readonly hash: string; readonly expiresAtMs: number };

export function newEditorTicket(nowMs: number): NewEditorTicket {
  const ticket = newTokenSecret();
  return { ticket, hash: hashTicket(ticket), expiresAtMs: nowMs + EDITOR_TICKET_TTL_MS };
}

/** 新しいエディターの 2 つのチケットを作る */
export function newEditorTickets(clock: Clock): NewEditorTickets {
  const now = clock.epochMs();
  const tickets = { browser: newTokenSecret(), runtime: newTokenSecret() };
  return {
    editorId: newId("edt", clock),
    tickets,
    hashes: { browser: hashTicket(tickets.browser), runtime: hashTicket(tickets.runtime) },
    ticketExpiresAtMs: now + EDITOR_TICKET_TTL_MS,
    linkExpiresAtMs: now + EDITOR_LINK_TTL_MS,
  };
}

/** 結んだ接続が通を渡してよいか。期限を過ぎていれば渡さずに切る */
export const linkAlive = (editor: EditorLink, nowMs: number): boolean => nowMs < editor.linkExpiresAtMs;
