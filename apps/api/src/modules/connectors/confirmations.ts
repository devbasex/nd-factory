import { connectorConfirmationCodec, connectorConfirmationKey, type ConnectorConfirmationRow } from "@nd-factory/contracts/rows/connectors";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { load, loadAll, type Loaded, personOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { refOf } from "../secrets/account-group-choices.ts";
import { pageOf } from "../teams/rules.ts";
import type { ToolArguments } from "./cipher.ts";
import { connectionsOf } from "./connections.ts";
import { type Handle, NOT_FOUND, refused, whenConnectorsOn } from "./gate.ts";

// 書き込みの確認を本人が読み、答える操作（docs/nd-factory/connectors.md の「書き込みの確認」）。確認を作るのも、答えの後に相手へ送るのも中継（relay-confirmations.ts）で、
// ここでは送らない。渡す値はこの関数では復号できず、中継の関数に頼む

export type ConfirmationRef = Pick<ConnectorConfirmationRow, "holder_id" | "confirmation_id">;

export type ConfirmationModuleDeps = {
  readonly flags: Pick<FeatureFlags, "valuesFor">;
  // 値を復号できる中継の関数に頼む。確認が無ければ null
  readonly openArguments: (ref: ConfirmationRef) => Promise<ToolArguments | null>;
};

const TABLE = "connectors";
const STATE_MISMATCH = refused(409, "state_mismatch");

const ANSWERED = { approve: "approved", decline: "declined" } as const;

const isExpired = ({ expires_at }: ConnectorConfirmationRow, clock: Clock): boolean => Date.parse(expires_at) <= clock.epochMs();

const shownOf = ({ confirmation_id, connector, connection_id, session_id, tool, created_at, expires_at }: ConnectorConfirmationRow, groups: Awaited<ReturnType<typeof groupsOf>>) => ({
  confirmation_id, connector, connection_id, session_id, tool, created_at, expires_at,
  account_group: refOf(groups.get(connection_id)),
});

/** 書ける接続ごとの、今入っているアカウントグループ。切断した接続と、読むだけに戻した接続は持たない（答えても送れないので、確認も見せない） */
const groupsOf = async (...given: Parameters<typeof connectionsOf>) => new Map((await connectionsOf(...given)).filter(({ row }) => row.access === "write").map(({ row }) => [row.connection_id, row.account_group]));

/** 本人だけに通す。委任は認可が先に断るが、ミッションの証明は読む操作を通るので、ここで断る */
const forPerson =
  (handle: Handle): Handle =>
  async (item, ctx, on) => (ctx.principal.kind === "human" ? handle(item, ctx, on) : NOT_FOUND);

const list: Handle = async (raw, ctx, on) => {
  const userId = personOf(ctx);
  const [rows, groups] = await Promise.all([loadAll(ctx.db, connectorConfirmationCodec, connectorConfirmationKey({ holder_id: userId, confirmation_id: "cnf_" }).pk, "CONFIRMATION#", TABLE), groupsOf(ctx.db, userId)]);
  const waiting = rows.map(({ row }) => row).filter((row) => row.state === "waiting" && !isExpired(row, ctx.clock) && groups.has(row.connection_id) && on.some(({ id }) => id === row.connector));
  const page = pageOf(waiting, (row) => row.confirmation_id, raw as { readonly limit?: number; readonly cursor?: string });
  return { result: { ok: true, items: page.items.map((row) => shownOf(row, groups)), next_cursor: page.next_cursor }, writes: [] };
};

/** 本人の確認。種類のトグルが Off のものは、一覧と同じく無いものとする */
async function readOwn(raw: unknown, ctx: Parameters<Handle>[1], on: Parameters<Handle>[2]): Promise<Loaded<ConnectorConfirmationRow> | null> {
  const { confirmation_id } = raw as Pick<ConnectorConfirmationRow, "confirmation_id">;
  const read = await load(ctx.db, connectorConfirmationCodec, connectorConfirmationKey({ holder_id: personOf(ctx), confirmation_id }), TABLE);
  return read !== null && on.some(({ id }) => id === read.row.connector) ? read : null;
}

const get = ({ openArguments }: ConfirmationModuleDeps): Handle => async (raw, ctx, on) => {
  const [read, groups] = await Promise.all([readOwn(raw, ctx, on), groupsOf(ctx.db, personOf(ctx))]);
  if (read === null || isExpired(read.row, ctx.clock) || !groups.has(read.row.connection_id)) return NOT_FOUND;
  const { holder_id, confirmation_id, state } = read.row;
  const args = await openArguments({ holder_id, confirmation_id });
  return args === null ? NOT_FOUND : { result: { ok: true, item: { ...shownOf(read.row, groups), state, arguments_json: JSON.stringify(args) } }, writes: [] };
};

const answer: Handle = async (raw, ctx, on) => {
  const read = await readOwn(raw, ctx, on);
  if (read === null) return NOT_FOUND;
  const { row } = read;
  const state = ANSWERED[(raw as { readonly answer: keyof typeof ANSWERED }).answer];
  const done = (now: ConnectorConfirmationRow["state"]): HandlerOutput["result"] => ({ ok: true, item: { confirmation_id: row.confirmation_id, state: now } });
  // 同じ答えの送り直し。「行う」の後に、もう送り終えていることもある
  if (row.state === state || (row.state === "sent" && state === "approved")) return { result: done(row.state), writes: [] };
  if (row.state !== "waiting" || isExpired(row, ctx.clock)) return STATE_MISMATCH;
  return { result: done(state), writes: [replaceRead({ table: TABLE, codec: connectorConfirmationCodec, read, next: { ...row, state }, onConflict: "state_mismatch" })] };
};

export function createConfirmationHandlers(deps: ConfirmationModuleDeps): Readonly<Record<string, Handler>> {
  const guarded = (handle: Handle): Handler => whenConnectorsOn(deps.flags, forPerson(handle));
  return {
    "connector_confirmations.list": guarded(list),
    "connector_confirmations.get": guarded(get(deps)),
    "connector_confirmations.answer": guarded(answer),
  };
}
