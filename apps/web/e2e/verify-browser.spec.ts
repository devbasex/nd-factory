import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, type Page, type Request, test } from "@playwright/test";
import { API, AUTH, CREATED_AT, SELF, stubNetwork } from "./support/network.ts";
import { totp, type VerifyLogin } from "./verify/login.ts";
import { checkProjectList } from "./verify/project-list.ts";
import { DEFAULT_DEPS, type SessionDeps, VerifyStop, withVerifySession } from "./verify/session.ts";

// 検証環境のフロントを確かめる部品（e2e/verify/）を、偽のサーバーで確かめる（#1003）。
// フロントは本番の mode の配信物で、利用者プール・API・GitHub のサインインはブラウザーのネットワークの手前で差し替える。
// 見るのは、つなぐ先の絞り込み・アカウントの照合・失敗したときの後片付け・値を出さないことと、プロジェクトの一覧の確かめ（#970）が使うチームの決め方。
// 部品が自らブラウザーを起こすので、幅ごとには打たず、PC の幅の組だけで打つ

const GITHUB = "https://github.com";
const GITHUB_ID = "4242";
const LOGIN: VerifyLogin = { url: "http://localhost:4173", username: "acme-verify", password: "pw-example-only", totpSecret: "AAAAAAAAAAAAAAAA" };
const githubLogin = (subject: string) => ({ idp: "github", subject, account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false });
const GOOGLE_LOGIN = { ...SELF.logins[0]!, is_current: false };
// 2 要素認証のコードを作る時刻。部品と偽の GitHub が同じ時刻を使うので、30 秒の区切りをまたいでもコードが食い違わない
const NOW = Date.UTC(2026, 0, 1, 0, 0, 10);

type Fake = {
  // GitHub の偽の画面の振る舞い
  github?: { noPasswordField?: boolean; noForm?: boolean; extraCheck?: boolean };
  // フロントからのサインインが、戻らずに止まるページ
  stopsAt?: string;
  logins?: unknown[];
  // 操作ごとの、1 件の入力への答え。無い操作は見本で答える
  answers?: Record<string, (item: Record<string, unknown>) => unknown>;
};

type Seen = { sessionPosts: number; api: Request[]; logout: number };

const page = (body: string) => `<!doctype html><html lang="en"><body>${body}</body></html>`;
const html = (body: string) => ({ status: 200, contentType: "text/html", body: page(body) });
// 302 で返すと、移った先の要求が差し替えを通らずに本物へ出るので、文書の中で移る
const redirect = (location: string) => html(`<script>location.replace(${JSON.stringify(location)})</script>`);

// GitHub のサインイン（ユーザー名とパスワード → 認証アプリのコード → ダッシュボード）の偽物
async function fakeGitHub(target: Page, fake: Fake["github"], seen: Seen): Promise<void> {
  await target.route(`${GITHUB}/**`, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const form = new URLSearchParams(req.postData() ?? "");
    if (path === "/login") {
      if (fake?.noForm === true) return route.fulfill(html("<p>github</p>"));
      const password = fake?.noPasswordField === true ? '<input id="password" type="checkbox">' : '<input id="password" name="password" type="password">';
      return route.fulfill(html(`<form method="post" action="/session"><input id="login_field" name="login">${password}<input type="submit" name="commit" value="Sign in"></form>`));
    }
    if (path === "/session") {
      seen.sessionPosts += 1;
      if (form.get("login") === LOGIN.username && form.get("password") === LOGIN.password) return route.fulfill(redirect("/sessions/two-factor/app"));
      return route.fulfill(html("<p>Incorrect username or password.</p>"));
    }
    if (path === "/sessions/two-factor/app") {
      return route.fulfill(
        html(
          `<form method="post" action="/sessions/two-factor"><input id="app_totp" name="app_otp"></form>
           <script>app_totp.addEventListener("input", () => app_totp.value.length === 6 && app_totp.form.submit())</script>`,
        ),
      );
    }
    if (path === "/sessions/two-factor") {
      if (form.get("app_otp") !== totp(LOGIN.totpSecret, NOW)) return route.fulfill(html("<p>Two-factor authentication failed.</p>"));
      return route.fulfill(redirect(fake?.extraCheck === true ? "/sessions/verified-device" : "/"));
    }
    return route.fulfill(html("<p>github</p>"));
  });
}

