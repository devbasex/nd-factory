import { type BrowserContext, chromium, expect, type Locator, type Page } from "@playwright/test";
import { unzipSync } from "fflate";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// 手元の Chrome の拡張機能を入れた本物の Chromium

const EXTENSION = join(import.meta.dirname, "../../../browser-extension");

type Options = { baseURL: string | undefined; viewport: { width: number; height: number } | null; locale: string | undefined; args?: string[]; serviceWorkers?: "allow" | "block" };

/** 空のフォルダー */
export const newFolder = (): string => mkdtempSync(join(tmpdir(), "nd-extension-"));

/** 拡張機能を束ねたフォルダー。ほかのテストと並んで束ねても混ざらないよう、出力をテストごとに分ける */
export function buildExtension(): string {
  const folder = newFolder();
  execFileSync("npx", ["vite", "build", "--logLevel", "error", "--outDir", folder, "--emptyOutDir"], { cwd: EXTENSION });
  return folder;
}

/** 拡張機能を束ねて入れ、フロントのオリジンを足した後と同じにした Chromium を開く */
export async function openExtensionChrome({ baseURL, viewport, locale, args = [], serviceWorkers = "block" }: Options): Promise<BrowserContext> {
  const extension = buildExtension();
  // アイコンの窓でこのオリジンを足した後と同じにする。窓から足す所は apps/browser-extension/e2e/origin.spec.ts が見る
  const manifest = join(extension, "manifest.json");
  const bundled = JSON.parse(readFileSync(manifest, "utf8")) as { host_permissions: string[] };
  writeFileSync(manifest, JSON.stringify({ ...bundled, host_permissions: [...bundled.host_permissions, `${baseURL!}/*`] }));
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

/** フォルダーに書けないブラウザーと同じにする。ページを開く前に呼ぶ */
export const withoutFolderPicker = (page: Page): Promise<unknown> => page.addInitScript(() => Reflect.deleteProperty(window, "showDirectoryPicker"));

/** Chrome の許可の窓はテストから押せないので、`folder` への書き込みを「アクセスのたびに許可」と答えたことを、プロファイルに書いておく */
function allowFolder(profile: string, origin: string, folder: string): void {
  const path = join(profile, "Default", "Preferences");
  const preferences = JSON.parse(readFileSync(path, "utf8")) as { profile: { content_settings: { exceptions: Record<string, unknown> } } };
  // Chrome の時刻は、1601 年からのマイクロ秒
  const last_modified = String((Date.now() + 11_644_473_600_000) * 1_000);
  const setting = { "chosen-objects": [{ "display-name": "nd-extension", "is-directory": true, path: folder, readable: true, writable: true }] };
  Object.assign(preferences.profile.content_settings.exceptions, {
    file_system_access_chooser_data: { [`${origin},*`]: { last_modified, setting } },
    file_system_access_extended_permission: { [`${origin},*`]: { last_modified, setting: 1 } },
  });
  writeFileSync(path, JSON.stringify(preferences));
}

/** 拡張機能の無い Chromium を、`folder` に書ける形で開く */
export async function openFolderChrome(folder: string, { baseURL, viewport, locale }: Omit<Options, "args">): Promise<BrowserContext> {
  const profile = mkdtempSync(join(tmpdir(), "nd-profile-"));
  const options = { channel: "chromium", baseURL: baseURL!, viewport, locale: locale!, serviceWorkers: "block" as const };
  await (await chromium.launchPersistentContext(profile, options)).close();
  allowFolder(profile, new URL(baseURL!).origin, folder);
  return chromium.launchPersistentContext(profile, options);
}

/** 次にフォルダーを選ぶ窓が開いたら `folder` を返す。窓だけを差し替え、渡すのは、落としたフォルダーから受けた本物のハンドルである */
export async function chooseFolder(page: Page, folder: string): Promise<void> {
  await page.evaluate(() => {
    const over = (event: Event) => event.preventDefault();
    window.addEventListener("dragover", over, true);
    window.addEventListener(
      "drop",
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.removeEventListener("dragover", over, true);
        const handle = (event.dataTransfer!.items[0] as unknown as { getAsFileSystemHandle(): Promise<unknown> }).getAsFileSystemHandle();
        Object.assign(window, { showDirectoryPicker: () => handle, ndFolderChosen: true });
      },
      { capture: true, once: true },
    );
  });
  const cdp = await page.context().newCDPSession(page);
  for (const type of ["dragEnter", "dragOver", "drop"] as const) await cdp.send("Input.dispatchDragEvent", { type, x: 50, y: 50, data: { items: [], files: [folder], dragOperationsMask: 1 } });
  await cdp.detach();
  // 落としたことは、送り終えた後に届くことがある
  await page.waitForFunction(() => "ndFolderChosen" in window);
}

/** フォルダーのマニフェストのバージョンを書き替え、古い拡張機能にする */
export function ageExtension(folder: string): void {
  const manifest = join(folder, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), version: "2020.101.1.1" }));
}

/** 案内の「拡張機能をダウンロード」を押し、zip を展開したフォルダーを返す */
export async function downloadExtension(guide: Locator): Promise<string> {
  const downloading = guide.page().waitForEvent("download");
  await guide.getByRole("link", { name: "拡張機能をダウンロード" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("nd-factory-chrome.zip");
  const folder = newFolder();
  for (const [name, content] of Object.entries(unzipSync(readFileSync(await download.path())))) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
  return folder;
}

type ExtensionSupport = {
  openChrome(allowed: string[], options: { extension: string; prepare: (profile: string) => void } & Omit<Options, "args">): Promise<{ context: BrowserContext; id: string }>;
  addOrigin(context: BrowserContext, id: string, page: Page): Promise<void>;
};

/**
 * `extension` のフォルダーを入れた、まだどの nd-factory も足していない Chromium を、そのフォルダーに書ける形で開く。
 * `allow` は、`page` で本物のアイコンの窓を開いて「この nd-factory を使う」を押す。Chrome の許可の窓はテストから押せないので、前に許したことにしておく
 */
export async function openDownloadedChrome(extension: string, options: Omit<Options, "args">): Promise<{ context: BrowserContext; allow(page: Page): Promise<void> }> {
  // apps/* どうしは import しないので、パスで渡す
  const { openChrome, addOrigin } = (await import(join(EXTENSION, "e2e/support/extension.ts"))) as ExtensionSupport;
  const { context, id } = await openChrome([`${options.baseURL!}/*`], { extension, prepare: (profile) => allowFolder(profile, new URL(options.baseURL!).origin, extension), ...options });
  return { context, allow: (page) => addOrigin(context, id, page) };
}

/** 拡張機能の、範囲を許す窓のボタンを押す。押すと窓が閉じるので、クリックの終わりは待たない */
export async function pressScope(window: Page, button: "allow" | "refuse"): Promise<void> {
  await expect(window.locator(`#${button}`)).toBeEnabled();
  await window.evaluate((id) => void setTimeout(() => document.querySelector<HTMLButtonElement>(`#${id}`)!.click()), button);
}
