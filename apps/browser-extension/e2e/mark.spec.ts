import { AGENT_CONNECTION_HEADER, ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE } from "@nd-factory/contracts/app-mark";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOrigin, openChrome } from "./support/extension.ts";
import { Front } from "./support/front.ts";
import { serveSite, type Site } from "./support/sites.ts";

// 操作しているタブの要求に付く印を、本物の Chromium と本物のサーバーで確かめる（docs/nd-factory/detail/browser-extension.md の「つないだタブの要求の印」）。
// 承認のボタンのページは、足した偽の nd-factory に置く。API も作り物で、印のある要求を断る。拡張機能はセッションの種類を知らないので、どのセッションの接続でも同じに動く。本物の API が断ることは apps/api/test/modules/mission-table.test.ts が見る

const API = "https://api.example.amazonaws.com";
const CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-000000000001";
const PRESS = `fetch("${API}/v1/approvals/answer", { method: "POST", headers: { authorization: "Bearer example", "content-type": "application/json" }, body: "[]" }).then((response) => response.status)`;
const APPROVAL = `<!doctype html><title>approval</title><button onclick='${PRESS}.then((status) => (this.textContent = status))'>承認</button>`;
/** AI が、開いているページの承認のボタンを押す式 */
const CLICK = `document.querySelector("button").click()`;

let server: Server;
/** 届いた要求の印（事前確認を含む）と、API が受けた答えの数 */
let marks: (string | undefined)[];
let answers: number;
let asked: string[];
let [nd, other]: Site[] = [];
let context: BrowserContext;
let front: Front;

/** API のホストを、TLS のサーバーで立てる */
async function serveApi(): Promise<Server> {
  const root = mkdtempSync(join(tmpdir(), "nd-api-"));
  const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const made = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    // 本物の API と同じく、どの応答にも nd-factory の印を付ける
    response.setHeader(ND_FACTORY_APP_HEADER, ND_FACTORY_APP_VALUE);
    // アプリのスタックの CORS と同じ形。印を、許すヘッダーに足していない
    response.setHeader("access-control-allow-origin", request.headers.origin ?? "*").setHeader("access-control-allow-headers", "authorization, content-type");
    if (request.method === "OPTIONS") return void (asked.push(request.headers["access-control-request-headers"] ?? ""), response.end());
    const mark = request.headers[AGENT_CONNECTION_HEADER];
    marks.push(mark?.toString());
    if (mark !== undefined) return void response.writeHead(403).end();
    answers += 1;
    response.end("[]");
  });
  await new Promise<void>((resolve) => made.listen(0, "127.0.0.1", resolve));
  return made;
}

test.beforeEach(async () => {
  [marks, asked, answers] = [[], [], 0];
  [server, nd, other] = await Promise.all([serveApi(), serveSite("localhost", true), serveSite("other.localhost")]);
  nd.paths["/approval"] = (response) => response.end(APPROVAL);
  const args = [`--host-resolver-rules=MAP *.amazonaws.com 127.0.0.1:${(server.address() as AddressInfo).port}`, "--ignore-certificate-errors"];
  const opened = await openChrome([`${nd.origin}/*`], { args });
  context = opened.context;
  const page = await context.newPage();
  await page.goto(nd.origin);
  await addOrigin(context, opened.id, page);
  front = await new Front(page).listen();
});
test.afterEach(async () => {
  await context.close();
  server.close().closeAllConnections();
  for (const site of [nd, other]) site!.close();
});

const button = (page: Page) => page.getByRole("button");
/** 拡張機能が開いたと答えた時点では、タブがまだ一覧に無いか、アドレスが空のことがあるので、出るまで待つ */
async function pageAt(path: string): Promise<Page> {
  const found = () => context.pages().find((one) => one.url().endsWith(path));
  await expect.poll(found).toBeDefined();
  return found()!;
}

