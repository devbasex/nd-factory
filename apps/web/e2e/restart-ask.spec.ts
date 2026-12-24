import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { materialPanel } from "./support/panel.ts";

// 会話から頼まれた再起動（#1494。session-restarts.md の「会話から頼む」）。会話は再起動の区分の `ndf ask` で頼むだけで、
// 持ち主が「再起動」を押すまで止まらない。押すと、持ち主のログインで再起動を送ってから、質問に回答する

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const SAMPLE = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => sample.item).find((item) => item["gate"] === "ask")!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = (sampleOf("projects.list") as { normal: unknown[] }).normal[0];
const { machine_id: MACHINE } = SAMPLE["place"] as { machine_id: string };
// 再起動できるのはセッションのコンテナ（会話のコンテナの ID は、セッションの ID と同じ）。見本の質問は開発コンテナから出ている
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000a001";
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ID = String(SAMPLE["approval_id"]);
const MATERIAL = SAMPLE["material"] as { ask: Row };
// 会話が出す再起動の頼み。選択肢は案内（session.sh の restart_guide）のとおり
const RESTART_ASK = {
  ...SAMPLE,
  place: { ...(SAMPLE["place"] as Row), container_id: CONTAINER },
  material: {
    ...MATERIAL,
    ask: {
      ...MATERIAL.ask,
      source: "ndf-ask:session-restart",
      question: "このセッションを再起動するか",
      options: [
        { label: "再起動する", changes: "止める前の支度をしてから停止し、再開する", compare: [], sample: null },
        { label: "再起動しない", changes: "このまま続ける", compare: [], sample: null },
      ],
      recommendation: { option: "再起動する", reason: "利用者が会話で頼んだ" },
    },
  },
};

function worldOf(): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === ID)),
    "approvals.get": { ok: true, item: RESTART_ASK },
    "approvals.answer": { ok: true, item: { approval_id: ID } },
    "session_containers.restart": { ok: true, item: { session_id: CONTAINER, state: "stopping" } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `${SESSION}?panel=question&id=${ID}`);
}

const panel = (page: Page) => materialPanel(page, "判断資料");
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);

test("会話で再起動を頼むと、持ち主に確かめが出て、押すまで止まらない。「再起動」を押すと、確認を出さずに再起動を送ってから回答する", async ({ page }) => {
  const world = worldOf();
  await open(page, world);
  const answers = panel(page).locator("[data-restart-ask]");
  await expect(answers).toContainText("「再起動」を押すまで、セッションは止まりません");
  // 選択肢のラジオは出さず、再起動するかしないかの 2 つのボタンで答える
  await expect(answers.getByRole("radio")).toHaveCount(0);
  await expect(answers.getByRole("button", { name: "再起動しない" })).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
  // 確かめを出しただけでは、再起動も回答も送らない
  await page.waitForTimeout(500);
  expect(callsOf(world, "session_containers.restart")).toEqual([]);
  expect(callsOf(world, "approvals.answer")).toEqual([]);

  await answers.locator('[data-control="restart"]').click();
  await expect.poll(() => callsOf(world, "approvals.answer")).toEqual([expect.objectContaining({ answer: "reply", reason: "再起動を始めました" })]);
  expect(callsOf(world, "session_containers.restart")).toEqual([{ machine_id: MACHINE, session_id: CONTAINER }]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("「再起動しない」を押すと、再起動を送らずに回答する", async ({ page }) => {
  const world = worldOf();
  await open(page, world);
  await panel(page).getByRole("button", { name: "再起動しない" }).click();
  await expect.poll(() => callsOf(world, "approvals.answer")).toEqual([expect.objectContaining({ answer: "reply", reason: "再起動しません" })]);
  expect(callsOf(world, "session_containers.restart")).toEqual([]);
});

test("再起動を断られたら、理由を出し、質問には回答しないで残す", async ({ page }) => {
  const world = worldOf();
  world.replies["session_containers.restart"] = { ok: false, status: 409, reason: "containers_unavailable", message: "" };
  await open(page, world);
  const answers = panel(page).locator("[data-restart-ask]");
  await answers.locator('[data-control="restart"]').click();
  await expect(answers.getByRole("alert")).toContainText("Docker");
  expect(callsOf(world, "approvals.answer")).toEqual([]);
  await expect(answers.locator('[data-control="restart"]')).toBeEnabled();
});

test("再起動の区分でない質問は、今までどおり選択肢で答える", async ({ page }) => {
  const world = worldOf();
  world.replies["approvals.get"] = { ok: true, item: { ...SAMPLE, place: RESTART_ASK.place } };
  await open(page, world);
  await expect(panel(page).getByRole("button", { name: "回答する", exact: true })).toBeVisible();
  await expect(panel(page).locator("[data-restart-ask]")).toHaveCount(0);
});
