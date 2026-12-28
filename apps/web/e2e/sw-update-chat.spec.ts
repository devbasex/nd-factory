import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { goOffline, signInSaved, stubNetwork } from "./support/network.ts";
import { closePanel, panelToggle, showChat } from "./support/panel.ts";
import { type Delivery, type Release, releases, serve } from "./support/releases.ts";

// 手元の会話を開いている間の、新しい版への切り替え（#760）。失うものがある間は待つこと・読んでいた位置が残ること・帯が配置を崩さないこと

test.use({ serviceWorkers: "allow" });
// 幅は、幅で変わる試験の中で決める
test.skip(({ viewport }) => viewport?.width !== 1280);
// 時計を 30 秒ずつ送る回数が多く、負荷のある機械では 1 件が既定の 30 秒を超える
test.setTimeout(90_000);

let delivery: Delivery;
let next: Release;
let newest: Release;

test.beforeEach(async () => {
  const [first, second, third] = (await releases(3)) as [Release, Release, Release];
  delivery = await serve(first, { loginReady: true });
  next = second;
  newest = third;
});
test.afterEach(() => delivery?.close());

const QUESTION = { questions: [{ question: "並び順は", header: null, multiSelect: false, options: [{ label: "新しい順" }, { label: "古い順" }] }] };
const QUESTION_ID = `${localQuestionDigest(localQuestionsOf(QUESTION))}-1767000000000`;
const asked = JSON.stringify({
  type: "assistant",
  uuid: "a-q",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: { id: "msg-q", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: QUESTION }] },
});

async function openChat(context: BrowserContext, page: Page, search = ""): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ open_questions: [QUESTION_ID] }) });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } };
  world.replies["local_inputs.list"] = listOf([]);
  // 1 回に読む 50 チャンクより多くし、前の方は「古い分」を読み足さないと出ないようにする
  pushLines(world, [...Array.from({ length: 80 }, (_, i) => humanLine(i, ` ${"長い文です。".repeat(60)}`)), asked]);
  await context.clock.install();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signInSaved(page, `${delivery.url}${urlOf()}${search}`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 79 ");
  // 受け持ちが決まるまで待つ
  await page.reload();
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 79 ");
  return world;
}

const mark = (page: Page) => page.evaluate(() => void Object.assign(window, { ndMark: true }));
const marked = (page: Page) => page.evaluate(() => "ndMark" in window);
async function deploy(page: Page, release = next): Promise<void> {
  delivery.deploy(release);
  await page.evaluate(async () => void (await (await navigator.serviceWorker.ready).update()));
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).waiting !== null)).toBe(true);
}
async function pass(page: Page, seconds: number): Promise<void> {
  for (let left = seconds; left > 0; left -= 30) {
    await page.clock.fastForward(30_000);
    await page.waitForTimeout(100);
  }
}
const expectSwitched = async (page: Page) => {
  // 切り替えてよいかは 5 秒ごとに確かめるので、次の回が来る長さまで待つ。設定の値の応答が返らないときは、Service Worker が 5 秒で諦めるまでフロントが出ない
  await expect.poll(() => marked(page).catch(() => true), { timeout: 20_000 }).toBe(false);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible({ timeout: 15_000 });
};

// この版では読めない応答を返し、古い版の知らせを出す
async function showNotice(page: Page, world: LocalWorld) {
  world.replies["local_runs.list"] = { unexpected: true };
  await pass(page, 30);
  const notice = page.locator(".nd-update");
  await expect(notice).toBeVisible();
  return { notice, press: () => notice.getByRole("button", { name: "新しいバージョンに切り替える" }).click() };
}
const shells = (page: Page) => page.evaluate(async () => (await caches.keys()).filter((name) => name.startsWith("nd-shell-")));

const composer = (page: Page) => page.locator(".nd-composer textarea");
let release = () => {};
const HOLDS: { name: string; hold: (page: Page) => Promise<void>; end: (page: Page) => Promise<void> }[] = [
  { name: "会話の欄の書きかけの文", hold: (page) => composer(page).fill("続けて"), end: (page) => composer(page).fill("") },
  {
    name: "問いに選んだ答え",
    hold: (page) => page.locator(".nd-question-card").getByRole("radio", { name: "古い順" }).check(),
    end: (page) => page.locator(".nd-question-card").getByRole("button", { name: "回答を送信" }).click(),
  },
  {
    name: "送信中の操作",
    hold: async (page) => {
      const answered = new Promise<void>((resolve) => (release = resolve));
      await page.route("https://api.example.com/v1/local_inputs/create", async (route) => (await answered, route.fallback()));
      await page.locator(".nd-question-card").getByRole("radio", { name: "古い順" }).check();
      await page.locator(".nd-question-card").getByRole("button", { name: "回答を送信" }).click();
    },
    end: async () => release(),
  },
  {
    name: "開いているダイアログ",
    hold: (page) => page.keyboard.press("Control+k"),
    end: (page) => page.keyboard.press("Escape"),
  },
];

