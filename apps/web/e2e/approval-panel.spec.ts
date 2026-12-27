import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { oddChoices, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { materialPanel, materialUrl, paneled } from "./support/panel.ts";

// 承認資料のパネル（#623）。会話から資料を開いて答える流れだけを通す。資料の中身・区分・リンク・資料が変わったときは単体テスト（test/decision-screens.test.tsx・
// test/github-ref.test.tsx）、つながらないときの写しは device-cache.spec.ts が確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
// 承認が待つのは、フロントから始めたセッションのコンテナの中
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const inSession = (row: Row): Row => (row["place"] === null ? row : { ...row, place: { ...(row["place"] as Row), container_id: CONTAINER } });
const GETS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => inSession(sample.item));
const MERGE = GETS[2]!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.map(inSession);
const PROJECTS = (sampleOf("projects.list") as { normal: unknown[] }).normal[0];
const { machine_id: MACHINE } = MERGE["place"] as { machine_id: string };
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ID = String(MERGE["approval_id"]);

function worldOf(): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "session_queues.list": listOf([
      {
        machine_id: MACHINE,
        session_id: CONTAINER,
        queue: { status_version: "1", state: "running", concurrency: 1, running: 1, items: [{ kind: "issue", repo: "api", github: "acme/api", name: "#34", result: "asking", reason: null, title: null, position: null, waits: null }], runs: [{ repo: "api", github: "acme/api", issue: 34, result: "waiting", step: "approve_merge", reason: null, pr: 9, usd: 0.4, started_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", steps: null }] },
        received_at: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === ID)),
    "approvals.get": { ok: true, item: MERGE },
    "approvals.answer": { ok: true, item: { approval_id: ID } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path = SESSION): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const band = (page: Page) => page.locator('.nd-queue-band [data-group="answer"]');
const panel = (page: Page) => materialPanel(page, "承認資料");
const button = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true });
const answers = (world: LocalWorld) => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item);

// 答えた後の、読み出しの結果
const answered = (word: string, reason: string | null = null): Row => ({
  ...MERGE,
  state: "answered",
  delivery: "pending",
  answer: { word, reason, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: "2026-01-02T03:10:00.000Z" },
});

test("帯の回答待ちと進捗の行から承認資料を開き、下端から承認できる。答えた後も資料を読め、答え・答えた人・時刻が出る", async ({ page }) => {
  const world = worldOf();
  await open(page, world);

  // 会話には承認の行を並べず、帯の「回答待ち」が「承認待ち・問い合わせ」のその行へ進む（#1714）
  await expect(band(page)).toHaveText("回答待ち 1");
  await expect(band(page)).toHaveAttribute("href", `/approvals?item=approval%3A${ID}`);
  await expect(page.locator("[data-approval]")).toHaveCount(0);

  // 進捗の行から、資料を添えた実行の詳細へ進む（#1432・#2095）
  await page.locator('[data-part="queue-band"]').click();
  await page.getByRole("complementary", { name: "進捗" }).locator('[data-entry="api/#34"] a.nd-run-line').click();
  await page.getByRole("complementary", { name: "実行の詳細" }).getByRole("link", { name: /承認資料を読む/ }).click();
  await expect(page).toHaveURL(materialUrl(page, SESSION, "approval", ID));
  await expect(panel(page).locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");

  await expect(button(page, "承認")).toBeInViewport();
  for (const name of [/^差分/, /^確認結果$/]) {
    await panel(page).getByRole("button", { name }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  }
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  world.replies["approvals.get"] = { ok: true, item: answered("approved") };
  world.replies["approvals.list"] = listOf([]);
  await button(page, "承認").click();
  const result = panel(page).locator("[data-answered]");
  await expect(result).toContainText("承認");
  await expect(result).toContainText("acme");
  await expect(result.locator("time")).toHaveAttribute("datetime", "2026-01-02T03:10:00.000Z");
  await expect(panel(page).locator("[data-material]")).toBeVisible();
  expect(answers(world)).toMatchObject([{ answer: "approved", version: 1, material_digest: MERGE["material_digest"] }]);
});

test("スマートフォンの幅で、理由を書いて却下できる。理由が空なら送らない", async ({ page }) => {
  test.skip(paneled(page.viewportSize()!), "PC の幅の却下は、単体テスト（test/decision-screens.test.tsx）で確かめる");
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  await button(page, "却下").click();
  await button(page, "却下を確定する").click();
  await expect(panel(page)).toContainText("却下する理由を入力してください");
  expect(answers(world)).toEqual([]);
  await expect(panel(page).getByLabel("理由", { exact: true })).toBeInViewport();
  await panel(page).getByLabel("理由", { exact: true }).fill("作り物の理由");
  world.replies["approvals.get"] = { ok: true, item: answered("request_changes", "作り物の理由") };
  await button(page, "却下を確定する").click();
  await expect(panel(page).locator("[data-answered]")).toContainText("作り物の理由");
  expect(answers(world)).toMatchObject([{ answer: "request_changes", reason: "作り物の理由" }]);
});

test("会話の応答と承認資料の要約で、番号付きリストが書いた番号から始まり、チェックリストの済みと未済が見分けられる", async ({ page }, info) => {
  const markdown = "3. 三つ目\n4. 四つ目\n\n- [x] 済んだ作業\n- [ ] 残りの作業";
  const world = worldOf();
  pushLines(world, [JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: markdown }] } })]);
  world.replies["approvals.get"] = { ok: true, item: { ...MERGE, material: { ...(MERGE["material"] as Row), summary: markdown } } };

  const reads = async (area: Locator, name: string) => {
    const body = area.locator(".nd-document", { hasText: "三つ目" });
    await expect(body.locator("ol")).toBeVisible();
    // 読み上げに渡る木の中の番号と状態
    await expect(body).toMatchAriaSnapshot(`
      - list:
        - listitem:
          - paragraph: 三つ目
        - listitem:
          - paragraph: 四つ目
      - list:
        - listitem:
          - paragraph:
            - checkbox "完了" [checked] [disabled]
            - text: 済んだ作業
        - listitem:
          - paragraph:
            - checkbox "未完了" [disabled]
            - text: 残りの作業
    `);
    expect(await body.locator("ol").evaluate((ol: HTMLOListElement) => [ol.start, getComputedStyle(ol.children[0]!).listStyleType])).toEqual([3, "decimal"]);
    const [done, open] = [body.getByRole("checkbox", { name: "完了", exact: true }), body.getByRole("checkbox", { name: "未完了", exact: true })];
    await expect(done).toBeVisible();
    await expect(open).toBeVisible();
    // 見た目でも違う（塗りの有無）
    const fill = (mark: Locator) => mark.evaluate((e) => getComputedStyle(e, "::before").backgroundColor);
    expect(await fill(done)).not.toBe(await fill(open));
    expect(await oddChoices(page)).toEqual([]);
    await info.attach(name, { body: await body.screenshot(), contentType: "image/png" });
  };

  await open(page, world);
  await reads(page.locator("main .nd-chat-flow").first(), "conversation");
  await page.goto(`/approvals?item=approval%3A${ID}`);
  await reads(page.locator("main [data-material]"), "summary");
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
});
