import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf, type LocalWorld } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の入力欄の音声入力（#1605、docs/nd-factory/voice-input.md）。ブラウザーの音声認識は作り物に替え、話した文字をテストから返す。
// 録音中の 1 行・取り消し・読み上げ・使えないときの理由は、単体テスト（voice-input）が見る

/** 作り物の認識を window に置く */
async function fakeSpeech(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w["SpeechRecognition"];
    delete w["webkitSpeechRecognition"];
    type Handler = ((event: unknown) => void) | null;
    const voice = { lang: "", current: null as null | Record<string, Handler> };
    w["__voice"] = voice;
    w["__say"] = (...parts: string[]) => {
      const results = parts.map((transcript) => Object.assign([{ transcript, confidence: 1 }], { isFinal: true }));
      voice.current?.["onspeechstart"]?.({});
      voice.current?.["onresult"]?.({ results });
    };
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
        voice.current = this as unknown as Record<string, Handler>;
      }
      abort() {}
    };
  });
}

const field = (page: Page) => page.locator(".nd-composer textarea");
const mic = (page: Page) => page.getByRole("button", { name: "音声入力を始める" });
const done = (page: Page) => page.getByRole("button", { name: "入力する" });
const say = (page: Page, ...parts: string[]) => page.evaluate((parts) => (window as unknown as { __say(...p: string[]): void }).__say(...parts), parts);
const sent = (world: LocalWorld) => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item);

async function openChat(page: Page): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await fakeSpeech(page);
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
