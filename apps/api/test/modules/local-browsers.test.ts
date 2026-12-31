import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { describe, expect, it } from "vitest";
import { delegation, human, INC, MEMBER, OWNER, refusal, refusalAtLimit, uuid, world } from "./world.ts";

// 手元の Chrome の登録（docs/nd-factory/local-browser.md の「接続の保存」。#2206）の操作。振り分けと本物のハンドラーを偽の表の上で動かす

const AT = "2026-12-01T00:00:00.000Z";
const ME = human(OWNER);
const OTHER = human(MEMBER);
type Who = Parameters<ReturnType<typeof world>["call"]>[0];

// 拡張機能の公開鍵の形（P-256 の 65 バイトの base64url）の作り物
const keyOf = (n: number): string => `B${String(n).padStart(86, "A")}`;

const setup = ({ isOn = true } = {}) => {
  const w = world();
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "local_browser", on: isOn, updated_at: AT }));
  const create = (n = 1, who: Who = ME, over: object = {}) => w.call(who, "local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key: keyOf(n), ...over });
  return {
    w,
    create,
    created: async (n = 1): Promise<string> => String((await create(n)).item?.["local_browser_id"]),
    list: async (who: Who = ME) => (await w.read(who, "local_browsers.list", { limit: 100 })).items,
    update: (local_browser_id: string, over: object, who: Who = ME) => w.read(who, "local_browsers.update", { local_browser_id, version: 1, ...over }),
    report: (local_browser_id: string, state = "ready", who: Who = ME) => w.read(who, "local_browsers.report", { local_browser_id, state }),
    remove: (local_browser_id: string, who: Who = ME) => w.read(who, "local_browsers.delete", { local_browser_id }),
  };
};

describe("local_browsers", () => {
  it("登録した Chrome は、許したオリジンが無く、まだ使っていない形で一覧に出る", async () => {
    const s = setup();
    const created = await s.create();
    expect(created).toMatchObject({ ok: true, item: { name: "macOS の Chrome", os: "macos", public_key: keyOf(1), origins: [], last_used_at: null, version: 1 } });
    expect(await s.list()).toEqual([{ ...created.item, presence: "closed", chosen_connection_id: null }]);
  });

  it("名前と許したオリジンを、渡した項目だけ変える", async () => {
    const s = setup();
    const browser = await s.created();
    expect(await s.update(browser, { origins: ["https://staging.example.com", "http://localhost:3000"] })).toMatchObject({ ok: true, item: { name: "macOS の Chrome", version: 2 } });
    expect(await s.update(browser, { version: 2, name: "acme の Chrome" })).toMatchObject({ ok: true, item: { version: 3 } });
    expect(await s.list()).toMatchObject([{ name: "acme の Chrome", origins: ["https://staging.example.com", "http://localhost:3000"], version: 3 }]);
  });

  it("古い版の変更は断り、ほかで外したオリジンを戻さない", async () => {
    const s = setup();
    const browser = await s.created();
    await s.update(browser, { origins: [] });
    expect(await s.update(browser, { origins: ["https://staging.example.com"] })).toEqual(refusal(409, "version_mismatch"));
    expect(await s.list()).toMatchObject([{ origins: [] }]);
  });

  it("消すと一覧から無くなり、同じ拡張機能をもう一度登録できる", async () => {
    const s = setup();
    const browser = await s.created();
    expect(await s.remove(browser)).toMatchObject({ ok: true, item: { local_browser_id: browser } });
    expect(await s.list()).toEqual([]);
    expect(await s.create()).toMatchObject({ ok: true });
  });

  it("同じ拡張機能を 2 度登録しても 1 つのままで、消した後に残らない", async () => {
    const s = setup();
    const first = await s.create();
    expect((await s.create(1, ME, { name: "別の名前" })).item).toEqual(first.item);
    await s.remove(String(first.item?.["local_browser_id"]));
    expect(await s.list()).toEqual([]);
  });

  it("20 件を超えて登録できない", async () => {
    const s = setup();
    for (let n = 0; n < 20; n++) expect(await s.create(n)).toMatchObject({ ok: true });
    expect(await s.create(20)).toEqual(refusalAtLimit("local_browser_limit", { now: 20, limit: 20, unit: "items", reduce: "remove" }));
    expect(await s.list()).toHaveLength(20);
  });

  it.each([["https://example.com/path"], ["https://example.com:443"], ["https://EXAMPLE.com"], ["https://user@example.com"], ["chrome://settings"], ["*"]])("オリジンの形でない %s は断る", async (origin) => {
    const s = setup();
    expect(await s.update(await s.created(), { origins: [origin] })).toMatchObject(refusal(400, "item_invalid"));
  });

  it("公開鍵の形でない登録は断る", async () => {
    expect(await setup().create(1, ME, { public_key: "short" })).toMatchObject(refusal(400, "item_invalid"));
  });
});

