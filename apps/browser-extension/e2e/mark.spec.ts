import { AGENT_CONNECTION_HEADER } from "@nd-factory/contracts/app-mark";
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
// nd-factory のページは操作の外に置くので、AI が承認のボタンを押すページは、nd-factory と見分けられない作り物で代える。
// API も作り物で、印のある要求を断る。本物の API が断ることは apps/api/test/modules/mission-table.test.ts が見る

const API = "https://api.example.amazonaws.com";
const WEB = "https://web.example.amazonaws.com";
const CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-000000000001";
const PRESS = `fetch("${API}/v1/approvals/answer", { method: "POST", headers: { authorization: "Bearer example", "content-type": "application/json" }, body: "[]" }).then((response) => response.status)`;

let server: Server;
/** 届いた要求の印（事前確認を含む）と、API が受けた答えの数 */
let marks: (string | undefined)[];
let answers: number;
let asked: string[];
let [nd, other]: Site[] = [];
let context: BrowserContext;
let front: Front;

/** API のホストと、承認のボタンのページを、1 つの TLS のサーバーで立てる */
async function serveApi(): Promise<Server> {
  const root = mkdtempSync(join(tmpdir(), "nd-api-"));
  const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const made = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    if (request.url !== "/v1/approvals/answer") return void response.setHeader("content-type", "text/html").end(`<!doctype html><title>web</title><button onclick='${PRESS}.then((status) => (this.textContent = status))'>承認</button>`);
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
  [server, nd, other] = await Promise.all([serveApi(), serveSite("localhost"), serveSite("other.localhost")]);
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

test("つないだタブで AI が承認のボタンを押すと、接続の ID の印が付いて 403 になり、答えが残らない。切断すると印が消え、本人の承認が通る", async () => {
  await front.allow(context);
  const tab = await front.open(WEB);
  const page = context.pages().find((one) => one.url().startsWith(WEB))!;
  await front.run(tab, `document.querySelector("button").click()`);
  await expect(button(page)).toHaveText("403");
  expect({ marks, answers }).toEqual({ marks: [CONNECTION], answers: 0 });
  // 印は CORS の事前確認に出ないので、API の許すヘッダーを増やさなくてよい
  expect(asked.join()).not.toContain(AGENT_CONNECTION_HEADER);

  await front.send({ type: "nd-extension:disconnect" });
  await expect.poll(front.reason).toBe("page");
  // 規則は、操作をやめた後に外れる
  await expect.poll(() => context.serviceWorkers()[0]!.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).length)).toBe(0);
  await button(page).click();
  await expect(button(page)).toHaveText("200");
  expect({ marks, answers }).toEqual({ marks: [CONNECTION, undefined], answers: 1 });
});

test("つないでいる間も、操作の外にある nd-factory のタブの要求には印が付かず、本人の承認が 1 回で通る", async () => {
  await front.allow(context);
  await front.open(WEB);
  expect(await front.page.evaluate(PRESS)).toBe(200);
  expect({ marks, answers }).toEqual({ marks: [undefined], answers: 1 });
});

test("足した nd-factory のページが操作しているタブにあれば、その要求にも、Worker からの要求にも印が付く", async () => {
  await front.allow(context);
  await front.open(WEB);
  // 今は操作の外に置くページなので、印を付ける規則の相手に、このタブを直に足す
  await context.serviceWorkers()[0]!.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url: `${url}/*` });
    const mark = (await chrome.declarativeNetRequest.getSessionRules()).find(({ action }) => action.type === "modifyHeaders")!;
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [mark.id], addRules: [{ ...mark, condition: { ...mark.condition, tabIds: [tab!.id!] } }] });
  }, nd!.origin);
  expect(await front.page.evaluate(PRESS)).toBe(403);
  await front.page.evaluate((press) => void new Worker(URL.createObjectURL(new Blob([press]))), PRESS);
  await expect.poll(() => marks).toEqual([CONNECTION, CONNECTION]);
  expect(answers).toBe(0);
});

test("操作しているタブでも、ほかのサイトへの要求には印を付けない", async () => {
  const seen: unknown[] = [];
  other!.paths["/seen"] = (response) => void (seen.push(response.req.headers[AGENT_CONNECTION_HEADER]), response.end("seen"));
  await front.allow(context);
  const tab = await front.open(`${other!.origin}/seen`);
  await front.run(tab, `fetch("/seen").then((response) => response.text())`);
  expect(seen).toEqual([undefined, undefined]);
});
