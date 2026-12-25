import { type BrowserContext, chromium, expect, type Locator, type Page } from "@playwright/test";
import { unzipSync } from "fflate";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// 手元の Chrome の拡張機能を入れた本物の Chromium

const EXTENSION = join(import.meta.dirname, "../../../browser-extension");

type Options = { baseURL: string | undefined; viewport: { width: number; height: number } | null; locale: string | undefined; args?: string[]; serviceWorkers?: "allow" | "block" };

/** 拡張機能を束ねて入れ、フロントのオリジンを足した後と同じにした Chromium を開く */
export async function openExtensionChrome({ baseURL, viewport, locale, args = [], serviceWorkers = "block" }: Options): Promise<BrowserContext> {
  // ほかのテストと並んで束ねても混ざらないよう、出力をテストごとに分ける
  const extension = mkdtempSync(join(tmpdir(), "nd-extension-"));
  execFileSync("npx", ["vite", "build", "--logLevel", "error", "--outDir", extension, "--emptyOutDir"], { cwd: EXTENSION });
  // アイコンの窓でこのオリジンを足した後と同じにする。窓から足す所は apps/browser-extension/e2e/origin.spec.ts が見る
  const manifest = join(extension, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), host_permissions: [`${baseURL!}/*`] }));
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "nd-profile-")), {
    // 拡張機能は、headless 専用の Chromium（既定）では動かない
    channel: "chromium",
    baseURL: baseURL!,
    viewport,
    locale: locale!,
    serviceWorkers,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, ...args],
  });
  // 差し込みの登録が済むまで、開き直して待つ
  const page = context.pages()[0]!;
  await expect(async () => {
    await page.goto("/");
    await expect(page.locator("html[data-nd-browser-extension]")).toHaveCount(1, { timeout: 500 });
  }).toPass();
  return context;
}

/** 案内の「拡張機能をダウンロード」を押し、zip を展開したフォルダーを返す */
export async function downloadExtension(guide: Locator): Promise<string> {
  const downloading = guide.page().waitForEvent("download");
  await guide.getByRole("link", { name: "拡張機能をダウンロード" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("nd-factory-chrome.zip");
  const folder = mkdtempSync(join(tmpdir(), "nd-extension-"));
  for (const [name, content] of Object.entries(unzipSync(readFileSync(await download.path())))) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
  return folder;
}

type ExtensionSupport = {
  openChrome(allowed: string[], options: { extension: string } & Omit<Options, "args">): Promise<{ context: BrowserContext; id: string }>;
  addOrigin(context: BrowserContext, id: string, page: Page): Promise<void>;
};

/**
 * 展開したフォルダーを手を加えずに入れた、まだどの nd-factory も足していない Chromium を開く。
 * `allow` は、`page` で本物のアイコンの窓を開いて「この nd-factory を使う」を押す。Chrome の許可の窓はテストから押せないので、前に許したことにしておく
 */
export async function openDownloadedChrome(extension: string, options: Omit<Options, "args">): Promise<{ context: BrowserContext; allow(page: Page): Promise<void> }> {
  // apps/* どうしは import しないので、パスで渡す
  const { openChrome, addOrigin } = (await import(join(EXTENSION, "e2e/support/extension.ts"))) as ExtensionSupport;
  const { context, id } = await openChrome([`${options.baseURL!}/*`], { extension, ...options });
  return { context, allow: (page) => addOrigin(context, id, page) };
}

/** 拡張機能の、範囲を許す窓のボタンを押す。押すと窓が閉じるので、クリックの終わりは待たない */
export async function pressScope(window: Page, button: "allow" | "refuse"): Promise<void> {
  await expect(window.locator(`#${button}`)).toBeEnabled();
  await window.evaluate((id) => void setTimeout(() => document.querySelector<HTMLButtonElement>(`#${id}`)!.click()), button);
}