describe("フロントを開いていることの知らせ", () => {
  it("知らせた状態が一覧に出て、知らせが 50 秒止まると、開いていないと出る", async () => {
    const s = setup();
    const browser = await s.created();
    for (const state of ["not_allowed", "in_use", "ready"]) {
      expect(await s.report(browser, state)).toEqual({ ok: true, item: { local_browser_id: browser, chosen: null } });
      expect(await s.list()).toMatchObject([{ presence: state }]);
    }
    s.w.now.ms += 49_999;
    expect(await s.list()).toMatchObject([{ presence: "ready" }]);
    s.w.now.ms += 1;
    expect(await s.list()).toMatchObject([{ presence: "closed" }]);
  });

  it("くり返し知らせても、登録の版は進まず、名前を変えられる", async () => {
    const s = setup();
    const browser = await s.created();
    await s.report(browser);
    await s.report(browser);
    expect(await s.update(browser, { name: "acme の Chrome" })).toMatchObject({ ok: true, item: { version: 2 } });
  });

  it("ほかの人の Chrome と、消した Chrome は 404、委任は 403 で断り、開いていることにしない", async () => {
    const s = setup();
    const browser = await s.created();
    expect(await s.report(browser, "ready", OTHER)).toEqual(refusal(404, "not_found"));
    expect(await s.report(browser, "ready", delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await s.list()).toMatchObject([{ presence: "closed" }]);
    await s.remove(browser);
    expect(await s.report(browser)).toEqual(refusal(404, "not_found"));
  });
});

describe("local_browsers の守り", () => {
  it("ほかの利用者には見えず、変えることも消すこともできない", async () => {
    const s = setup();
    const browser = await s.created();
    expect(await s.list(OTHER)).toEqual([]);
    expect(await s.update(browser, { name: "乗っ取り" }, OTHER)).toEqual(refusal(404, "not_found"));
    expect(await s.remove(browser, OTHER)).toEqual(refusal(404, "not_found"));
    expect(await s.list()).toMatchObject([{ local_browser_id: browser, name: "macOS の Chrome" }]);
  });

  it("委任（AI のエージェント）は書けず、一覧は在ることも見えない", async () => {
    const s = setup();
    const browser = await s.created();
    const agent = delegation(OWNER);
    for (const refused of [await s.create(2, agent), await s.update(browser, { origins: ["https://evil.example.com"] }, agent), await s.remove(browser, agent)]) {
      expect(refused).toMatchObject({ status: 403, reason: "human_only" });
    }
    expect(await s.w.read(agent, "local_browsers.list", {})).toEqual(refusal(404, "not_found"));
    expect(await s.list()).toMatchObject([{ local_browser_id: browser, origins: [] }]);
  });

  it("フィーチャートグル local_browser が Off の間は、どの操作も 404 feature_disabled で断り、何も書かない", async () => {
    const s = setup({ isOn: false });
    const browser = `lbr_${uuid(1)}`;
    const off = refusal(404, "feature_disabled");
    expect(await s.w.read(ME, "local_browsers.list", {})).toEqual(off);
    expect(await s.create()).toEqual(off);
    expect(await s.update(browser, { name: "acme の Chrome" })).toEqual(off);
    expect(await s.report(browser)).toEqual(off);
    expect(await s.remove(browser)).toEqual(off);
    expect(s.w.table.rows("users").filter((row) => /^(LOCAL_BROWSER|BROWSER_PRESENCE)#/.test(String(row["sk"])))).toEqual([]);
  });
});
