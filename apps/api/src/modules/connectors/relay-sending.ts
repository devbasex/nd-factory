import { connectorToolOf, type OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow } from "@nd-factory/contracts/rows/connectors";
import { errorNameOf } from "@nd-factory/core/log";
import type { ToolArguments } from "./cipher.ts";
import { createLoginCalls } from "./login.ts";
import type { ConnectorGrant, ConnectorRelayDeps } from "./ports.ts";
import { type Answer, changedText, EXTERNAL_NOTE, failure, needsAuth, reauthText, textOf } from "./relay-answers.ts";
import { createRestCall, ToolArgumentsError } from "./rest.ts";
import { mergeTools, toolsAreDue, toolsOf } from "./stored-tools.ts";
import { createTokenSource, ReauthRequiredError } from "./tokens.ts";
import { createUpstream, UpstreamProtocolError } from "./upstream.ts";

export type Send = (connection: ConnectorConnectionRow) => Promise<Answer>;
export type RelaySending = ReturnType<typeof createRelaySending>;

/** 相手への送信。送る前に、道具が今も使えるかを確かめる */
export function createRelaySending(deps: ConnectorRelayDeps) {
  const { store, clock, log, settingsUrl, browser } = deps;
  const tokens = createTokenSource(deps);
  const upstream = createUpstream(deps, tokens);
  const callRest = createRestCall(deps, tokens);
  const callLoginTool = createLoginCalls(deps);

  /** 1 日に 1 回、相手の一覧を読み直して保存する。読めなければ前の一覧のまま続ける */
  async function withFreshTools(connector: OauthConnector, connection: ConnectorConnectionRow): Promise<ConnectorConnectionRow> {
    if (!toolsAreDue(connector, connection, clock)) return connection;
    let next = connection;
    try {
      const { tools: now, isComplete } = await upstream.listTools(connector, connection);
      const tools = mergeTools(connection.tools ?? [], now);
      // 一部のサーバーから読めなければ、読んだ時刻を進めず、次の呼び出しで読み直す。変わらない一覧を、呼び出しのたびに書かない
      if (!isComplete && JSON.stringify(tools) === JSON.stringify(connection.tools)) return connection;
      next = { ...connection, tools, ...(isComplete ? { tools_read_at: clock.iso() } : {}) };
      return (await store.replaceConnection(connection, next)) ?? next;
    } catch (error) {
      if (error instanceof ReauthRequiredError) throw error;
      log.warn("コネクタの道具の一覧を読み直せないか、保存できない", { connector: connector.id, error: errorNameOf(error) });
      // 読めていれば、保存できなくても読んだ一覧で確かめる。大きすぎて保存できない説明に替えた道具を、変わっていないとして通さない
      return next;
    }
  }

  /** 道具が今も出ていて、説明が変わっていないことを確かめてから run に渡す。run と確かめの失敗は、理由の文にする */
  async function withTool(connector: ConnectorGrant["connector"], connection: ConnectorConnectionRow, toolName: string, run: Send): Promise<Answer> {
    const name = connector.name.en;
    try {
      // 使えないうちは、書く道具の確認も本人に求めない
      if (connector.type === "login") return browser === undefined ? failure("failed", `${name} cannot be used in this installation yet, so nothing was sent.`) : await run(connection);
      const fresh = await withFreshTools(connector, connection);
      const tool = toolsOf(connector, fresh)?.find((one) => one.name === toolName);
      if (tool === undefined) return failure("failed", `${name} did not offer ${toolName}. Try again later.`);
      if (tool.changed !== undefined) return failure("refused", changedText(toolName, settingsUrl));
      return await run(fresh);
    } catch (error) {
      if (error instanceof ReauthRequiredError) return needsAuth("reauth_required", reauthText(connector, settingsUrl));
      if (error instanceof ToolArgumentsError) return failure("refused", `The arguments do not match the input_schema of ${toolName}, so nothing was sent.`, error.message);
      if (error instanceof UpstreamProtocolError) return failure("tool_error", EXTERNAL_NOTE, error.message);
      // 例外の文は相手の応答の本文を含みうるので、名前だけを残す
      log.error("コネクタの相手への送信に失敗した", { connector: connector.id, error: errorNameOf(error) });
      return failure("failed", `${name} could not be reached or refused the request. Try again later.`);
    }
  }

  const send =
    (connector: ConnectorGrant["connector"], toolName: string, args: ToolArguments): Send =>
    async (connection) => {
      if (connector.type === "login") {
        if (browser === undefined) throw new Error("ブラウザーの関数が無い");
        return callLoginTool(browser, connector, connection, toolName, args);
      }
      const rest = connectorToolOf(connector, toolName)?.rest;
      const { content, structuredContent, isError = false } = rest === undefined ? await upstream.callTool(connector, connection, toolName, args) : await callRest(connector, connection, rest, args);
      const body = content.length === 0 && structuredContent !== undefined ? [textOf(JSON.stringify(structuredContent))] : content;
      return { outcome: isError ? "tool_error" : "done", result: { isError, content: [textOf(EXTERNAL_NOTE), ...body] } };
    };

  return { withTool, send };
}
