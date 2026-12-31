import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { FETCH_INTERVAL_MS } from "../../src/modules/plugins/catalog.ts";
import { fetchRegistry } from "../../src/modules/plugins/catalog-mcp-registry.ts";
import { memoryCopies } from "./memory-copies.ts";
import { human, INC, OWNER, refusal, world } from "./world.ts";

// 検索の元のうち MCP Registry（docs/nd-factory/plugin-catalog.md の「MCP Registry の写し」。#3753）

type Version = { name: string; version: string; updated: number; status?: string; isLatest?: boolean; title?: string; description?: string; remotes?: object[]; packages?: object[] };
const PAGE = 2;
const remote = (url: string, type = "streamable-http") => ({ type, url });
const server = (name: string, over: Partial<Version> = {}): Version => ({ name, version: "1.0.0", updated: 0, description: `about ${name}`, remotes: [remote(`https://${name.replace("/", ".")}.example.com/mcp`)], ...over });

/** 作り物の Registry。絞り込みと、削除したものの出し方は本物と同じにする（updated_since を付けたときだけ、削除したものも返す） */
function setup(listed: Version[]) {
  const registry = { listed, asked: [] as URL[], broken: null as ((url: URL) => Response | null) | null };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const shown = ({ name, version, title, description, remotes, packages, status = "active", isLatest = true }: Version) => ({ server: { name, version, title, description, remotes, packages }, _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest } } });
  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    registry.asked.push(url);
    const broken = registry.broken?.(url);
    if (broken) return broken;
    const one = /\/servers\/([^/]+)\/versions\/latest$/.exec(url.pathname);
    if (one !== null) {
      const latest = registry.listed.find(({ name, status, isLatest = true }) => name === decodeURIComponent(one[1]!) && isLatest && status !== "deleted");
      return latest === undefined ? json({ status: 404 }, 404) : json(shown(latest));
    }
    const since = url.searchParams.get("updated_since");
    const found = registry.listed
      .filter(({ updated, status, isLatest = true }) => (since === null ? status !== "deleted" : updated >= Date.parse(since)) && (url.searchParams.get("version") !== "latest" || isLatest))
      .sort((a, b) => (`${a.name}:${a.version}` < `${b.name}:${b.version}` ? -1 : 1));
    const from = Number(url.searchParams.get("cursor") ?? 0);
    return json({ servers: found.slice(from, from + PAGE).map(shown), metadata: from + PAGE < found.length ? { nextCursor: String(from + PAGE) } : {} });
  };
  const copies = memoryCopies();
  const lines: string[] = [];
  const state = { starts: 0, startFailure: null as Error | null };
  const startRegistryFetch = async () => {
    state.starts += 1;
    if (state.startFailure !== null) throw state.startFailure;
  };
  const w = world({ copies, startRegistryFetch, logSink: (line) => lines.push(line) });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "plugins", on: true, updated_at: "2026-12-01T00:00:00.000Z" } as never));
  const search = (item: object = {}) => w.read(human(OWNER), "plugin_catalog.list", { source: "mcp_registry", ...item });
  const names = async (item: object = {}) => (await search(item)).items.map((entry) => entry["name"]);
  /** 起こされた取得の関数の 1 回。pages は、時間切れの前に読めるページの数 */
  const run = async (pages = Infinity) => {
    let left = pages;
    const log = createLogger({ request_id: "req-2", fn: "test", endpoint: "event" }, (line) => lines.push(line));
    await fetchRegistry({ copies, log, clock: createClock(() => w.now.ms), remainingMs: () => (left-- > 0 ? 900_000 : 0), fetch: answer });
  };
  /** 1 時間後に、検索が取得を起こして、終わるまで */
  const nextFetch = async (pages?: number) => {
    w.now.ms += FETCH_INTERVAL_MS;
    await search();
    registry.asked = [];
    await run(pages);
  };
  return { w, registry, copies, lines, state, search, names, run, nextFetch, json };
}

