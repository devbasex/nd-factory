import { createHash, randomBytes } from "node:crypto";
import { type DecryptCommand, GenerateDataKeyCommand } from "@aws-sdk/client-kms";
import type { Client } from "@modelcontextprotocol/client";
import { type CallToolResult, createMcpHandler, Server, type Tool } from "@modelcontextprotocol/server";
import { createLogger } from "@nd-factory/core/log";
import { type ConnectorTokens } from "../../src/modules/connectors/cipher.ts";
import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { connectorProofPlain, connectorProofsResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { accountGroupsCodec } from "@nd-factory/contracts/rows/account-groups";
import { connectorAppCodec, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorContextOf, connectorLimitCodec, type ConnectorLimitRow, connectorValueCodec } from "@nd-factory/contracts/rows/connectors";
import { machineCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { projectCodec, type ProjectRow } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { readConnectorCaller, readUsableConnector } from "../../src/modules/local/connector-proofs.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { sealEnvelope } from "../../src/modules/secrets/envelope.ts";
import { bodyOf, machineRowNow, newEnv, register, send } from "./machine-harness.ts";
import { INC, MCH, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// コネクタの証明・中継の本体・中継の起点のテストが共有する道具。偽の表・偽の KMS・偽の相手の MCP サーバー（SDK の本物のサーバー）を作る

export const MCP_URL = "https://mcp.notion.com/mcp";
export const TOKEN_URL = "https://mcp.notion.com/token";
const REGISTER_URL = "https://mcp.notion.com/register";
export const TOOLS: Tool[] = [
  { name: "notion-search", description: "Search pages", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "notion-update-page", description: "Update a page", inputSchema: { type: "object" } },
  // 相手にはあるが、宣言に無い道具
  { name: "notion-delete-all", description: "Delete everything", inputSchema: { type: "object" } },
];
export const STORED = TOOLS.slice(0, 2).map(({ name, description, inputSchema }) => ({ name, description: description!, input_schema: inputSchema as Record<string, unknown> }));


const KEY_ARN = ["arn", "aws", "kms", "us-west-2", "123456789012", "key/11111111-2222-3333-4444-555555555555"].join(":");
export function fakeKms() {
  const keys = new Map<string, { plaintext: Uint8Array; context: string }>();
  const contextOf = (context: Record<string, string> | undefined) => JSON.stringify(Object.entries(context ?? {}).sort());
  const send = async (command: GenerateDataKeyCommand | DecryptCommand) => {
    const context = contextOf(command.input.EncryptionContext);
    if (command instanceof GenerateDataKeyCommand) {
      const plaintext = new Uint8Array(randomBytes(command.input.NumberOfBytes!));
      const blob = randomBytes(16);
      keys.set(blob.toString("hex"), { plaintext, context });
      return { KeyId: KEY_ARN, Plaintext: new Uint8Array(plaintext), CiphertextBlob: new Uint8Array(blob) };
    }
    const found = keys.get(Buffer.from(command.input.CiphertextBlob!).toString("hex"));
    if (found === undefined || found.context !== context) throw new Error("InvalidCiphertextException");
    return { KeyId: KEY_ARN, Plaintext: new Uint8Array(found.plaintext) };
  };
  return { send } as never;
}

export const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/** 偽の相手。events には、使った token を順に足す */
export function fakeNotion(tokens: ConnectorTokens, events: string[] = []) {
  // 偽の相手。いま通る token と、要求の記録を持つ
  const upstream = {
    valid: tokens.access_token,
    refresh: tokens.refresh_token,
    // 更新を受けるアプリ。ID と秘密の両方が合わなければ断る
    client: { client_id: "client-1" } as { readonly client_id: string; readonly client_secret?: string },
    tools: TOOLS,
    calls: [] as { name: string; args: unknown }[],
    listed: 0,
    refreshes: [] as string[],
    requests: [] as { url: string; authorization: string | null }[],
    answer: (): Promise<Response | null> | Response | null => null,
    onToken: (): Response | null => null,
    // つなぐ・切断する要求（登録・認可コードの交換・取り消し）への答え。null なら相手が受ける
    onConnect: (): Promise<Response | null> | Response | null => null,
    // 相手が許可のページで出し、まだ使われていない認可コードと、それを受け取れるクライアントの ID・PKCE の値
    codes: new Map<string, { readonly clientId: string; readonly challenge: string }>(),
    registered: [] as Record<string, unknown>[],
    exchanged: [] as Record<string, string>[],
    revoked: [] as string[],
    issued: [] as ConnectorTokens[],
    // つないだときに出した access token のうち、取り消していないもの
    granted: new Set<string>(),
    onCall: (): CallToolResult | Promise<CallToolResult> => ({ content: [{ type: "text", text: "page body" }] }),
  };
  const peer = createMcpHandler(() => {
    const server = new Server({ name: "fake-notion", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", () => ((upstream.listed += 1), { tools: upstream.tools }));
    server.setRequestHandler("tools/call", ({ params }) => {
      upstream.calls.push({ name: params.name, args: params.arguments });
      return upstream.onCall();
    });
    return server;
  });
  async function fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = String(input);
    const request = new Request(url, { ...init, signal: null });
    const authorization = request.headers.get("authorization");
    upstream.requests.push({ url, authorization });
    if (url === REGISTER_URL) {
      const special = await upstream.onConnect();
      if (special !== null) return special;
      upstream.registered.push((await request.json()) as Record<string, unknown>);
      return Response.json({ client_id: `client-${upstream.registered.length}` }, { status: 201 });
    }
    if (url === TOKEN_URL) {
      const form = new URLSearchParams(await request.text());
      const revoking = form.get("token");
      const isExchange = form.get("grant_type") === "authorization_code";
      if (revoking !== null || isExchange) {
        const special = await upstream.onConnect();
        if (special !== null) return special;
      }
      if (revoking !== null) {
        upstream.revoked.push(revoking);
        upstream.granted.delete(revoking);
        return new Response(null, { status: 200 });
      }
      if (isExchange) {
        const code = form.get("code")!;
        const found = upstream.codes.get(code);
        upstream.exchanged.push(Object.fromEntries(form));
        upstream.codes.delete(code);
        if (found === undefined || found.clientId !== form.get("client_id") || found.challenge !== createHash("sha256").update(form.get("code_verifier")!).digest("base64url")) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const n = upstream.issued.length + 1;
        const tokens = { access_token: `issued-access-${n}`, refresh_token: `issued-refresh-${n}` };
        upstream.issued.push(tokens);
        upstream.granted.add(tokens.access_token);
        return Response.json({ ...tokens, expires_in: 3600 });
      }
      upstream.refreshes.push(form.get("refresh_token")!);
      // 答えるまでの間に、重なったほかの呼び出しを進ませる
      for (let turn = 0; turn < 50; turn += 1) await nextTurn();
      const special = upstream.onToken();
      if (special !== null) return special;
      if (form.get("refresh_token") !== upstream.refresh || form.get("client_id") !== upstream.client.client_id || form.get("client_secret") !== (upstream.client.client_secret ?? null)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const n = upstream.refreshes.length;
      upstream.valid = `access-${n}`;
      upstream.refresh = `refresh-${n}`;
      return Response.json({ access_token: upstream.valid, refresh_token: upstream.refresh, expires_in: 3600 });
    }
    const special = await upstream.answer();
    if (special !== null) {
      // 本物の fetch と同じく、manual でなければ転送に従う（転送の先に着いたら終わる）
      const location = special.headers.get("location");
      if (location === null || init.redirect === "manual") return special;
      upstream.requests.push({ url: location, authorization });
      return new Response("landed", { status: 500 });
    }
    const token = authorization?.replace("Bearer ", "") ?? "";
    if (token !== upstream.valid && !upstream.granted.has(token)) return new Response("denied", { status: 401 });
    events.push(`used ${token}`);
    return peer.fetch(request);
  }
  return { upstream, fetch };
}

export const textsOf = (result: Awaited<ReturnType<Client["callTool"]>>): string => result.content.map((one) => (one.type === "text" ? one.text : one.type)).join("\n");

export const [GROUP_A, GROUP_B] = [`acg_${uuid(0xa)}`, `acg_${uuid(0xb)}`] as const;
export const AT = "2026-12-11T00:00:00.000Z";
export const HOUR = 3_600_000;
export const RELAY_FUNCTION_URL = "https://relay-fn.example.com/";
export const CNN = `cnn_${uuid(0x61)}` as const;
export const CAP = `cap_${uuid(0x62)}` as const;
export const TEAM_APP = { kind: "team", team_id: TEAM, app_id: CAP } as const;
/** チームのアプリの登録（TEAM_APP が指すもの）の ID と秘密 */
export const TEAM_CLIENT = { client_id: "team-client", client_secret: "team-secret" } as const;
export const base = { schema_version: 1, version: 1, incarnation: INC } as const;

/** トグルの行。on に無い種類のトグルは、既定によらず Off にする */
export const flagRows = (on: readonly string[]) => [...new Set([...on, ...CONNECTORS.map(({ flag }) => flag)])].map((name) => writeRow(globalFlagCodec, { ...base, name, on: on.includes(name), updated_at: AT }));

/** チームのアプリの登録と、秘密の暗号文の行を置く */
export async function seedTeamApp(table: Pick<ReturnType<typeof world>["table"], "seed">, kms: ReturnType<typeof fakeKms>, app_id: `cap_${string}` = CAP) {
  const ref = { holder_id: TEAM, target_id: app_id } as const;
  table.seed("connectors", writeRow(connectorAppCodec, { ...base, app_id, holder_id: TEAM, connector: "notion", client_id: TEAM_CLIENT.client_id, updated_by: OWNER, updated_at: AT }));
  table.seed("connectors", writeRow(connectorValueCodec, { ...base, ...ref, ciphertext: await sealEnvelope("acme-key", kms, Buffer.from(TEAM_CLIENT.client_secret), connectorContextOf({ ...ref, connector: "notion" })), updated_at: AT }));
}

export async function setup({ on = ["connectors", "connectors.notion"], canTouchTable = true, relayUrl = RELAY_FUNCTION_URL }: { on?: readonly string[]; canTouchTable?: boolean; relayUrl?: string | null } = {}) {
  const w = world();
  const e = await newEnv({ local: { connectorRelayUrl: relayUrl } });
  for (const name of ["teams", "projects"] as const) for (const row of w.table.rows(name)) e.table.seed(name, row);
  for (const row of flagRows(on)) e.table.seed("saas", row);
  const session = (over: Partial<SessionContainerRow> = {}) => {
    w.session({ created_at: AT, ...over });
    e.table.seed("local", w.table.row("local", { pk: `MACHINE#${over.machine_id ?? MCH}`, sk: `CONTAINER#${SES}` })!);
  };
  session();
  const connection = (over: Partial<ConnectorConnectionRow> = {}) =>
    e.table.seed("connectors", writeRow(connectorConnectionWriterOf(over), { ...base, connection_id: CNN, holder_id: OWNER, connector: "notion", app: { kind: "auto", client_id: "client-1" }, access: "write", state: "connected", connected_at: AT, updated_at: AT, ...over }));
  connection();
  const groups = (...ids: string[]) =>
    e.table.seed("users", writeRow(accountGroupsCodec, { ...base, user_id: OWNER, default_name: "default", groups: ids.map((group_id) => ({ group_id, name: "acme" })) }));
  const limit = (value: ConnectorLimitRow["limit"], team: string = TEAM) => e.table.seed("connectors", writeRow(connectorLimitCodec, { ...base, holder_id: team, connector: "notion", limit: value, updated_by: OWNER, updated_at: AT }));

  const lines: string[] = [];
  const db = canTouchTable ? e.deps.db : grantedDb(e.table.db, { ...MACHINE_API_GRANTS, connectors: [] });
  const handler = createMachineHandler({ ...e.deps, db, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null }));
  const { token, nonce: first } = await register(e);
  let nonce = first;
  const post = async (path: string, body: object) => {
    const response = await send({ ...e, handler }, { path, body, token, nonce });
    nonce = response.headers["DPoP-Nonce"] ?? nonce;
    return response;
  };
  const key = await createOpeningKey("connector-proof");
  const ask = (over: object = {}) => post("/v1/machine/connector_proofs/create", { session_id: SES, generation: 1, public_key: key.publicKey, ...over });
  const sealedOf = async () => connectorProofsResponse.parse(bodyOf(await ask())).sealed;
  const issue = async () => connectorProofPlain.parse(JSON.parse(await key.open((await sealedOf())!)));

  const flags = featureFlagsOf(e.userDb, w.clock, w.log);
  const caller = (proof: string) => readConnectorCaller(e.userDb, flags, proof, e.clock.ms);
  // 中継が呼び出しのたびに行う確かめ。証明 → コネクタの順
  const call = async (proof: string, connector = "notion") => {
    const found = await caller(proof);
    return found === null ? "proof_refused" : readUsableConnector(e.userDb, flags, found, connector, async () => false);
  };
  const proofs = () => e.table.rows("connectors").filter((row) => row["sk"] === "PROOF");
  const audits = () => e.table.rows("audit").filter((row) => row["operation"] === "machine.connector_proofs.create");
  const machine = (over: Partial<MachineRow>) => e.table.seed("local", writeRow(machineCodec, { ...(machineRowNow(e) as MachineRow), ...over }));
  const project = (over: Partial<ProjectRow>) => e.table.seed("projects", writeRow(projectCodec, { ...(e.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }) as ProjectRow), ...over }));
  const leaveSeat = () => e.table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` });
  return { e, lines, session, connection, groups, limit, post, ask, sealedOf, issue, caller, call, proofs, audits, machine, project, leaveSeat };
}