test("AI が開いた nd-factory のタブで承認のボタンを押すと、接続の ID の印が付いて 403 になり、答えが残らない。切断すると印が消え、本人の承認が通る", async () => {
  await front.allow(context);
  const tab = await front.open(`${nd!.origin}/approval`);
  const page = await pageAt("/approval");
  await front.run(tab, CLICK);
  await expect(button(page)).toHaveText("403");
  // Worker からの要求にも付く
  await front.run(tab, `(new Worker(URL.createObjectURL(new Blob([${JSON.stringify(PRESS)}]))), 0)`);
  await expect.poll(() => marks).toEqual([CONNECTION, CONNECTION]);
  expect(answers).toBe(0);
  // 印は CORS の事前確認に出ないので、API の許すヘッダーを増やさなくてよい
  expect(asked.join()).not.toContain(AGENT_CONNECTION_HEADER);

  await front.send({ type: "nd-extension:disconnect" });
  await expect.poll(front.reason).toBe("page");
  // 規則は、操作をやめた後に外れる
  await expect.poll(() => context.serviceWorkers()[0]!.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).length)).toBe(0);
  await button(page).click();
  await expect(button(page)).toHaveText("200");
  expect({ marks, answers }).toEqual({ marks: [CONNECTION, CONNECTION, undefined], answers: 1 });
});

for (const [how, open] of [
  ["window.open で", (url: string) => `(window.opened = window.open(${JSON.stringify(url)}), 0)`],
  ["空のまま開いてから", (url: string) => `(window.opened = window.open(""), window.opened.location.href = ${JSON.stringify(url)}, 0)`],
  ["元のタブとつながらないリンクで", (url: string) => `(() => { document.body.innerHTML = '<a target="_blank" rel="noopener" href="${url}">link</a>'; document.querySelector("a").click(); })()`],
] as const) {
  test(`AI の nd-factory のタブから${how}開いた nd-factory のタブも、操作でき、承認は 403 になる`, async () => {
    await front.allow(context);
    const tab = await front.open(nd!.origin);
    await front.run(tab, open(`${nd!.origin}/approval`));
    const opened = async () => (await front.tabs()).find(({ url }) => url.endsWith("/approval"))?.tab;
    await expect.poll(opened).toBeDefined();
    await front.run((await opened())!, CLICK);
    await expect(button(await pageAt("/approval"))).toHaveText("403");
    expect({ marks, answers }).toEqual({ marks: [CONNECTION], answers: 0 });
  });
}

test("AI の nd-factory のタブから開いた直後のタブの承認を、元のタブから押しても 403 になる", async () => {
  await front.allow(context);
  const tab = await front.open(nd!.origin);
  await front.run(tab, `(() => { const opened = window.open("/approval"); const timer = setInterval(() => { const button = opened.document.querySelector("button"); if (button) { clearInterval(timer); button.click(); } }); })()`);
  await expect.poll(() => marks).toEqual([CONNECTION]);
  expect(answers).toBe(0);
});

test("つないでいる間も、本人が開いた nd-factory のタブの要求には印が付かず、本人の承認が 1 回で通る", async () => {
  await front.allow(context);
  await front.open(`${nd!.origin}/approval`);
  expect(await front.page.evaluate(PRESS)).toBe(200);
  expect({ marks, answers }).toEqual({ marks: [undefined], answers: 1 });
});

test("AI が通信を横取りして印を外そうとしても、承認は 403 になる", async () => {
  await front.allow(context);
  const tab = await front.open(`${nd!.origin}/approval`);
  await front.command(tab, "Fetch.enable");
  await front.run(tab, CLICK);
  const paused = async () => (await front.events("Fetch.requestPaused")).map(({ params }) => params as { requestId: string; request: { method: string; headers: Record<string, string> } });
  const done = new Set<string>();
  await expect(async () => {
    for (const { requestId, request } of await paused()) {
      if (done.has(requestId)) continue;
      done.add(requestId);
      const headers = Object.entries(request.headers).flatMap(([name, value]) => (name.toLowerCase() === AGENT_CONNECTION_HEADER ? [] : [{ name, value }]));
      await front.command(tab, "Fetch.continueRequest", { requestId, headers });
    }
    expect(marks).toHaveLength(1);
  }).toPass();
  expect({ marks, answers }).toEqual({ marks: [CONNECTION], answers: 0 });
});

test("操作しているタブでも、ほかのサイトへの要求には印を付けない", async () => {
  const seen: unknown[] = [];
  other!.paths["/seen"] = (response) => void (seen.push(response.req.headers[AGENT_CONNECTION_HEADER]), response.end("seen"));
  await front.allow(context);
  const tab = await front.open(`${other!.origin}/seen`);
  await front.run(tab, `fetch("/seen").then((response) => response.text())`);
  expect(seen).toEqual([undefined, undefined]);
});
