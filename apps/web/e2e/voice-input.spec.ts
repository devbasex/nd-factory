import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf, type LocalWorld } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の入力欄の音声入力（#1605、docs/nd-factory/voice-input.md）。ブラウザーの音声認識は作り物に替え、話した文字をテストから返す

type Fake = "speech" | "none";

/** 作り物の認識を window に置く。none はブラウザーが対応しない（Firefox など）とき */
async function fakeSpeech(page: Page, kind: Fake): Promise<void> {
  await page.addInitScript((kind: Fake) => {
    const w = window as unknown as Record<string, unknown>;
    delete w["SpeechRecognition"];
    delete w["webkitSpeechRecognition"];
    if (kind === "none") return;
    type Handler = ((event: unknown) => void) | null;
    const voice = { lang: "", started: 0, aborted: 0, current: null as null | Record<string, Handler> };
    w["__voice"] = voice;
    w["__say"] = (...parts: string[]) => {
      const results = parts.map((transcript) => Object.assign([{ transcript, confidence: 1 }], { isFinal: true }));
      voice.current?.["onspeechstart"]?.({});
      voice.current?.["onresult"]?.({ results });
    };
    w["__fail"] = (error: string) => voice.current?.["onerror"]?.({ error });
    w["SpeechRecognition"] = class {
      lang = "";
      continuous = false;
      interimResults = false;
      onresult: Handler = null;
      onerror: Handler = null;
      onend: Handler = null;
      onspeechstart: Handler = null;
      onspeechend: Handler = null;
      start() {
        voice.lang = this.lang;
        voice.started += 1;
        voice.current = this as unknown as Record<string, Handler>;
      }
      abort() {
        voice.aborted += 1;
      }
    };
  }, kind);
}

const field = (page: Page) => page.locator(".nd-composer textarea");
const mic = (page: Page) => page.getByRole("button", { name: "音声入力を始める" });
const done = (page: Page) => page.getByRole("button", { name: "入力する" });
const cancel = (page: Page) => page.getByRole("button", { name: "取り消す" });
const say = (page: Page, ...parts: string[]) => page.evaluate((parts) => (window as unknown as { __say(...p: string[]): void }).__say(...parts), parts);
const fail = (page: Page, error: string) => page.evaluate((error) => (window as unknown as { __fail(e: string): void }).__fail(error), error);
const sent = (world: LocalWorld) => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item);

async function openChat(page: Page, kind: Fake = "speech"): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await fakeSpeech(page, kind);
  const world = newWorld({ session: sessionRow({ state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e305" } };
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, [humanLine(0)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(field(page)).toBeVisible();
  return world;
}

test("入力欄のボタンから話すと、書きかけの文の後ろに文字が入り、自動では送らず、直してから送れる", async ({ page }) => {
  const world = await openChat(page);
  // マイクは送るボタンの左に、同じ 1 行に収まる
  const [micBox, sendBox] = [await mic(page).boundingBox(), await page.getByRole("button", { name: "送る" }).boundingBox()];
  expect(micBox!.x + micBox!.width).toBeLessThanOrEqual(sendBox!.x);
  expect(Math.abs(micBox!.y - sendBox!.y)).toBeLessThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await field(page).fill("書きかけ。");
  await mic(page).click();
  // 対話の言語（ja）で認識する
  expect(await page.evaluate(() => (window as unknown as { __voice: { lang: string } }).__voice.lang)).toBe("ja-JP");
  await say(page, "テストを", "直して");
  await expect(field(page)).toHaveValue("書きかけ。テストを直して");
  await expect(field(page)).toHaveAttribute("readonly", "");
  await done(page).click();
  await expect(field(page)).toHaveValue("書きかけ。テストを直して");
  await expect(field(page)).not.toHaveAttribute("readonly");
  // 話し終えても送らない
  await page.waitForTimeout(300);
  expect(sent(world)).toEqual([]);

  // カーソルは入れた文字の後ろにあり、そのまま直せる
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("ください");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("");
  await expect.poll(() => sent(world).map((item) => item["answers"])).toEqual([["書きかけ。テストを直してください"]]);
  // 手で書いた文と同じ形で送る。音声で入れたことは送らない
  await field(page).fill("手で書いた文");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent(world).length).toBe(2);
  const [spoken, typed] = sent(world).map((item) => Object.keys(item).sort());
  expect(spoken).toEqual(typed);
});

test("録音中だと 1 行で分かり、送り先を示す。取り消すと録音の前の文へ戻り、マイクを離す", async ({ page }) => {
  const world = await openChat(page);
  await field(page).fill("前の文");
  await mic(page).click();
  const line = page.locator("[data-part=voice]");
  await expect(line).toContainText("録音中 0:0");
  await expect(line).toContainText("音声はブラウザーの音声認識へ送られます");
  await expect(cancel(page)).toBeVisible();
  expect(await new AxeBuilder({ page }).include(".nd-composer").analyze().then((r) => r.violations.map((v) => v.id))).toEqual([]);
  await say(page, "要らない文");
  await expect(field(page)).toHaveValue("前の文要らない文");
  await cancel(page).click();
  await expect(field(page)).toHaveValue("前の文");
  await expect(line).toHaveCount(0);
  await expect(page.locator("[data-part=voice-said]")).toHaveText("音声入力を取り消しました");
  expect(await page.evaluate(() => (window as unknown as { __voice: { aborted: number } }).__voice.aborted)).toBe(1);
  expect(sent(world)).toEqual([]);
});

test("キーボードだけで始め、Enter で入れ、Esc で取り消せる。録音中の Enter では送らず、読み上げで伝える", async ({ page }) => {
  const world = await openChat(page);
  await field(page).focus();
  await page.keyboard.press("Tab");
  await expect(mic(page)).toBeFocused();
  await page.keyboard.press("Enter");
  // 始めると「入力する」へ移る
  await expect(done(page)).toBeFocused();
  await expect(page.locator("[data-part=voice-said]")).toContainText("録音を始めました");
  await say(page, "こんにちは");
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveValue("");

  await mic(page).focus();
  await page.keyboard.press("Space");
  await expect(done(page)).toBeFocused();
  await say(page, "こんにちは");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("こんにちは");
  await expect(page.locator("[data-part=voice-said]")).toHaveText("5 文字を入力しました");
  await page.waitForTimeout(300);
  expect(sent(world)).toEqual([]);
});

test("ブラウザーが対応しないときは、押すと理由と次にすることを出し、文字の入力と送信はそのまま使える", async ({ page }) => {
  const world = await openChat(page, "none");
  await mic(page).click();
  await expect(page.locator(".nd-chat-dock").getByRole("alert")).toContainText("このブラウザーは音声入力に対応していません");
  await field(page).fill("手で書いた文");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent(world).map((item) => item["answers"])).toEqual([["手で書いた文"]]);
});

test("マイクを許可していないときは理由を出し、書きかけの文は残る", async ({ page }) => {
  await openChat(page);
  await field(page).fill("書きかけ");
  await mic(page).click();
  await fail(page, "not-allowed");
  await expect(page.locator(".nd-chat-dock").getByRole("alert")).toContainText("マイクが許可されていません");
  await expect(field(page)).toHaveValue("書きかけ");
  await expect(field(page)).not.toHaveAttribute("readonly");
  await expect(mic(page)).toBeEnabled();
});
