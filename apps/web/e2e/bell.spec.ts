import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  humanLine,
  listOf,
  type LocalWorld,
  newWorld,
  pushLines,
  serveLocal,
  sessionRow,
} from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ヘッダーのベル（#631）。自分の対応を待つもの（承認・質問・失敗・再ログイン）が並び、選ぶとその場所が開き、済むと消える

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(
        `../../../packages/contracts/generated/dummy/${op}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  );
const APPROVALS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] })
  .normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: unknown[] }).normal[0];
const TEAMS = (sampleOf("teams.list") as { normal: unknown[] }).normal[0];
const DETAIL = (sampleOf("approvals.get") as { normal: { item: Row }[] })
  .normal[2]!.item;
// 会話に結び付く承認（請求の API の本番へのマージ）。置き場はマシンの開発コンテナ
const MERGE = APPROVALS.find(
  (row) => row["title"] === "請求の API の本番へのマージ",
)!;
const { machine_id: MACHINE, container_id: CONTAINER } = MERGE["place"] as {
  machine_id: string;
  container_id: string;
};
const PROJECT = String(MERGE["project_id"]);
const LOGIN_SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e4a1";
const APPROVE_URL = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ASK_URL = `/m/${MACHINE}/c/host/sessions/asker-1`;

function worldOf(): LocalWorld {
  const world = newWorld({
    session: sessionRow({
      container_id: CONTAINER,
      place: { kind: "container", name: "dev" },
      state: { kind: "working", at: new Date().toISOString() },
    }),
  });
  world.others = [
    sessionRow({
      session_id: "asker-1",
      name: "acme-asker",
      state: { kind: "asking", at: new Date().toISOString() },
      status: {
        schema: 1,
        updated_at: new Date().toISOString(),
        workspace: { repository: "acme/web" },
      },
    }),
  ];
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "teams.list": TEAMS,
    "projects.list": PROJECTS,
    "approvals.list": listOf([MERGE]),
    "local_runs.list": listOf([
      {
        machine_id: MACHINE,
        repo: "web",
        issue: 12,
        step: "test",
        pr: null,
        state: "stopped",
        reason: "テストが落ちた",
        usd: 0.4,
        updated_at: "2026-01-02T00:40:00.000Z",
      },
    ]),
    "session_containers.list": listOf([
      {
        machine_id: MACHINE,
        session_id: LOGIN_SESSION,
        project_id: PROJECT,
        repository: "acme/api",
        branch: null,
        name: null,
        repository_facts: null,
        state: "failed",
        step: "claude",
        problem: { code: "claude_login_required", text: "claude login" },
        unsaved: null,
        created_at: "2026-01-02T00:10:00.000Z",
        updated_at: "2026-01-02T00:20:00.000Z",
      },
    ]),
    "session_queues.list": listOf([]),
    "approvals.get": { ok: true, item: DETAIL },
  };
  return world;
}

const bell = (page: Page) => page.locator('[data-nav="notices"]');
const items = (page: Page) => page.locator("[data-bell-item]");

async function openBell(page: Page): Promise<void> {
  await bell(page).click();
  await expect(items(page).first()).toBeVisible();
}

test("4 つの種類が待ち始めた古い順に並び、選ぶとその承認資料・質問のカード・実行の詳細・準備の画面が開き、済んだものは消える", async ({
  page,
}) => {
  // 待っている承認は 30 秒ごとに読み直すので、消えるのを待つ分だけ長く取る
  test.setTimeout(90_000);
  const world = worldOf();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, ASK_URL);

  // 件数は、セッションの一覧の要対応（承認・質問・失敗を待つ 2 つの会話）と同じ値から出る
  await expect(bell(page).locator("[data-count]")).toHaveText("4");
  // 実行中の会話も、承認を待っていれば要対応に並ぶ
  await expect(
    page.locator('[data-group="attention"] [data-local-session]'),
  ).toHaveCount(2);
  await expect(
    page.locator('[data-local-session="organizer-1"]'),
  ).toHaveAttribute("data-state", "attention");

  await openBell(page);
  expect(
    await items(page).evaluateAll((links) =>
      links.map((link) => link.getAttribute("data-bell-item")),
    ),
  ).toEqual(["login", "approval", "failure", "question"]);
  await expect(items(page).nth(1)).toContainText("請求の API の本番へのマージ");
  await expect(items(page).nth(1)).toContainText("acme-organizer ・ acme-pc");
  await expect(items(page).nth(2)).toContainText("web#12");
  await expect(items(page).nth(3)).toContainText("acme-asker ・ acme-pc");

  // 承認: 会話の横の承認資料のパネル（通知の URL と同じ場所）
  await items(page).nth(1).click();
  await expect(page).toHaveURL(
    `${APPROVE_URL}?panel=approval&id=${String(MERGE["approval_id"])}`,
  );
  await expect(
    page.getByRole("complementary", { name: "承認資料" }),
  ).toBeFocused();

  // 失敗: 実行の詳細のパネル
  await openBell(page);
  await items(page).nth(2).click();
  await expect(page).toHaveURL(`${ASK_URL}?panel=run&repo=web&issue=12`);
  // パネルは開くとフォーカスを中へ移す。フォーカスが外へ出るとベルの一覧は閉じるので、開き終えてからベルを押す
  await expect(
    page.getByRole("complementary", { name: "実行の詳細" }),
  ).toBeFocused();

  // 質問: 会話（質問のカードは会話の末尾に出る）
  await openBell(page);
  await items(page).nth(3).click();
  await expect(page).toHaveURL(ASK_URL);

  // 再ログイン: 準備の画面。何をすればよいかを出す
  await openBell(page);
  await items(page).nth(0).click();
  await expect(page).toHaveURL(
    `/m/${MACHINE}/c/${LOGIN_SESSION}/sessions/${LOGIN_SESSION}`,
  );
  await expect(page.locator("main")).toContainText(
    "Claude のログインが必要です",
  );

  // ほかの端末で答えた承認と、答えた質問は、読み直すと消える
  world.replies["approvals.list"] = listOf([]);
  world.others = [
    sessionRow({
      session_id: "asker-1",
      name: "acme-asker",
      state: { kind: "working", at: new Date().toISOString() },
      status: {
        schema: 1,
        updated_at: new Date().toISOString(),
        workspace: { repository: "acme/web" },
      },
    }),
  ];
  await expect(bell(page).locator("[data-count]")).toHaveText("2", {
    timeout: 40_000,
  });
  await openBell(page);
  expect(
    await items(page).evaluateAll((links) =>
      links.map((link) => link.getAttribute("data-bell-item")),
    ),
  ).toEqual(["login", "failure"]);
});

test("?open=notices を付けて開くとベルの一覧が開き、一覧の下から「承認待ち・問い合わせ」へ移れる", async ({
  page,
}) => {
  const world = worldOf();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `${ASK_URL}?open=notices`);
  await expect(items(page)).toHaveCount(4);
  await expect(bell(page)).toHaveAttribute("aria-expanded", "true");
  await page.locator('.nd-bell [data-nav="approvals"]').click();
  await expect(page).toHaveURL("/approvals");
});
