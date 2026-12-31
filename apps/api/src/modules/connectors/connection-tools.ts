import { CONNECTORS, connectorToolOf, customConnectorOf, type OauthConnector } from "@nd-factory/contracts/connectors";
import { connectorConnectionWriterOf, type ConnectorConnectionRow, connectorStoredTool, type ConnectorStoredTool } from "@nd-factory/contracts/rows/connectors";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { errorNameOf } from "@nd-factory/core/log";
import { z } from "zod";
import { type Loaded, personOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { failed, pageOf } from "../teams/rules.ts";
import { connectionsOf } from "./connections.ts";
import { hasEndpoint } from "./endpoints.ts";
import { isOffered, NOT_FOUND, OFF, type Offer, type OfferHandle, refused, whenOffered } from "./gate.ts";
import type { ConnectorRelayDeps } from "./ports.ts";
import { digestOf, isChanged, mergeTools } from "./stored-tools.ts";
import { createTokenSource, ReauthRequiredError } from "./tokens.ts";
import { createUpstream } from "./upstream.ts";

// コネクタの道具を本人が見て認める操作（docs/nd-factory/connector-connections.md の「道具を認める操作」）。相手から読むのは、token を復号できる
// 中継の関数（readTools）に頼む。認めるときも読み直し、本人が見たものと同じ説明だけを保存する。本人のログインだけに通すことは、操作の印で認可が守る

export type ConnectionRef = Pick<ConnectorConnectionRow, "holder_id" | "connection_id">;

/** 中継の関数の答え */
export const toolsReading = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("read"), tools: z.array(connectorStoredTool) }), z.strictObject({ kind: z.literal("reauth_required") }), z.strictObject({ kind: z.literal("unreachable") })]);
export type ToolsReading = z.infer<typeof toolsReading>;

export type ConnectionToolModuleDeps = Pick<ConnectorRelayDeps, "log" | "clock"> & {
  readonly flags: Pick<FeatureFlags, "valuesFor">;
  readonly readTools: (ref: ConnectionRef) => Promise<ToolsReading>;
};

// 中継の関数を呼ぶ期限（connector-disconnect の 8 秒）の中に、答えを返す間も収める
const READ_TIMEOUT_MS = 6_000;
// 1 行の上限（400 KB）の中に、後から読む変わった説明と、ほかの列も収める
const TOOLS_BYTES_MAX = 200_000;

const STATE_MISMATCH = refused(409, "state_mismatch");
const ITEM_INVALID = refused(400, "item_invalid");
const UNREACHABLE = refused(503, "connector_unreachable");
const REAUTH_REQUIRED = refused(409, "connection_reauth_required");

/** 中継の関数の側。相手から、本人が認められる道具を読む。接続の道具の一覧は変えない */
export async function readToolsOf(deps: Pick<ConnectorRelayDeps, "store" | "cipher" | "clock" | "log" | "fetch" | "customFetch" | "wait">, ref: ConnectionRef): Promise<ToolsReading> {
  const connection = await deps.store.connection(ref);
  const connector = connection === null ? undefined : (customConnectorOf(connection) ?? CONNECTORS.find(({ id }) => id === connection.connector));
  if (connection === null || connector?.type !== "oauth") return { kind: "unreachable" };
  try {
    return { kind: "read", tools: await createUpstream(deps, createTokenSource(deps)).acceptableTools(connector, connection, READ_TIMEOUT_MS) };
  } catch (error) {
    if (error instanceof ReauthRequiredError) return { kind: "reauth_required" };
    // 例外の文は相手の応答の本文を含みうるので、名前だけを残す
    deps.log.warn("本人に見せるコネクタの道具を読めない", { connector: connector.id, error: errorNameOf(error) });
    return { kind: "unreachable" };
  }
}

type Offered = { readonly read: Loaded<ConnectorConnectionRow>; readonly connector: OauthConnector; readonly tools: readonly ConnectorStoredTool[] };

