import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld } from "../e2e/support/local-server.ts";
import { CONTAINER, FIRST, OPEN, twoSessions } from "../e2e/support/waiting-world.ts";
import { all, button, one, textOf } from "./support/app-dom.ts";
import { openSettings, press, talks, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 「承認待ち・問い合わせ」のコネクタの書き込みの確認（docs/nd-factory/connectors.md の「書き込みの確認」）を、フロントの全体を描いて確かめる

type Item = Record<string, unknown>;
const ID = "cnf_01935b4e-7c2a-7d10-8f3e-00000000fc01";
const ROW = { confirmation_id: ID, connector: "notion", connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01", team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a002", account_group: "default", session_id: CONTAINER, tool: "notion-update-page", host: null };
const ARGS: Item = { page_id: "acme-page-1", command: "replace_content", new_str: "1 行目\n2 行目", properties: { タグ: ["設計", "公開"], count: 3, done: false } };
const PAGE = `/approvals?item=connector%3A${ID}`;
const KEY = `connector:${ID}`;

// ダミーの mode の時計が指す時刻
const NOW = Date.parse("2026-01-02T03:04:05.000Z");

type Options = { row?: Item; args?: Item; tool?: string; flags?: Item; get?: Item; answer?: Item; expiresInMs?: number };

/** 書き込みの確認が 1 つ待つ世界。答えると一覧から消える */
function confirming({ row: over = {}, args = ARGS, tool = ROW.tool, flags = { connectors: true, "connectors.notion": true }, get, answer, expiresInMs = 5 * 60_000 }: Options = {}): LocalWorld {
  const world = twoSessions();
  const row = { ...ROW, ...over, tool, created_at: new Date(NOW - 60_000).toISOString(), expires_at: new Date(NOW + expiresInMs).toISOString() };
  const answered = () => answer === undefined && world.calls.some((c) => c.name === "connector_confirmations.answer");
  Object.assign(world.replies, {
    "feature_flags.get": { ok: true, item: { flags: Object.entries(flags).map(([name, on]) => ({ name, on })) } },
    "connector_auth_requests.list": listOf([]),
    "connector_confirmations.list": () => listOf(answered() ? [] : [row]),
    "connector_confirmations.get": get ?? { ok: true, item: { ...row, state: "waiting", arguments_json: JSON.stringify(args) } },
    "connector_confirmations.answer": answer ?? (({ answer: value }: Item) => ({ ok: true, item: { confirmation_id: ID, state: value === "approve" ? "approved" : "declined" } })),
  });
  return world;
}
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name);
const detail = () => one('[data-part="detail"]');
const part = (name: string) => textOf(one(`[data-part="${name}"]`, detail()));
const bellCount = () => textOf(one("[data-count]", one('.nd-header [data-nav="waiting"]')));

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(PAGE, confirming());
  await until(() => void part("contents"), 50_000);
  await openSettings();
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([["PC", 1280], ["スマートフォン", 360]])("%s の幅", (_name, width) => {
  beforeEach(() => widen(width));

  it("一覧の行から開くと、サービス・操作・宛先・中身が、送る値を省かずに出る", async () => {
    await openWorld("/approvals", confirming());
    const row = () => one(`[data-row="${KEY}"] a`);
    await settle(() => expect(textOf(row())).toContain("Notion への書き込み: ページを書き換える"));
    await press(row);
    await settle(() => expect(part("target")).toContain("acme-page-1"));
    expect(textOf(detail())).toContain("ページを書き換える (notion-update-page)");
    for (const text of ["replace_content", "1 行目\n2 行目", "設計", "公開", "3", "false"]) expect(one('[data-part="contents"]', detail()).textContent).toContain(text);
  });

  it.each([["行う", "approve", "「行う」と回答しました。送信は、この後に AI が行います"], ["行わない", "decline", "何も送信しません"]])("「%s」と答えると、一覧と件数から外れて詳細が閉じ、答えたことがシステムメッセージに出る", async (label, answer, notice) => {
    const world = confirming();
    await openWorld(PAGE, world);
    await settle(() => expect(bellCount()).toBe(String(OPEN.length + 1)));
    await settle(() => void button(label, detail()));
    await press(() => button(label, detail()), ["click"]);
    await settle(() => expect(textOf(one(`.nd-toast[data-message="${KEY}"]`))).toContain(notice));
    expect(all('[data-part="detail"]')).toEqual([]);
    expect(callsOf(world, "connector_confirmations.answer").map((c) => c.item)).toEqual([{ confirmation_id: ID, answer }]);
    await settle(() => expect(bellCount()).toBe(String(OPEN.length)));
    expect(all(`[data-row="${KEY}"]`)).toEqual([]);
  });
});

