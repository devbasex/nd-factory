import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { oddChoices, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { materialPanel, paneled } from "./support/panel.ts";

// 会話の中に開く承認資料（#623）の配置。資料の中身・区分・答えは test/decision-screens.test.tsx、開く道と戻る道は test/waiting-app.test.tsx、
// 番号とチェックの読み上げは test/ui.test.tsx、つながらないときの写しは device-cache.spec.ts が確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MERGE = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal[2]!.item;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const { machine_id: MACHINE, container_id: CONTAINER } = MERGE["place"] as { machine_id: string; container_id: string };
const ID = String(MERGE["approval_id"]);
const MARKDOWN = "3. 三つ目\n4. 四つ目\n\n- [x] 済んだ作業\n- [ ] 残りの作業";

test("スマートフォンの幅で、答えのボタンと理由の欄が見えたままで、資料がはみ出さず、チェックの済みと未済が見分けられる", async ({ page }) => {
  test.skip(paneled(page.viewportSize()!), "PC の幅の配置は dock-panels.spec.ts が確かめる");
  await page.emulateMedia({ colorScheme: "dark" });
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": (sampleOf("projects.list") as { normal: unknown[] }).normal[0],
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === ID)),
    "approvals.get": { ok: true, item: { ...MERGE, material: { ...(MERGE["material"] as Row), summary: MARKDOWN } } },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1?panel=approval&id=${ID}`);
  const panel = materialPanel(page, "承認資料");

  // 番号と、塗りの有無は、ブラウザーが計算する
  const body = panel.locator(".nd-document", { hasText: "三つ目" });
  await expect(body.locator("ol")).toBeVisible();
  expect(await body.locator("ol").evaluate((ol: HTMLOListElement) => getComputedStyle(ol.children[0]!).listStyleType)).toBe("decimal");
  const fill = (mark: Locator) => mark.evaluate((e) => getComputedStyle(e, "::before").backgroundColor);
  expect(await fill(body.getByRole("checkbox", { name: "完了", exact: true }))).not.toBe(await fill(body.getByRole("checkbox", { name: "未完了", exact: true })));
  expect(await oddChoices(page)).toEqual([]);

  await expect(panel.getByRole("button", { name: "承認", exact: true })).toBeInViewport();
  for (const name of [/^差分/, /^確認結果$/]) {
    await panel.getByRole("button", { name }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  }
  await panel.getByRole("button", { name: "却下", exact: true }).click();
  await expect(panel.getByLabel("理由", { exact: true })).toBeInViewport();
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
});
