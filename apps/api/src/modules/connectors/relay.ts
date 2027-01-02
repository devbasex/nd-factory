import { type CallToolResult, createMcpHandler, Server, type Tool } from "@modelcontextprotocol/server";
import { connectorToolOf } from "@nd-factory/contracts/connectors";
import { errorNameOf } from "@nd-factory/core/log";
import { z } from "zod";
import type { Admission, ConnectorGrant, ConnectorRelayDeps } from "./ports.ts";
import { type ToolArguments, toolArguments } from "./cipher.ts";
import { AGAIN_TEXT, type Answer, authAskText, failure, NO_TOOL_TEXT, type Outcome, readOnlyText } from "./relay-answers.ts";
import { createConfirmedWrites } from "./relay-confirmations.ts";
import { listedTools, overview, usableConnection } from "./relay-offers.ts";
import { createRelaySending } from "./relay-sending.ts";

// コネクタの中継の本体（docs/nd-factory/connectors.md の「コネクタの中継」）。セッションの MCP の要求を受け、道具の一覧は保存した分から答え、
// 呼び出しだけを相手へ送る。書く道具は、値を保存して本人の確認を待ち、AI が確認の ID を渡したときに 1 回だけ送る（同じ文書の「書き込みの確認」）。Lambda の起点は entries/connector-fn.ts。
// 道具の説明と結果の文は、読むのが言語モデルなので英語だけで書く（docs/nd-factory/detail/api.md の「MCP」）