// サインアウトの終わり（/logout の戻りと、黙ったサインインが「サインインしていない」と答えること）と、サインインが途中のページで止まることを、利用者プールの偽物に足す
async function fakeUserPool(target: Page, stopsAt: string | undefined, seen: Seen): Promise<void> {
  await target.route(`${AUTH}/**`, (route) => {
    const url = new URL(route.request().url());
    const origin = route.request().headers()["origin"] ?? "*";
    if (url.pathname === "/logout") {
      seen.logout += 1;
      return route.fulfill(redirect(url.searchParams.get("logout_uri") ?? "/"));
    }
    if (url.pathname === "/oauth2/authorize" && url.searchParams.get("prompt") === "none") {
      const back = new URL(url.searchParams.get("redirect_uri") ?? "/");
      back.searchParams.set("error", "login_required");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return route.fulfill(redirect(back.toString()));
    }
    if (stopsAt !== undefined && url.pathname === "/oauth2/authorize") return route.fulfill(redirect(stopsAt));
    if (stopsAt === url.href) return route.fulfill(html("<p>stopped</p>"));
    if (url.pathname === "/oauth2/revoke") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": origin } });
    return route.fallback();
  });
}

function setup(fake: Fake = {}) {
  const seen: Seen = { sessionPosts: 0, api: [], logout: 0 };
  const warned: string[] = [];
  const logins = fake.logins ?? [githubLogin(GITHUB_ID)];
  const deps: SessionDeps = {
    ...DEFAULT_DEPS,
    readConfig: async () => ({ api_url: API, authority: AUTH }),
    githubUserId: async () => GITHUB_ID,
    now: () => NOW,
    timeoutMs: 15_000,
    warn: (message) => void warned.push(message),
    prepare: async (target) => {
      const rec = await stubNetwork(target, {
        loginReady: true,
        finishLogin: true,
        samples: true,
        answer: (op, request) => {
          if (op === "users.get") return { status: 200, json: [{ ok: true, item: { ...SELF, logins } }] };
          const reply = fake.answers?.[op];
          return reply === undefined ? undefined : { status: 200, json: (request.postDataJSON() as Record<string, unknown>[]).map(reply) };
        },
      });
      seen.api = rec.api;
      await fakeUserPool(target, fake.stopsAt, seen);
      await fakeGitHub(target, fake.github, seen);
    },
  };
  const ops = () => seen.api.map((req) => new URL(req.url()).pathname);
  return { deps, seen, warned, ops };
}

const profiles = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("nd-verify-profile-"));

test.beforeEach(() => {
  test.skip(test.info().project.name !== "desktop", "部品が自らブラウザーを起こすので、PC の幅の組だけで打つ");
});

test("渡したフロント・利用者プール・API・GitHub のほかへの要求は止めて失敗にし、止めた起点を残す", async () => {
  const { deps } = setup();
  const result = await withVerifySession(
    LOGIN,
    async ({ page: target, blocked }) => {
      const sent = await target.evaluate(() => fetch("https://elsewhere.example.org/collect").then(() => "sent", () => "failed"));
      const shown = await target.locator(".nd-account").first().isVisible();
      return { sent, shown, blocked: [...blocked] };
    },
    deps,
  );
  expect(result).toEqual({ sent: "failed", shown: true, blocked: ["https://elsewhere.example.org"] });
});

test("試験用アカウントの GitHub のログインだけを持つ利用者なら、確かめを動かし、終わりにサインアウトしてプロファイルを消す", async () => {
  const { deps, seen, warned, ops } = setup();
  let during: string[] = [];
  await withVerifySession(LOGIN, async () => void (during = await profiles()), deps);
  expect(during).toHaveLength(1);
  expect(await profiles()).not.toContain(during[0]);
  expect(ops()).toContain("/v1/sessions/delete");
  expect(seen.logout).toBe(1);
  expect(warned).toEqual([]);
});

