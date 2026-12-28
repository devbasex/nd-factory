import { EDITOR_LINK_TTL_MS, EDITOR_SIDES, type EditorLink, type EditorSide, type EditorStore } from "@nd-factory/core/editor-tickets";
import type { Id } from "@nd-factory/core/ids";

// チケットの表（packages/core/src/editor-tickets.ts）の、同じ条件を持つ手元の偽。中継の Lambda とエディターを開く操作のテストが使う

type TicketRow = { editorId: Id<"edt">; side: EditorSide; used: boolean; expiresAtMs: number };
type EditorRow = { editorId: Id<"edt">; linkExpiresAtMs: number; connections: Partial<Record<EditorSide, string>> };

/** チケットの表の偽。行は要約値でしか引けず、平文のチケットを持たない */
export function fakeEditorStore(): EditorStore & { readonly rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  const link = (row: EditorRow): EditorLink => ({ editorId: row.editorId, linkExpiresAtMs: row.linkExpiresAtMs, connections: { ...row.connections } });
  return {
    rows,
    async create(t) {
      rows.set(`EDITOR#${t.editorId}`, { editorId: t.editorId, linkExpiresAtMs: t.linkExpiresAtMs, connections: {} } satisfies EditorRow);
      for (const side of EDITOR_SIDES) {
        const hash = t.hashes[side];
        if (hash !== undefined) rows.set(`TICKET#${hash}`, { editorId: t.editorId, side, used: false, expiresAtMs: t.ticketExpiresAtMs } satisfies TicketRow);
      }
    },
    async issue({ editorId, side, hash, expiresAtMs, nowMs }) {
      const editor = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      if (editor === undefined || editor.linkExpiresAtMs <= nowMs) return false;
      rows.set(`TICKET#${hash}`, { editorId, side, used: false, expiresAtMs } satisfies TicketRow);
      return true;
    },
    async consume({ hash, side, connectionId, nowMs }) {
      const ticket = rows.get(`TICKET#${hash}`) as TicketRow | undefined;
      const editor = ticket === undefined ? undefined : (rows.get(`EDITOR#${ticket.editorId}`) as EditorRow | undefined);
      if (ticket === undefined || editor === undefined || ticket.used || ticket.side !== side || ticket.expiresAtMs <= nowMs) return null;
      if (editor.connections[side] !== undefined || editor.linkExpiresAtMs <= nowMs) return null;
      ticket.used = true;
      editor.connections[side] = connectionId;
      rows.set(`CONNECTION#${connectionId}`, { editorId: ticket.editorId, side });
      return { editorId: ticket.editorId };
    },
    async connection(connectionId) {
      return (rows.get(`CONNECTION#${connectionId}`) as { editorId: Id<"edt">; side: EditorSide } | undefined) ?? null;
    },
    async editor(editorId) {
      const row = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      return row === undefined ? null : link(row);
    },
    async extend(editorId, nowMs, untilMs = nowMs + EDITOR_LINK_TTL_MS) {
      const row = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      if (row === undefined || row.linkExpiresAtMs <= nowMs) return false;
      row.linkExpiresAtMs = untilMs;
      return true;
    },
    async close(editorId) {
      const row = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      if (row === undefined) return null;
      rows.delete(`EDITOR#${editorId}`);
      for (const id of Object.values(row.connections)) rows.delete(`CONNECTION#${id}`);
      return link(row);
    },
  };
}
