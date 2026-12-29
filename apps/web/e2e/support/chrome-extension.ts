import { type BrowserContext, chromium, expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 手元の Chrome の拡張機能を入れた本物の Chromium

const EXTENSION = join(import.meta.dirname, "../../../browser-extension");

type Options = { baseURL: string | undefined; viewport: { width: number; height: number } | null; locale: string | undefined; args?: string[]; serviceWorkers?: "allow" | "block" };

/** 空のフォルダー */
export const newFolder = (): string => mkdtempSync(join(tmpdir(), "nd-extension-"));

/** 束ねた拡張機能。束ねるのは、テストを流すプロセスごとに 1 度だけにする */
let bundled: string | null = null;

/** 拡張機能を束ねたフォルダー。マニフェストをテストごとに書き替えるので、束ねたものを写して渡す */
export function buildExtension(): string {
  if (bundled === null) {
    const built = newFolder();
    execFileSync("npx", ["vite", "build", "--logLevel", "error", "--outDir", built, "--emptyOutDir"], { cwd: EXTENSION });
    bundled = built;
  }
  const folder = newFolder();
  cpSync(bundled, folder, { recursive: true });
  return folder;
}

/** 拡張機能を束ねて入れ、フロントのオリジンを足した後と同じにした Chromium を開く */
export async function openExtensionChrome({ baseURL, viewport, locale, args = [], serviceWorkers = "block" }: Options): Promise<BrowserContext> {
  const extension = buildExtension();
  // アイコンの窓でこのオリジンを足した後と同じにする。窓から足す所は apps/browser-extension/e2e/origin.spec.ts が見る
  const manifest = join(extension, "manifest.json");
  const written = JSON.parse(readFileSync(manifest, "utf8")) as { host_permissions: string[] };
  writeFileSync(manifest, JSON.stringify({ ...written, host_permissions: [...written.host_permissions, `${baseURL!}/*`] }));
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

function editManifest(folder: string, over: object): void {
  const manifest = join(folder, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), ...over }));
}

/** フォルダーのマニフェストのバージョンを書き替え、古い拡張機能にする */
export const ageExtension = (folder: string): void => editManifest(folder, { version: "2020.101.1.1" });

/** ストアが配るものと同じマニフェストにする。ストアは、ここに自分の更新の URL を足す */
export function buildStoreExtension(): string {
  const folder = buildExtension();
  editManifest(folder, { update_url: "https://clients2.google.com/service/update2/crx" });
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
export async function openUnaddedChrome(extension: string, options: Omit<Options, "args">): Promise<{ context: BrowserContext; allow(page: Page): Promise<void> }> {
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