for (const [name, logins] of [
  ["ほかの GitHub のアカウント", [githubLogin("9999")]],
  ["Google のログインも持つ利用者", [githubLogin(GITHUB_ID), GOOGLE_LOGIN]],
] as const) {
  test(`サインインした利用者が${name}なら、確かめを動かす前に止め、サインアウトしてプロファイルを消す`, async () => {
    const { deps, ops } = setup({ logins: [...logins] });
    let ran = false;
    const error = await withVerifySession(LOGIN, async () => void (ran = true), deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VerifyStop);
    expect((error as Error).message).toContain("試験用アカウントではない");
    expect(ran).toBe(false);
    expect(ops()).toContain("/v1/sessions/delete");
    expect(await profiles()).toEqual([]);
  });
}

test("確かめが失敗しても、その失敗をそのまま返し、サインアウトしてプロファイルを消す", async () => {
  const { deps, seen, warned } = setup();
  const failure = new Error("確かめが落ちた");
  const error = await withVerifySession(LOGIN, async () => Promise.reject(failure), deps).catch((e: unknown) => e);
  expect(error).toBe(failure);
  expect(seen.logout).toBe(1);
  expect(warned).toEqual([]);
  expect(await profiles()).toEqual([]);
});

// 値を出さないことは、失敗の文と知らせに、ユーザー名・パスワード・2 要素認証の種とコードのどれも入らないことで見る
const leaks = (text: string) => [LOGIN.username, LOGIN.password, LOGIN.totpSecret, totp(LOGIN.totpSecret, NOW)].filter((value) => text.includes(value));

test("パスワードを受け付けられなければ、やり直さずに決まった文で止め、値を出さない", async () => {
  const { deps, seen, warned } = setup();
  const error = await withVerifySession({ ...LOGIN, password: "pw-example-wrong" }, async () => {}, deps).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(VerifyStop);
  expect(seen.sessionPosts).toBe(1);
  expect(leaks(`${(error as Error).message}\n${(error as Error).stack}\n${warned.join("\n")}`)).toEqual([]);
  expect((error as Error).message).not.toContain("pw-example-wrong");
  expect(await profiles()).toEqual([]);
});

test("値を入れる操作が失敗しても、Playwright の文（入れようとした値を含む）を出さず、決まった文で止める", async () => {
  const { deps } = setup({ github: { noPasswordField: true } });
  const error = await withVerifySession(LOGIN, async () => {}, deps).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(VerifyStop);
  expect((error as Error).cause).toBeUndefined();
  expect(leaks(`${(error as Error).message}\n${(error as Error).stack}`)).toEqual([]);
});

test("GitHub が追加の確認を求めたら、回避せずに止め、フロントのサインインを始めない", async () => {
  const { deps, seen, ops } = setup({ github: { extraCheck: true } });
  const error = await withVerifySession(LOGIN, async () => {}, deps).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(VerifyStop);
  expect((error as Error).message).toContain("追加の確認");
  expect(seen.sessionPosts).toBe(1);
  expect(ops()).not.toContain("/v1/sessions/create");
  expect(await profiles()).toEqual([]);
});

// サインインの時間切れと追加の確認の見分け（#2366）。待つ上限は、途中の段が通る長さに縮める
const SHORT_MS = 5_000;
for (const [name, fake, told, untold] of [
  ["GitHub の端末の確認のページで止まった", { stopsAt: `${GITHUB}/sessions/verified-device?token=acme-query` }, ["追加の確認を求めた", "/sessions/verified-device"], "時間切れ"],
  ["GitHub のほかのページで止まった", { stopsAt: `${GITHUB}/login/oauth/authorize?token=acme-query` }, ["時間切れ", "分けられない", "/login/oauth/authorize"], "追加の確認を求めた"],
  ["GitHub の外で止まった", { stopsAt: `${AUTH}/oauth2/idpresponse?token=acme-query` }, ["時間切れ", "/oauth2/idpresponse"], "追加の確認"],
  ["GitHub のサインインのページに入力の欄が出ない", { github: { noForm: true } }, ["時間切れ", "/login"], "追加の確認"],
] as [string, Fake, string[], string][]) {
  test(`${name}まま待ちが切れたら、時間切れと追加の確認を分けて報告し、開いていたページはパスだけを書く`, async () => {
    const { deps } = setup(fake);
    const error = await withVerifySession(LOGIN, async () => {}, { ...deps, timeoutMs: SHORT_MS }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VerifyStop);
    const { message } = error as Error;
    for (const part of told) expect(message).toContain(part);
    expect(message).not.toContain(untold);
    expect(message).not.toMatch(/https?:|acme-query/);
    expect(leaks(message)).toEqual([]);
    expect(await profiles()).toEqual([]);
  });
}