const LIST_TOOL: Tool = {
  name: "connectors_list",
  description: "List the external services (connectors) this session can use right now, their state, and their tools with input schemas. Use it to find connectors added after the session started.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};
const CALL_TOOL: Tool = {
  name: "connectors_call",
  description: "Call a tool of a connector returned by connectors_list. Works for connectors that are missing from the tool list of this session. A tool that writes is not sent at once: the answer gives a confirmation_id. After the user has answered, call again with only confirmation_id to send it and get the result.",
  inputSchema: {
    type: "object",
    properties: { connector: { type: "string", description: "Connector id" }, tool: { type: "string", description: "Tool name" }, arguments: { type: "object", description: "Arguments that match the input_schema of the tool" }, confirmation_id: { type: "string", description: "Id of a write waiting for the user. Pass it alone" } },
    additionalProperties: false,
  },
};
const callInput = z.union([z.strictObject({ confirmation_id: z.string() }), z.strictObject({ connector: z.string(), tool: z.string(), arguments: toolArguments.default({}) })]);

// 記録の失敗と想定外の例外の文は AI に返さず、いつもこの文にする
const INTERNAL_TEXT = "The connector relay failed. The call may have reached the service, but its result is withheld. Try again later.";

/** 道具の呼び出しに答え、1 回ごとに記録する */
function createToolCalls(deps: ConnectorRelayDeps) {
  const { clock, log, settingsUrl } = deps;
  const sending = createRelaySending(deps);
  const { askUser, answerConfirmed, findConfirmation } = createConfirmedWrites(deps, sending);
  const { withTool, send } = sending;

  const recordCall = ({ userId, sessionId, projectId }: Admission, grant: ConnectorGrant | undefined, tool: string | null, outcome: Outcome): Promise<void> =>
    deps.record({ at: clock.iso(), userId, sessionId, projectId, connector: grant?.connector.id ?? null, tool, outcome, feature: outcome === "done" ? (grant?.connector.flag ?? null) : null });

  /** 認証が無いか切れていて答えられなければ、認証を本人に頼み、その結果を AI に伝える */
  async function withAuthAsked(admission: Admission, grant: ConnectorGrant | undefined, answer: Answer): Promise<Answer> {
    if (answer.needsAuth === undefined || grant === undefined) return answer;
    const { id, name } = grant.connector;
    try {
      return failure(answer.outcome, authAskText(await deps.askForAuth(admission, grant), name.en, answer.needsAuth, settingsUrl));
    } catch (error) {
      // 依頼を出せなくても、認証する場所は AI から本人に伝わる
      log.error("認証の依頼を出せない", { connector: id, error: errorNameOf(error) });
      return answer;
    }
  }

  async function callConfirmed(admission: Admission, confirmationId: string): Promise<CallToolResult> {
    const row = await findConfirmation(admission, confirmationId);
    const grant = admission.grants.find(({ connector }) => connector.id === row?.connector);
    const { outcome, result } = row === null ? failure("refused", `No such confirmation, or it expired. ${AGAIN_TEXT}`) : await withAuthAsked(admission, grant, await answerConfirmed(grant, row));
    await recordCall(admission, grant, grant === undefined ? null : (row?.tool ?? null), outcome);
    return result;
  }

  async function callTool(admission: Admission, connectorId: string, toolName: string, args: ToolArguments): Promise<CallToolResult> {
    const grant = admission.grants.find(({ connector }) => connector.id === connectorId);
    const tool = grant === undefined ? null : connectorToolOf(grant.connector, toolName);
    const answer = async (): Promise<Answer> => {
      if (grant === undefined || tool === null) return failure("refused", NO_TOOL_TEXT);
      const usable = usableConnection(grant, settingsUrl);
      if ("outcome" in usable) return usable;
      if (tool.access === "read") return withTool(grant.connector, usable, tool.name, send(grant.connector, tool.name, args));
      return grant.access === "write" ? withTool(grant.connector, usable, tool.name, askUser(admission, grant.connector, tool.name, args)) : failure("refused", readOnlyText(settingsUrl));
    };
    const { outcome, result } = await withAuthAsked(admission, grant, await answer());
    await recordCall(admission, grant, tool?.name ?? null, outcome);
    return result;
  }

  return { callConfirmed, callTool };
}

export function createConnectorRelay(deps: ConnectorRelayDeps): (request: Request) => Promise<Response> {
  const { log, settingsUrl } = deps;
  const { callConfirmed, callTool } = createToolCalls(deps);

  function serverFor(admission: Admission): Server {
    const server = new Server({ name: "connectors", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => ({ tools: [LIST_TOOL, CALL_TOOL, ...listedTools(admission)] }));
    const answerCall = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      if (name === LIST_TOOL.name) return overview(admission, settingsUrl);
      if (name === CALL_TOOL.name) {
        const input = callInput.safeParse(args);
        if (!input.success) return failure("refused", "connectors_call takes connector, tool, and arguments (an object), or only confirmation_id.").result;
        return "confirmation_id" in input.data ? callConfirmed(admission, input.data.confirmation_id) : callTool(admission, input.data.connector, input.data.tool, input.data.arguments);
      }
      const [connectorId = "", ...rest] = name.split("__");
      return callTool(admission, connectorId, rest.join("__"), args);
    };
    server.setRequestHandler("tools/call", async ({ params }) => {
      try {
        return await answerCall(params.name, params.arguments ?? {});
      } catch (error) {
        // SDK は投げた例外の文をそのまま相手へ返すので、ここで止める
        log.error("コネクタの呼び出しを扱えない", { error: errorNameOf(error) });
        return failure("failed", INTERNAL_TEXT).result;
      }
    });
    return server;
  }

  async function answer(request: Request): Promise<Response> {
    const proof = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const admission = proof === undefined ? null : await deps.admit(proof);
    if (admission === null) return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    // SDK の知らせは要求の中身を含みうるので、名前だけを残す
    const onerror = (error: Error) => log.warn("コネクタの中継が MCP の要求を扱えない", { error: errorNameOf(error) });
    return createMcpHandler(() => serverFor(admission), { onerror, logger: {} }).fetch(request);
  }

  return async (request) => {
    try {
      return await answer(request);
    } catch (error) {
      log.error("コネクタの中継が要求を扱えない", { error: errorNameOf(error) });
      return new Response(null, { status: 503 });
    }
  };
}
