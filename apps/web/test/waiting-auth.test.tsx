import containersDoc from "@nd-factory/contracts/generated/dummy/session_containers.list.json";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld } from "../e2e/support/local-server.ts";
import { CONTAINER, FIRST, MERGE, NAMES, OPEN, twoSessions } from "../e2e/support/waiting-world.ts";
import { CONNECTOR_FLOW_KEY } from "../src/app/connector-flow.ts";
import { all, button, one, textOf } from "./support/app-dom.ts";
import { openSettings, press, talks, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 「承認待ち・問い合わせ」のコネクタの認証の依頼（docs/nd-factory/connector-auth-requests.md の「ページ」）を、フロントの全体を描いて確かめる

type Item = Record<string, unknown>;
const ID = "car_01935b4e-7c2a-7d10-8f3e-00000000fd01";
const CONNECTION = "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e999";
const KEY = `auth:${ID}`;
const PAGE = `/approvals?item=auth%3A${ID}`;
// ダミーの mode の時計が指す時刻
const NOW = Date.parse("2026-01-02T03:04:05.000Z");
// 待っているセッションのコンテナ。会話が一覧にあるのは 1 つ目だけ
const CONTAINERS = [[CONTAINER, NAMES["organizer-1"]], [OTHER, "請求の直し"]].map(([session_id, name]) => ({ ...containersDoc.normal[0]!.items[0]!, machine_id: (MERGE["place"] as Item)["machine_id"], project_id: MERGE["project_id"], session_id, name, state: "running" }));
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

type Options = { row?: Item; flags?: Item; decline?: Item };

/** 認証の依頼が 1 つ待つ世界。「今回は認証しない」と答えると一覧から消える */
function asking({ row: over = {}, flags = { connectors: true, "connectors.notion": true }, decline }: Options = {}): LocalWorld {
  const world = twoSessions();
  const row = { request_id: ID, connector: "notion", team_id: TEAM, connection_id: CONNECTION, host: null, waiting: [CONTAINER, OTHER].map((session_id) => ({ session_id, asked_at: ago(3) })), created_at: ago(3), ...over };
  const declined = () => decline === undefined && world.calls.some((c) => c.name === "connector_auth_requests.decline");
  Object.assign(world.replies, {
    "feature_flags.get": { ok: true, item: { flags: Object.entries(flags).map(([name, on]) => ({ name, on })) } },
    "session_containers.list": listOf(CONTAINERS),
    "connector_confirmations.list": listOf([]),
    "connector_auth_requests.list": () => listOf(declined() ? [] : [row]),
    "connector_auth_requests.decline": decline ?? { ok: true, item: { request_id: ID } },
    "connections.create": { ok: true, item: { state: "acme-state", authorize_url: "#authorize" } },
  });
  return world;
}
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);
const detail = () => one('[data-part="detail"]');
const bellCount = () => textOf(one("[data-count]", one('.nd-header [data-nav="waiting"]')));

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(PAGE, asking());
  await until(() => void button("認証", detail()), 50_000);
  await openSettings();
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => {
  widen();
  sessionStorage.clear();
});
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([["PC", 1280], ["スマートフォン", 360]])("%s の幅", (_name, width) => {
  beforeEach(() => widen(width));

  it("一覧とベルに 1 件で出て、詳細に待っているセッション・認証する先・待機と 2 つのボタンが出る", async () => {
    await openWorld("/approvals", asking());
    const row = () => one(`[data-row="${KEY}"] a`);
    await settle(() => expect(textOf(row())).toContain("Notion の認証が切れています"));
    expect(textOf(row())).toContain("認証の依頼");
    await settle(() => expect(bellCount()).toBe(String(OPEN.length + 1)));
    await press(row);
    await settle(() => void button("今回は認証しない", detail()));
    await settle(() => expect(textOf(detail())).toContain("チーム「acme-lab」の Notion"));
    expect(all("dt", detail()).map(textOf)).toEqual(["待っているセッション", "認証する先", "待機"]);
    await settle(() => expect(all("[data-session]", detail()).map(textOf)).toEqual([NAMES["organizer-1"], "請求の直し"]));
    // 会話が一覧にあるセッションだけ、名前から会話を開ける
    expect(all("[data-session] a", detail()).map((link) => link.getAttribute("href"))).toEqual([FIRST]);
    expect(textOf(detail())).toContain("3 分");
    expect(button("認証", detail()).dataset["variant"]).toBe("primary");
  });

  it("「今回は認証しない」と答えると、一覧と件数から外れて詳細が閉じ、答えたことがシステムメッセージに出る", async () => {
    const world = asking();
    await openWorld(PAGE, world);
    await settle(() => void button("今回は認証しない", detail()));
    await press(() => button("今回は認証しない", detail()), ["click"]);
    await settle(() => expect(textOf(one(`.nd-toast[data-message="${KEY}"]`))).toContain("「今回は認証しない」と回答しました"));
    expect(all('[data-part="detail"]')).toEqual([]);
    expect(callsOf(world, "connector_auth_requests.decline")).toEqual([{ request_id: ID }]);
    await settle(() => expect(bellCount()).toBe(String(OPEN.length)));
    expect(all(`[data-row="${KEY}"]`)).toEqual([]);
  });
});