// プロジェクトの一覧の確かめ（#970）が使うチームの決め方（#2337）。作る・アーカイブすると一覧が変わる偽の API で、確かめの手順をそのまま動かす
const [TEAM_A, TEAM_B] = ["team_01935b4e-7c2a-7d10-8f3e-000000000001", "team_01935b4e-7c2a-7d10-8f3e-000000000002"];
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-000000000001";
type FakeTeam = { team_id: string; name: string; my_role: "owner" | "member"; solo?: true };
const ownerOf = (team_id: string, name: string): FakeTeam => ({ team_id, name, my_role: "owner" });

type FakeProject = { project_id: string; team_id: string; name: string; github_repo: string };
const repoOf = (team_id: string) => `acme/${team_id.slice(-1)}`;
// そのチームのリポジトリをメインにしている、確かめの前からあるプロジェクト
const HELD = "prj_01935b4e-7c2a-7d10-8f3e-000000000009";
const holding = (team_id: string, name: string): FakeProject => ({ project_id: HELD, team_id, name, github_repo: repoOf(team_id) });
const LEFTOVER = "ndf-verify-970-20260101000000000";

// linked は、GitHub App をつないだチーム。bare は、そのうち使えるリポジトリの無いチーム
function projectWorld(teams: FakeTeam[], linked: string[], held: FakeProject[] = [], bare: string[] = []) {
  const projects = [...held];
  const created: unknown[] = [];
  const archived: unknown[] = [];
  const listOf = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
  const answers: Fake["answers"] = {
    "teams.list": () => listOf(teams),
    "github_installations.list": ({ team_id }) =>
      listOf(linked.filter((id) => id === team_id).map((id) => ({ installation_id: 1001, team_id: id, account: "acme", state: "active", repositories: bare.includes(id) ? [] : [repoOf(id)], private_repositories: [], readers: null }))),
    "projects.list": () => listOf(projects.map(({ project_id, team_id, name }) => ({ project_id, team_id, name, shared_document_repository: null }))),
    "projects.get": ({ project_id }) => {
      const found = projects.find((p) => p.project_id === project_id);
      if (found === undefined) return { ok: false, status: 404, reason: "not_found" };
      return { ok: true, item: { project_id, team_id: found.team_id, name: found.name, version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } };
    },
    "repositories.list": ({ project_id }) =>
      listOf(projects.filter((p) => p.project_id === project_id).map(({ github_repo }) => ({ repo_id: String(project_id).replace("prj", "repo"), project_id, github_repo, primary: true, added_at: CREATED_AT, doc_branch: null, doc_paths: ["docs"] }))),
    "project_transfers.list": () => listOf([]),
    "projects.create": (item) => {
      created.push(item["team_id"]);
      projects.push({ project_id: PROJECT, team_id: String(item["team_id"]), name: String(item["name"]), github_repo: String(item["primary_repository"]) });
      return { ok: true, item: { project_id: PROJECT, team_id: item["team_id"] } };
    },
    "projects.archive": ({ project_id }) => {
      archived.push(project_id);
      projects.splice(projects.findIndex((p) => p.project_id === project_id), 1);
      return { ok: true, item: { project_id } };
    },
  };
  return { answers, created, archived };
}

for (const [name, other, linked] of [
  ["GitHub App をつないでいない", ownerOf(TEAM_A, "acme-other"), [TEAM_B]],
  ["1 人だけ（ndf-home）の", { ...ownerOf(TEAM_A, "acme-home"), solo: true }, [TEAM_A, TEAM_B]],
] as const) {
  test(`オーナーのチームが 2 つあり、片方が${name}チームなら、もう片方だけでプロジェクトを作り、一覧に出ることを見てアーカイブする（#2337）`, async () => {
    const world = projectWorld([other, ownerOf(TEAM_B, "acme")], [...linked]);
    const { deps } = setup({ answers: world.answers });
    const evidence = await withVerifySession(
      LOGIN,
      async (session) => {
        const kept = await checkProjectList(session);
        return JSON.parse(await readFile(kept.api, "utf8")) as { op: string; status: number }[];
      },
      deps,
    );
    expect(world.created).toEqual([TEAM_B]);
    expect(world.archived).toEqual([PROJECT]);
    expect(evidence).toContainEqual({ op: "projects.archive", status: 200 });
  });
}

