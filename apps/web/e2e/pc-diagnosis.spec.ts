import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { containerRow, moveTo } from "./support/element-talk.ts";
import { listOf, type LocalWorld, machineRow, machineStop, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// つながらない PC の診断の案内と、出力をセッションへ渡す流れ（docs/nd-factory/pc-diagnosis.md の「フロントの案内」）。
// 貼り付けた文の読み方の細かい場合分けは test/pc-diagnosis-paste.test.ts が見る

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
const environment = (page: Page) => page.locator('.nd-machine-item:has(.nd-machine-dot)');
const field = (page: Page) => guide(page).getByRole("textbox");
const send = (page: Page) => guide(page).getByRole("button", { name: "渡して原因を聞く" });
const sent = (world: LocalWorld) => world.calls.filter(({ name }) => name === "local_inputs.create").map(({ item }) => ({ to: item["container_id"], text: (item["answers"] as string[])[0]! }));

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

test("受信が途絶えた PC にだけコマンドの案内を出し、受信が続く・一時停止中・休止中・終了した PC には出さない", async ({ page }) => {
  const others = [
    machineRow(),
    machineRow({ machine_id: machineId(3), name: "paused-pc", paused: true }),
    machineRow({ machine_id: machineId(4), name: "rested-pc", state: "offline", stop: machineStop({}) }),
    machineRow({ machine_id: machineId(5), name: "quit-pc", state: "offline", stop: machineStop({ kind: "quit" }) }),
  ];
  await open(page, worldOf([...others, lost()]), settingsOf(LOST));
  await expect(guide(page).locator("pre")).toHaveText(COMMAND);
  for (const { machine_id, name } of others) {
    await moveTo(page, settingsOf(String(machine_id)));
    await expect(environment(page)).toContainText(String(name));
    await expect(guide(page)).toHaveCount(0);
  }
});

test("「PC 別」の行のリンクから、その PC の案内の欄が開く", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, worldOf(), "/");
  await page.getByRole("button", { name: "PC 別" }).click();
  const link = page.getByRole("link", { name: "接続できない理由を調べる" });
  await expect(link).toHaveCount(1);
  await expect(page.locator(`section[data-machine="${LOST}"]`).getByRole("link", { name: "接続できない理由を調べる" })).toBeVisible();
  await link.click();
  await expect(environment(page)).toContainText("lost-mac");
  await expect(guide(page).locator("pre")).toHaveText(COMMAND);
});

test("貼り付けた文のうち診断の範囲だけが、選んだセッションに届き、その会話が開く", async ({ page }) => {
  const world = worldOf();
  await open(page, world, settingsOf(LOST));
  // 最後に会話したセッションを選んでおく
  await expect(guide(page).getByRole("combobox")).toHaveValue(new RegExp(containerId(8)));
  await expect(send(page)).toBeDisabled();
  await field(page).fill("原因: 端末キーで署名できま");
  await expect(guide(page).getByRole("alert")).toContainText("出力を読み取れません");
  await expect(send(page)).toBeDisabled();
  await field(page).fill(PASTED);
  await expect(guide(page).getByRole("alert")).toHaveCount(0);
  const shown = await guide(page).locator('[data-part="pc-diagnosis-preview"]').textContent();
  await guide(page).getByRole("combobox").selectOption({ index: 1 });
  await send(page).click();
  await expect(page).toHaveURL(new RegExp(`/c/${containerId(4)}/sessions/organizer-4$`));
  expect(sent(world)).toEqual([{ to: containerId(4), text: shown }]);
  expect(shown).toContain(OUTPUT);
  expect(shown).not.toContain("taro");
});

test("原因の番号だけでも届く。送れなければ文が残る", async ({ page }) => {
  const world = worldOf();
  const accepted = world.replies["local_inputs.create"];
  world.replies["local_inputs.create"] = { ok: false, status: 409, reason: "local_machine_read_only" };
  await open(page, world, settingsOf(LOST));
  await field(page).fill("PC-21");
  await send(page).click();
  await expect(guide(page).getByRole("alert")).toBeVisible();
  await expect(field(page)).toHaveValue("PC-21");
  world.replies["local_inputs.create"] = accepted;
  await send(page).click();
  await expect(page).toHaveURL(new RegExp(`/c/${containerId(8)}/sessions/organizer-8$`));
  expect(sent(world).at(-1)).toEqual({ to: containerId(8), text: expect.stringContaining("PC-21 サービスの名前を引けません") });
});

test("渡せるセッションが無ければ、出力の直し方で直す手順を出す", async ({ page }) => {
  const world = worldOf([lost()]);
  world.session = null;
  world.replies["local_sessions.list"] = listOf([]);
  world.replies["session_containers.list"] = listOf([]);
  await open(page, world, settingsOf(LOST));
  await expect(guide(page)).toContainText("出力の「直し方」のとおりに直します");
  await expect(guide(page).locator("pre")).toHaveText(COMMAND);
  await expect(field(page)).toHaveCount(0);
  await expect(send(page)).toHaveCount(0);
});

test("診断の無い版のまま途絶えた PC には、`nd-runtime status` を案内する", async ({ page }) => {
  await open(page, worldOf([machineRow(), lost({ pc_diagnosis: false, runtime_version: "0.41.0" })]), settingsOf(LOST));
  await expect(guide(page)).toContainText("0.41.0");
  await expect(guide(page)).toContainText("nd-runtime status");
  await expect(guide(page)).toContainText("名前を消してから");
  await expect(guide(page)).not.toContainText("diagnose");
  await expect(field(page)).toHaveCount(0);
});

test("OS が分からなければ選ぶとコマンドが出る。PC の Node.js で動く PC には、それで打つ形を出す", async ({ page }) => {
  await open(page, worldOf([machineRow(), lost({ key_storage: "file", node_switch_problem: "fetch_failed" })]), settingsOf(LOST));
  await expect(guide(page).getByRole("button", { name: "Linux・WSL2" })).toBeVisible();
  await expect(guide(page).locator("pre")).toHaveCount(0);
  await guide(page).getByRole("button", { name: "Linux・WSL2" }).click();
  await expect(guide(page).locator("pre")).toHaveText('node "${XDG_STATE_HOME:-$HOME/.local/state}/nd-runtime/nd-runtime.mjs" diagnose');
});

test("フロントもオフラインなら、コマンドは出るが渡せない", async ({ page, context }) => {
  await open(page, worldOf(), settingsOf(LOST));
  await field(page).fill(PASTED);
  await expect(send(page)).toBeEnabled();
  await context.setOffline(true);
  await expect(send(page)).toBeDisabled();
  await expect(guide(page)).toContainText("オンラインになると渡せます");
  await expect(guide(page).getByRole("button", { name: "コピー" })).toBeEnabled();
  await expect(field(page)).toHaveValue(PASTED);
});

test("390 px の幅で、案内の欄が横にはみ出さない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, worldOf([machineRow(), lost({ key_storage: "file" })]), settingsOf(LOST));
  await guide(page).getByRole("button", { name: "macOS" }).click();
  await field(page).fill(PASTED);
  await expect(guide(page).locator('[data-part="pc-diagnosis-preview"]')).toBeVisible();
  await expectFits(page);
  await page.screenshot({ path: test.info().outputPath("guide.png"), fullPage: true });
});
