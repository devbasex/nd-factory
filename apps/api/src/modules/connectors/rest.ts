import type { CallToolResult } from "@modelcontextprotocol/client";
import type { ConnectorRestCall, OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow } from "@nd-factory/contracts/rows/connectors";
import { fetchStream } from "@nd-factory/core/outbound";
import { z } from "zod";
import type { ConnectorTokens, ToolArguments } from "./cipher.ts";
import { directFetch, UndeclaredEndpointError } from "./endpoints.ts";
import type { ConnectorRelayDeps } from "./ports.ts";
import { textOf } from "./relay-answers.ts";
import type { ConnectorTokenSource } from "./tokens.ts";
import { CALL_TIMEOUT_MS, withoutTokens } from "./upstream.ts";

// 公式の MCP サーバーを使えない相手の REST API への送信（docs/nd-factory/connector-services.md の「REST API の種類」）。
// 送るのは、宣言の URL を渡す値で埋めた GET だけである

// 1 回の応答の大きさの上限。関数のメモリに収め、AI には分けて読ませる
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TOO_LARGE_TEXT = "The answer was larger than 4 MB, so it was not returned. Read a smaller part.";
// 失敗の応答のうち、AI に見せる長さ
const MAX_ERROR_LENGTH = 2_000;

/** 渡した値が、宣言の引数の形に合わない。文は、渡した値と宣言だけから作る */
export class ToolArgumentsError extends Error {
  override name = "ToolArgumentsError";
}

/** 渡す値が、宣言の引数の形に合うことを確かめる。合わなければ投げる */
export function checkArguments(inputSchema: Readonly<Record<string, unknown>>, args: ToolArguments): void {
  const checked = z.fromJSONSchema(inputSchema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(args);
  if (!checked.success) throw new ToolArgumentsError(z.prettifyError(checked.error));
}

/** 宣言の URL を、渡す値で埋める。宣言の path から外れる形にはしない */
export function restUrlOf({ url, input_schema }: ConnectorRestCall, args: ToolArguments): URL {
  checkArguments(input_schema, args);
  const query = new Map(Object.entries(args).map(([name, value]) => [name, String(value)]));
  const filled = url.replaceAll(/\{(\w+)\}/g, (_, name: string) => {
    const value = query.get(name) ?? "";
    query.delete(name);
    return encodeURIComponent(value);
  });
  const target = new URL(filled);
  // 「..」などで、別の path に読み替えられた
  if (target.href !== filled) throw new UndeclaredEndpointError("宣言の URL から外れる値は送らない");
  target.search = new URLSearchParams([...query]).toString();
  return target;
}

/** 応答の本文。上限を超えたら、残りを読まずに null */
async function bodyOf(response: Response): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Answered = { readonly status: number; readonly body: string | null };

// Figma は、無効か期限切れの token を 403 で断り、見られないファイルなどの 403 とは本文で分かれる
const isTokenRefused = ({ status, body }: Answered): boolean => status === 401 || (status === 403 && /(?:invalid|expired) token|token (?:is |has )?(?:invalid|expired)/i.test(body ?? ""));

function resultOf({ status, body }: Answered): CallToolResult {
  // 本文は相手が書いたものなので、例外の文に入れない
  if (status >= 500) throw new Error(`相手が ${status} を返した`);
  if (body === null) return { isError: true, content: [textOf(TOO_LARGE_TEXT)] };
  if (status === 200) return { content: [textOf(body)] };
  const hint = status === 429 ? " Too many requests: wait before trying again." : "";
  return { isError: true, content: [textOf(`The service answered ${status}.${hint}`), textOf(body.slice(0, MAX_ERROR_LENGTH))] };
}

export function createRestCall(deps: Pick<ConnectorRelayDeps, "fetch">, tokens: ConnectorTokenSource) {
  return async (connector: OauthConnector, connection: ConnectorConnectionRow, rest: ConnectorRestCall, args: ToolArguments): Promise<CallToolResult> => {
    const url = restUrlOf(rest, args);
    const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const send = directFetch(connector, deps.fetch ?? fetchStream);
    const seen: ConnectorTokens[] = [];
    const ask = async ({ access_token }: ConnectorTokens): Promise<Answered> => {
      const response = await send(url, { headers: { accept: "application/json", authorization: `Bearer ${access_token}` }, signal });
      return { status: response.status, body: await bodyOf(response) };
    };
    const current = await tokens.current(connector, connection, seen);
    let answered = await ask(current);
    if (isTokenRefused(answered)) answered = await ask(await tokens.replace(connector, connection, seen, current.access_token));
    // 更新した token も断られた
    if (isTokenRefused(answered)) throw await tokens.requireReauth(connection);
    return withoutTokens(resultOf(answered), seen);
  };
}
