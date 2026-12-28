import { chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type LaunchOptions = Omit<NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>, "channel" | "env">;

export const DIST = join(import.meta.dirname, "..", "..", "dist");

type Preferences = { extensions?: { settings?: Record<string, { runtime_granted_permissions?: unknown }>; ui?: { developer_mode: boolean } } };

/** 拡張機能を入れた Chromium を開き、拡張機能の ID と一緒に返す */
async function launch(profile: string, extension: string, { args = [], ...options }: LaunchOptions): Promise<{ context: BrowserContext; id: string }> {
  const context = await chromium.launchPersistentContext(profile, {
    ...options,
    // 拡張機能は、headless 専用の Chromium（既定）では動かない
    channel: "chromium",
    // 拡張機能の文言の言語は、OS の環境変数で決まる
    env: { ...process.env, LANGUAGE: "ja" },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--enable-unsafe-extension-debugging", ...args],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  return { context, id: new URL(worker.url()).host };
}

/**
 * 拡張機能を入れた Chromium を開く。Chrome の許可の窓はテストから押せないので、`allowed` の pattern を「前に許可の窓で許した」と
 * プロファイルに書いておく。Chrome は、前に許して今は外れているオリジンを、窓を出さずに足す。ほかのオリジンでは本物の窓が出る。
 * `extension` は拡張機能のフォルダーで、省くと束ねた dist/。`prepare` は、開き直す前のプロファイルを受ける
 */
export async function openChrome(allowed: string[], { extension = DIST, prepare, ...options }: LaunchOptions & { extension?: string; prepare?: (profile: string) => void } = {}): Promise<{ context: BrowserContext; id: string }> {
  const profile = mkdtempSync(join(tmpdir(), "nd-extension-"));
  const first = await launch(profile, extension, options);
  await first.context.close();
  // 拡張機能の設定を置くファイルは、OS で違う
  const written = ["Preferences", "Secure Preferences"].filter((name) => {
    const path = join(profile, "Default", name);
    if (!existsSync(path)) return false;
    const preferences = JSON.parse(readFileSync(path, "utf8")) as Preferences;
    const extension = preferences.extensions?.settings?.[first.id];
    if (extension === undefined) return false;
    extension.runtime_granted_permissions = { api: [], explicit_host: allowed, manifest_permissions: [], scriptable_host: [] };
    // フォルダーから読み込む人は、必ずオンにしている。オフだと、拡張機能が自分を読み込み直したときに Chrome が無効にする
    preferences.extensions!.ui = { developer_mode: true };
    writeFileSync(path, JSON.stringify(preferences));
    return true;
  });
  expect(written, "拡張機能の設定がプロファイルにある").toHaveLength(1);
  prepare?.(profile);
  return launch(profile, extension, options);
}

/** 本物のアイコンの窓。`run` は窓の中で式を評価し、`closed` は窓が閉じると解ける */
export type Popup = { run: (expression: string) => Promise<unknown>; closed: Promise<void> };

/** `page` のタブで拡張機能のアイコンを押し、開いた窓を返す。Playwright は窓をページとして扱わないので、CDP で直につなぐ */
export async function pressIcon(context: BrowserContext, id: string, page: Page): Promise<Popup> {
  const cdp = await context.browser()!.newBrowserCDPSession();
  const targets = async (type: string) => (await cdp.send("Target.getTargets", { filter: [{ type }] })).targetInfos;
  const tab = (await targets("tab")).find(({ url }) => url === page.url());
  await cdp.send("Extensions.triggerAction", { id, targetId: tab!.targetId });
  const findPopup = async () => (await targets("page")).find(({ url }) => url === `chrome-extension://${id}/popup.html`);
  await expect.poll(findPopup).toBeDefined();

  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: (await findPopup())!.targetId, flatten: false });
  const closed = new Promise<void>((resolve) => {
    cdp.on("Target.detachedFromTarget", (event) => {
      if (event.sessionId === sessionId) resolve();
    });
  });
  const waiting = new Map<number, (value: unknown) => void>();
  cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
    const answer = JSON.parse(message) as { id: number; result?: { result?: { value?: unknown } } };
    waiting.get(answer.id)?.(answer.result?.result?.value);
  });
  let sent = 0;
  const run = (expression: string) =>
    new Promise<unknown>((resolve, reject) => {
      const request = { id: ++sent, method: "Runtime.evaluate", params: { expression, userGesture: true, returnByValue: true } };
      waiting.set(request.id, resolve);
      cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify(request) }).catch(reject);
    });
  return { run, closed };
}

