import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, errors, type Page } from "@playwright/test";
import { z } from "zod";
import { totp, type VerifyLogin } from "./login.ts";
import { type AppConfig, allowedOrigins, GITHUB_ORIGINS, restrictOrigins } from "./origins.ts";

// 試験用アカウントで検証環境のフロントにサインインし、確かめを動かし、終わりに後片付けをする（verification-browser.md の「動かし方」）。
// - プロファイルは、リポジトリの外の、持ち主だけが読める一時の場所に置き、失敗したときもサインアウトしてから消す
// - サインインした利用者が試験用アカウントでなければ、確かめを動かす前に止める
// - 失敗の文は決まった文だけにする。Playwright の失敗の文は、入れようとした値をそのまま含む
// - 時間切れと追加の確認を分けて報告する。分けられないときは、開いていたページの URL のパスだけを書く
// - 自動でやり直さない。GitHub が追加の確認を求めたら、回避せずに止める

/** 確かめを止めた。message は決まった文だけで、ログインの値を含まない */
export class VerifyStop extends Error {
  override name = "VerifyStop";
}

export type VerifySession = {
  page: Page;
  login: VerifyLogin;
  config: AppConfig;
  // 止めた要求の起点
  blocked: readonly string[];
};

export type SessionDeps = {
  // フロントの設定の値（/config.json）を読む
  readConfig: (appUrl: string) => Promise<AppConfig>;
  // GitHub のユーザー名から数値の ID を引く。nd-factory は GitHub のログインをこの ID で持つ（signin.md の「GitHub のサインインの仲介」）
  githubUserId: (username: string) => Promise<string>;
  github: string;
  githubOrigins: readonly string[];
  // ブラウザーを起こした後、どこへもつなぐ前に頁へ手を加える。試験が偽のサーバーを置く
  prepare?: (page: Page) => Promise<void>;
  now: () => number;
  // 1 つの操作を待つ上限
  timeoutMs: number;
  // 確かめを失敗にした後で、サインアウトも確かめられなかったことを知らせる
  warn: (message: string) => void;
};

const configSchema = z.object({ api_url: z.url(), authority: z.url() });
const githubUserSchema = z.object({ id: z.number().int() });
const selfSchema = z.tuple([
  z.object({
    ok: z.literal(true),
    item: z.object({ logins: z.array(z.object({ idp: z.string(), subject: z.string(), is_current: z.boolean() })) }),
  }),
]);

const GITHUB = "https://github.com";