describe("MCP Registry の一覧", () => {
  it("URL でつなぐものだけを、つなぐ先の URL と一緒に返す。パッケージだけのものと、つなぐ先の決まらないものは返さない", async () => {
    const at = setup([
      server("com.example/plain", { title: "Plain" }),
      server("com.example/two", { remotes: [remote("https://two.example.com/sse", "sse"), remote("https://two.example.com/mcp")] }),
      server("com.example/package", { remotes: undefined, packages: [{ registryType: "npm", identifier: "@acme/mcp" }] } as never),
      server("com.example/template", { remotes: [remote("https://{tenant}.example.com/mcp")] }),
      server("com.example/insecure", { remotes: [remote("http://insecure.example.com/mcp")] }),
    ]);
    await at.run();
    const entry = (name: string, title: string, url: string) => ({ source: "mcp_registry", name, title: { en: title, ja: null }, description: { en: `about ${name}`, ja: null }, kind: "connector", place: null, url });
    expect(await at.search()).toEqual({
      ok: true,
      items: [entry("com.example/plain", "Plain", "https://com.example.plain.example.com/mcp"), entry("com.example/two", "com.example/two", "https://two.example.com/mcp")],
      next_cursor: null,
    });
  });

  it("名前と用途で探せ、続きを読める", async () => {
    const at = setup([server("com.example/weather", { description: "Read a forecast" }), server("com.example/mail", { description: "Send a message" }), server("org.example/news")]);
    await at.run();
    expect(await at.names({ query: "FORECAST" })).toEqual(["com.example/weather"]);
    expect(await at.names({ query: "org.example" })).toEqual(["org.example/news"]);
    expect(await at.names({ query: "forecast message" })).toEqual([]);
    const first = (await at.search({ limit: 2 })) as unknown as { next_cursor: string };
    expect(await at.names({ limit: 2, cursor: first.next_cursor })).toEqual(["org.example/news"]);
  });
});

describe("取得を起こす検索", () => {
  it("並んだ検索でも 1 時間に 1 回だけ起こし、取得が終わるまでは前の写しを返す", async () => {
    const at = setup([server("com.example/a")]);
    expect(await at.search()).toEqual(refusal(503, "catalog_unavailable"));
    await at.run();
    at.w.now.ms += FETCH_INTERVAL_MS - 1;
    expect(await at.names()).toEqual(["com.example/a"]);
    expect(at.state.starts).toBe(1);
    at.w.now.ms += 1;
    expect(await Promise.all([at.names(), at.names(), at.names()])).toEqual([["com.example/a"], ["com.example/a"], ["com.example/a"]]);
    expect(at.state.starts).toBe(2);
    // 検索の中では Registry を読まない
    expect(at.registry.asked).toHaveLength(1);
  });

  it("取得を起こせなくても前の写しを返し、次の 1 時間まで起こし直さない", async () => {
    const at = setup([server("com.example/a")]);
    await at.run();
    at.state.startFailure = new Error("denied");
    expect(await at.names()).toEqual(["com.example/a"]);
    expect(await at.names()).toEqual(["com.example/a"]);
    expect(at.state.starts).toBe(1);
    expect(at.lines.filter((line) => line.includes("検索の元の取得を始められない"))).toHaveLength(1);
  });
});