/** 本人の接続と、相手がいま出している道具 */
async function offeredNow(deps: ConnectionToolModuleDeps, ctx: HandlerContext, on: Offer, connectionId: string): Promise<Offered | HandlerOutput> {
  const read = (await connectionsOf(ctx.db, personOf(ctx))).find(({ row }) => row.connection_id === connectionId);
  if (read === undefined) return NOT_FOUND;
  const { row } = read;
  if (!isOffered(on, row.connector)) return OFF;
  const connector = customConnectorOf(row) ?? on.types.find(({ id }) => id === row.connector);
  // 説明を宣言が持つ種類には、相手から読んで認めるものが無い
  if (connector?.type !== "oauth" || !hasEndpoint(connector, "mcp")) return ITEM_INVALID;
  if (row.state !== "connected") return REAUTH_REQUIRED;
  const { holder_id, connection_id } = row;
  const reading = await deps.readTools({ holder_id, connection_id }).catch((error: unknown): ToolsReading => {
    deps.log.warn("コネクタの中継に道具の読み出しを頼めない", { error: errorNameOf(error), connector: row.connector });
    return { kind: "unreachable" };
  });
  switch (reading.kind) {
    case "read":
      return { read, connector, tools: reading.tools };
    case "reauth_required":
      return REAUTH_REQUIRED;
    case "unreachable":
      return UNREACHABLE;
  }
}

function statusOf({ custom, tools = [] }: ConnectorConnectionRow, latest: ConnectorStoredTool): "new" | "accepted" | "changed" {
  const stored = tools.find(({ name }) => name === latest.name);
  // 用意した種類の道具は宣言が審査を済ませているので、まだ保存していなくても認めたものとする
  if (stored === undefined) return custom === undefined ? "accepted" : "new";
  return isChanged(stored, latest) ? "changed" : "accepted";
}

const list = (deps: ConnectionToolModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const { connection_id, ...paging } = raw as { readonly connection_id: string; readonly limit?: number; readonly cursor?: string };
  const offered = await offeredNow(deps, ctx, on, connection_id);
  if ("result" in offered) return offered;
  const { read, connector, tools } = offered;
  const page = pageOf(tools, ({ name }) => name, paging);
  const items = page.items.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema_json: JSON.stringify(tool.input_schema),
    digest: digestOf(tool),
    status: statusOf(read.row, tool),
    skip_confirmation: connectorToolOf(connector, tool.name)?.access === "read",
  }));
  return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
};

type Accept = { readonly connection_id: string; readonly tools: readonly { readonly name: string; readonly digest: string; readonly skip_confirmation?: boolean }[] };

const accept = (deps: ConnectionToolModuleDeps): OfferHandle => async (raw, ctx, on) => {
  const { connection_id, tools: chosen } = raw as Accept;
  const offered = await offeredNow(deps, ctx, on, connection_id);
  if ("result" in offered) return offered;
  const { read, tools: latest } = offered;
  const { row } = read;
  // 用意した種類の読む・書くは、宣言が決める
  if (row.custom === undefined && chosen.some(({ skip_confirmation }) => skip_confirmation !== undefined)) return ITEM_INVALID;
  const digests = new Map(latest.map((tool) => [tool.name, digestOf(tool)]));
  if (chosen.some(({ name, digest }) => digests.get(name) !== digest)) return STATE_MISMATCH;

  const accepted = new Map(chosen.map(({ name, skip_confirmation }) => [name, skip_confirmation === true ? ("read" as const) : ("write" as const)]));
  const isKept = ({ name }: { readonly name: string }): boolean => !accepted.has(name);
  const custom = row.custom === undefined ? undefined : { ...row.custom, tools: [...row.custom.tools.filter(isKept), ...[...accepted].map(([name, access]) => ({ name, access }))] };
  const declared = new Set(custom?.tools.map(({ name }) => name));
  // 認めた道具は前の説明を捨てて新しい説明で入れ、ほかは中継の読み直しと同じに重ねる。自分で足したコネクタの、認めていない道具は保存しない
  const usable = custom === undefined ? latest : latest.filter(({ name }) => declared.has(name));
  const tools = mergeTools((row.tools ?? []).filter(isKept), usable);
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  if (bytes > TOOLS_BYTES_MAX) return { result: failed(409, "connector_tools_too_large", { now: bytes, limit: TOOLS_BYTES_MAX, unit: "bytes", reduce: "remove" }), writes: [] };
  const now = ctx.clock.iso();
  const next: ConnectorConnectionRow = { ...row, ...(custom === undefined ? {} : { custom }), tools, tools_read_at: now, updated_at: now };
  return {
    result: { ok: true, item: { connection_id: row.connection_id, version: row.version + 1 } },
    writes: [replaceRead({ table: "connectors", codec: connectorConnectionWriterOf(next), read, next, onConflict: "state_mismatch" })],
  };
};

export function createConnectionToolHandlers(deps: ConnectionToolModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "connection_tools.list": whenOffered(deps.flags, list(deps)),
    "connection_tools.accept": whenOffered(deps.flags, accept(deps)),
  };
}
