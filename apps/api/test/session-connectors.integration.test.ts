import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConnectorRelay } from "../src/modules/connectors/relay.ts";

// コネクタの中継を、セッションの会話から使う通し（docs/nd-factory/connectors.md の「コネクタの証明」。#3117）。
// 本物の Claude Code を、本物の session.sh の手順（証明を置く `connector` と、会話の入口 `claude`）で起こし、本物の中継の本体につなぐ。モデルの API だけを偽にする。
// 打つには Claude Code が要る（ND_TEST_CLAUDE で場所を渡せる）。アカウントは、鍵と設定の置き場の組で代える。
// apps/* どうしは import しないので、中継の側に置き、nd ランタイムの session.sh はパスで渡して別のプロセスで動かす

const SESSION = fileURLToPath(new URL("../../nd-runtime/session/", import.meta.url));
const SCRIPT = join(SESSION, "session.sh");
/** 人と話す会話の案内の 1 行目。`claude` の入口が、会話を見分けるのに使う */
const talkGuide = async (): Promise<string> => {
  const line = /^guide='(.+)$/m.exec(await readFile(join(SESSION, "parts/guides/0100-base.sh"), "utf8"))?.[1];
  if (line === undefined) throw new Error("人と話す会話の案内の 1 行目が読めない");
  return line;
};
// セッションのコンテナの中では、PATH の claude は会話の入口なので、その先の本体を使う
const CLAUDE = env["ND_TEST_CLAUDE"] ?? ["/opt/nd-session/claude", ...(env["PATH"] ?? "").split(":").map((dir) => join(dir, "claude"))].find((path) => existsSync(path)) ?? "claude";
const TOOL = "mcp__connectors__connectors_list";
const TALK = "018f3a5b-6c7d-4e8f-9a0b-1c2d3e4f5a6b";
const proofOf = (n: number): string => `acme-proof-${n}`.padEnd(43, "x");
const settingsUrl = "https://nd.example.com/connectors";

type Block = { readonly type: string; readonly content?: unknown };
type ApiRequest = { readonly messages: readonly { readonly role: string; readonly content: string | readonly Block[] }[]; readonly tools?: readonly { readonly name: string }[] };