describe("差の取得", () => {
  const T0 = (at: ReturnType<typeof setup>) => new Date(at.w.now.ms).toISOString();

  it("前の取得を始めた時刻より後に変わった分だけを読み、変わっていないものは前の写しから返し続ける", async () => {
    const at = setup([server("com.example/kept"), server("com.example/changed")]);
    const since = T0(at);
    await at.run();
    expect(at.registry.asked.map(({ searchParams }) => [searchParams.get("version"), searchParams.get("updated_since")])).toEqual([["latest", null]]);
    at.registry.listed = [server("com.example/kept"), server("com.example/changed", { updated: at.w.now.ms + 1, description: "renewed" }), server("com.example/new", { updated: at.w.now.ms + 1 })];
    await at.nextFetch();
    expect(at.registry.asked.map(({ searchParams }) => searchParams.get("updated_since"))).toEqual([since]);
    expect(await at.names()).toEqual(["com.example/changed", "com.example/kept", "com.example/new"]);
    expect(await at.names({ query: "renewed" })).toEqual(["com.example/changed"]);
  });

  it("deleted になったものと、URL でつなげなくなったものを、写しから除く", async () => {
    const at = setup([server("com.example/a"), server("com.example/gone"), server("com.example/packaged")]);
    await at.run();
    const updated = at.w.now.ms + 1;
    at.registry.listed = [server("com.example/a"), server("com.example/gone", { updated, status: "deleted" }), server("com.example/packaged", { updated, remotes: [] })];
    await at.nextFetch();
    expect(await at.names()).toEqual(["com.example/a"]);
  });

  it("最新の版だけが deleted になり、前の版が最新に戻ったら、戻った版のつなぐ先を返す", async () => {
    const at = setup([server("com.example/a", { version: "2.0.0", remotes: [remote("https://second.example.com/mcp")] })]);
    await at.run();
    // 戻った版の更新の時刻は変わらない（本物の Registry の動き）
    at.registry.listed = [server("com.example/a", { remotes: [remote("https://first.example.com/mcp")] }), server("com.example/a", { version: "2.0.0", updated: at.w.now.ms + 1, status: "deleted", isLatest: false })];
    await at.nextFetch();
    expect((await at.search()).items).toMatchObject([{ name: "com.example/a", url: "https://first.example.com/mcp" }]);
  });
});

describe("読めないとき", () => {
  const five = () => ["a", "b", "c", "d", "e"].map((name) => server(`com.example/${name}`));
  const pagesRead = (at: ReturnType<typeof setup>) => at.registry.asked.map(({ searchParams }) => searchParams.get("cursor"));

  it("時間が足りなければ、読めた分を残して終わり、次の取得が続きから読む", async () => {
    const at = setup(five());
    await at.run(1);
    expect(await at.search()).toEqual(refusal(503, "catalog_unavailable"));
    await at.nextFetch();
    expect(pagesRead(at)).toEqual(["2", "4"]);
    expect(await at.names()).toHaveLength(5);
  });

  it("続きから読み終えた後の差は、初めに取得を始めた時刻から読む", async () => {
    const at = setup(five());
    const started = new Date(at.w.now.ms).toISOString();
    await at.run(1);
    await at.nextFetch();
    await at.nextFetch();
    expect(at.registry.asked[0]!.searchParams.get("updated_since")).toBe(started);
  });

  it.each([
    ["断られた", (at: ReturnType<typeof setup>) => at.json({}, 400)],
    ["答えの形が違う", (at: ReturnType<typeof setup>) => at.json({ servers: "x" })],
  ])("前の写しを返し、読めるようになった次の取得で追いつく（%s）", async (_, answer) => {
    const at = setup(five());
    await at.run();
    at.registry.listed = [...five(), server("com.example/f", { updated: at.w.now.ms + 1 })];
    at.registry.broken = () => answer(at);
    await at.nextFetch();
    expect(await at.names()).toHaveLength(5);
    expect(at.lines.filter((line) => line.includes("検索の元を取得し終えていない"))).toHaveLength(1);
    at.registry.broken = null;
    await at.nextFetch();
    expect(await at.names()).toHaveLength(6);
  });

  it("続きの位置を断られたら、次の取得は初めから読む", async () => {
    const at = setup(five());
    await at.run(1);
    at.registry.broken = (url) => (url.searchParams.has("cursor") ? at.json({}, 400) : null);
    await at.nextFetch();
    at.registry.broken = null;
    await at.nextFetch();
    expect(pagesRead(at)).toEqual([null, "2", "4"]);
  });

  it("初めの取得で 1 件も無ければ、空の写しを置かない", async () => {
    const at = setup([]);
    await at.run();
    expect(await at.search()).toEqual(refusal(503, "catalog_unavailable"));
  });
});
