import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { LONG_EVIDENCE } from "./support/long-evidence.ts";
import { smallTargets, spilledText } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { materialPanel } from "./support/panel.ts";

// `ndf ask` の質問の判断資料のパネル（#629）。枠に収まることと回答を通す。並び・根拠のリンク・サブリポジトリの番号は単体テスト（test/decision-screens.test.tsx・
// test/url-text.test.tsx・test/github-ref.test.tsx）が確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const ASK = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item).find((item) => item["gate"] === "ask")!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: unknown[] }).normal[0];
const { machine_id: MACHINE, container_id: CONTAINER } = ASK["place"] as { machine_id: string; container_id: string };
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ID = String(ASK["approval_id"]);

function worldOf(): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === ID)),
    "approvals.get": { ok: true, item: ASK },
    "approvals.answer": { ok: true, item: { approval_id: ID } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const panel = (page: Page) => materialPanel(page, "判断資料");

test("長い根拠と見本を開いても枠からはみ出さず（#1449）、選択肢と文で回答できる", async ({ page }) => {
  const original = (ASK["material"] as { ask: Row }).ask;
  const options = (original["options"] as Row[]).map((option, index) => (index === 0 ? { ...option, sample: LONG_EVIDENCE.map((e) => e.excerpt).join("\n") } : option));
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=question&id=${ID}`);
  await expect(panel(page).getByRole("radio", { name: /足さない/ })).toBeVisible();
  // 小さい部品と axe は、見本のままの資料で見る。長い資料は枠に収まることだけを見る
  expect(await smallTargets(page)).toEqual([]);
  const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
  expect((await new AxeBuilder({ page }).include('main [data-part="detail"]').withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);

  world.replies["approvals.get"] = { ok: true, item: { ...ASK, material: { ...(ASK["material"] as Row), ask: { ...original, evidence: LONG_EVIDENCE, options } } } };
  await page.goto(`${SESSION}?panel=question&id=${ID}&tab=evidence`);
  const evidence = panel(page).locator('[data-part="ask-evidence"]');
  await expect(evidence.locator("[data-evidence]")).toHaveCount(LONG_EVIDENCE.length);
  await expect(evidence.locator('[data-evidence="2"]')).toContainText("a1b2c3d4");
  expect(await spilledText(page, '[data-part="ask-evidence"] pre, [data-part="ask-evidence"] li > p')).toEqual([]);
  await panel(page).getByRole("button", { name: "選択肢の比較" }).click();
  await expect(panel(page).locator("[data-sample] pre")).toContainText("a1b2c3d4");
  expect(await spilledText(page, "[data-sample] pre")).toEqual([]);

  await panel(page).getByRole("radio", { name: /足さない/ }).check();
  await panel(page).getByLabel("回答の文（任意）").fill("来週に見直す");
  await panel(page).getByRole("button", { name: "回答する", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toEqual([expect.objectContaining({ answer: "reply", option: "足さない", reason: "来週に見直す" })]);
});
