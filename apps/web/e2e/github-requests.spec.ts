import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ミッションのセッションの、GitHub への書き込みの依頼のカード（#1597。docs/nd-factory/mission-work.md の「読み書きの範囲と守り」）。
// 書き込み先の許可は押すと効き、後から取り消せる。公開のリポジトリへ出す文は、読んだ印を付けるまで出せず、直すと印が外れ、読んだとおりの文を送る

type Row = Record<string, unknown>;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e421";
const GRANT = "01935b4e-7c2a-7d10-8f3e-00000000f501";
const PUBLISH = "01935b4e-7c2a-7d10-8f3e-00000000f502";

const requestRow = (request_id: string, over: Row = {}): Row => ({
  machine_id: MACHINE,
  session_id: SESSION,
  request_id,
  repository: "acme/api",
  visibility: "private",
  publication: null,
  state: "asked",
  url: null,
  problem: null,
  created_at: "2026-01-03T00:00:00.000Z",
  updated_at: "2026-01-03T00:00:00.000Z",
  ...over,
});
const publicationRow = (over: Row = {}): Row => requestRow(PUBLISH, { repository: "acme/oss-kit", visibility: "public", publication: { action: "issue", title: "README の手順が古い", body: "「使い方」のコマンドが動きません。\n" }, ...over });

// 答えると行の状態が変わる、作り物のサーバー
function world(rows: Row[], mission = true): LocalWorld {
  const w = newWorld({ session: sessionRow({ container_id: SESSION, session_id: "organizer-1" }) });
  w.replies["session_containers.list"] = listOf([
    {
      machine_id: MACHINE,
      session_id: SESSION,
      project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a102",
      repository: "acme/ndf-home",
      branch: `mission/${SESSION}`,
      name: "来期の方針",
      short_id: null,
      repository_facts: null,
      continued_run: null,
      dismissed_runs: [],
      dismissed_items: [],
      consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c421", web: false, mission, push: null },
      state: "running",
      step: null,
      problem: null,
      unsaved: null,
      created_at: "2026-01-02T23:00:00.000Z",
      updated_at: "2026-01-02T23:59:00.000Z",
    },
  ]);
  w.replies["github_requests.list"] = () => listOf(rows);
  w.replies["github_requests.answer"] = (item: Row) => {
    const row = rows.find((one) => one["request_id"] === item["request_id"])!;
    const read = item["read"] as Row | null;
    const checked = { posted: "sent", not_posted: "asked" }[String(item["decision"])];
    if (checked !== undefined) return { ok: true, item: Object.assign(row, { state: checked, problem: null }) };
    Object.assign(row, { state: item["decision"] === "deny" ? "denied" : read === null ? "allowed" : "sending" }, read === null ? {} : { publication: read["publication"] });
    return { ok: true, item: row };
  };
  return w;
}

