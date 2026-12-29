import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { hiddenFocus, overflowingLabels } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingRows } from "./support/panel.ts";

// 「承認待ち・問い合わせ」（#763）と、答えを待つ会話の、ブラウザーが計算する配置とフォーカス。並ぶもの・並び順・答えた後・件数は単体テスト
// （test/bell.test.tsx・test/waiting-app.test.tsx・test/waiting-run.test.tsx・test/screens.test.tsx）が確かめる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const TEAMS = (sampleOf("teams.list") as { normal: unknown[] }).normal[0];
const MERGE = DETAILS[2]!;
// 1 つ目の会話が待つ、承認と `ndf ask` の質問
const IDS = [MERGE, DETAILS.find((item) => item["gate"] === "ask")!].map((item) => String(item["approval_id"]));
const { machine_id: MACHINE, container_id: CONTAINER } = MERGE["place"] as { machine_id: string; container_id: string };
const FIRST = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;

function worldOf(others: Row[] = []): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" }, name: "acme-first" }), others });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "teams.list": TEAMS,
    "projects.list": listOf(PROJECTS.filter((p) => p["project_id"] === MERGE["project_id"])),
    "session_queues.list": listOf([]),
    "notices.list": listOf([]),
    "approvals.list": listOf(ROWS.filter((row) => IDS.includes(String(row["approval_id"])))),
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

test("PC が 2 台あるときに行へ出る PC の名前は、枠の外へはみ出さず、途中で折れない（#2504）", async ({ page }) => {
  const at = "2026-01-02T05:00:00.000Z";
  const world = worldOf([sessionRow({ container_id: "dev-2", place: { name: "dev-2" }, session_id: "second-1", name: "acme-second", state: { kind: "waiting", at, terminal_waiting: true, terminal_waiting_since: at } })]);
  world.replies["machines.list"] = listOf([
    { ...world.machine, name: "会社の MacBook Pro 16 インチ" },
    { ...world.machine, machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e2f1", name: "家の Linux" },
  ]);
  await open(page, world, "/approvals");
  const row = waitingRows(page).filter({ hasText: "ターミナルでの選択" });
  const machine = await row.locator('[data-part="machine"]').evaluate((element) => {
    const [own, list] = [element.getBoundingClientRect(), element.closest("li")!.getBoundingClientRect()];
    const range = document.createRange();
    range.selectNodeContents(element);
    return { inside: own.left >= list.left && own.right <= list.right, lines: range.getClientRects().length };
  });
  expect(machine).toEqual({ inside: true, lines: 1 });
  expect(await overflowingLabels(page)).toEqual([]);
});

test("PC で許していない開発コンテナの会話で順にフォーカスを送っても、PC で打つコマンドの案内が要素を隠さない（#794）", async ({ page }) => {
  const world = worldOf();
  // 案内が最も高くなる、コマンドを 2 つ出す形（OS が分からない保存先）で確かめる
  Object.assign(world.machine, { dev_container_input: false, key_storage: "file" });
  // 送る量が多くなるよう、低い画面で確かめる
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 });
  await open(page, world, FIRST);
  await expect(page.locator('main [data-part="dev-container-input"]')).toBeVisible();
  await expect(page.locator(".nd-chat-flow a, .nd-chat-flow button").first()).toBeVisible();
  // 会話の全体を囲む一覧は、画面より高いので除く
  expect((await hiddenFocus(page)).filter((name) => !name.startsWith("OL "))).toEqual([]);
});