/** 道具を 1 回呼ぶか、文で終える応答を、API の流し方で返す */
function streamed(res: ServerResponse, tool: boolean, n: number): void {
  const block = tool ? { type: "tool_use", id: `toolu_${n}`, name: TOOL, input: {} } : { type: "text", text: "" };
  const delta = tool ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text: "済んだ" };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events = [
    { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

describe("会話に登録したコネクタの中継", () => {
  /** このテストの作業の置き場 */
  let root: string;
  const servers: Server[] = [];
  /** 中継が今通す証明と、断った証明 */
  let accepted: Set<string>;
  let refused: string[];
  /** 残りの、道具を呼ぶ回数。`onToolResult` は、道具の結果が API に届くたびに動く */
  let calls: number;
  let onToolResult: () => Promise<void>;
  let seen: { key: string | undefined; tools: string[]; results: string[] }[];
  let relayUrl: string;
  let apiUrl: string;

  const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<string> => {
    const server = createServer((req, res) => void handler(req, res).catch(() => res.writeHead(500).end()));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "nd-connector-sessions-"));
    await mkdir(join(root, "web"));
    [accepted, refused, calls, onToolResult, seen] = [new Set(), [], 0, async () => undefined, []];
    const unused = async (): Promise<never> => Promise.reject(new Error("つないだコネクタが無いので呼ばれない"));
    const relay = createConnectorRelay({
      admit: async (proof) => {
        if (accepted.has(proof)) return { userId: "usr", sessionId: "ses", projectId: "prj", teamId: null, isOpen: unused, grants: CONNECTORS.map((connector) => ({ connector, connection: null, access: "read", stopped: false })) };
        refused.push(proof);
        return null;
      },
      askForAuth: unused,
      store: { connection: unused, value: unused, app: unused, appSecret: unused, confirmation: unused, addConfirmation: unused, replaceConnection: unused, replaceValue: unused, replaceConfirmation: unused, login: unused, takeTurn: unused, releaseTurn: unused, replaceLogin: unused },
      cipher: { seal: unused, open: unused, sealArguments: unused, openArguments: unused, sealAppSecret: unused, openAppSecret: unused, sealCookies: unused, openCookies: unused },
      record: async () => undefined,
      settingsUrl,
      clock: createClock(),
      log: createLogger({ request_id: "it", fn: "connector-fn", endpoint: "connectors" }, () => undefined),
      fetch: unused,
    });
    relayUrl = await listen(async (req, res) => {
      const headers = Object.entries(req.headers).flatMap(([name, value]) => (typeof value === "string" ? [[name, value] as [string, string]] : []));
      const answer = await relay(new Request(`${relayUrl}${req.url ?? "/"}`, { method: req.method ?? "GET", headers, ...(req.method === "POST" ? { body: await text(req) } : {}) }));
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
    });
    apiUrl = await listen(async (req, res) => {
      const body = await text(req);
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) return void res.writeHead(404).end("{}");
      const { messages, tools = [] } = JSON.parse(body) as ApiRequest;
      const last = messages.at(-1)?.content;
      const results = (typeof last === "string" ? [] : (last ?? [])).filter((block) => block.type === "tool_result").map((block) => JSON.stringify(block.content));
      const talking = tools.some(({ name }) => name === "Bash");
      if (talking) seen.push({ key: req.headers["x-api-key"] as string | undefined, tools: tools.map(({ name }) => name), results });
      if (results.length > 0) await onToolResult();
      streamed(res, talking && calls > 0 && calls-- > 0, Date.now());
    });
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(async (server) => await new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)))));
    await rm(root, { recursive: true, force: true });
  });

  const script = async (args: readonly string[], input: string, more: Record<string, string> = {}): Promise<string> =>
    await new Promise((resolve, reject) => {
      const child = execFile("bash", [SCRIPT, ...args], { cwd: join(root, "web"), timeout: 90_000, env: { PATH: env["PATH"] ?? "", HOME: root, ND_WORK: root, ND_SECRETS: join(root, "secrets"), ND_LANGUAGE: join(root, "none"), ...more } }, (error, stdout, stderr) => (error === null ? resolve(stdout) : reject(new Error(`${error.message}\n${stdout}\n${stderr}`))));
      child.stdin?.end(input);
    });
  const place = async (n: number) => await script(["connector", "write"], JSON.stringify({ proof: proofOf(n), relay_url: relayUrl }));

  /** アカウント `name` の置き場を作る。会話ログと .claude.json は、本物と同じくアカウントの間で共有する */
  const account = async (name: string): Promise<string> => {
    const dir = join(root, "accounts", name);
    await mkdir(dir, { recursive: true });
    await mkdir(join(root, "shared", "projects"), { recursive: true });
    await writeFile(join(root, "shared", "claude.json"), JSON.stringify({ hasCompletedOnboarding: true, projects: { [join(root, "web")]: { hasTrustDialogAccepted: true } } }), { flag: "wx" }).catch(() => undefined);
    await symlink(join(root, "shared", "projects"), join(dir, "projects"));
    await symlink(join(root, "shared", "claude.json"), join(dir, ".claude.json"));
    return dir;
  };
  /** アカウントの置き場 `dir` で、入口から Claude Code を起こして 1 往復する */
  const talk = async (dir: string, key: string, how: readonly string[], prompt: string): Promise<string> => {
    const args = ["claude", "claude", "--permission-mode", "default", `--allowedTools=${TOOL}`, "--append-system-prompt", await talkGuide(), "--output-format", "json", ...how, "-p", prompt];
    return await script(args, "", { ND_CLAUDE_REAL: CLAUDE, CLAUDE_CONFIG_DIR: dir, ANTHROPIC_BASE_URL: apiUrl, ANTHROPIC_API_KEY: key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ENABLE_TOOL_SEARCH: "false", MCP_CONNECTION_NONBLOCKING: "0" });
  };
  const results = (): string[] => seen.flatMap((request) => request.results);

  it("Claude のアカウントを切り替えた後も、同じ会話で同じ道具を呼べる。アカウントの置き場と共有する claude.json に、登録も証明も書かない", async () => {
    accepted.add(proofOf(1));
    await place(1);
    const [first, second] = [await account("first"), await account("second")];
    calls = 1;
    await talk(first, "acme-key-1", ["--session-id", TALK], "コネクタの一覧を出す");
    calls = 1;
    await talk(second, "acme-key-2", ["--resume", TALK], "もう一度出す");

    expect(seen.map(({ key }) => key)).toEqual(["acme-key-1", "acme-key-1", "acme-key-2", "acme-key-2"]);
    for (const { tools } of seen) expect(tools).toContain(TOOL);
    expect(results()).toHaveLength(2);
    // 中継の本物の答えが、どちらの回にも届いている
    expect(results()[0]).toContain("notion");
    expect(results()[1]).toBe(results()[0]);
    expect(refused).toEqual([]);

    const files = (await readdir(join(root), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && !entry.parentPath.startsWith(join(root, "secrets")));
    expect(files.length).toBeGreaterThan(1);
    for (const { parentPath, name } of files) {
      const written = await readFile(join(parentPath, name), "utf8");
      // 証明はどこにも残さない。Claude Code は、つないだ様子のログ（~/.cache）にだけ、登録の URL を書く
      const words = parentPath.startsWith(join(root, ".cache")) ? [proofOf(1)] : [proofOf(1), relayUrl, "headersHelper"];
      for (const word of words) expect(written, join(parentPath, name)).not.toContain(word);
    }
    for (const dir of [first, second]) expect(await readFile(join(dir, ".claude.json"), "utf8")).not.toMatch(/"mcpServers":\s*\{\s*"/);
  });

  it("証明が替わって前の証明が断られても、動いている会話を始め直さずに、次の呼び出しが通る", async () => {
    accepted.add(proofOf(1));
    await place(1);
    calls = 2;
    onToolResult = async () => {
      if (accepted.has(proofOf(2))) return;
      await place(2);
      accepted = new Set([proofOf(2)]);
    };
    await talk(await account("first"), "acme-key-1", ["--session-id", TALK], "コネクタの一覧を 2 回出す");
    expect(results()).toHaveLength(2);
    expect(results()[1]).toBe(results()[0]);
    expect(new Set(refused)).toEqual(new Set([proofOf(1)]));
  });
});
