import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { type ConnectorTool, connectorToolOf } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow, ConnectorStoredTool } from "@nd-factory/contracts/rows/connectors";
import type { Admission, ConnectorGrant } from "./ports.ts";
import { toolsOf } from "./stored-tools.ts";
import { type Answer, changedText, failure, needsAuth, readOnlyText, reauthText, textOf } from "./relay-answers.ts";

// セッションが今使える接続と道具。保存した一覧だけから答え、相手へは取りに行かない

const UNREAD_TEXT = "The tool list has not been read from the service yet, so input schemas are missing. It is read on the first call with connectors_call; then use connectors_list again to see the schemas.";
const CONFIRM_TEXT = "Each call of these tools waits for the user's confirmation before it is sent.";

/** セッションのチームが使えないときの文。別のチームに接続が在るかは書かない */
export const NO_TEAM_TEXT = {
  none: "no_team: this session was started without a team for connectors, so no connector can be used and nothing was sent. The team cannot be changed after the start. Ask the user to start a new mission session and choose a team.",
  changed: "team_changed: the team of this session changed after the session started, so no connector can be used and nothing was sent. Ask the user to start a new session.",
} as const;

// 道具の名前。種類の間で同じ名前の道具があっても重ならない
const listedName = (connectorId: string, tool: string): string => `${connectorId}__${tool}`;

/** 今使える接続。使えなければ、その理由の答え */
export function usableConnection({ connector, connection, stopped, turnedOff, noTeam }: ConnectorGrant, settingsUrl: string): ConnectorConnectionRow | Answer {
  const name = connector.name.en;
  if (noTeam !== undefined) return failure("refused", NO_TEAM_TEXT[noTeam]);
  if (stopped) return failure("refused", `${name} is stopped by the team. The team owner can allow it again.`);
  if (turnedOff === true) return failure("refused", `${name} is turned off by the user. Ask the user to turn it on at ${settingsUrl}`);
  if (connection === null) return needsAuth("refused", `${name} is not connected. Ask the user to connect it at ${settingsUrl}`);
  if (connection.state === "reauth_required") return needsAuth("reauth_required", reauthText(connector, settingsUrl));
  // 道具が 1 つも無いのは、自分で足して、まだ本人が道具を認めていないコネクタだけ
  return connector.tools.length === 0 ? failure("refused", `The user has not accepted any tool of ${name} yet, so none can be used.`) : connection;
}

export const accessOf = ({ connector }: ConnectorGrant, tool: string): ConnectorTool["access"] | undefined => connectorToolOf(connector, tool)?.access;
/** 保存した道具のうち、宣言にあって使える範囲のもの。宣言から外した道具と、読むだけの接続の書く道具は出さない */
const offeredTools = (grant: ConnectorGrant): readonly ConnectorStoredTool[] => ((grant.connection === null ? null : toolsOf(grant.connector, grant.connection)) ?? []).filter(({ name }) => [grant.access, "read"].some((access) => access === accessOf(grant, name)));

/** セッションの道具の一覧に、つないだ種類ごとに出すもの */
export const listedTools = ({ grants }: Admission): Tool[] =>
  grants
    .filter(({ stopped }) => !stopped)
    .flatMap((grant) =>
      offeredTools(grant)
        .filter(({ changed }) => changed === undefined)
        .map(({ name, description, input_schema }) => ({ name: listedName(grant.connector.id, name), description, inputSchema: { ...input_schema, type: "object" as const }, annotations: { readOnlyHint: accessOf(grant, name) === "read" } })),
    );

/** connectors_list の答え */
export function overview({ grants }: Admission, settingsUrl: string): CallToolResult {
  const connectors = grants.map((grant) => {
    const usable = usableConnection(grant, settingsUrl);
    const { id, name, use, tools } = grant.connector;
    const namesOf = (access: "read" | "write"): string[] => tools.flatMap((tool) => (tool.access === access ? [tool.name] : []));
    return {
      connector: id,
      name: name.en,
      use: use.en,
      ...("outcome" in usable ? { unavailable: usable.result.content } : {}),
      tools: offeredTools(grant).map(({ name: tool, description, input_schema, changed }) => (changed === undefined ? { tool, description, input_schema } : { tool, unavailable: changedText(tool, settingsUrl) })),
      // 道具の一覧は、初めの呼び出しの前に読む。それまでは、宣言にある道具の名前だけを知らせる
      ...("outcome" in usable || toolsOf(grant.connector, usable) !== null ? {} : { unread_tools: { names: grant.access === "write" ? tools.map((tool) => tool.name) : namesOf("read"), note: UNREAD_TEXT } }),
      // 書く道具の無い種類に、書けるようにする案内を出さない
      ...(namesOf("write").length === 0 ? {} : { write_tools: { names: namesOf("write"), ...(grant.access === "write" ? { note: CONFIRM_TEXT } : { unavailable: readOnlyText(settingsUrl) }) } }),
    };
  });
  return { content: [textOf(JSON.stringify(connectors))] };
}