const open = async (page: Page, w: LocalWorld) => {
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1`);
};
const answers = (w: LocalWorld) => w.calls.filter((call) => call.name === "github_requests.answer").map((call) => call.item);

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("書き込み先を許可すると確認なしで効き、後から取り消せる", async ({ page }) => {
  const w = world([requestRow(GRANT)]);
  await open(page, w);

  const card = page.getByRole("region", { name: "acme/api に書いてよいですか" });
  await expect(card).toContainText("既定のブランチへの push とマージはしません");
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await card.getByRole("button", { name: "許可する" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect.poll(() => answers(w)).toEqual([expect.objectContaining({ machine_id: MACHINE, session_id: SESSION, request_id: GRANT, decision: "allow", read: null })]);

  const settled = page.locator('[data-part="github-settled"]');
  await settled.locator("summary").click();
  await expect(settled).toContainText("許可済み");
  await settled.getByRole("button", { name: "許可を取り消す: acme/api" }).click();
  await expect(settled).toContainText("断りました");
  expect(answers(w).at(-1)).toMatchObject({ request_id: GRANT, decision: "deny", read: null });
});

test("公開のリポジトリへ出す文は、読んだ印を付けるまで出せず、直すと印が外れ、読んだとおりの文だけを送る", async ({ page }) => {
  const rows = [publicationRow()];
  const w = world(rows);
  await open(page, w);

  const card = page.getByRole("region", { name: "公開のリポジトリ acme/oss-kit へ出す文" });
  await expect(card).toContainText("だれでも読めます。この文のまま 1 文字も変更せずに出します");
  await expect(card.getByLabel("タイトル")).toHaveValue("README の手順が古い");
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  const publish = card.getByRole("button", { name: "この文で出す" });
  const read = card.getByRole("checkbox", { name: "人に見せてはいけないことが無いか、読みました" });
  await expect(publish).toBeDisabled();
  await read.check();
  await expect(publish).toBeEnabled();
  const body = "  「使い方」のコマンドが、今の版では動きません。\n\n- 手順 2 です  ";
  await card.getByLabel("本文").fill(body);
  await expect(read).not.toBeChecked();
  await expect(publish).toBeDisabled();
  expect(answers(w)).toEqual([]);
  await read.check();
  await publish.click();
  await expect(card).toHaveCount(0);
  expect(answers(w)).toEqual([expect.objectContaining({ request_id: PUBLISH, decision: "allow", read: { visibility: "public", publication: { action: "issue", title: "README の手順が古い", body } } })]);

  // PC が出し終えると、GitHub で開くリンクが出る
  Object.assign(rows[0]!, { state: "sent", url: "https://github.com/acme/oss-kit/issues/12" });
  const settled = page.locator('[data-part="github-settled"]');
  await settled.locator("summary").click();
  await expect(settled.getByRole("link", { name: "GitHub で開く" })).toHaveAttribute("href", "https://github.com/acme/oss-kit/issues/12", { timeout: 15_000 });
});

test("同じリポジトリへの文が並んでも、題か番号で見分けられる", async ({ page }) => {
  const sent = { state: "sent", url: "https://github.com/acme/oss-kit/issues/12" };
  await open(page, world([publicationRow(sent), publicationRow({ ...sent, request_id: `${PUBLISH.slice(0, -1)}3`, publication: { action: "issue", title: "リンクが切れている", body: "a" } }), publicationRow({ ...sent, request_id: `${PUBLISH.slice(0, -1)}4`, publication: { action: "comment", number: 7, body: "b" } })]));
  const settled = page.locator('[data-part="github-settled"]');
  await settled.locator("summary").click();
  for (const name of ["acme/oss-kit へ出す Issue「README の手順が古い」", "acme/oss-kit へ出す Issue「リンクが切れている」", "acme/oss-kit の #7 へ出すコメント"]) await expect(settled.getByRole("listitem").filter({ hasText: name })).toHaveCount(1);
});

test("出せたか分からない文は、確かめる先のリンクと 2 つの操作を開いて出し、答えると片付くか、もう一度出せる", async ({ page }) => {
  const unknown = { state: "failed", problem: "unknown" };
  const title = `長い題 ${"a".repeat(200)}`;
  const w = world([publicationRow({ ...unknown, publication: { action: "issue", title, body: "a" } }), publicationRow({ ...unknown, request_id: `${PUBLISH.slice(0, -1)}4`, publication: { action: "comment", number: 7, body: "b" } })]);
  await open(page, w);
  const settled = page.locator('[data-part="github-settled"]');
  const issue = settled.getByRole("listitem").filter({ hasText: "へ出す Issue" });
  const comment = settled.getByRole("listitem").filter({ hasText: "#7 へ出すコメント" });
  await expect(issue).toBeVisible();
  await expect(issue).toContainText("出せたか不明");
  await expect(settled).not.toContainText("出せませんでした");
  expect(await settled.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  const href = new URL((await issue.getByRole("link", { name: "GitHub で確認する" }).getAttribute("href"))!);
  expect(href.origin + href.pathname).toBe("https://github.com/acme/oss-kit/issues");
  expect(href.searchParams.get("q")).toBe(`is:issue in:title "${title.slice(0, 200)}"`);
  await expect(comment.getByRole("link", { name: "GitHub で確認する" })).toHaveAttribute("href", "https://github.com/acme/oss-kit/issues/7");

  await comment.getByRole("button", { name: /^出ていた/ }).click();
  await expect(comment).toContainText("出しました");
  await expect(comment.getByRole("button")).toHaveCount(0);
  await issue.getByRole("button", { name: /^出ていなかった/ }).click();
  const card = page.getByRole("region", { name: "公開のリポジトリ acme/oss-kit へ出す文" });
  await expect(card.getByLabel("タイトル")).toHaveValue(title);
  await expect(card.getByRole("button", { name: "この文で出す" })).toBeDisabled();
  expect(answers(w)).toMatchObject([{ decision: "posted", read: null }, { decision: "not_posted", read: null }]);
});

test("ミッションでないセッションでは、依頼を読まず、カードを出さない", async ({ page }) => {
  const w = world([requestRow(GRANT)], false);
  await open(page, w);
  await expect(page.locator(".nd-chat")).toBeVisible();
  await expect.poll(() => w.calls.some((call) => call.name === "local_messages.list")).toBe(true);
  await expect(page.locator('[data-part="github-requests"]')).toHaveCount(0);
  expect(w.calls.filter((call) => call.name === "github_requests.list")).toEqual([]);
});