it("英語の人には、英語で出る", async () => {
  await openWorld(PAGE, asking(), { languages: ["en-US"], self: { locale: "en" } });
  await settle(() => void button("Not this time", detail()));
  expect(textOf(detail())).toContain("Your Notion sign-in has expired");
  expect(textOf(detail())).toContain("Sign-in request");
  expect(all("dt", detail()).map(textOf)).toEqual(["Waiting sessions", "Sign in to", "Waiting for"]);
  expect(all("button", detail()).map(textOf)).toEqual(expect.arrayContaining(["Sign in", "Not this time"]));
});

describe("「認証」", () => {
  it.each([
    ["切れた接続は、つなぎ直す", {}, { connector: "notion", connection_id: CONNECTION }, { connector: "notion", state: "acme-state" }],
    ["まだつないでいない種類は、依頼のチームにつなぐ", { connection_id: null }, { connector: "notion", team_id: TEAM }, { connector: "notion", state: "acme-state" }],
    ["自分で足したコネクタは、相手のホストを残してつなぎ直す", { connector: "custom_a1", host: "mcp.example.com" }, { connector: "custom_a1", connection_id: CONNECTION }, { connector: "custom_a1", host: "mcp.example.com", state: "acme-state" }],
  ])("%s", async (_name, row, sent, kept) => {
    const world = asking({ row, flags: { connectors: true, "connectors.notion": true, "connectors.custom": true } });
    await openWorld(PAGE, world);
    await settle(() => void button("認証", detail()));
    await press(() => button("認証", detail()), ["click"]);
    await settle(() => expect(callsOf(world, "connections.create")).toEqual([{ ...sent, idempotency_key: expect.any(String) }]));
    await settle(() => expect(JSON.parse(sessionStorage.getItem(CONNECTOR_FLOW_KEY)!)).toEqual(kept));
  });
});

it("まだつないでいない種類は、切れたとは言わない", async () => {
  await openWorld(PAGE, asking({ row: { connection_id: null } }));
  await settle(() => expect(textOf(one('[data-part="detail-head"]', detail()))).toContain("Notion の認証が必要です"));
});

it("済んだ依頼への答えが断られたら、答えたことにせず、理由を出す", async () => {
  await openWorld(PAGE, asking({ decline: { ok: false, status: 404, reason: "not_found" } }));
  await settle(() => void button("今回は認証しない", detail()));
  await press(() => button("今回は認証しない", detail()), ["click"]);
  await settle(() => expect(textOf(one('[role="alert"]', detail()))).toContain("新しい依頼に替わりました"));
  expect(all(`.nd-toast[data-message="${KEY}"]`)).toEqual([]);
  expect(button("認証", detail()).hasAttribute("disabled")).toBe(false);
});

it("コネクタのトグルが Off の人は、依頼を読まず、何も出さない", async () => {
  const world = asking({ flags: { connectors: false, "connectors.notion": true } });
  await openWorld(FIRST, world);
  await talks("発言 1");
  await settle(() => expect(bellCount()).toBe(String(OPEN.length)));
  expect(callsOf(world, "connector_auth_requests.list")).toEqual([]);
});
