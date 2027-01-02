import { connectorsOn, customConnectorsOn } from "@nd-factory/contracts/connectors";
import { connectorConfirmationCodec, connectorConfirmationKey, type ConnectorConfirmationRow, type ConnectorConnectionRow, customConnectorId } from "@nd-factory/contracts/rows/connectors";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load, loadAll, type Loaded, personOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { refOf } from "../secrets/account-group-choices.ts";
import { pageOf } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import type { ToolArguments } from "./cipher.ts";
import { connectionsOf } from "./connection-teams.ts";
import { NOT_FOUND, OFF, refused } from "./gate.ts";

// 書き込みの確認を本人が読み、答える操作（docs/nd-factory/connectors.md の「書き込みの確認」）。確認を作るのも、答えの後に相手へ送るのも中継（relay-confirmations.ts）で、
// ここでは送らない。渡す値はこの関数では復号できず、中継の関数に頼む

export type ConfirmationRef = Pick<ConnectorConfirmationRow, "holder_id" | "confirmation_id">;

export type ConfirmationModuleDeps = {
  readonly flags: Pick<FeatureFlags, "valuesFor">;
  // 値を復号できる中継の関数に頼む。確認が無ければ null
  readonly openArguments: (ref: ConfirmationRef) => Promise<ToolArguments | null>;
};

/** isOn は、確認を出してよいコネクタか。用意した種類は種類のトグル、自分で足したものは専用のトグルで決まる */
type Handle = (item: unknown, ctx: HandlerContext, isOn: (connector: string) => boolean) => Promise<HandlerOutput>;

const TABLE = "connectors";
const STATE_MISMATCH = refused(409, "state_mismatch");

const ANSWERED = { approve: "approved", decline: "declined" } as const;

const isExpired = ({ expires_at }: ConnectorConfirmationRow, clock: Clock): boolean => Date.parse(expires_at) <= clock.epochMs();

/** 接続のチーム。connections.list と同じく、本人が席を外れたチームは、まだ決まっていないのと同じに null */
const shownTeam = async (ctx: HandlerContext, { team_id }: ConnectorConnectionRow): Promise<string | null> =>
  team_id !== undefined && (await seatOf(ctx.db, team_id as Id<"team">, personOf(ctx))) !== null ? team_id : null;

const shownOf = async (ctx: HandlerContext, { confirmation_id, connector, connection_id, session_id, tool, created_at, expires_at }: ConnectorConfirmationRow, connection: ConnectorConnectionRow) => ({
  confirmation_id, connector, connection_id, session_id, tool, created_at, expires_at,
  team_id: await shownTeam(ctx, connection),
  account_group: refOf(connection.account_group),
  host: connection.custom === undefined ? null : new URL(connection.custom.url).hostname,
});

/** 書ける接続。切断した接続と、読むだけに戻した接続は持たない（答えても送れないので、確認も見せない） */
const writableOf = async (...given: Parameters<typeof connectionsOf>) => new Map((await connectionsOf(...given)).filter(({ row }) => row.access === "write").map(({ row }) => [row.connection_id, row]));

/** 本人だけに通す。委任は認可が先に断るが、ミッションの証明は読む操作を通るので、ここで断る */
const forPerson =
  (handle: Handle): Handle =>
  async (item, ctx, isOn) => (ctx.principal.kind === "human" ? handle(item, ctx, isOn) : NOT_FOUND);

const list: Handle = async (raw, ctx, isOn) => {
  const userId = personOf(ctx);
  const [rows, writable] = await Promise.all([loadAll(ctx.db, connectorConfirmationCodec, connectorConfirmationKey({ holder_id: userId, confirmation_id: "cnf_" }).pk, "CONFIRMATION#", TABLE), writableOf(ctx.db, userId)]);
  const waiting = rows.flatMap(({ row }) => {
    const connection = writable.get(row.connection_id);
    return connection !== undefined && row.state === "waiting" && !isExpired(row, ctx.clock) && isOn(row.connector) ? [{ row, connection }] : [];
  });
  const page = pageOf(waiting, ({ row }) => row.confirmation_id, raw as { readonly limit?: number; readonly cursor?: string });
  const items = await Promise.all(page.items.map(({ row, connection }) => shownOf(ctx, row, connection)));
  return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
};

/** 本人の確認。トグルが Off のものは、一覧と同じく無いものとする */
async function readOwn(raw: unknown, ctx: Parameters<Handle>[1], isOn: Parameters<Handle>[2]): Promise<Loaded<ConnectorConfirmationRow> | null> {
  const { confirmation_id } = raw as Pick<ConnectorConfirmationRow, "confirmation_id">;
  const read = await load(ctx.db, connectorConfirmationCodec, connectorConfirmationKey({ holder_id: personOf(ctx), confirmation_id }), TABLE);
  return read !== null && isOn(read.row.connector) ? read : null;
}

const get = ({ openArguments }: ConfirmationModuleDeps): Handle => async (raw, ctx, isOn) => {
  const [read, writable] = await Promise.all([readOwn(raw, ctx, isOn), writableOf(ctx.db, personOf(ctx))]);
  const connection = read === null ? undefined : writable.get(read.row.connection_id);
  if (read === null || connection === undefined || isExpired(read.row, ctx.clock)) return NOT_FOUND;
  const { holder_id, confirmation_id, state } = read.row;
  const args = await openArguments({ holder_id, confirmation_id });
  return args === null ? NOT_FOUND : { result: { ok: true, item: { ...(await shownOf(ctx, read.row, connection)), state, arguments_json: JSON.stringify(args) } }, writes: [] };
};

const answer: Handle = async (raw, ctx, isOn) => {
  const read = await readOwn(raw, ctx, isOn);
  if (read === null) return NOT_FOUND;
  const { row } = read;
  const state = ANSWERED[(raw as { readonly answer: keyof typeof ANSWERED }).answer];
  const done = (now: ConnectorConfirmationRow["state"]): HandlerOutput["result"] => ({ ok: true, item: { confirmation_id: row.confirmation_id, state: now } });
  // 同じ答えの送り直し。「行う」の後に、もう送り終えていることもある
  if (row.state === state || (row.state === "sent" && state === "approved")) return { result: done(row.state), writes: [] };
  if (row.state !== "waiting" || isExpired(row, ctx.clock)) return STATE_MISMATCH;
  return { result: done(state), writes: [replaceRead({ table: TABLE, codec: connectorConfirmationCodec, read, next: { ...row, state }, onConflict: "state_mismatch" })] };
};

/** 用意した種類も自分で足したコネクタも使えなければ、表に触れずに断る。用意した種類だけを見る whenConnectorsOn は使えない */
const whenAnyOn =
  (flags: ConfirmationModuleDeps["flags"], handle: Handle): Handler =>
  async (item, ctx) => {
    const values = new Map((await flags.valuesFor(personOf(ctx))).map(({ name, on }) => [name, on]));
    const [types, isCustomOn] = [connectorsOn(values), customConnectorsOn(values)];
    if (types.length === 0 && !isCustomOn) return OFF;
    return handle(item, ctx, (connector) => (customConnectorId.safeParse(connector).success ? isCustomOn : types.some(({ id }) => id === connector)));
  };

export function createConfirmationHandlers(deps: ConfirmationModuleDeps): Readonly<Record<string, Handler>> {
  const guarded = (handle: Handle): Handler => whenAnyOn(deps.flags, forPerson(handle));
  return {
    "connector_confirmations.list": guarded(list),
    "connector_confirmations.get": guarded(get(deps)),
    "connector_confirmations.answer": guarded(answer),
  };
}