describe("書く先の接続のチーム", () => {
  const GROUPS = listOf([{ account_group: "default", name: "仕事" }, { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "副業" }]);
  const names = () => all("dt", detail()).map(textOf);
  const opened = async (row: Item) => {
    const world = confirming({ row });
    Object.assign(world.replies, { "account_groups.list": GROUPS });
    await openWorld(PAGE, world);
    await settle(() => void button("行う", detail()));
    // 枠がチームとアカウントグループを読み終えてから見る
    await settle(() => expect(callsOf(world, "account_groups.list")).not.toEqual([]));
  };

  it("チームの名前を出し、アカウントグループの名前は出さない", async () => {
    await opened({});
    await settle(() => expect(names()).toContain("チーム"));
    expect(textOf(detail())).toContain("acme-lab");
    expect(textOf(detail())).not.toContain("仕事");
    expect(names()).not.toContain("アカウントグループ");
  });

  it.each([["チームが決まっていない接続", { team_id: null, account_group: "any" }], ["team_id の無い前の版の API の応答", { team_id: undefined, account_group: "any" }]])("%s では、チームの行だけを出さず、答えられる", async (_name, row) => {
    await opened(row);
    expect(names()).not.toContain("チーム");
    expect(names()).toEqual(expect.arrayContaining(["サービス", "操作", "期限"]));
    expect(textOf(detail())).not.toContain("どのグループでも使う");
    expect(part("contents")).toContain("replace_content");
  });
});

describe("答えられないとき", () => {
  it("中身を読めなければ、答えのボタンを出さない", async () => {
    await openWorld(PAGE, confirming({ get: { ok: false, status: 404, reason: "not_found" } }));
    await settle(() => expect(textOf(detail())).toContain("期限が切れたか、回答済みです"));
    expect(all(".nd-answer-bar", detail())).toEqual([]);
  });

  it("答えが断られたら、済んだことにせず、次にすることを出す", async () => {
    await openWorld(PAGE, confirming({ answer: { ok: false, status: 409, reason: "state_mismatch" } }));
    await settle(() => void button("行う", detail()));
    await press(() => button("行う", detail()), ["click"]);
    await settle(() => expect(textOf(one('[role="alert"]', detail()))).toContain("会話でもう一度頼んでください"));
    expect(all('[data-part="answered-notice"]')).toEqual([]);
  });

  it("期限の切れた確認は、サーバーが返しても一覧と件数に出さない", async () => {
    await openWorld("/approvals", confirming({ expiresInMs: -1 }));
    await settle(() => expect(bellCount()).toBe(String(OPEN.length)));
    expect(all(`[data-row="${KEY}"]`)).toEqual([]);
  });
});

it("宛先の指定が無い値では、そのことを出す", async () => {
  await openWorld(PAGE, confirming({ tool: "notion-create-pages", args: { pages: [{ content: "本文" }] } }));
  await settle(() => expect(part("target")).toContain("宛先の指定がありません"));
  expect(part("contents")).toContain("本文");
});

it("自分で足したコネクタは、用意した種類のトグルが Off でも、送信先のホストと送る値をすべて出し、答えられる", async () => {
  const world = confirming({ row: { connector: "custom_a1", host: "mcp.example.com" }, tool: "create_issue", args: { title: "題", body: "本文", "": "名前の無い値" }, flags: { connectors: true, "connectors.custom": true } });
  await openWorld("/approvals", world);
  const row = () => one(`[data-row="${KEY}"] a`);
  await settle(() => expect(textOf(row())).toContain("mcp.example.com への書き込み: create_issue"));
  await press(row);
  await settle(() => expect(part("contents")).toContain("本文"));
  expect(textOf(detail())).toContain("送信先のホスト");
  for (const text of ["題", "名前の無い値"]) expect(part("contents")).toContain(text);
  expect(all('[data-part="target"]', detail())).toEqual([]);
  await press(() => button("行う", detail()), ["click"]);
  await settle(() => expect(callsOf(world, "connector_confirmations.answer").map((c) => c.item)).toEqual([{ confirmation_id: ID, answer: "approve" }]));
});

it("コネクタのトグルが Off の人は、確認を読まない", async () => {
  const world = confirming({ flags: { connectors: true, "connectors.notion": false } });
  await openWorld(FIRST, world);
  await talks("発言 1");
  await settle(() => expect(bellCount()).toBe(String(OPEN.length)));
  expect(callsOf(world, "connector_confirmations.list")).toEqual([]);
});
