import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { assertBudget, countActions, smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 「プラグイン」のページのコネクタ（docs/nd-factory/connector-connections.md の「ページ」）。サーバーと相手の許可のページは作り物で答える。
// 別のオリジンへ出て戻る流れと、押す回数と、幅・配色・言語ごとの見え方を見る。文と断られた理由は test/connectors.test.tsx が見る

type Row = Record<string, unknown>;

const PAGE = "/me?item=plugins";
const FIRST = { account_group: "default", name: "default" };
const B = { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "取引先 B" };
const FLOW = "01935b4e-7c2a-7d10-8f3e-00000000fbf0";
const TEAM = { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" };

const connection = (n: number, over: Row = {}): Row => ({
  connection_id: `cnn_01935b4e-7c2a-7d10-8f3e-00000000fb0${n}`,
  connector: "notion",
  host: null,
  team_id: TEAM.team_id,
  account_group: "default",
  state: "connected",
  access: "read",
  enabled: true,
  stopped_teams: [],
  project_ids: [],
  future_projects: true,
  owner_only: false,
  connected_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});

type Options = { rows?: Row[]; groups?: Row[]; flags?: Record<string, boolean>; locale?: string; path?: string; revoked?: boolean };

/** 接続の行を持つ作り物のサーバーと、押すと許可して戻す相手のページ */
async function open(page: Page, { rows = [], groups = [FIRST], flags = {}, locale = "ja", path = PAGE, revoked = true }: Options = {}) {
  const world = newWorld({ session: sessionRow() });
  pushLines(world, [humanLine(1)]);
  const server = { world, rows, started: {} as Row };
  const changed = ({ connection_id, connector, team_id, account_group, state, enabled, version }: Row) => ({ ok: true, item: { connection_id, connector, team_id, account_group, state, enabled, version } });
  world.replies = {
    "users.get": { ok: true, item: { ...SELF, locale } },
    "feature_flags.get": { ok: true, item: { flags: Object.entries({ plugins: true, account_groups: true, connectors: true, "connectors.notion": true, ...flags }).map(([name, on]) => ({ name, on })) } },
    "account_groups.list": listOf(groups),
    "plugins.list": listOf([]),
    "plugin_catalog.list": listOf([]),
    "connections.list": () => listOf(server.rows),
    "connections.create": (item: Row) => {
      server.started = item;
      return { ok: true, item: { state: FLOW, authorize_url: `https://mcp.example.com/authorize?state=${FLOW}`, expires_at: "2099-01-01T00:00:00.000Z" } };
    },
    "connections.complete": () => {
      const { connection_id, account_group = "default" } = server.started;
      const before = server.rows.find((row) => row["connection_id"] === connection_id);
      const row = before === undefined ? connection(5, { account_group }) : { ...before, state: "connected", version: (before["version"] as number) + 1 };
      server.rows = [...server.rows.filter((one) => one !== before), row];
      return changed(row);
    },
    "connections.update": ({ connection_id, enabled }: Row) => {
      const before = server.rows.find((row) => row["connection_id"] === connection_id)!;
      const row = { ...before, enabled, version: (before["version"] as number) + 1 };
      server.rows = server.rows.map((one) => (one === before ? row : one));
      return changed(row);
    },
    "connections.delete": ({ connection_id }: Row) => {
      server.rows = server.rows.filter((row) => row["connection_id"] !== connection_id);
      return { ok: true, item: { connection_id, connector: "notion", revoked } };
    },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, path);
  const back = `${new URL(page.url()).origin}/connectors/return?code=acme-code&state=${FLOW}&iss=${encodeURIComponent("https://mcp.example.com")}`;
  await page.route("https://mcp.example.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: `<a href="${back}">Allow</a>` }));
  return server;
}

const allow = (page: Page) => page.getByRole("link", { name: "Allow" }).click();
const area = (page: Page) => page.locator('main [data-part="plugins"]');
const adding = (page: Page) => page.locator('main [data-part="plugin-add"]');
const row = (page: Page) => area(page).locator('[data-connector="notion"]');
const offer = (page: Page) => adding(page).locator('[data-offer="notion"]');
const note = (page: Page) => area(page).locator('[data-part="connector-note"]');
const picker = (page: Page) => page.locator('main [data-part="account-groups"] select');

const WORDS = {
  ja: { connect: "Notion に接続する", reconnect: "Notion に接続し直す", disconnect: "Notion を切断する", more: "Notion のほかの操作", undo: "元に戻す", off: "○未接続", on: "✓接続済み", reauth: "✕再認証が必要", stopped: "■チームで停止中", stoppedBy: "acme が停止しています", lapsed: "ログインが切れました", notRevoked: "許可の取り消しが Notion に届きませんでした", steps: "nd-factory の接続を解除してください" },
  en: { connect: "Connect Notion", reconnect: "Reconnect Notion", disconnect: "Disconnect Notion", more: "More actions for Notion", undo: "Undo", off: "○Not connected", on: "✓Connected", reauth: "✕Sign-in needed", stopped: "■Stopped by a team", stoppedBy: "acme stopped this connector", lapsed: "The sign-in expired", notRevoked: "did not receive the request to revoke access", steps: "disconnect nd-factory" },
} as const;

/** 会話から、本人のマーク → プラグインとシークレット → press の順に押し、4 回以内で end が出る */
async function fromTalk(page: Page, scene: string, end: Locator, press: readonly Locator[]): Promise<void> {
  await page.goto(urlOf());
  const count = countActions(page, end);
  for (const target of [page.locator('.nd-account > button[data-nav="account"]'), page.locator('.nd-account [data-account="plugins"]'), ...press]) await count.tap(target);
  // 相手の許可のページでの操作は数えない
  if (scene !== "切断") await allow(page);
  assertBudget(scene, await count.result(), { actions: 4, pages: 3 });
}

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

for (const locale of ["ja", "en"] as const) {
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`会話から、つなぐ・つなぎ直す・切断がそれぞれ 4 回以内で済み、4 つの様子が印と文で分かる（${locale}・${width} px・${colorScheme}）`, async ({ page }) => {
        test.slow();
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        const words = WORDS[locale];
        const server = await open(page, { locale, path: `${PAGE}&add=1`, revoked: false });
        const sound = async (scene: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
          expect(await smallTargets(page), scene).toEqual([]);
          expect((await new AxeBuilder({ page }).include('main [data-part="plugins"], main [data-part="plugin-add"]').analyze()).violations.map((v) => v.id), scene).toEqual([]);
        };
        const button = (name: string) => area(page).getByRole("button", { name, exact: true });
        await expect(offer(page).locator('.nd-badge[data-tone="neutral"]')).toHaveText(words.off);
        await sound("つなぐ前");

        await fromTalk(page, "つなぐ", row(page), [area(page).locator('[data-part="add-more"]'), offer(page).getByRole("button", { name: words.connect })]);
        await expect(page).toHaveURL(/\/me\?item=plugins$/);
        await expect(row(page).locator('.nd-badge[data-tone="done"]')).toHaveText(words.on);
        await expect(row(page).getByRole("switch")).toBeChecked();
        await sound("つないだ後");

        await row(page).getByRole("switch").click();
        await expect(area(page).locator('[data-group="off"] [data-connector="notion"]')).toBeVisible();
        await expect.poll(() => server.rows[0]!["enabled"]).toBe(false);
        await button(words.undo).click();
        await expect(area(page).locator('[data-group="on"] [data-connector="notion"]')).toBeVisible();
        await expect.poll(() => server.rows[0]!["enabled"]).toBe(true);

        server.rows = [connection(1, { state: "reauth_required" })];
        await page.goto(PAGE);
        await expect(row(page).locator('.nd-badge[data-tone="failed"]')).toHaveText(words.reauth);
        await expect(row(page)).toContainText(words.lapsed);
        await sound("再認証が要る");
        await fromTalk(page, "つなぎ直す", row(page).locator('.nd-badge[data-tone="done"]'), [button(words.reconnect)]);
        expect(server.started).toEqual({ connector: "notion", connection_id: server.rows[0]!["connection_id"], idempotency_key: expect.any(String) });
        // ログインが切れていなくても、「⋯」からつなぎ直せる
        await fromTalk(page, "つなぎ直す", note(page), [button(words.more), button(words.reconnect)]);

        server.rows = [connection(1, { stopped_teams: [TEAM] })];
        await page.goto(PAGE);
        await expect(row(page).locator('.nd-badge[data-tone="stopped"]')).toHaveText(words.stopped);
        await expect(row(page)).toContainText(words.stoppedBy);
        await button(words.more).click();
        await sound("チームで止められている");

        await fromTalk(page, "切断", note(page).getByRole("alert"), [button(words.more), button(words.disconnect)]);
        await expect(row(page)).toHaveCount(0);
        await expect(note(page)).toContainText(words.notRevoked);
        await expect(note(page)).toContainText(words.steps);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await sound("取り消しが届かなかった");
      });
    }
  }
}

