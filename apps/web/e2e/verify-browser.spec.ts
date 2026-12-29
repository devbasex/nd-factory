import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, type Page, type Request, test } from "@playwright/test";
import { API, AUTH, CREATED_AT, SELF, stubNetwork } from "./support/network.ts";
import { totp, type VerifyLogin } from "./verify/login.ts";
import { checkProjectList } from "./verify/project-list.ts";
import { DEFAULT_DEPS, type SessionDeps, VerifyStop, withVerifySession } from "./verify/session.ts";

// 検証環境のフロントを確かめる部品（e2e/verify/）を、偽のサーバーで確かめる（#1003）。
// フロントは本番の mode の配信物で、利用者プール・API・GitHub のサインインはブラウザーのネットワークの手前で差し替える。
// 見るのは、本物のブラウザーで GitHub からフロントまでサインインが通り、つなぐ先を絞り、別のアカウントなら操作の前に止め、プロファイルを消すことと、プロジェクトの一覧の確かめ（#970）の手順。
// 止まる理由の見分け・値を出さないこと・使うチームの決め方は test/verify-session.test.ts が見る。
// 部品が自らブラウザーを起こすので、幅ごとには打たず、PC の幅の組だけで打つ

const GITHUB = "https://github.com";
const GITHUB_ID = "4242";
const LOGIN: VerifyLogin = { url: "http://localhost:4173", username: "acme-verify", password: "pw-example-only", totpSecret: "AAAAAAAAAAAAAAAA" };
const githubLogin = (subject: string) => ({ idp: "github", subject, account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false });
// 2 要素認証のコードを作る時刻。部品と偽の GitHub が同じ時刻を使うので、30 秒の区切りをまたいでもコードが食い違わない
const NOW = Date.UTC(2026, 0, 1, 0, 0, 10);

type Fake = {
  logins?: unknown[];
  // 操作ごとの、1 件の入力への答え。無い操作は見本で答える
  answers?: Record<string, (item: Record<string, unknown>) => unknown>;
};

type Seen = { api: Request[]; logout: number };

const page = (body: string) => `<!doctype html><html lang="en"><body>${body}</body></html>`;
const html = (body: string) => ({ status: 200, contentType: "text/html", body: page(body) });
// 302 で返すと、移った先の要求が差し替えを通らずに本物へ出るので、文書の中で移る
const redirect = (location: string) => html(`<script>location.replace(${JSON.stringify(location)})</script>`);

// GitHub のサインイン（ユーザー名とパスワード → 認証アプリのコード → ダッシュボード）の偽物
async function fakeGitHub(target: Page): Promise<void> {
  await target.route(`${GITHUB}/**`, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const form = new URLSearchParams(req.postData() ?? "");
    if (path === "/login") return route.fulfill(html('<form method="post" action="/session"><input id="login_field" name="login"><input id="password" name="password" type="password"><input type="submit" name="commit" value="Sign in"></form>'));
    if (path === "/session") {
      const isRight = form.get("login") === LOGIN.username && form.get("password") === LOGIN.password;
      return route.fulfill(isRight ? redirect("/sessions/two-factor/app") : html("<p>Incorrect username or password.</p>"));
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
      return route.fulfill(redirect("/"));
    }
    return route.fulfill(html("<p>github</p>"));
  });
}

// サインアウトの終わり（/logout の戻りと、黙ったサインインが「サインインしていない」と答えること）を、利用者プールの偽物に足す
async function fakeUserPool(target: Page, seen: Seen): Promise<void> {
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
    if (url.pathname === "/oauth2/revoke") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": origin } });
    return route.fallback();
  });
}

function setup(fake: Fake = {}) {
  const seen: Seen = { api: [], logout: 0 };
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
      await fakeUserPool(target, seen);
      await fakeGitHub(target);
    },
  };
  const ops = () => seen.api.map((req) => new URL(req.url()).pathname);
  return { deps, seen, warned, ops };
}

const profiles = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("nd-verify-profile-"));

test.beforeEach(() => {
  test.skip(test.info().project.name !== "desktop", "部品が自らブラウザーを起こすので、PC の幅の組だけで打つ");
});

