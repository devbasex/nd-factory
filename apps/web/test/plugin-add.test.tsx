import { itemReasonsOf } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { PLUGIN_BYTES_MAX, PLUGIN_PROBLEMS, PLUGINS_MAX } from "@nd-factory/contracts/plugins";
import { REQUEST_REASONS } from "@nd-factory/contracts/reasons";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { Locale } from "../src/i18n/locales.ts";
import { PluginAdd } from "../src/screens/me-plugin-add.tsx";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
import { click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// プラグインを追加するページの、断られた理由の文と、入力の読み取り（docs/nd-factory/plugins.md の「検索して追加するページ」）。通しは settings-app.test.tsx が見る

type Answer = { ok: true; item: unknown } | { ok: false; status: number; reason: string };
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const SHA = "a".repeat(40);
const FOLDER = { path: "skills/notes", name: "notes", kind: "skill", contents: [{ kind: "skill", name: "notes" }], secret_names: [], mcp_hosts: [], problem: null };
const CATALOG = { repository: "acme/skills", commit_sha: SHA, plugins: [FOLDER], omitted: 0 };

type ListAnswer = { ok: true; items: unknown[]; next_cursor: string | null } | { ok: false; status: number; reason: string };
const EMPTY: ListAnswer = { ok: true, items: [], next_cursor: null };
const entry = (n: number) => ({ source: "official", name: `listed-${n}`, title: { en: `listed-${n}`, ja: null }, description: { en: "", ja: null }, kind: "plugin", place: { repository: "acme/skills", path: `listed-${n}`, commit_sha: SHA } });

beforeEach(() => installLocks());
afterEach(unmountAll);

/** 答えを決めた作り物の API につないで描く。requestReason は、要求の全体を断る理由 */
function open({ locale = "ja", catalog = { ok: true, item: CATALOG }, official = EMPTY, create, requestReason, plugins = [], online = true, connectors = null }: { connectors?: ComponentProps<typeof PluginAdd>["connectors"]; plugins?: ComponentProps<typeof PluginAdd>["plugins"]; online?: boolean; locale?: Locale; catalog?: Answer; official?: ListAnswer; create?: Answer; requestReason?: string }) {
  const answers: Record<string, (item: Record<string, unknown>) => unknown> = { "plugin_catalog.get": () => catalog, "plugin_catalog.list": () => official, "plugins.create": () => create, "plugins.delete": () => ({ ok: true, item: {} }) };
  const sent: { name: string; item: Record<string, unknown> }[] = [];
  const client = {
    call: async (name: string, items: readonly Record<string, unknown>[]) => {
      sent.push({ name, item: items[0]! });
      const result = requestReason === undefined ? { ok: true, results: [answers[name]!(items[0]!)] } : { ok: false, status: 503, reason: requestReason };
      return { kind: "response", status: 200, result, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R14">;
  const io = {
    online: () => online,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const { host } = render(<PluginAdd client={client} io={io} plugins={plugins} connectors={connectors} />, createI18n(locale, "UTC", () => NOW));
  const read = (repository: string, folder = "") => {
    click(host.querySelector(".nd-menu-button"));
    click(host.querySelector("[data-menu-item]"));
    const [name, path] = host.querySelectorAll('[data-part="repository"] input');
    typeInto(name, repository);
    typeInto(path, folder);
    click(host.querySelector('button[type="submit"]'));
  };
  return { host, sent, read, alert: () => host.querySelector('[data-part="repository"] [role="alert"]')?.textContent ?? "", reads: () => sent.filter(({ name }) => name === "plugin_catalog.get").map(({ item }) => item) };
}

const reasonsOf = (name: string) => itemReasonsOf(OPERATIONS.find((op) => op.name === name)!);
const unknownText = (locale: Locale) => createI18n(locale, "UTC", () => NOW).t("errors.reason.unknown");
// 文字の種類で、その言語の文かを見る
const isIn = (locale: Locale, text: string) => /[ぁ-んァ-ヶ一-龠]/u.test(text) === (locale === "ja");

describe.each(["ja", "en"] as const)("断られた理由の文（%s）", (locale) => {
  it.each(reasonsOf("plugin_catalog.get").map(({ code, status }) => [code, status] as const))("中身を読むときの %s", async (reason, status) => {
    const page = open({ locale, catalog: { ok: false, status, reason } });
    page.read("acme/skills");
    await until(() => expect(page.alert()).not.toBe(""));
    expect(page.alert()).not.toBe(unknownText(locale));
    expect(isIn(locale, page.alert())).toBe(true);
  });

  it.each(reasonsOf("plugins.create").map(({ code, status }) => [code, status] as const))("追加するときの %s", async (reason, status) => {
    const page = open({ locale, create: { ok: false, status, reason } });
    page.read("acme/skills");
    await until(() => expect(page.host.querySelector("[data-folder]")).not.toBeNull());
    click(page.host.querySelector('[data-folder] button[data-variant="primary"]'));
    // 処理の途中という答えは、断りでなく、結果を確かめられない状態として出す
    const shown = () => (reason === "in_progress" ? page.host.querySelector('[data-folder] [role="status"]')?.textContent ?? "" : page.alert());
    await until(() => expect(shown()).not.toBe(""));
    expect(shown()).not.toBe(unknownText(locale));
    expect(isIn(locale, shown())).toBe(true);
  });

  it.each(REQUEST_REASONS.map(({ code }) => code).filter((code) => code !== "unauthorized" && code !== "session_ended"))("要求の全体を断る %s も、何かの文を出す", async (requestReason) => {
    const page = open({ locale, requestReason });
    page.read("acme/skills");
    await until(() => expect(page.alert()).not.toBe(""));
    expect(isIn(locale, page.alert())).toBe(true);
  });

  it.each(PLUGIN_PROBLEMS.map((problem) => [problem]))("読めたが追加できない %s は、理由を行に出し、「追加」を出さない", async (problem) => {
    const page = open({ locale, catalog: { ok: true, item: { ...CATALOG, plugins: [{ ...FOLDER, problem }] } } });
    page.read("acme/skills");
    await until(() => expect(page.host.querySelector(`[data-reason="${problem}"]`)).not.toBeNull());
    const text = page.host.querySelector(`[data-reason="${problem}"]`)!.textContent;
    expect(text).not.toContain(unknownText(locale));
    expect(isIn(locale, text)).toBe(true);
    expect(page.host.querySelector('[data-folder] button[data-variant="primary"]')).toBeNull();
  });

  it("件数と大きさの上限は、API の決まりと同じ数を出す", () => {
    const { t } = createI18n(locale, "UTC", () => NOW);
    expect(t("errors.reason.plugin_limit")).toContain(String(PLUGINS_MAX));
    expect(t("errors.reason.plugin_too_large")).toContain(`${PLUGIN_BYTES_MAX / 1024 / 1024} MB`);
  });
});

describe("リポジトリとフォルダの入力", () => {
  it.each([
    ["acme/skills", "", "acme/skills", ""],
    [" https://github.com/acme/skills.git ", "/skills/notes/", "acme/skills", "skills/notes"],
    ["https://github.com/acme/skills/", "", "acme/skills", ""],
  ])("%s と「%s」を読む", async (repository, folder, name, path) => {
    const page = open({});
    page.read(repository, folder);
    await until(() => expect(page.reads()).toEqual([{ repository: name, path }]));
  });

  it.each([
    ["acme", ""],
    ["https://example.com/acme/skills", ""],
    ["acme/skills", "../secrets"],
  ])("形の違う %s と「%s」は、送らずに欄の下で伝える", async (repository, folder) => {
    const page = open({});
    page.read(repository, folder);
    await until(() => expect(page.host.querySelector('input[aria-invalid="true"]')).not.toBeNull());
    expect(page.reads()).toEqual([]);
  });
});

it("上限を超えて出していないものがあれば、その数と、フォルダで絞ることを伝える", async () => {
  const page = open({ catalog: { ok: true, item: { ...CATALOG, omitted: 7 } } });
  page.read("acme/skills");
  await until(() => expect(page.host.querySelector('[data-part="omitted"]')?.textContent).toContain("7 件"));
});

describe("公式の一覧を読めないとき", () => {
  const notice = (host: HTMLElement) => host.querySelector('[data-part="unread"]');

  it.each(["ja", "en"] as const)("理由と「もう一度読む」を出し、見つからないとは言わない（%s）", async (locale) => {
    const { host } = open({ locale, official: { ok: false, status: 503, reason: "catalog_unavailable" } });
    await until(() => expect(notice(host)).not.toBeNull());
    expect(notice(host)!.textContent).not.toContain(unknownText(locale));
    expect(isIn(locale, notice(host)!.querySelector("p")!.textContent)).toBe(true);
    expect(host.querySelector('[data-part="nothing"]')).toBeNull();
  });

  it("中身を読む途中で GitHub の上限に当たったら、残りを読みに行かずに止まり、「もう一度読む」で続きから読む", async () => {
    const page = open({ official: { ok: true, items: Array.from({ length: 9 }, (_, n) => entry(n)), next_cursor: null }, catalog: { ok: false, status: 503, reason: "github_rate_limited" } });
    await until(() => expect(page.host.querySelectorAll("[data-offer]")).toHaveLength(2));
    click(page.host.querySelector('[data-group="official"] .nd-plugin-head button'));
    await until(() => expect(notice(page.host)).not.toBeNull());
    expect(page.host.querySelectorAll("[data-offer]")).toHaveLength(9);
    const stoppedAt = page.reads().length;
    expect(stoppedAt).toBeLessThan(9);
    click(notice(page.host)!.querySelector("button"));
    await until(() => expect(page.reads().length).toBeGreaterThan(stoppedAt));
  });
});

describe("中身が大きすぎて断られたとき", () => {
  const LARGE = refusedAtLimit("plugin_too_large", 30 * 1024 * 1024, PLUGIN_BYTES_MAX);
  const BARE: Answer = { ok: false, status: 409, reason: "plugin_too_large" };
  const official: ListAnswer = { ok: true, items: [entry(1)], next_cursor: null };

  it.each([
    ["値が付いていれば、今の値・上限・減らし方を理由の下に出す", LARGE, capacityWords(LARGE.capacity)],
    ["値が付いていなければ、理由の文だけを出す", BARE, undefined],
  ])("%s", async (_name, catalog, words) => {
    const page = open({ catalog, official });
    page.read("acme/skills");
    for (const place of ['[data-part="repository"]', '[data-offer="listed-1"]']) {
      await until(() => expect(page.host.querySelector(`${place} [data-reason="plugin_too_large"]`)).not.toBeNull());
      expect(capacityTextOf(page.host.querySelector(place)!)).toBe(words);
    }
  });
});

// 現状固定（#3399）
describe("追加のページの 1 行", () => {
  const CONTENTS = [{ kind: "skill", name: "notes" }, { kind: "skill", name: "memo" }, { kind: "hook", name: "Stop" }];
  const rich = { ...FOLDER, kind: "plugin", contents: CONTENTS, secret_names: ["EXAMPLE_KEY"], mcp_hosts: ["mcp.example.com"] };
  const PLUGIN_ID = "plg_01935b4e-7c2a-7d10-8f3e-00000000e001";
  const partsOf = (row: Element) => [...row.querySelectorAll("[data-part]")].map((part) => part.getAttribute("data-part"));

  it("追加すると「追加」が「元に戻す」に替わってフォーカスが移り、戻すと「追加」に戻る", async () => {
    const page = open({ create: { ok: true, item: { plugin_id: PLUGIN_ID } } });
    page.read("acme/skills");
    const row = () => page.host.querySelector("[data-folder]")!;
    const buttons = () => [...row().querySelectorAll("span.nd-plugin-kinds button")].map((button) => button.textContent);
    await until(() => expect(buttons()).toEqual(["追加"]));
    expect(row().querySelector(".nd-result")).toBeNull();
    const add = row().querySelector<HTMLButtonElement>('button[data-variant="primary"]')!;
    add.focus();
    click(add);
    await until(() => expect(buttons()).toEqual(["元に戻す"]));
    expect(row().querySelector(".nd-plugin-kinds .nd-result")!.textContent).toMatch(/^✓ /);
    expect(document.activeElement).toBe(row().querySelector("span.nd-plugin-kinds button"));
    expect(page.sent.find(({ name }) => name === "plugins.create")!.item).toMatchObject({ repository: "acme/skills", path: "skills/notes", commit_sha: SHA });
    click(document.activeElement);
    await until(() => expect(buttons()).toEqual(["追加"]));
    expect(page.sent.find(({ name }) => name === "plugins.delete")!.item).toMatchObject({ plugin_id: PLUGIN_ID });
  });

  it("種類ごとの数を出し、「中身を見る」で開いて閉じる", async () => {
    const page = open({ catalog: { ok: true, item: { ...CATALOG, plugins: [rich] } } });
    page.read("acme/skills");
    const row = () => page.host.querySelector("[data-folder]")!;
    await until(() => expect(partsOf(page.host.querySelector("[data-folder]") ?? page.host)).toEqual(["from", "counts"]));
    expect(row().querySelector('[data-part="counts"]')!.textContent).toMatch(/ 2 ・ .* 1/);
    const look = () => row().querySelector("button[aria-expanded]")!;
    expect([look().getAttribute("aria-expanded"), look().getAttribute("aria-controls")]).toEqual(["false", null]);
    click(look());
    expect(look().getAttribute("aria-expanded")).toBe("true");
    expect(row().querySelector('[data-part="look"]')!.id).toBe(look().getAttribute("aria-controls"));
    expect(partsOf(row())).toEqual(["from", "counts", "look", "contents", "secrets", "unasked", "claude-only"]);
    click(look());
    expect(partsOf(row())).toEqual(["from", "counts"]);
  });

  it("公式の一覧の行は、中身を読み終えるまで「追加」を出さず、読むと、中身に公式でも安全とは限らないことを添える", async () => {
    const page = open({ official: { ok: true, items: [{ ...entry(1), description: { en: "Listed", ja: "一覧の説明" } }], next_cursor: null }, catalog: { ok: true, item: { ...CATALOG, plugins: [{ ...rich, path: "listed-1" }] } } });
    const row = () => page.host.querySelector('[data-offer="listed-1"]')!;
    await until(() => expect(page.host.querySelector('[data-offer="listed-1"] button[data-variant="primary"]')).not.toBeNull());
    expect([row().querySelector("strong")!.textContent, row().querySelector('[data-part="description"]')!.textContent, row().querySelectorAll(".nd-badge").length]).toEqual(["listed-1", "一覧の説明", 1]);
    click(row().querySelector("button[aria-expanded]"));
    expect(partsOf(row())).toContain("not-safe");
  });
});

// 現状固定（#3424）
describe("追加のページの検索", () => {
  const search = (host: HTMLElement, word: string) => typeInto(host.querySelector('input[type="search"]'), word);
  const kindButton = (host: HTMLElement, n: number) => host.querySelectorAll('[role="group"] button')[n];
  const offers = (host: HTMLElement) => [...host.querySelectorAll("section[data-group]")].map((group) => [group.getAttribute("data-group"), ...[...group.querySelectorAll("[data-offer]")].map((row) => row.getAttribute("data-offer"))]);
  const listOf = (count: number): ListAnswer => ({ ok: true, items: Array.from({ length: count }, (_, n) => entry(n)), next_cursor: null });
  const own = [{ name: "mine", kind: "skill", repository: "acme/own", path: "mine", commit_sha: SHA }, { name: "listed-0", kind: "plugin", repository: "acme/skills", path: "listed-0", commit_sha: SHA }] as unknown as ComponentProps<typeof PluginAdd>["plugins"];

  it("まとまりごとに数件だけ出し、「すべて表示」か検索で残りも出す。一覧に無いものは、自分で足したもののまとまりに出す", async () => {
    const { host } = open({ official: listOf(4), plugins: own });
    await until(() => expect(offers(host)).toEqual([["official", "listed-0", "listed-1"], ["own", "mine"]]));
    search(host, "listed-3");
    expect(offers(host)).toEqual([["official", "listed-3"]]);
    search(host, "");
    click(host.querySelector('[data-group="official"] .nd-plugin-head button'));
    expect(offers(host)[0]).toHaveLength(5);
    expect(host.querySelector('[data-group="official"] .nd-plugin-head button')).toBeNull();
  });

  it("「Skills」は中身を確かめたものだけを出す", async () => {
    const skills = { ...CATALOG, plugins: [{ ...FOLDER, path: "listed-0" }, { ...FOLDER, path: "listed-1", kind: "plugin", contents: [{ kind: "hook", name: "Stop" }] }] };
    const { host } = open({ official: listOf(2), catalog: { ok: true, item: skills } });
    await until(() => expect(offers(host)).toHaveLength(1));
    click(kindButton(host, 2));
    await until(() => expect(offers(host)).toEqual([["official", "listed-0"]]));
    expect(host.querySelector('[data-part="checking"]')).toBeNull();
  });

  it("「Skills」で確かめ終えていなければ、確かめた数を出す", async () => {
    const { host } = open({ official: listOf(2), catalog: { ok: false, status: 503, reason: "github_rate_limited" } });
    await until(() => expect(offers(host)).toHaveLength(1));
    click(kindButton(host, 2));
    expect(offers(host)).toEqual([["official"]]);
    expect(host.querySelector('[data-part="checking"]')?.textContent).toMatch(/0.*2|2.*0/);
    expect(host.querySelector('[data-part="nothing"]')).toBeNull();
  });

  it("値で使うサービスの名前なら、シークレットの登録へ案内する。どこにも無ければ、その語が見つからないと出す", async () => {
    const { host } = open({ official: listOf(1) });
    await until(() => expect(offers(host)).toHaveLength(1));
    search(host, "amazon");
    expect(host.querySelector('[data-part="secret"] strong')?.textContent).toBe("AWS");
    expect(host.querySelector('[data-part="nothing"]')).toBeNull();
    search(host, " zzz ");
    expect(host.querySelector('[data-part="secret"]')).toBeNull();
    expect(host.querySelector('[data-part="nothing"]')?.textContent).toContain("「zzz」");
  });

  // 種類の宣言にまだ無い Slack も、作り物の種類で見る
  const typeOf = (id: string, name: string) => ({ id, name: { ja: name, en: name }, use: { ja: name, en: name } });
  const CONNECTED = { types: [typeOf("slack", "Slack"), typeOf("notion", "Notion")], rows: [], teams: [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" }], into: { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" }, read: { kind: "rows", failedAt: null }, action: { note: null, asked: null, busy: false }, at: null, nameOf: (id: string) => id, isConnected: () => false } as unknown as ComponentProps<typeof PluginAdd>["connectors"];
  const named = (name: string) => ({ ...entry(0), name, title: { en: name, ja: null } });

  it.each([
    ["slack", ["connectors", "official", "secret"]],
    ["aws", ["secret", "federation", "official"]],
    ["openai", ["secret", "official"]],
    ["gcloud", ["secret", "federation"]],
  ])("「%s」を探すと、使える方法が勧める順に並ぶ", async (word, order) => {
    const { host } = open({ official: { ok: true, items: ["slack", "aws", "openai"].map((name, n) => ({ ...named(name), place: { repository: "acme/skills", path: `listed-${n}`, commit_sha: SHA } })), next_cursor: null }, connectors: CONNECTED });
    await until(() => expect(host.querySelector('[data-group="official"]')).not.toBeNull());
    search(host, word);
    expect([...host.querySelectorAll('section[data-group], [data-part="secret"], [data-part="federation"]')].map((one) => one.getAttribute("data-group") ?? one.getAttribute("data-part"))).toEqual(order);
    expect(host.querySelector('[data-part="federation"] a')?.getAttribute("href") ?? "/projects").toBe("/projects");
  });

  // 現状固定テスト（#3930）
  it("読み終えて 1 つも無ければ、検索していない間は、無いとだけ出す。読んでいる間は言わない", async () => {
    const { host } = open({ official: listOf(0) });
    expect(host.querySelector('[data-part="nothing"]')).toBeNull();
    await until(() => expect(host.querySelector('[data-part="nothing"]')).not.toBeNull());
    expect(host.querySelector('[data-part="nothing"]')!.textContent).not.toContain("「");
    expect(host.querySelector("section[data-group]")).toBeNull();
  });

  it("つながらなければ、読まずにそう出し、見つからないとは言わない", async () => {
    const { host, sent } = open({ online: false });
    await until(() => expect(host.querySelector('p[role="status"]')).not.toBeNull());
    expect(host.querySelector('[data-part="nothing"]')).toBeNull();
    expect(sent).toEqual([]);
  });
});

it("コネクタを使えない人には、公式の一覧だけを探し、MCP Registry からは読まない（#3753）", async () => {
  const page = open({ official: { ok: true, items: [entry(1)], next_cursor: null } });
  await until(() => expect(page.host.textContent).toContain("listed-1"));
  typeInto(page.host.querySelector('input[type="search"]'), "weather");
  expect(page.sent.filter(({ name }) => name === "plugin_catalog.list").map(({ item }) => item["source"])).toEqual(["official"]);
  expect(page.sent.some(({ name }) => name === "plugins.create")).toBe(false);
});
