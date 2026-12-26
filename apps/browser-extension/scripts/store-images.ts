import { chromium, type Page } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// Chrome ウェブストアに載せる図を作る（`npm run extension:store-images`。docs/operations/browser-extension-store.md）。
// 束ねた dist/ の本物の窓を、作り物の Chrome の答えとオリジンで開いて写す。大きさは https://developer.chrome.com/docs/webstore/images の決まり

const ROOT = join(import.meta.dirname, "..");
const OUT = join(ROOT, "../../docs/operations/browser-extension-store");
/** 図を組むページのオリジン。通信はすべて横取りし、外へ出さない */
const STAGE = "http://localhost";
/** 図に出す nd-factory */
const PAGE = "https://nd.example.com";
/** icon-128.png の透明な余白を切り落とし、中央の 96x96 の絵だけを出す */
const ICON_ART = "object-view-box: inset(16px);";

type Window = "popup.html#new" | "popup.html#connected" | "scope.html";
type Shot = { file: string; window: Window; width: number; height: number; title: string; text: string };
const SHOTS: Record<"ja" | "en", Shot[]> = {
  ja: [
    { file: "1-add", window: "popup.html#new", width: 312, height: 190, title: "アイコンから、使う nd-factory を追加", text: "追加するまで、拡張機能はどのサイトとも通信しません。" },
    { file: "2-allow", window: "scope.html", width: 420, height: 370, title: "操作を許可するのは、あなた", text: "許可するまで、AI は何も操作できません。" },
    { file: "3-disconnect", window: "popup.html#connected", width: 312, height: 260, title: "いつでも 1 クリックで切断", text: "接続中は、操作できるタブのアイコンに「AI」と表示します。" },
  ],
  en: [
    { file: "1-add", window: "popup.html#new", width: 312, height: 190, title: "Add your nd-factory from the icon", text: "Until you add it, the extension talks to no site." },
    { file: "2-allow", window: "scope.html", width: 420, height: 370, title: "Nothing happens until you allow", text: "You choose whether the AI can operate this Chrome." },
    { file: "3-disconnect", window: "popup.html#connected", width: 312, height: 260, title: "Disconnect anytime with one click", text: "While connected, the icon shows “AI” on tabs the AI can operate." },
  ],
};

const STYLE = `
  * { box-sizing: border-box; margin: 0; }
  body { width: 1280px; height: 800px; overflow: hidden; display: flex; align-items: center; gap: 56px; padding: 0 64px; background: #1e3a8a; color: #fff; font-family: system-ui, sans-serif; }
  .words { width: 440px; }
  .words img { ${ICON_ART} width: 72px; border-radius: 12px; }
  h1 { margin: 28px 0 20px; font-size: 42px; line-height: 1.35; }
  .words p { font-size: 24px; line-height: 1.6; }
  .browser { flex: 1; height: 640px; border-radius: 14px; overflow: hidden; background: #f8fafc; }
  .bar { height: 60px; padding: 12px 18px; background: #cbd5e1; }
  .url { height: 36px; border-radius: 18px; padding: 0 18px; background: #fff; color: #334155; font-size: 18px; line-height: 36px; }
  .view { height: 580px; display: flex; align-items: center; justify-content: center; }
  iframe { zoom: 1.45; border: 1px solid #94a3b8; border-radius: 8px; background: #fff; box-shadow: 0 8px 24px #0f172a40; }
`;

const shotHtml = ({ window, width, height, title, text }: Shot) => `<!doctype html><meta charset="utf-8"><style>${STYLE}</style>
<div class="words"><img src="/icon-128.png" alt=""><h1>${title}</h1><p>${text}</p></div>
<div class="browser"><div class="bar"><div class="url">${PAGE}</div></div><div class="view"><iframe src="/${window}" width="${width}" height="${height}"></iframe></div></div>`;

/** 小さい図。言語ごとに替えられないので、文を入れない */
const PROMO = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 440px; height: 280px; overflow: hidden; display: flex; align-items: center; justify-content: center; gap: 24px; background: #1d4ed8; }
  img { ${ICON_ART} width: 120px; border-radius: 20px; }
  .line { width: 44px; height: 8px; border-radius: 4px; background: #93c5fd; }
  .window { width: 156px; height: 120px; border-radius: 12px; overflow: hidden; background: #fff; }
  .top { height: 28px; background: #0f172a; }
  .row { height: 12px; margin: 14px 16px 0; border-radius: 6px; background: #93c5fd; }
</style><img src="/icon-128.png" alt=""><div class="line"></div><div class="window"><div class="top"></div><div class="row"></div><div class="row" style="width: 88px"></div><div class="row" style="width: 56px"></div></div>`;

/** 拡張機能の窓が使う `chrome` の代わり。窓の中で動くので、外の名前を使わない */
function fakeChrome({ messages, page }: { messages: Record<string, { message: string }>; page: string }): void {
  const connected = location.hash === "#connected";
  const port = (name: string) => ({
    onMessage: { addListener: (listener: (value: unknown) => void) => listener(name === "scope" ? { page } : connected) },
    onDisconnect: { addListener: () => undefined },
    postMessage: () => undefined,
  });
  const chrome = {
    i18n: { getMessage: (key: string) => messages[key]?.message ?? "" },
    runtime: { connect: ({ name }: { name: string }) => port(name) },
    tabs: { query: () => Promise.resolve([{ url: page }]) },
    permissions: { contains: () => Promise.resolve(connected) },
  };
  Object.defineProperty(globalThis, "chrome", { value: chrome });
}

async function draw(page: Page, html: string, file: string, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await page.route(`${STAGE}/`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${STAGE}/`, { waitUntil: "networkidle" });
  await page.screenshot({ path: join(OUT, `${file}.png`) });
  await page.unroute(`${STAGE}/`);
}

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch();
try {
  for (const [locale, shots] of Object.entries(SHOTS)) {
    const context = await browser.newContext({ locale, colorScheme: "light" });
    const messages = JSON.parse(await readFile(join(ROOT, `public/_locales/${locale}/messages.json`), "utf8")) as Record<string, { message: string }>;
    await context.route("**/*", (route) => route.fulfill({ path: join(ROOT, "dist", new URL(route.request().url()).pathname) }));
    await context.addInitScript(fakeChrome, { messages, page: PAGE });
    const page = await context.newPage();
    for (const shot of shots) await draw(page, shotHtml(shot), `${locale}-${shot.file}`, { width: 1280, height: 800 });
    if (locale === "ja") await draw(page, PROMO, "promo", { width: 440, height: 280 });
    await context.close();
  }
} finally {
  await browser.close();
}