for (const flag of ["connectors", "connectors.notion"]) {
  test(`トグル ${flag} が Off なら、つないだ行も「つなぐ」も「準備中」も出ない`, async ({ page }) => {
    const { world } = await open(page, { flags: { [flag]: false }, rows: [connection(1)] });
    await expect(area(page).locator('[data-part="nothing"]')).toBeVisible();
    await expect(area(page)).not.toContainText(/Notion|準備中/);
    await area(page).locator('[data-part="add-more"]').click();
    await expect(adding(page).locator('[data-part="nothing"]')).toBeVisible();
    await expect(adding(page)).not.toContainText(/Notion|準備中/);
    expect(world.calls.filter(({ name }) => name.startsWith("connections."))).toEqual([]);
  });
}

test("アカウントグループが 2 つなら、選んだグループにつながり、戻った後も選んだままで、行は選んでいるグループの分だけになる", async ({ page }) => {
  const server = await open(page, { groups: [FIRST, B], rows: [connection(1)] });
  await expect(row(page)).toHaveCount(1);
  await picker(page).selectOption(B.account_group);
  await expect(row(page)).toHaveCount(0);
  await area(page).locator('[data-part="add-more"]').click();
  await expect(adding(page).locator('[data-part="connect-in"]')).toHaveText("アカウントグループ「取引先 B」の接続になります。");
  await offer(page).getByRole("button", { name: "Notion に接続する" }).click();
  await allow(page);
  await expect(note(page)).toContainText("Notion に接続しました");
  await expect(picker(page)).toHaveValue(B.account_group);
  await expect(row(page)).toHaveCount(1);
  expect(server.started).toMatchObject({ connector: "notion", account_group: B.account_group });
  expect(server.rows.map((one) => one["account_group"])).toEqual(["default", B.account_group]);

  server.rows = [connection(1)];
  await page.reload();
  await expect(picker(page)).toHaveValue("default");
  await expect(row(page)).toHaveCount(1);
});

test("アカウントグループが 1 つなら、つなぐ前も後もグループの欄が出ず、グループを指さずにつなぐ", async ({ page }) => {
  const server = await open(page, { path: `${PAGE}&add=1` });
  await expect(offer(page)).toBeVisible();
  await expect(page.locator("main")).not.toContainText("グループ");
  await offer(page).getByRole("button", { name: "Notion に接続する" }).click();
  await allow(page);
  await expect(row(page)).toBeVisible();
  await expect(picker(page)).toHaveCount(0);
  expect((await page.locator("main").innerText()).replaceAll("アカウントグループを追加", "")).not.toContain("グループ");
  expect(server.started).toEqual({ connector: "notion", idempotency_key: expect.any(String) });
});
