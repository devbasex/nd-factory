import type { BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import type { SessionEditorRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readOwnerMachines } from "../machines/rows.ts";
import { endBrowserConnections } from "./browser-connections.ts";
import { closeEditors, type EditorAccess } from "./editors.ts";

// 中継で結んだ接続（セッションのエディターと、手元の Chrome への接続）を、同じ条件で切る（docs/nd-factory/detail/session-editor.md の「切るとき」）。
// どれも投げず、切れなかった接続は 15 分の期限で中継が止める

export type LinkClosing = { readonly access: EditorAccess | undefined; readonly db: Db; readonly nowMs: number; readonly log?: Logger | undefined };

/** 切る範囲を決める、つないだセッションとサインイン */
export type LinkOpener = Pick<SessionEditorRow, "session_id" | "team_id" | "cognito_sub" | "login_session_id">;

/** マシンの、条件に合う接続をすべて切る。切った数を返す */
export async function closeLinks(closing: LinkClosing, machineId: string, match: (opener: LinkOpener) => boolean, reason: BrowserEndReason): Promise<number> {
  const editors = await closeEditors(closing.access, closing.db, machineId, match, closing.log);
  return editors + (await endBrowserConnections(closing, machineId, match, reason));
}

async function acrossMachines({ access, db, log }: LinkClosing, ownerId: Id<"usr">, close: (machineId: string) => Promise<number>): Promise<number> {
  if (access === undefined) return 0;
  let closed = 0;
  try {
    for (const machine of await readOwnerMachines(db, ownerId)) closed += await close(machine.machine_id);
  } catch (error) {
    log?.warn("中継の接続を切るマシンを読めない", { error: error instanceof Error ? error.name : "unknown" });
  }
  return closed;
}

/** つないだサインイン。sessionId を省くと、その Cognito の主体のすべてのセッション（ログインの連携の解除） */
type LoginOpener = { readonly cognitoSub: string; readonly sessionId?: string };

/** 持ち主のマシンの、そのサインインでつないだ接続を切る（サインアウト・ログインの連携の解除） */
export const closeLoginLinks = (closing: LinkClosing, ownerId: Id<"usr">, opener: LoginOpener): Promise<number> =>
  acrossMachines(closing, ownerId, (machineId) => closeLinks(closing, machineId, (row) => row.cognito_sub === opener.cognitoSub && (opener.sessionId === undefined || row.login_session_id === opener.sessionId), "sign_out"));

/** 持ち主のマシンの、その Chrome への接続を切る（Chrome の登録の削除） */
export const closeChromeLinks = (closing: LinkClosing, ownerId: Id<"usr">, localBrowserId: string): Promise<number> =>
  acrossMachines(closing, ownerId, (machineId) => endBrowserConnections(closing, machineId, (row) => row.local_browser_id === localBrowserId, "browser"));
