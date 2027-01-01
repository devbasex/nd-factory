import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { ConnectorBrowserAnswer, ConnectorBrowserRequest, ServiceCookie } from "@nd-factory/contracts/connector-login";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorConnectionWriterOf, connectorLoginCodec, connectorLoginKey } from "@nd-factory/contracts/rows/connectors";
import { createLogger } from "@nd-factory/core/log";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createConnectorBrowserHandler } from "../src/entries/connector-browser-fn.ts";
import type { LoginProcedures } from "../src/modules/connectors/browser/procedures.ts";
import { AT, base, ME, setup as connections } from "./modules/connection-harness.ts";
import { CNN, textsOf } from "./modules/connector-harness.ts";
import { OWNER } from "./modules/world.ts";

// ブラウザーの関数の通し（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）。中継・関数の起点・Chromium は本物で、
// 偽にするのは、作り物のサービスとその手順・表の中身・KMS である。打つには Playwright の Chromium が要る（npx playwright install --only-shell chromium）。
// 関わるファイルを変えた Pull Request では、CI の connector-browser が打つ

vi.mock("../../../packages/contracts/data/connectors.json", () => ({
  default: [
    {
      id: "notion",
      name: { ja: "作り物の勤怠", en: "Fake HR" },
      use: { ja: "勤怠を見る", en: "See attendance" },
      type: "login",
      origin: "https://hr.example.com",
      tools: [
        { name: "list-records", access: "read", label: { ja: "見る", en: "List" }, description: "List my records", input_schema: { type: "object" } },
        { name: "submit", access: "write", label: { ja: "申請する", en: "Submit" }, description: "Submit a request", input_schema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] } },
      ],
      flag: "connectors.notion",
    },
  ],
}));

const PROCEDURES: LoginProcedures = {
  notion: {
    "list-records": {
      result: z.object({ records: z.array(z.object({ day: z.string(), start: z.string() })) }),
      run: async ({ page, open }) => {
        await open("/records", "勤怠の一覧");
        const rows = await page.locator("tbody tr").all();
        const records = await Promise.all(rows.map(async (row) => ({ day: await row.locator("td").nth(0).innerText(), start: await row.locator("td").nth(1).innerText() })));
        // 決めていない項目を返しても、関数の答えには入らない
        return { records, page: await page.locator("body").innerText() };
      },
    },
    submit: {
      result: z.object({ number: z.string() }),
      run: async ({ page, open, heading }, args) => {
        await open("/requests/new", "申請の作成");
        await page.getByLabel("理由").fill(String(args["reason"]));
        await page.getByRole("button", { name: "申請する" }).click();
        await heading("申請を受け付けました");
        return { number: await page.locator("#number").innerText() };
      },
    },
  },
};

const NOTICE = "社外秘のお知らせ";
const cookie = (value: string): ServiceCookie => ({ name: "sid", value, domain: "hr.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" });
const portOf = (server: Server) => (server.address() as AddressInfo).port;

let directory: string;
let service: Server;
let idp: Server;
// 作り物のサービスの今の状態
let state: { valid: string; submitted: string[]; heading: string; outside: string[]; onSubmit: "accept" | "sign_out" | "accept_then_sign_out" };

