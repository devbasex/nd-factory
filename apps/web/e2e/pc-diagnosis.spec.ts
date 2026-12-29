import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { containerRow } from "./support/element-talk.ts";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// つながらない PC の診断の案内（docs/nd-factory/pc-diagnosis.md の「フロントの案内」）の配置。
// 案内の出し分けと、出力をセッションへ渡す流れは、単体テストの test/machines-app.test.tsx が見る

const machineId = (n: number) => `mch_01935b4e-7c2a-7d10-8f3e-00000000e20${n}`;
const containerId = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e45${n}`;
const LOST = machineId(2);
const LAST = "2026-01-02T03:04:05.000Z";
const FLAGS = { ok: true, item: { flags: [{ name: "pc_diagnosis_guide", on: true }] } };
const COMMAND = '"$HOME/Library/Application Support/nd-runtime/bin/nd-runtime" diagnose';
const OUTPUT = ["--- nd-factory PC の診断 ここから ---", "原因: PC-11 端末キーで署名できません", "直し方: ログインします", "--- nd-factory PC の診断 ここまで ---"].join("\n");
const PASTED = `taro@taro-macbook ~ % ${COMMAND}\n${OUTPUT}\ntaro@taro-macbook ~ %`;

const lost = (over: Record<string, unknown> = {}) => machineRow({ machine_id: LOST, name: "lost-mac", state: "offline", last_heartbeat_at: LAST, key_storage: "secure_enclave", ...over });
const talkOf = (n: number, at: string) => sessionRow({ container_id: containerId(n), session_id: `organizer-${n}`, place: { name: `dev-${n}` }, last_chunk_at: at });

/** つながっている PC で S4 と S8 が動き、別の PC の受信が途絶えている。最後に会話したのは S8 */
function worldOf(machines: readonly Record<string, unknown>[] = [machineRow(), lost()]): LocalWorld {
  const world = newWorld({ session: talkOf(4, "2026-01-02T00:00:00.000Z"), others: [talkOf(8, "2026-01-02T01:00:00.000Z")] });
  world.replies = {
    "feature_flags.get": FLAGS,
    "machines.list": listOf(machines),
    "session_containers.list": listOf([4, 8].map((n) => containerRow(containerId(n), { name: `作業 ${n}`, short_id: n }))),
    "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const settingsOf = (id: string) => `/me/machines?machine=${id}&item=environment`;
const guide = (page: Page) => page.locator('[data-part="pc-diagnosis"]');
const field = (page: Page) => guide(page).getByRole("textbox");

/** 案内の欄がはみ出さず、押す所がどれも 44 px 以上で、axe の違反が無い */
async function expectFits(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const bad = await guide(page).evaluate((element) => {
    const small = [...element.querySelectorAll("button, select, textarea")].filter((one) => one.getBoundingClientRect().height < 44);
    const wide = [element, ...element.querySelectorAll("*")].filter((one) => one.getBoundingClientRect().left < 0 || one.getBoundingClientRect().right > innerWidth + 0.5);
    return [...small, ...wide].map((one) => one.outerHTML.slice(0, 80));
  });
  expect(bad).toEqual([]);
  const { violations } = await new AxeBuilder({ page }).include('[data-part="pc-diagnosis"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

test("390 px の幅で、案内の欄が横にはみ出さない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, worldOf([machineRow(), lost({ key_storage: "file" })]), settingsOf(LOST));
  await guide(page).getByRole("button", { name: "macOS" }).click();
  await field(page).fill(PASTED);
  await expect(guide(page).locator('[data-part="pc-diagnosis-preview"]')).toBeVisible();
  await expectFits(page);
});
