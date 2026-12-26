import { expect, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 別のセッションへ送った指示（#1983・#2426。docs/nd-factory/detail/session-messages.md の「両方の会話での見え方」）。
// 送り元の会話で全文・送り先・状態を読み、渡す前なら取り下げられ、渡せなかったなら閉じられる。渡し終えた文と取り下げた文は出ない。
// 送り先の会話での見出しと、送った文が無いときは、単体テスト（session-messages・local-render）が見る

type Row = Record<string, unknown>;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const FROM = "ses_01935b4e-7c2a-7d10-8f3e-00000000e421";
const TO = "ses_01935b4e-7c2a-7d10-8f3e-00000000e422";
const INPUT = "inp_01935b4e-7c2a-7d10-8f3e-00000000e381";
const TEXT = "#12 を次に流してください";

const containerRow = (session_id: string, over: Row): Row => ({
  machine_id: MACHINE,
  session_id,
  project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a102",
  repository: "acme/web",
  branch: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

function world(messages: Row[]): LocalWorld {
  const w = newWorld({ session: sessionRow({ container_id: FROM, session_id: "organizer-1" }), others: [sessionRow({ container_id: TO, session_id: "organizer-2" })] });
  w.replies["session_containers.list"] = listOf([
    containerRow(FROM, { name: "来期の方針", short_id: 12, repository: "acme/ndf-home", consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c421", web: false, mission: true, push: null } }),
    containerRow(TO, { name: "ログインの改善", short_id: 2 }),
  ]);
  w.replies["session_messages.list"] = () => listOf(messages);
  w.replies["local_inputs.withdraw"] = (item: Row) => {
    for (const row of messages) if (row["input_id"] === item["input_id"]) row["state"] = "withdrawn";
    return { ok: true, item: { input_id: item["input_id"] } };
  };
  w.replies["session_messages.dismiss"] = (item: Row) => {
    for (const row of messages) if (row["input_id"] === item["input_id"]) row["dismissed"] = true;
    return { ok: true, item: { input_id: item["input_id"] } };
  };
  return w;
}

const sentRow = (over: Row = {}): Row => ({ machine_id: MACHINE, container_id: TO, session_id: "organizer-2", input_id: INPUT, to: { short_id: 2, name: "ログインの改善" }, text: TEXT, state: "pending", dismissed: false, created_at: "2026-01-03T00:00:00.000Z", ...over });
const REGION = { name: "別のセッションへ送った指示: S2「ログインの改善」" };

test("送り元の会話に全文と送り先が出て、渡す前なら取り下げられる", async ({ page }) => {
  const w = world([sentRow()]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${FROM}/sessions/organizer-1`);

  const sent = page.getByRole("region", REGION);
  await expect(sent).toContainText(TEXT);
  await expect(sent).toContainText("渡す前");
  expect(await sent.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await sent.getByRole("button", { name: "取り下げる" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => w.calls.filter((call) => call.name === "local_inputs.withdraw").map((call) => call.item)).toEqual([expect.objectContaining({ machine_id: MACHINE, input_id: INPUT })]);

  await expect(page.locator('[data-part="session-messages"]')).toHaveCount(0);
});

test("渡している途中の文は操作なしで残り、渡し終えると枠ごと消える", async ({ page }) => {
  const row = sentRow({ state: "claimed" });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world([row]));
  await signIn(page, `/m/${MACHINE}/c/${FROM}/sessions/organizer-1`);

  const sent = page.getByRole("region", REGION);
  await expect(sent).toContainText("渡しています");
  await expect(sent.getByRole("button")).toHaveCount(0);
  row["state"] = "delivered";
  await expect(page.locator('[data-part="session-messages"]')).toHaveCount(0, { timeout: 15_000 });
});

test("取り下げが間に合わずに渡し終えた文は消え、取り下げられなかった知らせは残る", async ({ page }) => {
  const row = sentRow();
  const w = world([row]);
  w.replies["local_inputs.withdraw"] = () => {
    row["state"] = "delivered";
    return { ok: false, status: 409, reason: "already_delivered" };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${FROM}/sessions/organizer-1`);

  await page.getByRole("region", REGION).getByRole("button", { name: "取り下げる" }).click();
  await expect(page.getByRole("region", REGION)).toHaveCount(0);
  await expect(page.locator('[data-part="session-messages"]').getByRole("alert")).toHaveCount(1);
});

for (const [failure, text] of [
  ["not_delivered", "渡せませんでした"],
  ["unconfirmed", "渡せたか不明です"],
] as const) {
  test(`渡せなかった文（${failure}）は「閉じる」で確認なしに消え、読み直しても別の端末でも出ない`, async ({ page, browser }) => {
    // 閉じた後も残る文を 1 つ添え、一覧を読み終えた印にする
    const w = world([sentRow({ state: "failed", failure }), sentRow({ input_id: INPUT.replace(/1$/, "2"), text: "次の指示", to: { short_id: 3, name: "別の開発" } })]);
    const open = async (device: typeof page) => {
      await stubNetwork(device, { loginReady: true, finishLogin: true });
      await serveLocal(device, w);
      await signIn(device, `/m/${MACHINE}/c/${FROM}/sessions/organizer-1`);
    };
    await open(page);
    const sent = page.getByRole("region", REGION);
    await expect(sent).toContainText(text);
    await expect(sent).toContainText(TEXT);
    await sent.getByRole("button", { name: "閉じる" }).click();
    await expect(sent).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(w.calls.filter((call) => call.name === "session_messages.dismiss").map((call) => call.item)).toEqual([expect.objectContaining({ machine_id: MACHINE, input_id: INPUT })]);

    const other = await (await browser.newContext()).newPage();
    await open(other);
    await page.reload();
    for (const device of [page, other]) {
      await expect(device.getByRole("region", { name: "別のセッションへ送った指示: S3「別の開発」" })).toContainText("次の指示");
      await expect(device.getByRole("region", REGION)).toHaveCount(0);
    }
    await other.context().close();
  });
}