/** ログインが無ければ認証の側へ移し、あればページごとに Cookie を替える */
async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const toLogin = () => response.writeHead(302, { location: `https://127.0.0.1:${portOf(idp)}/authorize` }).end();
  if (request.url === "/favicon.ico") return void response.writeHead(404).end();
  if (request.headers.cookie !== `sid=${state.valid}`) return void toLogin();
  if (request.method === "POST" && state.onSubmit === "sign_out") return void toLogin();
  state.valid = `session-secret-${randomUUID()}`;
  response.setHeader("set-cookie", `sid=${state.valid}; Path=/; HttpOnly; Secure; SameSite=Lax`);
  if (request.method === "POST") {
    state.submitted.push(new URLSearchParams(await text(request)).get("reason")!);
    if (state.onSubmit === "accept_then_sign_out") state.valid = "session-secret-revoked";
    return void response.writeHead(303, { location: "/requests/7" }).end();
  }
  const outside = `https://127.0.0.1:${portOf(idp)}`;
  const pages: Record<string, string> = {
    "/records": `<h1>${state.heading}</h1><p>${NOTICE}</p><table><tbody><tr><td>12/01</td><td>9:00</td></tr><tr><td>12/02</td><td>9:30</td></tr></tbody></table>
      <img src="${outside}/pixel"><iframe src="${outside}/frame"></iframe><script>fetch("${outside}/beacon", { method: "POST", mode: "no-cors" }).catch(() => {})</script>`,
    "/requests/new": `<h1>申請の作成</h1><form method="post" action="/requests"><label>理由<input name="reason"></label><button>申請する</button></form>`,
    "/requests/7": `<h1>申請を受け付けました</h1><p id="number">7</p>`,
  };
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>作り物の勤怠</title>${pages[request.url!]}`);
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "nd-browser-"));
  const [key, cert] = [join(directory, "key.pem"), join(directory, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=hr.example.com", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  service = createServer(tls, (request, response) => void serve(request, response));
  idp = createServer(tls, (request, response) => {
    state.outside.push(request.url!);
    response.end("<h1>ログイン</h1>");
  });
  // 要求でなく、つないだだけでも数える
  idp.on("connection", () => state.outside.push("connection"));
  for (const server of [service, idp]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  for (const server of [service, idp]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  state = { valid: "session-secret-0", submitted: [], heading: "勤怠の一覧", outside: [], onSubmit: "accept" };
});

/** 中継から関数までをつなぐ。answers は、関数が中継へ返した答え */
async function setup(procedures = PROCEDURES) {
  const functionLines: string[] = [];
  const handler = createConnectorBrowserHandler({
    procedures,
    // 本物のサービスの代わりに、作り物のサービスへつなぐ
    connect: () => connect(portOf(service), "127.0.0.1"),
    contextOptions: { ignoreHTTPSErrors: true },
    logFor: (request_id) => createLogger({ request_id, fn: "connector-browser", endpoint: "connector-browser" }, (line) => functionLines.push(line)),
  });
  const answers: ConnectorBrowserAnswer[] = [];
  const browser = async (request: ConnectorBrowserRequest) => {
    const answer = await handler(JSON.parse(JSON.stringify(request)), { awsRequestId: "req-1" });
    answers.push(answer);
    return answer;
  };
  const w = connections({ browser });
  const ref = { holder_id: OWNER, connector: "notion", target_id: CNN } as const;
  const logIn = async () => {
    const connection = { ...base, connection_id: CNN, holder_id: OWNER, connector: "notion", app: { kind: "login" }, access: "write", state: "connected", connected_at: AT, updated_at: AT } as const;
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf({}), { ...connection, version: 1 + (w.row(CNN)?.version ?? 0) }));
    w.table.seed("connectors", writeRow(connectorLoginCodec, { ...base, connection_id: CNN, holder_id: OWNER, ciphertext: await w.cipher.sealCookies([cookie(state.valid)], ref), updated_at: AT }));
  };
  await logIn();
  const client = await w.session();
  const seen: string[] = [];
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "connectors_call", arguments: args });
    seen.push(JSON.stringify(result));
    return textsOf(result);
  };
  const submit = async () => {
    const confirmation_id = /cnf_[0-9a-f-]+/.exec(await call({ connector: "notion", tool: "submit", arguments: { reason: "通院" } }))![0];
    expect(await w.read(ME, "connector_confirmations.answer", { confirmation_id, answer: "approve" })).toMatchObject({ ok: true });
    return call({ confirmation_id });
  };
  const savedCookies = async () => (await w.cipher.openCookies(w.table.row("connectors", connectorLoginKey({ holder_id: OWNER, connection_id: CNN }))!["ciphertext"] as Uint8Array, ref)).map(({ value }) => value);
  return { ...w, handler, answers, functionLines, seen, call, list: () => call({ connector: "notion", tool: "list-records", arguments: {} }), submit, logIn, savedCookies };
}

const RECORDS = { records: [{ day: "12/01", start: "9:00" }, { day: "12/02", start: "9:30" }] };

describe("ブラウザーの関数", () => {
  it("一覧を読み、答えは決めた項目と手順の後の Cookie だけになる。ページにある外の画像・枠・送信は、つなぎもしない", async () => {
    const w = await setup();
    expect(await w.list()).toContain(JSON.stringify(RECORDS));
    expect(w.answers).toEqual([{ outcome: "done", result: RECORDS, cookies: [expect.objectContaining({ name: "sid", value: state.valid })] }]);
    expect(JSON.stringify(w.answers)).not.toContain(NOTICE);
    expect(state.outside).toEqual([]);
  });

  it("申請を 1 件出す", async () => {
    const w = await setup();
    expect(await w.submit()).toContain('{"number":"7"}');
    expect(state.submitted).toEqual(["通院"]);
    expect(state.outside).toEqual([]);
  });

  it("サービスが使うたびに Cookie を替えても、続けて使える", async () => {
    const w = await setup();
    for (let n = 0; n < 2; n += 1) {
      expect(await w.list()).toContain(JSON.stringify(RECORDS));
      expect(await w.savedCookies()).toEqual([state.valid]);
    }
    expect(state.valid).not.toBe("session-secret-0");
  });

  it("ログインが切れて認証の側へ移されたら、そこへはつながずに「再ログイン」になり、つなぎ直すと使える", async () => {
    const w = await setup();
    state.valid = "session-secret-other";
    expect(await w.list()).toContain("log in again");
    expect(w.answers).toEqual([{ outcome: "signed_out" }]);
    expect(state.outside).toEqual([]);

    await w.logIn();
    expect(await w.list()).toContain(JSON.stringify(RECORDS));
  });

  it("書く要求への答えで認証の側へ移されたら、何も書いていないので「再ログイン」になる", async () => {
    const w = await setup();
    state.onSubmit = "sign_out";
    expect(await w.submit()).toContain("log in again");
    expect(state.submitted).toEqual([]);
    expect(state.outside).toEqual([]);
  });

  it("書いた後に認証の側へ移されたら、書けたかもしれないので「再ログイン」にしない", async () => {
    const w = await setup();
    state.onSubmit = "accept_then_sign_out";
    await w.submit();
    expect(state.submitted).toEqual(["通院"]);
    expect(w.answers).toEqual([{ outcome: "unreadable", cookies: expect.any(Array) }]);
  });

  it("手順が宣言に無いオリジンを開こうとしても、つながない", async () => {
    const outside: LoginProcedures = {
      notion: { "list-records": { result: z.object({}), run: async ({ open }) => open(`https://127.0.0.1:${portOf(idp)}/records`, "ログイン") } },
    };
    const w = await setup(outside);
    await w.list();
    expect(state.outside).toEqual([]);
  });

  it("決めた見出しが無ければ、空の一覧でなく「読めません」になる", { timeout: 60_000 }, async () => {
    const w = await setup();
    state.heading = "Attendance";
    expect(await w.list()).toContain("cannot read the page");
    expect(w.answers).toEqual([{ outcome: "unreadable", cookies: [expect.objectContaining({ value: state.valid })] }]);
  });

  it("手順が Cookie を含む文で失敗しても、関数のログ・投げる例外・AI へ返す結果に Cookie が出ない", async () => {
    const leaking: LoginProcedures = {
      notion: {
        "list-records": {
          result: z.object({}),
          run: async ({ page, open }) => {
            await open("/records", "勤怠の一覧");
            throw new Error(JSON.stringify(await page.context().cookies()));
          },
        },
      },
    };
    const w = await setup(leaking);
    await w.list();
    const thrown = await w.handler({ connector: "notion", tool: "list-records", arguments: {}, cookies: [cookie(state.valid)] }, { awsRequestId: "req-2" }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect(w.functionLines).toHaveLength(2);
    expect([...w.functionLines, ...w.lines, ...w.seen, (thrown as Error).stack, String((thrown as Error).cause)].join()).not.toContain("session-secret");
  });
});
