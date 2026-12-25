import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 別のセッションへ送った指示（#1983・#2426。docs/nd-factory/detail/session-messages.md の「両方の会話での見え方」）。
// 送り元の会話で全文・送り先・状態を読み、渡す前なら取り下げられる。送り先の会話では、人の文とも仕組みの文とも違う見出しで出る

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

function world(opened: string, messages: Row[]): LocalWorld {
  const other = opened === FROM ? TO : FROM;
  const w = newWorld({ session: sessionRow({ container_id: opened, session_id: "organizer-1" }), others: [sessionRow({ container_id: other, session_id: "organizer-2" })] });
  w.replies["session_containers.list"] = listOf([
    containerRow(FROM, { name: "来期の方針", short_id: 12, repository: "acme/ndf-home", consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c421", web: false, mission: true, push: null } }),
    containerRow(TO, { name: "ログインの改善", short_id: 2 }),
  ]);
  w.replies["session_messages.list"] = () => listOf(messages);
  w.replies["local_inputs.withdraw"] = (item: Row) => {
    for (const row of messages) if (row["input_id"] === item["input_id"]) row["state"] = "withdrawn";
    return { ok: true, item: { input_id: item["input_id"] } };
  };
  return w;
}

const open = async (page: Page, w: LocalWorld, session: string) => {
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${session}/sessions/organizer-1`);
};
const sentRow = (): Row => ({ machine_id: MACHINE, container_id: TO, session_id: "organizer-2", input_id: INPUT, to: { short_id: 2, name: "ログインの改善" }, text: TEXT, state: "pending", created_at: "2026-01-03T00:00:00.000Z" });

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("送り元の会話に全文と送り先が出て、渡す前なら取り下げられる", async ({ page }) => {
  const w = world(FROM, [sentRow()]);
  await open(page, w, FROM);

  const sent = page.getByRole("region", { name: "別のセッションへ送った指示: S2「ログインの改善」" });
  await expect(sent).toContainText(TEXT);
  await expect(sent).toContainText("渡す前");
  expect(await sent.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await sent.getByRole("button", { name: "取り下げる" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => w.calls.filter((call) => call.name === "local_inputs.withdraw").map((call) => call.item)).toEqual([expect.objectContaining({ machine_id: MACHINE, input_id: INPUT })]);

  const settled = page.locator('[data-part="session-messages-settled"]');
  await settled.locator("summary").click();
  await expect(settled).toContainText(TEXT);
  await expect(settled).toContainText("取り下げました");
  await expect(settled.getByRole("button", { name: "取り下げる" })).toHaveCount(0);
});

test("送った文が無いミッションの会話には、何も足さない", async ({ page }) => {
  const w = world(FROM, []);
  await open(page, w, FROM);
  await expect.poll(() => w.calls.some((call) => call.name === "session_messages.list")).toBe(true);
  await expect(page.locator(".nd-chat")).toBeVisible();
  await expect(page.locator('[data-part="session-messages"]')).toHaveCount(0);
});

test("送り先の会話では、届いた文を別の見出しで出し、送り元の会話を開ける", async ({ page }) => {
  const w = world(TO, []);
  w.replies["local_inputs.list"] = listOf([{ input_id: INPUT, question_id: null, answers: [TEXT], origin: "session_message", from_short_id: 12, state: "pending", created_at: "2026-01-03T00:00:00.000Z" }]);
  await open(page, w, TO);

  const received = page.getByRole("article", { name: /^別のセッションからの依頼/ });
  await expect(received).toContainText("別のセッションから届いた依頼: S12「来期の方針」");
  await expect(received).toContainText(TEXT);
  await expect(received).not.toContainText("フロントから送信したメッセージ");
  await expect(received.getByRole("link", { name: "送り元のセッションを開く" })).toHaveAttribute("href", `/m/${MACHINE}/c/${FROM}/sessions/organizer-2`);
});

test("開発のセッションからミッションのセッションへ送った指示も、送り元の会話に全文と送り先が出る", async ({ page }) => {
  const w = world(TO, [{ ...sentRow(), container_id: FROM, to: { short_id: 12, name: "来期の方針" } }]);
  await open(page, w, TO);

  const sent = page.getByRole("region", { name: "別のセッションへ送った指示: S12「来期の方針」" });
  await expect(sent).toContainText(TEXT);
  await expect(sent.getByRole("button", { name: "取り下げる" })).toBeVisible();
});
