import { errors, type Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { totp, type VerifyLogin } from "../e2e/verify/login.ts";
import { assertOwned, usableTeam } from "../e2e/verify/project-list.ts";
import { isVerifyAccount, signInGitHub, signInTimeout, VerifyStop } from "../e2e/verify/session.ts";

// 検証環境のフロントを確かめる部品（e2e/verify/）の、止まる理由の見分け・値を出さないこと・アカウントの照合・使うチームの決め方（#1003・#2337・#2356・#2366）。
// 本物のブラウザーでサインインから後片付けまで通ることは e2e/verify-browser.spec.ts が見る

const GITHUB = "https://github.com";
const LOGIN: VerifyLogin = { url: "http://localhost:4173", username: "acme-verify", password: "pw-example-only", totpSecret: "AAAAAAAAAAAAAAAA" };
const NOW = Date.UTC(2026, 0, 1, 0, 0, 10);
const deps = { github: GITHUB, now: () => NOW };

const stopOf = async (run: () => unknown): Promise<VerifyStop> => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(VerifyStop);
    return error as VerifyStop;
  }
  throw new Error("止まらなかった");
};

/** GitHub のサインインのページの代わり。after は、パスワードと 2 要素認証のコードを送った後に開くパス、fails は、その欄に値を入れるときの失敗 */
function gitHubPage(after: { password: string; code?: string }, fails: { at: string; error: (value: string) => Error } | null = null) {
  let path = "/";
  const filled: [string, string][] = [];
  const page = {
    url: () => `${GITHUB}${path}`,
    goto: async (url: string) => void (path = new URL(url).pathname),
    waitForURL: async () => {},
    locator: (at: string) => ({
      fill: async (value: string) => {
        if (fails?.at === at) throw fails.error(value);
        filled.push([at, value]);
        if (at === "#app_totp") path = after.code ?? "/";
      },
      click: async () => void (path = after.password),
    }),
  };
  return { page: page as unknown as Page, filled };
}

const leaks = ({ message, stack }: Error) => [LOGIN.username, LOGIN.password, LOGIN.totpSecret, totp(LOGIN.totpSecret, NOW)].filter((value) => `${message}\n${stack}`.includes(value));

describe("GitHub のサインイン", () => {
  it("パスワードと 2 要素認証のコードを 1 回ずつ入れて、GitHub の最初のページに着けば進む", async () => {
    const { page, filled } = gitHubPage({ password: "/sessions/two-factor/app" });
    await signInGitHub(page, LOGIN, deps);
    expect(filled).toEqual([["#login_field", LOGIN.username], ["#password", LOGIN.password], ["#app_totp", totp(LOGIN.totpSecret, NOW)]]);
  });

  it.each([
    ["パスワードを受け付けられなければ、やり直さずに止める", { password: "/session" }, "受け付けなかった", 2],
    ["追加の確認を求められたら、回避せずに止める", { password: "/sessions/two-factor/app", code: "/sessions/verified-device" }, "追加の確認を求めた（/sessions/verified-device）", 3],
  ])("%s。文に値を出さない", async (_name, after, says, fills) => {
    const { page, filled } = gitHubPage(after);
    const error = await stopOf(() => signInGitHub(page, LOGIN, deps));
    expect(error.message).toContain(says);
    expect(leaks(error)).toEqual([]);
    expect(filled).toHaveLength(fills);
  });

  it("値を入れる操作が失敗しても、Playwright の文（入れようとした値を含む）を出さず、決まった文で止める", async () => {
    const { page } = gitHubPage({ password: "/" }, { at: "#password", error: (value) => new Error(`fill("${value}")`) });
    const error = await stopOf(() => signInGitHub(page, LOGIN, deps));
    expect(error.cause).toBeUndefined();
    expect(leaks(error)).toEqual([]);
  });

  it("入力の欄が出ないまま待ちが切れたら、時間切れと、開いていたページのパスを書く", async () => {
    const { page } = gitHubPage({ password: "/" }, { at: "#login_field", error: () => new errors.TimeoutError("timeout") });
    const { message } = await stopOf(() => signInGitHub(page, LOGIN, deps));
    expect(message).toContain("時間切れで終わった（開いていたページ: /login）");
    expect(message).not.toContain("追加の確認");
  });
});

describe("フロントへ戻るのを待つ間の時間切れ", () => {
  it.each([
    ["GitHub の端末の確認のページ", `${GITHUB}/sessions/verified-device?token=acme-query`, ["追加の確認を求めた", "/sessions/verified-device"], "時間切れ"],
    ["GitHub のほかのページ", `${GITHUB}/login/oauth/authorize?token=acme-query`, ["時間切れ", "分けられない", "/login/oauth/authorize"], "追加の確認を求めた"],
    ["GitHub の外", "https://auth.example.com/oauth2/idpresponse?token=acme-query", ["時間切れ", "/oauth2/idpresponse"], "追加の確認"],
  ])("%sで止まったら、時間切れと追加の確認を分け、開いていたページはパスだけを書く", (_name, url, told, untold) => {
    const message = signInTimeout(url, GITHUB);
    for (const part of told) expect(message).toContain(part);
    expect(message).not.toContain(untold);
    expect(message).not.toMatch(/https?:|acme-query/);
  });
});

describe("サインインした利用者の照合", () => {
  const login = (over: Record<string, unknown> = {}) => ({ idp: "github", subject: "4242", is_current: true, ...over });
  it.each([
    ["試験用アカウントの GitHub のログインだけ", [login()], true],
    ["ほかの GitHub のアカウント", [login({ subject: "9999" })], false],
    ["Google のログインも持つ利用者", [login(), login({ idp: "google", is_current: false })], false],
    ["今のログインでない", [login({ is_current: false })], false],
  ])("%s: %#", (_name, logins, isSame) => {
    expect(isVerifyAccount([{ ok: true, item: { logins } }], "4242")).toBe(isSame);
  });
});

describe("プロジェクトを作るチーム", () => {
  const seen = (...reasons: Parameters<typeof usableTeam>[0][number]["reason"][]) => reasons.map((reason, index) => ({ teamId: `team_acme-${index}`, reason }));

  it("オーナーでないチームが 1 つでも見えたら、操作の前に止める", async () => {
    expect(() => assertOwned([{ my_role: "owner" }])).not.toThrow();
    expect((await stopOf(() => assertOwned([{ my_role: "owner" }, { my_role: "member" }]))).message).toContain("オーナーでないチーム");
  });

  it.each([["unlinked"], ["solo"]] as const)("作れるチームがただ 1 つなら、ほか（%s）を除いてそれを使う", (other) => {
    expect(usableTeam(seen(other, "usable"), 0)).toBe("team_acme-1");
  });

  it("作れるチームが 2 つあるか 1 つも無ければ止め、理由を見えた順の番号で書き、チームの名前を出さない", async () => {
    expect((await stopOf(() => usableTeam(seen("usable", "usable"), 0))).message).toContain("1 つに決められない");
    const { message } = await stopOf(() => usableTeam(seen("solo", "unlinked", "primary", "repositories"), 0));
    for (const part of ["1 番目: 1 人だけのチーム", "2 番目: リポジトリの未連携", "3 番目: ほかのプロジェクトのメインで使用中", "4 番目: 連携はあるが候補が無い"]) expect(message).toContain(part);
    expect(message).not.toMatch(/acme|team_/);
  });
});