for (const { name, hold, end } of HOLDS) {
  test(`${name}がある間は切り替わらず、終わった後に切り替わる`, async ({ context, page }) => {
    const world = await openChat(context, page);
    await hold(page);
    if (name === "開いているダイアログ") await expect(page.getByRole("dialog")).toBeVisible();
    await deploy(page);
    await mark(page);
    await pass(page, 600);
    expect(await marked(page)).toBe(true);

    await end(page);
    // 送った答えは、次の読み直しで開いている問いから外れる
    if (name.includes("答え") || name.includes("送信")) {
      await expect.poll(() => world.calls.some((c) => c.name === "local_inputs.create")).toBe(true);
      world.session = sessionRow();
    }
    await pass(page, 120);
    await expectSwitched(page);
  });
}

test("切り替えの後も、同じ会話・同じパネル・同じ位置が出る", async ({ context, page }) => {
  await openChat(context, page, "?panel=queue");
  const panel = page.locator('.nd-panel[data-panel="queue"]');
  await expect(panel).toBeVisible();
  const flow = page.locator("main .nd-chat-flow");
  // 古い分まで戻って読む。1 回に 20 チャンクずつ読み足すので、出るまで読み足す
  await expect(async () => {
    const older = page.locator(".nd-chat-older button");
    if (await older.isVisible()) await older.click({ timeout: 500 });
    await expect(flow).toContainText("発言 20 ", { timeout: 500 });
  }).toPass();
  const reading = flow.locator("article", { hasText: "発言 20 " });
  const top = () => reading.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  await expect
    .poll(async () => {
      await reading.evaluate((el) => (document.querySelector(".nd-panels .nd-body") ?? window).scrollBy(0, el.getBoundingClientRect().top - 150));
      await page.waitForTimeout(100);
      return Math.abs((await top()) - 150);
    })
    .toBeLessThan(2);
  const url = page.url();

  await deploy(page);
  await mark(page);
  await pass(page, 120);
  await expectSwitched(page);
  expect(page.url()).toBe(url);
  await expect(panel).toBeVisible();
  await expect(reading).toBeVisible();
  await expect.poll(async () => Math.abs((await top()) - 150)).toBeLessThan(3);
  // 読み直しが続いても、末尾へ飛ばない
  await pass(page, 60);
  expect(Math.abs((await top()) - 150)).toBeLessThan(3);
});