export const DEFAULT_DEPS: SessionDeps = {
  readConfig: async (appUrl) => configSchema.parse(await (await fetch(`${appUrl}/config.json`)).json()),
  githubUserId: async (username) => {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(username)}`, { headers: { accept: "application/vnd.github+json" } });
    return String(githubUserSchema.parse(await res.json()).id);
  },
  github: GITHUB,
  githubOrigins: GITHUB_ORIGINS,
  now: () => Date.now(),
  timeoutMs: 30_000,
  warn: (message) => void process.stderr.write(`${message}\n`),
};

const pathOf = (page: Page) => new URL(page.url()).pathname;

/** 1 つの段を動かす。失敗したら、元の文を捨てて決まった文にする。page を渡した段の時間切れは、開いていたページのパスを添えて分ける */
async function step<T>(what: string, run: () => Promise<T>, page?: Page): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof VerifyStop) throw error;
    if (page !== undefined && error instanceof errors.TimeoutError) throw new VerifyStop(`「${what}」が時間切れで終わった（開いていたページ: ${pathOf(page)}）`);
    throw new VerifyStop(`${what}に失敗した`);
  }
}

/** フロントへ戻るのを待つ間の時間切れを、止まっていたページで見分けた文にする */
export function signInTimeout(pageUrl: string, github: string): string {
  const { origin, pathname: path } = new URL(pageUrl);
  if (origin !== new URL(github).origin) return `サインインの戻りを待つ間に時間切れで終わった（開いていたページ: ${path}）`;
  // GitHub は、2 要素認証や端末の確認のページを /sessions/ の下に置く
  if (path.startsWith("/sessions/")) return `サインインの途中で GitHub が追加の確認を求めた（${path}）。回避せずに止めた。オーナーに聞く`;
  return `サインインの途中で、GitHub のページのまま時間切れで終わった。待ちが短いだけか、GitHub が人の操作を求めたのかは分けられない（開いていたページ: ${path}）`;
}

export async function signInGitHub(page: Page, login: VerifyLogin, deps: Pick<SessionDeps, "github" | "now">): Promise<void> {
  await step("GitHub のサインインの画面を開く", () => page.goto(`${deps.github}/login`), page);
  await step("GitHub にユーザー名とパスワードを入れる", async () => {
    await page.locator("#login_field").fill(login.username);
    await page.locator("#password").fill(login.password);
    await Promise.all([page.waitForURL((url) => url.pathname !== "/login"), page.locator('[name="commit"]').click()]);
  }, page);
  if (pathOf(page) === "/session") throw new VerifyStop("GitHub がユーザー名かパスワードを受け付けなかった。やり直さずに止めた");

  if (pathOf(page).startsWith("/sessions/two-factor")) {
    // パスキーなどの画面が先に出たら、認証アプリのコードの画面へ移る
    if (pathOf(page) !== "/sessions/two-factor/app") await step("2 要素認証のコードの画面を開く", () => page.goto(`${deps.github}/sessions/two-factor/app`), page);
    await step("2 要素認証のコードを入れる", async () => {
      // GitHub は 6 桁を入れると自ら送る。送り直すと同じコードを 2 回使うので、押さない
      await page.locator("#app_totp").fill(totp(login.totpSecret, deps.now()));
      await page.waitForURL((url) => !url.pathname.startsWith("/sessions/two-factor"));
    }, page);
  }
  if (pathOf(page) !== "/") throw new VerifyStop(`GitHub が追加の確認を求めた（${pathOf(page)}）。回避せずに止めた。オーナーに聞く`);
}

async function signInApp(page: Page, login: VerifyLogin, deps: SessionDeps): Promise<void> {
  await step("フロントを開く", () => page.goto(login.url), page);
  await step("GitHub でサインインを始める", () => page.locator('[data-state="signin"]').getByRole("button", { name: /GitHub/ }).click(), page);
  try {
    await page.locator(".nd-account").first().waitFor();
  } catch (error) {
    throw new VerifyStop(error instanceof errors.TimeoutError ? signInTimeout(page.url(), deps.github) : "サインインの戻りを待つのに失敗した");
  }
}

/** サインインした利用者が、試験用アカウントの GitHub のログインだけを持つか。ほかのログイン（Google など）を持つ利用者は、人の利用者として操作しない */
export function isVerifyAccount(self: unknown, githubId: string): boolean {
  const parsed = selfSchema.safeParse(self);
  if (!parsed.success) return false;
  const logins = parsed.data[0].item.logins;
  return logins.length === 1 && logins[0]!.idp === "github" && logins[0]!.subject === githubId && logins[0]!.is_current;
}

async function checkAccount(page: Page, login: VerifyLogin, config: AppConfig, githubId: string): Promise<void> {
  const self = await step("サインインした利用者を読む", async () => {
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.url() === new URL("/v1/users/get", config.api_url).toString() && r.request().method() === "POST" && r.ok()),
      page.goto(`${login.url}/me`),
    ]);
    return (await res.json()) as unknown;
  }, page);
  if (!isVerifyAccount(self, githubId)) throw new VerifyStop("サインインした利用者が試験用アカウントではない。操作の前に止めた");
}

async function signOut(page: Page, login: VerifyLogin): Promise<void> {
  await page.goto(`${login.url}/me`);
  await page.locator('main [data-part="signout"]').getByRole("button", { name: "サインアウト", exact: true }).click();
  // 確認のダイアログは、送っていない操作があるときだけ出る。出たら、確かめの後は試験用アカウントを残さないので破棄して進む
  const signin = page.locator('[data-state="signin"]');
  const confirm = page.getByRole("dialog").getByRole("button", { name: "サインアウト", exact: true });
  await signin.or(confirm).first().waitFor();
  if (await confirm.isVisible()) await confirm.click();
  await signin.waitFor();
}

/**
 * 試験用アカウントでサインインしたフロントで run を動かす。終わりに、失敗したときもサインアウトし、ブラウザーを閉じ、プロファイルを消す。
 * サインアウトを確かめられなければ、run が通っていても失敗にする
 */
export async function withVerifySession<T>(login: VerifyLogin, run: (session: VerifySession) => Promise<T>, deps: SessionDeps = DEFAULT_DEPS): Promise<T> {
  const config = await step("フロントの設定の値を読む", () => deps.readConfig(login.url));
  const githubId = await step("試験用アカウントの GitHub の ID を読む", () => deps.githubUserId(login.username));
  // mkdtemp は持ち主だけが読める（0700）フォルダを作る
  const profile = await mkdtemp(join(tmpdir(), "nd-verify-profile-"));
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  // フロントのサインインを始めたか。始めていれば、途中で失敗してもサインアウトする
  let started = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    context = await chromium.launchPersistentContext(profile, { headless: true, locale: "ja-JP", serviceWorkers: "block", acceptDownloads: false });
    const blocked = await restrictOrigins(context, allowedOrigins(login.url, config, deps.githubOrigins));
    page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(deps.timeoutMs);
    page.setDefaultNavigationTimeout(deps.timeoutMs);
    await deps.prepare?.(page);
    await signInGitHub(page, login, deps);
    started = true;
    await signInApp(page, login, deps);
    await checkAccount(page, login, config, githubId);
    outcome = { ok: true, value: await run({ page, login, config, blocked }) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const signedOut = page !== null && started ? await signOut(page, login).then(() => true, () => false) : true;
  await context?.close().catch(() => {});
  await rm(profile, { recursive: true, force: true });
  if (!signedOut) {
    const message = "サインアウトを確かめられなかった。プロファイルは消した。試験用アカウントのセッションが残っていれば、オーナーがパスワードを替える";
    // run の失敗を上書きしない
    if (!outcome.ok) deps.warn(message);
    else throw new VerifyStop(message);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
