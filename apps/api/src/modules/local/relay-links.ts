import type { BrowserEndReason } from "@nd-factory/contracts/rows/local/browser-connections";
import type { OperationName } from "@nd-factory/contracts/operations";
import type { SessionEditorRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { readOwnerMachines } from "../machines/rows.ts";
import { personOf } from "../projects/rows.ts";
import { readOwners } from "../saas/index.ts";
import { endBrowserConnections, endStaleDeveloperConnections } from "./browser-connections.ts";
import { closeEditors, type EditorAccess } from "./editors.ts";
import { closeMachineStatusLinks } from "./machine-status.ts";
import { closeTerminals } from "./terminal-rows.ts";

// 中継で結んだ接続（セッションのエディターと、手元の Chrome への接続）を、同じ条件で切る（docs/nd-factory/detail/session-editor.md の「切るとき」）。
// どれも投げず、切れなかった接続は 15 分の期限で中継が止める

export type LinkClosing = { readonly access: EditorAccess | undefined; readonly db: Db; readonly nowMs: number; readonly log?: Logger | undefined };

/** 切る範囲を決める、つないだセッションとサインイン */
export type LinkOpener = Pick<SessionEditorRow, "session_id" | "team_id" | "cognito_sub" | "login_session_id">;

/**
 * マシンの、条件に合う接続をすべて切り、ターミナルのシェルを終えさせる。切った接続の数を返す。
 * nd ランタイムは中継が切れるとすぐ指示を読むので、ターミナルを先に閉じておく
 */
export async function closeLinks(closing: LinkClosing, machineId: string, match: (opener: LinkOpener) => boolean, reason: BrowserEndReason): Promise<number> {
  await closeTerminals(closing.db, machineId, match, closing.log);
  const editors = await closeEditors(closing.access, closing.db, machineId, match, closing.log);
  return editors + (await endBrowserConnections(closing, machineId, match, reason));
}

/** 登録を解除したマシンの接続をすべて切る。セッションに付かない「ステータス」パネルの中継も含む */
export async function closeMachineLinks(closing: LinkClosing, machineId: string): Promise<number> {
  const statuses = await closeMachineStatusLinks(closing.access, closing.db, machineId, () => true, closing.log);
  return statuses + (await closeLinks(closing, machineId, () => true, "machine"));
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

/** 持ち主のマシンの、そのサインインでつないだ接続を切る（サインアウト・ログインの連携の解除）。「ステータス」パネルの中継も切る */
export function closeLoginLinks(closing: LinkClosing, ownerId: Id<"usr">, opener: LoginOpener): Promise<number> {
  const isOpener = (row: Pick<LinkOpener, "cognito_sub" | "login_session_id">): boolean => row.cognito_sub === opener.cognitoSub && (opener.sessionId === undefined || row.login_session_id === opener.sessionId);
  return acrossMachines(closing, ownerId, async (machineId) => (await closeMachineStatusLinks(closing.access, closing.db, machineId, isOpener, closing.log)) + (await closeLinks(closing, machineId, isOpener, "sign_out")));
}

/** 持ち主のマシンの、その Chrome への接続を切る（Chrome の登録の削除） */
export const closeChromeLinks = (closing: LinkClosing, ownerId: Id<"usr">, localBrowserId: string): Promise<number> =>
  acrossMachines(closing, ownerId, (machineId) => endBrowserConnections(closing, machineId, (row) => row.local_browser_id === localBrowserId, "browser"));

/** 持ち主のマシンの、もう開発者モードでない開発者モードの接続を切る */
const closeStaleDeveloperLinks = (closing: LinkClosing, ownerId: Id<"usr">): Promise<number> => acrossMachines(closing, ownerId, (machineId) => endStaleDeveloperConnections(closing, machineId));

/**
 * 開発者モードの条件（docs/nd-factory/local-browser.md の「開発者モード」）を外し得る操作と、判定をやり直す人。
 * self は呼んだ本人、named は要素が指す利用者、owners はすべての SaaS オーナー（プロジェクトが、だれから見えなくなるかを操作ごとに数えない）
 */
const DEVELOPER_MODE_ENDERS: Readonly<Partial<Record<OperationName, "self" | "named" | "owners">>> = {
  "saas_developer_modes.update": "self",
  "saas_owners.remove": "named",
  "users.delete": "self",
  "seats.delete": "named",
  "seats.leave": "self",
  "teams.delete": "owners",
  "project_transfers.accept": "owners",
  "projects.archive": "owners",
  "work_repositories.update": "owners",
  "work_repositories.delete": "owners",
};

/** 操作の表のうち開発者モードの条件を外し得る操作に、確定の後に外れた接続を切る続きを足す。設定の案も同じ表の操作を呼ぶので、同じに切れる */
export function withDeveloperLinksClosed(handlers: Readonly<Record<string, Handler>>, closingOf: (db: Db) => LinkClosing): Readonly<Record<string, Handler>> {
  const wrapped = Object.entries(DEVELOPER_MODE_ENDERS).flatMap(([name, whose]) => {
    const handler = handlers[name];
    if (handler === undefined) return [];
    const closing: Handler = async (item, ctx) => {
      const out = await handler(item, ctx);
      const afterCommit = async (): Promise<void> => {
        await out.afterCommit?.();
        const people = whose === "owners" ? (await readOwners(ctx.db)).map(({ row }) => row.user_id) : [whose === "self" ? personOf(ctx) : (item as { readonly user_id: string }).user_id];
        for (const person of people) await closeStaleDeveloperLinks(closingOf(ctx.db), person as Id<"usr">);
      };
      return { ...out, afterCommit };
    };
    return [[name, closing] as const];
  });
  return { ...handlers, ...Object.fromEntries(wrapped) };
}
