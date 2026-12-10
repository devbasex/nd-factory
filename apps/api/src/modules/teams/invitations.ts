import { readRow, rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { invitationCodec, seatCodec, type InvitationRow } from "@nd-factory/contracts/rows/teams";
import { loginCodec } from "@nd-factory/contracts/rows/users";
import { putIfAbsent, replaceIfVersion, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db, Row } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { emailMatches, failed, INVITATION_TTL_MS, invitationStateOf, pageOf } from "./rules.ts";
import type { TeamModuleDeps } from "./index.ts";

// 招待の 4 操作: invitations.list・invitations.create・invitations.accept・invitations.delete

type ListItem = { readonly team_id: Id<"team">; readonly limit?: number; readonly cursor?: string };
type CreateItem = { readonly team_id: Id<"team">; readonly email: string; readonly role: "owner" | "member" };
type AcceptItem = { readonly team_id: Id<"team">; readonly invitation_id: Id<"inv"> };
type DeleteItem = AcceptItem;

async function readInvitation(db: Db, teamId: Id<"team">, invitationId: Id<"inv">) {
  const raw = await db.get("teams", { pk: `TEAM#${teamId}`, sk: `INVITE#${invitationId}` }, true);
  if (raw === null) return null;
  const read = readRow(invitationCodec, raw);
  if (!read.ok) throw new Error(`招待の行の形が合わない: ${read.reason}`);
  return { row: read.row, raw, stored: read.stored };
}

// 受ける人のログインの組を、ページを最後まで強い整合で読む。形の合わない行は数えない（一致の根拠にしない）
async function loginsOf(db: Db, userId: Id<"usr">): Promise<{ accountLabel?: string; emailVerified: boolean }[]> {
  const out: { accountLabel?: string; emailVerified: boolean }[] = [];
  let startKey = null as Awaited<ReturnType<Db["query"]>>["lastKey"];
  do {
    const page = await db.query("users", { partition: { column: "pk", value: `USER#${userId}` }, sort: { column: "sk", op: "begins_with", value: "LOGIN#" } }, { consistent: true, startKey });
    for (const raw of page.items) {
      const read = readRow(loginCodec, raw);
      if (read.ok) out.push({ ...(read.row.account_label === undefined ? {} : { accountLabel: read.row.account_label }), emailVerified: read.row.email_verified });
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

const listState = (state: ReturnType<typeof invitationStateOf>): "pending" | "accepted" | "withdrawn" | "expired" => (state === "open" ? "pending" : state);

const principalId = (ctx: Parameters<Handler>[1]): Id<"usr"> => {
  if (ctx.principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
  return ctx.principal.userId;
};

const rowOf = (row: InvitationRow, nowMs: number) => ({
  invitation_id: row.invitation_id,
  email: row.email,
  role: row.role,
  state: listState(invitationStateOf(row, nowMs)),
  created_at: row.created_at,
  expires_at: row.expires_at,
});

export const invitationsListHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ListItem;
    const rows: InvitationRow[] = [];
    let startKey = null as Awaited<ReturnType<Db["query"]>>["lastKey"];
    do {
      const page = await ctx.db.query("teams", { partition: { column: "pk", value: `TEAM#${item.team_id}` }, sort: { column: "sk", op: "begins_with", value: "INVITE#" } }, { consistent: true, startKey });
      for (const stored of page.items) {
        const read = readRow(invitationCodec, stored);
        if (!read.ok) throw new Error(`招待の行の形が合わない: ${read.reason}`);
        rows.push(read.row);
      }
      startKey = page.lastKey;
    } while (startKey !== null);
    const nowMs = deps.clock.epochMs();
    const page = pageOf(rows, (r) => r.invitation_id, item);
    return { result: { ok: true, items: page.items.map((r) => rowOf(r, nowMs)), next_cursor: page.next_cursor }, writes: [] };
  };

export const invitationsCreateHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as CreateItem;
    const invitationId = newId("inv", deps.clock);
    const nowMs = deps.clock.epochMs();
    const write = putIfAbsent({
      table: "teams",
      item: rowToCreate(invitationCodec, {
        invitation_id: invitationId,
        team_id: item.team_id,
        email: item.email,
        role: item.role,
        created_by: principalId(ctx),
        created_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + INVITATION_TTL_MS).toISOString(),
        version: 1,
      }),
      onConflict: "state_mismatch",
    });
    return { result: { ok: true, item: { invitation_id: invitationId, team_id: item.team_id } }, writes: [write] };
  };

// 判定の順: (1) 招待の行の有無とメールの一致、(2) 状態。(1) で外れたら、招待が無いときと同じ 404 を返し、状態を知らせない
export const invitationsAcceptHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as AcceptItem;
    const userId = principalId(ctx);
    const invitation = await readInvitation(ctx.db, item.team_id, item.invitation_id);
    const matched = invitation !== null && emailMatches(invitation.row.email, await loginsOf(ctx.db, userId));
    if (invitation === null || !matched) {
      deps.log?.info("招待を受けられない", { outcome: "not_matched" });
      return { result: failed(404, "not_found"), writes: [] };
    }
    const state = invitationStateOf(invitation.row, deps.clock.epochMs());
    if (state !== "open") {
      deps.log?.info("招待を受けられない", { outcome: state });
      return { result: failed(409, `invitation_${state}`), writes: [] };
    }
    const now = deps.clock.iso();
    // 席を先に並べる: 同じ人が同時に 2 回受けたときは席の外れ（state_mismatch）を先に当てる。チームの行の version は上げない
    const seat = putIfAbsent({ table: "teams", item: rowToCreate(seatCodec, { team_id: item.team_id, user_id: userId, role: invitation.row.role, added_at: now, version: 1 }), onConflict: "state_mismatch" });
    const accepted = replaceIfVersion({
      table: "teams",
      item: rowReplaceOf(invitationCodec, invitation.raw, { ...invitation.row, accepted_by: userId, accepted_at: now }) as Row,
      version: invitation.row.version,
      incarnation: invitation.row.incarnation,
      expect: { version: invitation.stored.version, incarnation: invitation.stored.incarnation },
      onConflict: "version_mismatch",
    });
    deps.log?.info("招待を受けた", { outcome: "accepted" });
    return {
      result: { ok: true, item: { team_id: item.team_id, invitation_id: item.invitation_id } },
      writes: [seat, accepted],
      // 別の端末が先に受けた招待の行の外れは、受け済みとして返す
      conflicts: [undefined, { result: failed(409, "invitation_accepted") }],
    };
  };

// open と expired の招待に取り下げの印を書く
export const invitationsDeleteHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as DeleteItem;
    const invitation = await readInvitation(ctx.db, item.team_id, item.invitation_id);
    if (invitation === null) return { result: failed(404, "not_found"), writes: [] };
    const state = invitationStateOf(invitation.row, deps.clock.epochMs());
    if (state === "accepted" || state === "withdrawn") return { result: failed(409, `invitation_${state}`), writes: [] };
    const write = replaceIfVersion({
      table: "teams",
      item: rowReplaceOf(invitationCodec, invitation.raw, { ...invitation.row, withdrawn_at: deps.clock.iso() }) as Row,
      version: invitation.row.version,
      incarnation: invitation.row.incarnation,
      expect: { version: invitation.stored.version, incarnation: invitation.stored.incarnation },
      onConflict: "version_mismatch",
    });
    return { result: { ok: true, item: { invitation_id: item.invitation_id } }, writes: [write] };
  };