for (const width of [360, 820, 1440]) {
  test(`幅 ${width}px で、どの帯が出ていても、会話の末尾まで送ってもヘッダーが上端に固定され、左右のペインの上端がそろう`, async ({ context, page }) => {
    await page.setViewportSize({ width, height: 800 });
    // 2 列の形では、進捗は会話と同じ組のタブで、開くと会話と帯が隠れる。会話を開いて帯を見る
    const tabbed = width >= 640 && width < 1024;
    const world = await openChat(context, page, tabbed ? "" : "?panel=queue");
    const aligned = async (state: string) => {
      for (const to of [0, 1e7]) {
        // 画像や開閉で高さが変わることがあるので、落ち着くまで送り直す
        for (let i = 0; i < 4; i += 1) {
          await page.evaluate((y) => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, y), to);
          await page.waitForTimeout(100);
        }
        const box = await page.evaluate(() => {
          const rect = (selector: string) => {
            const r = document.querySelector(selector)?.getBoundingClientRect();
            return r === undefined || r.height === 0 ? null : { top: Math.round(r.top), bottom: Math.round(r.bottom) };
          };
          // パネルの配置（640 px 以上）では、サイドバーのほかのパネルは組のタブの列のすぐ下から始まる。タブの列と、タブの列を持たないサイドバーの上端は、ヘッダーの下端にそろう
          const strip = document.querySelector('.nd-panels .dv-groupview:not(:has([data-layout-panel="side"])) > .dv-tabs-and-actions-container')?.getBoundingClientRect();
          return {
            header: rect(".nd-header"),
            side: rect(".nd-side"),
            panel: rect(".nd-panel"),
            notice: rect(".nd-update"),
            strip: strip === undefined ? null : { top: Math.round(strip.top), bottom: Math.round(strip.bottom) },
            wide: document.documentElement.scrollWidth - innerWidth,
          };
        });
        const at = `${state} ${to}`;
        expect(box.header!.top, at).toBe(0);
        if (box.strip !== null) expect(box.strip.top, at).toBe(box.header!.bottom);
        const top = box.strip?.bottom ?? box.header!.bottom;
        if (box.panel !== null) expect(box.panel.top, at).toBe(top);
        if (box.notice !== null) expect(box.notice.top, at).toBe(top);
        // スマートフォンの幅では、サイドバーを出さない
        if (width >= 640) expect(box.side!.top, at).toBe(box.header!.bottom);
        else expect(box.side, at).toBeNull();
        expect(box.wide, at).toBeLessThanOrEqual(0);
      }
    };
    await aligned("帯なし");
    if (tabbed) {
      await panelToggle(page).click();
      await expect(page.locator(".nd-panel")).toBeVisible();
      await aligned("進捗のタブ");
      await showChat(page);
    }

    // この版では読めない応答を返し、新しい版を待たせる
    await deploy(page);
    world.replies["local_inputs.list"] = { unexpected: true };
    const notice = page.locator(".nd-update");
    await pass(page, 30);
    await expect(notice).toBeVisible();
    await aligned("古い版の知らせ");
    if (width >= 1024) {
      // 会話の横にパネルが並ぶ幅では、会話の末尾でも、パネルを開いたままでも押せる
      await notice.getByRole("button").click({ trial: true });
    }
    await page.screenshot({ path: test.info().outputPath(`notice-${width}.png`) });

    if (!tabbed) await closePanel(page);
    await expect(page.locator(".nd-panel")).toHaveCount(0);
    await aligned("古い版の知らせ（パネルなし）");
    await notice.getByRole("button").click({ trial: true });
    await page.screenshot({ path: test.info().outputPath(`closed-${width}.png`) });

    await goOffline(page);
    await expect(page.locator(".nd-banner[data-online='false']")).toBeVisible();
    await aligned("古い版の知らせとオフライン");
    await page.screenshot({ path: test.info().outputPath(`offline-${width}.png`) });
  });
}

test("待っている版よりさらに新しい版が配信されていても、1 回押すと最新の版になり、知らせが続けて出ない", async ({ context, page }) => {
  const world = await openChat(context, page);
  await deploy(page);
  const { notice, press } = await showNotice(page, world);
  await mark(page);
  delivery.deploy(newest);
  await press();
  await expectSwitched(page);
  expect(await shells(page)).toEqual([`nd-shell-${newest.version}`]);

  // API の応答は読めないままでも、待っている版が無いので出ない
  await mark(page);
  await pass(page, 600);
  await expect(notice).toHaveCount(0);
  expect(await marked(page)).toBe(true);
});

test("設定の値の応答が返らない間に押しても、新しい版に切り替わる", async ({ context, page }) => {
  const world = await openChat(context, page);
  await deploy(page);
  const { press } = await showNotice(page, world);
  await mark(page);
  delivery.configHang();
  await page.evaluate(() => void fetch("/config.json").catch(() => {}));
  await press();
  await expectSwitched(page);
  expect(await shells(page)).toEqual([`nd-shell-${next.version}`]);
});

test("押すとすぐに途中であることを出し、切り替わらなければ理由と次にすることを出す", async ({ context, page }) => {
  const world = await openChat(context, page);
  // 頼まれても有効にならない版
  await deploy(page, { ...next, sw: `self.skipWaiting = () => new Promise(() => {});${next.sw}` });
  const { notice, press } = await showNotice(page, world);
  await mark(page);
  await press();
  await expect(notice).toContainText("切り替えています", { timeout: 1_000 });
  // 最新の版を探す上限と、替わるのを待つ上限を順に過ぎる
  await expect(async () => {
    await pass(page, 30);
    await expect(notice).toContainText("切り替わりませんでした", { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await expect(notice).toContainText("タブをすべて閉じて");
  expect(await marked(page)).toBe(true);
});

test("書きかけの文がある間は、押しても切り替えず、理由を出す", async ({ context, page }) => {
  const world = await openChat(context, page);
  await deploy(page);
  const { notice, press } = await showNotice(page, world);
  await composer(page).fill("続けて");
  await mark(page);
  delivery.deploy(newest);
  await press();
  await expect(notice).toContainText("切り替えていません");
  await pass(page, 60);
  expect(await marked(page)).toBe(true);
  await expect(composer(page)).toHaveValue("続けて");
});