/** `page` のオリジンを、アイコンの窓から足す */
export async function addOrigin(context: BrowserContext, id: string, page: Page): Promise<void> {
  // アイコンの窓は、前に出ているタブのオリジンを足す
  await page.bringToFront();
  const popup = await pressIcon(context, id, page);
  await expect.poll(() => popup.run(`document.querySelector("#use").disabled`)).toBe(false);
  await popup.run(`document.querySelector("#use").click()`);
  await expect(page.locator("html[data-nd-browser-extension]")).toHaveCount(1);
}

/** Playwright がつながっていない Chromium の、1 つのページか Service Worker。`evaluate` は Playwright の `Page` と同じに使える */
export type Bare = Pick<Page, "evaluate">;

/** ディスプレイの無い Linux（CI）で、窓を出す先の仮想のディスプレイ。CI の Playwright のイメージに Xvfb が入っている */
async function openDisplay(): Promise<{ name: string; close: () => void }> {
  // 空いている番号を Xvfb が選び、受けられるようになったら書き出す
  const child = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1280x900x24"], { stdio: ["ignore", "pipe", "ignore"] });
  const [number] = (await once(child.stdout, "data")) as [Buffer];
  return { name: `:${number.toString().trim()}`, close: () => void child.kill() };
}

/**
 * `profile` を、窓の出る（headless でない）Chromium で `url` から開き直す。Playwright がタブにつながると、裏のタブの撮影も返ってしまうので、本人の Chrome のように
 * 裏のタブの描画が止まる条件は、Playwright をつながずに作る
 */
export async function openBare(profile: string, url: string): Promise<{ attach: (prefix: string) => Promise<Bare>; close: () => Promise<void> }> {
  const portFile = join(profile, "DevToolsActivePort");
  rmSync(portFile, { force: true });
  const flags = ["--no-first-run", "--no-default-browser-check", "--no-sandbox", "--password-store=basic", "--use-mock-keychain", "--remote-debugging-port=0"];
  const display = process.platform === "linux" && process.env.DISPLAY === undefined ? await openDisplay() : undefined;
  const child = spawn(chromium.executablePath(), [`--user-data-dir=${profile}`, `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, ...flags, url], { stdio: "ignore", env: { ...process.env, ...(display && { DISPLAY: display.name }) } });
  const exited = once(child, "exit");
  await expect.poll(() => existsSync(portFile) && readFileSync(portFile, "utf8").includes("\n"), { timeout: 15_000 }).toBe(true);
  const port = readFileSync(portFile, "utf8").split("\n")[0];

  /** URL が `prefix` で始まるページか Service Worker につなぐ */
  const attach = async (prefix: string): Promise<Bare> => {
    const find = async () => ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { url: string; webSocketDebuggerUrl: string }[]).find((target) => target.url.startsWith(prefix))?.webSocketDebuggerUrl;
    await expect.poll(find).toBeDefined();
    const socket = new WebSocket((await find())!);
    await once(socket, "open");
    const waiting = new Map<number, (answer: { result: { result: { value?: unknown } } }) => void>();
    socket.addEventListener("message", ({ data }) => {
      const answer = JSON.parse(String(data)) as { id: number; result: { result: { value?: unknown } } };
      waiting.get(answer.id)?.(answer);
    });
    let sent = 0;
    const evaluate = async (run: unknown, given?: unknown) => {
      const id = ++sent;
      const answered = new Promise<{ result: { result: { value?: unknown } } }>((resolve) => waiting.set(id, resolve));
      socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `(${String(run)})(${JSON.stringify(given) ?? ""})`, returnByValue: true, awaitPromise: true } }));
      return (await answered).result.result.value;
    };
    return { evaluate: evaluate as Page["evaluate"] };
  };
  const close = async () => {
    child.kill();
    await exited;
    display?.close();
  };
  return { attach, close };
}
