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

// 「承認待ち・問い合わせ」の入口（#994。#631 のベルの一覧をまとめた）。自分の対応を待つもの（承認・質問・再ログイン）の件数を添え、
// 押すと一覧が開き（640 px 以上はサイドバー、640 px 未満はページ）、済むと件数から消える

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
const ASK_URL = `/m/${MACHINE}/c/dev-0/sessions/asker-1`;

function worldOf(): LocalWorld {
  const world = newWorld({
    session: sessionRow({
      container_id: CONTAINER,
      place: { name: "dev" },
      state: { kind: "working", at: new Date().toISOString() },
    }),
  });
  world.others = [
    sessionRow({
      session_id: "asker-1",
      name: "acme-asker",
      // 標準の質問（AskUserQuestion）が開いている
      open_questions: [`${"0".repeat(32)}-1`],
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
    "session_containers.list": listOf([
      {
        machine_id: MACHINE,
        session_id: LOGIN_SESSION,
        project_id: PROJECT,
        repository: "acme/api",
        branch: null,
        name: null,
        short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
        consultation: null,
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

// 入口は、どの幅でもヘッダーの 1 か所だけに置く
const entry = (page: Page) => page.locator('[data-nav="waiting"]:visible');

test("入口はどの幅でもヘッダーの 1 か所だけで件数を添え、ベルの一覧は無い。押すと承認待ちの一覧が開き、済んだものは件数から消える（#994）", async ({
  page,
}) => {
  // 待っている承認は 30 秒ごとに読み直すので、消えるのを待つ分だけ長く取る
  test.setTimeout(90_000);
  const world = worldOf();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, ASK_URL);

  // 件数は、セッションの一覧の要対応（承認・質問を待つ 2 つの会話）と、再ログインの 1 件を足した値になる
  await expect(entry(page)).toHaveCount(1);
  await expect(entry(page).locator("[data-count]")).toHaveText("3");
  await expect(entry(page).locator("xpath=..")).toHaveClass(
    /nd-header/,
  );
  // 印はベルで、読み上げの名前は「承認待ち・問い合わせ」のまま
  await expect(entry(page)).toHaveAccessibleName(/承認待ち・問い合わせ/);
  await expect(entry(page).locator("svg")).toBeVisible();
  // ベルの短い一覧（ボタンと一覧の行）は、どの幅にも無い
  await expect(page.locator('[data-nav="notices"]')).toHaveCount(0);
  await expect(page.locator("[data-bell-item]")).toHaveCount(0);
  // 実行中の会話も、承認を待っていれば要対応に並ぶ
  await expect(
    page.locator('[data-group="attention"] [data-local-session]'),
  ).toHaveCount(2);

  await entry(page).click();
  if (page.viewportSize()!.width >= 640) {
    await expect(page.locator('.nd-side-approvals [data-section="waiting"] [data-row]')).toHaveCount(3);
    await expect(page).toHaveURL(ASK_URL);
  } else {
    await expect(page).toHaveURL("/approvals");
    await expect(page.getByRole("heading", { level: 1, name: "承認待ち・問い合わせ" })).toBeVisible();
    await expect(entry(page)).toHaveAttribute("aria-current", "page");
  }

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
  await expect(entry(page).locator("[data-count]")).toHaveText("1", {
    timeout: 40_000,
  });
});

test("?open=notices を付けて開くと、「承認待ち・問い合わせ」のページが開く（#994）", async ({
  page,
}) => {
  const world = worldOf();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `${ASK_URL}?open=notices`);
  await expect(page).toHaveURL("/approvals");
  await expect(page.getByRole("heading", { level: 1, name: "承認待ち・問い合わせ" })).toBeVisible();
});
