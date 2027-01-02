import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { layoutFaults, smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// Google につなぐページ（docs/nd-factory/google-connection.md の「様子」）。URL を開いてから別のオリジンへ出て戻る通しと、様子ごとの配置を見る。
// 文と、断られた理由と、API へ送る値は test/connect-google.test.tsx が見る

type Reply = Record<string, unknown>;

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PAGE = `/connect/google-workspace?team=${TEAM}`;
const FLOW = "01935b4e-7c2a-7d10-8f3e-00000000fbf0";
const GOOGLE = "https://accounts.google.com/o/oauth2/v2/auth";
const GROUPS = [{ account_group: "default", name: "default" }, { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "取引先 B" }];
const refusal = (status: number, reason: string, over: Reply = {}): Reply => ({ ok: false, status, reason, ...over });
const SCOPES = ["drive.readonly", "drive.metadata.readonly", "documents.readonly", "spreadsheets.readonly", "presentations.readonly", "drive.file"].map((name) => `https://www.googleapis.com/auth/${name}`);

async function open(page: Page) {
  const world = newWorld();
  const server = { role: "member", groups: GROUPS.slice(0, 1), create: null as Reply | null, complete: null as Reply | null };
  const started = { ok: true, item: { state: FLOW, authorize_url: `${GOOGLE}?state=${FLOW}`, expires_at: "2099-01-01T00:00:00.000Z" } };
  const saved = { ok: true, item: { connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01", connector: "google_workspace", team_id: TEAM, account_group: "default", state: "connected", enabled: true, version: 1 } };
  world.replies = {
    "users.get": { ok: true, item: { ...SELF, locale: "en" } },
    "feature_flags.get": { ok: true, item: { flags: ["connectors", "connectors.google_workspace", "account_groups"].map((name) => ({ name, on: true })) } },
    "teams.list": () => listOf([{ team_id: TEAM, name: "acme", my_role: server.role }]),
    "account_groups.list": () => listOf(server.groups),
    "connections.list": listOf([]),
    "connections.create": () => server.create ?? started,
    "connections.complete": () => server.complete ?? saved,
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await page.route(`${GOOGLE}**`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Google</h1>" }));
  return server;
}

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

test("URL を開いてサインインし、許可して戻ると接続を終える。どの様子も PC とスマートフォンの幅で崩れず、貼り付ける欄が無い", async ({ page }) => {
  test.slow();
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const server = await open(page);
  const scene = (name: string) => page.locator(`[data-part="connect-google"] [data-scene="${name}"]`);
  const sound = async (name: string) => {
    await expect(scene(name)).toBeVisible();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name} ${width}`).toBe(true);
      expect(await smallTargets(page), `${name} ${width}`).toEqual([]);
      expect(await layoutFaults(page), `${name} ${width}`).toEqual([]);
    }
    await expect(page.locator("input, textarea, [contenteditable]")).toHaveCount(0);
    expect((await new AxeBuilder({ page }).analyze()).violations.map(({ id }) => id), name).toEqual([]);
  };
  const back = (query: string) => page.goto(`/connectors/return?${query}&state=${FLOW}`);

  await signIn(page, PAGE);
  await page.waitForURL(`${GOOGLE}**`);
  await back("code=acme-code");
  await sound("done");
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(PAGE);

  // 始めてから戻るまでを、答えを変えて繰り返す
  const ended = async (query: string, complete: Reply | null, name: string) => {
    server.complete = complete;
    await page.goto(PAGE);
    await page.waitForURL(`${GOOGLE}**`);
    await back(query);
    await sound(name);
  };
  await ended("error=access_denied", null, "denied");
  await ended("code=acme-code", refusal(409, "connection_scope_missing", { missing_scopes: SCOPES }), "missing");
  await ended("code=acme-code", refusal(409, "connection_flow_invalid"), "expired");
  await ended("code=acme-code", refusal(409, "connection_code_rejected"), "failed");

  server.create = refusal(409, "connector_app_missing");
  for (const role of ["member", "owner"]) {
    server.role = role;
    await page.goto(PAGE);
    await sound("unregistered");
  }

  server.groups = GROUPS;
  await page.goto(PAGE);
  await sound("choose");

  // Google が答える前の様子。移る先を返さない間は、移る途中のままになる
  server.groups = GROUPS.slice(0, 1);
  await page.route("**/connections/create", () => {});
  await page.goto(PAGE);
  await sound("leaving");

  // ページを開けるまま、つながっていないことだけを真似る
  await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { get: () => false }));
  await page.goto(PAGE);
  await sound("offline");
});