test("使うチームを 1 つに決められなければ、チームごとの理由を見えた順の番号で止まりの文に出し、チームとリポジトリの名前を出さない（#2356）", async () => {
  const [solo, unlinked, taken, bare] = [1, 2, 3, 4].map((n) => `team_01935b4e-7c2a-7d10-8f3e-00000000000${n}`) as [string, string, string, string];
  const teams = [{ ...ownerOf(solo, "acme-home"), solo: true as const }, ownerOf(unlinked, "acme-lab"), ownerOf(taken, "acme"), ownerOf(bare, "acme-bare")];
  // 接頭辞の付かないプロジェクトが使っているので、アーカイブもしない
  const world = projectWorld(teams, [solo, taken, bare], [holding(taken, "acme-app")], [bare]);
  const { deps } = setup({ answers: world.answers });
  const error = await withVerifySession(LOGIN, (session) => checkProjectList(session), deps).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(VerifyStop);
  const { message } = error as Error;
  for (const part of ["1 番目: 1 人だけのチーム", "2 番目: リポジトリの未連携", "3 番目: ほかのプロジェクトのメインで使用中", "4 番目: 連携はあるが候補が無い"]) expect(message).toContain(part);
  // 偽のチーム・リポジトリ・プロジェクトの名前は、どれも acme を含む
  expect(message).not.toMatch(/acme|team_|prj_/);
  expect(world.archived).toEqual([]);
  expect(world.created).toEqual([]);
});

test("前の確かめの残りがリポジトリを使っていて作れなければ、始めにそれだけをアーカイブし、作成からアーカイブまで通る（#2356）", async () => {
  const other = { ...holding(TEAM_B, "acme-app"), project_id: "prj_01935b4e-7c2a-7d10-8f3e-000000000008", github_repo: "acme/other" };
  const world = projectWorld([ownerOf(TEAM_A, "acme-lab"), ownerOf(TEAM_B, "acme")], [TEAM_B], [other, holding(TEAM_B, LEFTOVER)]);
  const { deps } = setup({ answers: world.answers });
  await withVerifySession(LOGIN, (session) => checkProjectList(session), deps);
  expect(world.archived).toEqual([HELD, PROJECT]);
  expect(world.created).toEqual([TEAM_B]);
});

for (const [name, teams, linked, message, held] of [
  ["オーナーでないチームが 1 つでも見える", [ownerOf(TEAM_A, "acme"), { ...ownerOf(TEAM_B, "acme-lab"), my_role: "member" }], [TEAM_A], "オーナーでないチーム", []],
  ["前の確かめの残りがあっても、オーナーでないチームが見える", [ownerOf(TEAM_A, "acme"), { ...ownerOf(TEAM_B, "acme-lab"), my_role: "member" }], [TEAM_A], "オーナーでないチーム", [holding(TEAM_A, LEFTOVER)]],
  ["プロジェクトを作れるチームが 2 つある", [ownerOf(TEAM_A, "acme"), ownerOf(TEAM_B, "acme-lab")], [TEAM_A, TEAM_B], "1 つに決められない", []],
  ["プロジェクトを作れるチームが無い", [ownerOf(TEAM_A, "acme"), ownerOf(TEAM_B, "acme-lab")], [], "1 つに決められない", []],
] as const) {
  test(`${name}なら、プロジェクトの作成を送る前に止める（#2337）`, async () => {
    const world = projectWorld([...teams], [...linked], [...held]);
    const { deps, ops } = setup({ answers: world.answers });
    const error = await withVerifySession(LOGIN, (session) => checkProjectList(session), deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VerifyStop);
    expect((error as Error).message).toContain(message);
    expect(ops()).not.toContain("/v1/projects/create");
    expect(ops()).not.toContain("/v1/projects/archive");
  });
}
