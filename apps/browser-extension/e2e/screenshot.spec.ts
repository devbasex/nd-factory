import { expect, test } from "@playwright/test";
import { decode } from "fast-png";
import { addOrigin, openBare, openChrome, type Bare } from "./support/extension.ts";
import { Front } from "./support/front.ts";
import { serveSite, type Site } from "./support/sites.ts";

// 裏のタブの撮影を、本人の Chrome と同じく裏のタブの描画が止まる Chromium で確かめる（docs/nd-factory/detail/browser-extension.md の「裏のタブの撮影」）

let [nd, other]: Site[] = [];
let browser: Awaited<ReturnType<typeof openBare>>;
let id: string;
let front: Front<Bare>;

test.beforeEach(async () => {
  [nd, other] = await Promise.all([serveSite("localhost", true), serveSite("other.localhost")]);
  let profile = "";
  const prepared = await openChrome([`${nd.origin}/*`], { prepare: (made) => void (profile = made) });
  id = prepared.id;
  const page = await prepared.context.newPage();
  await page.goto(nd.origin);
  await addOrigin(prepared.context, id, page);
  // 許したことはプロファイルに残り、開き直した後は窓が出ない
  await (await new Front(page).listen()).allow(prepared.context);
  await prepared.context.close();

  browser = await openBare(profile, nd.origin);
  const bare = await browser.attach(nd.origin);
  await expect.poll(() => bare.evaluate(() => document.documentElement.hasAttribute("data-nd-browser-extension"))).toBe(true);
  front = await new Front(bare, "bcn_01935b4e-7c2a-7d10-8f3e-000000000002").listen();
  await front.connect();
  await expect.poll(front.scope).toBeDefined();
});
test.afterEach(async () => {
  await browser.close();
  for (const site of [nd, other]) site!.close();
});

test("裏のタブのスクリーンショットが、続けて撮ってもすべて今の見た目で返り、本人の見ているタブと窓が替わらない", async () => {
  const worker = await browser.attach(`chrome-extension://${id}/`);
  await worker.evaluate(() => {
    const moves: string[] = [];
    Object.assign(globalThis, { moves });
    chrome.tabs.onActivated.addListener(() => moves.push("tab"));
    chrome.windows.onFocusChanged.addListener(() => moves.push("window"));
  });
  const moves = () => worker.evaluate(() => (globalThis as unknown as { moves: string[] }).moves);
  const tab = await front.open(other!.origin);
  // Playwright の connectOverCDP が、つないだタブに送るもの。ページは見えているつもりになるが、裏のタブの撮影は返らないままである
  await front.command(tab, "Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const [red, green] of [[255, 0], [0, 255], [255, 0], [0, 255], [255, 0]] as const) {
    await front.run(tab, `void (document.documentElement.style.background = "rgb(${red}, ${green}, 0)")`);
    const { data } = await front.result<{ data: string }>(tab, "Page.captureScreenshot", { format: "png" });
    const image = decode(Buffer.from(data, "base64"));
    expect([...image.data.slice(-image.channels)].slice(0, 3)).toEqual([red, green, 0]);
  }
  expect(await moves()).toEqual([]);
  // 前に出せば、数えられる
  await front.result(tab, "Page.bringToFront");
  await expect.poll(moves).toContain("tab");
});
