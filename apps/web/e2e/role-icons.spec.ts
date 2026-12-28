import { readFileSync } from "node:fs";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { expect, type Locator, type Page, test, type TestInfo } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 「承認待ち・問い合わせ」と進捗のパネルの役のアイコン（#3179）。ここでは、本物のブラウザーでしか測れない、見えていることと文字との重なりだけを確かめ、画像を残す。
// どの役を出すか・読み上げ・役が分からない行は単体テスト（test/role-icons.test.tsx）が確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const RELAYED = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map(({ item }) => item).find((item) => item["relay"] !== null)!;
const ASK = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.find((row) => row["gate"] === "ask")!;
const PROJECT = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items[0]!;
const ID = String(RELAYED["approval_id"]);
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const PLACE = { machine_id: MACHINE, container_id: SES, repository: "acme/web" };

const asked = (n: number, over: Row): Row => ({ ...ASK, approval_id: n === 1 ? ID : `apr_01935b4e-7c2a-7d10-8f3e-0000000003${n}0`, project_id: PROJECT["project_id"], place: PLACE, issues: [`acme/web#4${n}`], waiting_since: `2026-01-02T0${n}:00:00.000Z`, answerable: true, ...over });
const WAITING = [
  asked(1, { title: "一覧の並びは、新しい順と名前の順のどちらにしますか", issuer: "worker" }),
  asked(2, { title: "#52 を先に流し、#48 を後に回しますか", issuer: "referee" }),
  asked(3, { title: "次に進める Issue を選んでください", issuer: "organizer" }),
  asked(4, { title: "同じ失敗が 2 回続いた Issue を止めますか", issuer: "butler" }),
  asked(5, { title: "通知の設定を足しますか（出した役の値が無い依頼）", issuer: null }),
];

const at = () => new Date(Date.now() - 60_000).toISOString();
const failed = (n: number, title: string): SessionQueue["items"][number] => ({ kind: "issue", repo: "web", github: "acme/web", name: `#${n}`, result: "stuck", reason: "検査が落ちた", title, position: null, waits: null, since: at() }) as SessionQueue["items"][number];
const askedTo = (n: number, by: "butler" | "organizer") => ({ repo: "web", name: `#${n}`, reason: "検査が落ちた", asks: [{ at: at(), by }] });

function worldOf(approvals: readonly Row[]): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1", state: { kind: "working", at: new Date().toISOString() } }) });
  pushLines(world, [humanLine(1)]);
  const items = [failed(47, "検索の結果を絞り込む"), failed(45, "一覧の余白を直す"), failed(41, "一覧の並びを変える"), { ...failed(50, "一覧に日付を足す"), result: "running", reason: null }];
  Object.assign(world.replies, {
    "projects.list": listOf([PROJECT]),
    "teams.list": (sampleOf("teams.list") as { normal: unknown[] }).normal[0],
    "notices.list": listOf([]),
    "approvals.list": listOf([...approvals]),
    "approvals.get": { ok: true, item: { ...RELAYED, project_id: PROJECT["project_id"], place: PLACE, title: WAITING[0]!["title"], issuer: "worker", relay_by: "organizer" } },
    "session_queues.list": listOf([
      { machine_id: MACHINE, session_id: SES, queue: { status_version: "1", command: "supervisor", state: "running", concurrency: 2, running: 1, items, runs: [] }, received_at: new Date().toISOString(), triager: "butler", asked: [askedTo(45, "butler"), askedTo(41, "organizer")] },
    ]),
  });
  return world;
}

async function open(page: Page, approvals: readonly Row[], path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, worldOf(approvals));
  await signIn(page, path);
}

/** 中のアイコンの役と、欠けずに見えていて、同じ行の文字と重ならないか */
const iconsIn = (scope: Locator) =>
  scope.locator(".nd-role-icon").evaluateAll((all) =>
    all.map((icon) => {
      const box = icon.getBoundingClientRect();
      const line = icon.parentElement!;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let clear = true;
      while (walker.nextNode() !== null) {
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        for (const text of range.getClientRects()) if (text.left < box.right && text.right > box.left && text.top < box.bottom && text.bottom > box.top) clear = false;
      }
      const outer = line.getBoundingClientRect();
      const whole = box.width >= 20 && box.width === box.height && box.left >= outer.left && box.right <= outer.right && box.right <= document.documentElement.clientWidth;
      return [icon.getAttribute("data-ai-role"), whole, clear];
    }),
  );
const fine = (...roles: string[]) => roles.map((role) => [role, true, true]);

/** ライトとダークと、色を除いた画像を残す */
async function shoot(page: Page, info: TestInfo, name: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await info.attach(`${name}-${colorScheme}`, { body: await page.screenshot({ path: info.outputPath(`${name}-${colorScheme}.png`) }), contentType: "image/png" });
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.evaluate(() => (document.documentElement.style.filter = "grayscale(1)"));
  await info.attach(`${name}-gray`, { body: await page.screenshot({ path: info.outputPath(`${name}-gray.png`) }), contentType: "image/png" });
}

for (const { width, height, size } of [
  { width: 1280, height: 800, size: "pc" },
  { width: 390, height: 844, size: "phone" },
]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height } });

    test("一覧の行の頭に 4 つの役のアイコンが、文字と重ならずに出る。役の値の無い行には出ない", async ({ page }, info) => {
      await open(page, WAITING, "/approvals");
      const rows = page.locator("[data-row]:visible");
      await expect(rows).toHaveCount(WAITING.length);
      expect(await iconsIn(page.locator('[data-section="waiting"]:visible'))).toEqual(fine("worker", "referee", "organizer", "butler"));
      await shoot(page, info, `${size}-waiting`);
    });

    test("詳細に、依頼を出した役と資料を作った役のアイコンが、文字と重ならずに出る", async ({ page }, info) => {
      await open(page, WAITING, `/approvals?item=${encodeURIComponent(`approval:${ID}`)}`);
      const detail = page.locator('main [data-part="detail"]');
      await expect(detail.locator('[data-part="issuer"]')).toContainText("ワーカー");
      expect(await iconsIn(detail)).toEqual(fine("worker", "organizer"));
      await shoot(page, info, `${size}-detail`);
    });

    test("進捗のパネルの「〜が対応中」に 3 つの役のアイコンが、文字と重ならずに出る", async ({ page }, info) => {
      await open(page, [], `/m/${MACHINE}/c/${SES}/sessions/claude-1?panel=queue`);
      const card = page.locator('section[data-card="failed"]');
      await card.locator("summary").first().click();
      await expect(card.locator("[data-entry]")).toHaveCount(3);
      expect(await iconsIn(card)).toEqual(fine("referee", "butler", "organizer"));
      await shoot(page, info, `${size}-progress`);
    });
  });
}
