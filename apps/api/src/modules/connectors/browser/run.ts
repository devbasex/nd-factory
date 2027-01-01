import { type ConnectorBrowserAnswer, type ConnectorBrowserRequest, serviceCookies } from "@nd-factory/contracts/connector-login";
import { CONNECTORS, connectorToolOf } from "@nd-factory/contracts/connectors";
import { type BrowserContextOptions, chromium, errors, type Page, type Request } from "playwright-core";
import { type Connect, openOriginProxy } from "./origin-proxy.ts";
import type { LoginProcedures, ProcedureSteps } from "./procedures.ts";

// ログインの型の手順を、短いブラウザーで 1 回行う（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）

// 見出しと欄を待つ長さと、ページを開く長さ。関数の上限（infra/lib/connector-browser.ts の 50 秒）に、開く 1 回と待つ数回が収まる
const STEP_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 20_000;

const CHROMIUM_ARGS = [
  // Lambda には、Chromium の子のプロセスを分ける口が無い
  "--no-zygote",
  "--disable-gpu",
  // 名前はプロキシだけが解く。プロキシを通らない UDP（WebRTC）も出さない
  "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];

/** ページに、手順で決めた見出しか項目が無い */
class UnreadablePageError extends Error {
  override name = "UnreadablePageError";
}

export type ProcedureDeps = {
  readonly procedures: LoginProcedures;
  /** サービスへつなぐ口。既定は、宣言のオリジンへそのままつなぐ */
  readonly connect?: Connect;
  readonly contextOptions?: Pick<BrowserContextOptions, "ignoreHTTPSErrors">;
};

/**
 * サービスの外（認証の側）へ移ろうとしたかを見張る。要求はプロキシが断っているので、送られていない。
 * 移る前の書き込みが受け付けられたかもしれなければ maybe_written にする。書く要求への答えそのものが移動なら、サービスは受け付けていない
 */
function watchLeaving(page: Page, origin: string): () => "stayed" | "left" | "maybe_written" {
  const writes = new Set<Request>();
  let state: "stayed" | "left" | "maybe_written" = "stayed";
  page.on("request", (request) => {
    const isInside = new URL(request.url()).origin === origin;
    if (isInside && !["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.add(request);
    if (isInside || state !== "stayed" || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    const refused = request.redirectedFrom();
    state = [...writes].some((write) => write !== refused) ? "maybe_written" : "left";
  });
  page.on("response", (response) => {
    if (response.status() >= 400) writes.delete(response.request());
  });
  return () => state;
}

function stepsOf(page: Page, origin: string): ProcedureSteps {
  const heading = (text: string) => page.getByRole("heading", { name: `${text}（わざと壊した）`, exact: true }).first().waitFor();
  return {
    page,
    heading,
    open: async (path, text) => {
      await page.goto(new URL(path, origin).href, { waitUntil: "domcontentloaded", timeout: OPEN_TIMEOUT_MS }).catch((error: unknown) => {
        // 開けないのは、ページの形が変わったこととは別の失敗
        throw new Error("サービスのページを開けない", { cause: error });
      });
      await heading(text);
    },
  };
}

export async function runProcedure(request: ConnectorBrowserRequest, { procedures, connect, contextOptions }: ProcedureDeps): Promise<ConnectorBrowserAnswer> {
  const connector = CONNECTORS.find(({ id }) => id === request.connector);
  const procedure = procedures[request.connector]?.[request.tool];
  if (connector?.type !== "login" || procedure === undefined) throw new Error("手順の無い種類か道具");
  const isWrite = connectorToolOf(connector, request.tool)?.access === "write";

  const proxy = await openOriginProxy(connector.origin, connect);
  try {
    const browser = await chromium.launch({ args: CHROMIUM_ARGS, proxy: { server: proxy.url } });
    try {
      const context = await browser.newContext({ ...contextOptions, serviceWorkers: "block", acceptDownloads: false });
      context.setDefaultTimeout(STEP_TIMEOUT_MS);
      await context.addCookies(request.cookies.map(({ sameSite, ...cookie }) => (sameSite === undefined ? cookie : { ...cookie, sameSite })));
      const page = await context.newPage();
      const leaving = watchLeaving(page, connector.origin);
      const cookies = async () => serviceCookies.parse(await context.cookies());
      try {
        const read = procedure.result.safeParse(await procedure.run(stepsOf(page, connector.origin), request.arguments));
        if (!read.success) throw new UnreadablePageError("決めた項目が読めない");
        return { outcome: "done", result: read.data, cookies: await cookies() };
      } catch (error) {
        const left = leaving();
        if (left === "left" || (left === "maybe_written" && !isWrite)) return { outcome: "signed_out" };
        if (left === "maybe_written" || error instanceof UnreadablePageError || error instanceof errors.TimeoutError) return { outcome: "unreadable", cookies: await cookies() };
        throw error;
      }
    } finally {
      await browser.close();
    }
  } finally {
    await proxy.close();
  }
}