test("試験用アカウントの利用者なら、渡した先のほかへの要求を止めて確かめを動かし、終わりにサインアウトしてプロファイルを消す", async () => {
  const { deps, seen, warned, ops } = setup();
  const result = await withVerifySession(
    LOGIN,
    async ({ page: target, blocked }) => {
      const sent = await target.evaluate(() => fetch("https://elsewhere.example.org/collect").then(() => "sent", () => "failed"));
      const shown = await target.locator(".nd-account").first().isVisible();
      return { sent, shown, blocked: [...blocked], profiles: await profiles() };
    },
    deps,
  );
  expect(result).toMatchObject({ sent: "failed", shown: true, blocked: ["https://elsewhere.example.org"] });
  expect(result.profiles).toHaveLength(1);
  expect(await profiles()).not.toContain(result.profiles[0]);
  expect(ops()).toContain("/v1/sessions/delete");
  expect(seen.logout).toBe(1);
  expect(warned).toEqual([]);
});

test("サインインした利用者がほかの GitHub のアカウントなら、確かめを動かす前に止め、サインアウトしてプロファイルを消す", async () => {
  const { deps, ops } = setup({ logins: [githubLogin("9999")] });
  let ran = false;
  const error = await withVerifySession(LOGIN, async () => void (ran = true), deps).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(VerifyStop);
  expect((error as Error).message).toContain("試験用アカウントではない");
  expect(ran).toBe(false);
  expect(ops()).toContain("/v1/sessions/delete");
  expect(await profiles()).toEqual([]);
});

// プロジェクトの一覧の確かめ（#970）が使うチームの決め方（#2337）。作る・アーカイブすると一覧が変わる偽の API で、確かめの手順をそのまま動かす
const [TEAM_A, TEAM_B] = ["team_01935b4e-7c2a-7d10-8f3e-000000000001", "team_01935b4e-7c2a-7d10-8f3e-000000000002"];
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-000000000001";
type FakeTeam = { team_id: string; name: string; my_role: "owner"; solo?: true };
const ownerOf = (team_id: string, name: string): FakeTeam => ({ team_id, name, my_role: "owner" });

type FakeProject = { project_id: string; team_id: string; name: string; github_repo: string };
const repoOf = (team_id: string) => `acme/${team_id.slice(-1)}`;
// そのチームのリポジトリをメインにしている、確かめの前からあるプロジェクト
const HELD = "prj_01935b4e-7c2a-7d10-8f3e-000000000009";
const holding = (team_id: string, name: string): FakeProject => ({ project_id: HELD, team_id, name, github_repo: repoOf(team_id) });
const LEFTOVER = "ndf-verify-970-20260101000000000";

// linked は、GitHub App をつないだチーム
function projectWorld(teams: FakeTeam[], linked: string[], held: FakeProject[] = []) {
  const projects = [...held];
  const created: unknown[] = [];
  const archived: unknown[] = [];
  const listOf = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
  const answers: Fake["answers"] = {
    "teams.list": () => listOf(teams),
    "github_installations.list": ({ team_id }) =>
      listOf(linked.filter((id) => id === team_id).map((id) => ({ installation_id: 1001, team_id: id, account: "acme", state: "active", repositories: [repoOf(id)], private_repositories: [], readers: null }))),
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

test("1 人だけのチームを使わず、前の確かめの残りだけをアーカイブし、プロジェクトを作って一覧に出ることを見てアーカイブする（#2337・#2356）", async () => {
  const other = { ...holding(TEAM_B, "acme-app"), project_id: "prj_01935b4e-7c2a-7d10-8f3e-000000000008", github_repo: "acme/other" };
  const world = projectWorld([{ ...ownerOf(TEAM_A, "acme-home"), solo: true }, ownerOf(TEAM_B, "acme")], [TEAM_A, TEAM_B], [other, holding(TEAM_B, LEFTOVER)]);
  const { deps } = setup({ answers: world.answers });
  const evidence = await withVerifySession(
    LOGIN,
    async (session) => {
      const kept = await checkProjectList(session);
      return JSON.parse(await readFile(kept.api, "utf8")) as { op: string; status: number }[];
    },
    deps,
  );
  expect(world.archived).toEqual([HELD, PROJECT]);
  expect(world.created).toEqual([TEAM_B]);
  expect(evidence).toContainEqual({ op: "projects.archive", status: 200 });
});
