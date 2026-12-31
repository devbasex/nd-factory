import { GetObjectCommand, NoSuchKey, type PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createLogger } from "@nd-factory/core/log";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FETCH_INTERVAL_MS, readThroughCopy } from "../../src/modules/plugins/catalog.ts";
import { createCatalogCopies } from "../../src/modules/plugins/catalog-copies.ts";
import { type GithubApp, GithubContentsError } from "../../src/modules/projects/github-app.ts";
import { memoryCopies } from "./memory-copies.ts";
import { human, INC, OWNER, refusal, world } from "./world.ts";

// plugin_catalog.list と、検索の元の写し（docs/nd-factory/plugin-catalog.md。#2963）

const ME = human(OWNER);
const [HEAD, PINNED] = ["a".repeat(40), "b".repeat(40)];
const OFFICIAL = "anthropics/claude-plugins-official";
const inside = (name: string, over: object = {}) => ({ name, description: `about ${name}`, source: `./plugins/${name}`, ...over });
const LISTED = [
  inside("inside", { displayName: "Inside Kit" }),
  { name: "by-url", description: "Reviews Pull Requests", source: { source: "url", url: "https://github.com/acme/by-url.git", sha: PINNED } },
  { name: "by-subdir", description: "ＳＱＬ を書く", source: { source: "git-subdir", url: "acme/mono", path: "./tools/kit/", ref: "main", sha: PINNED } },
  { name: "by-github", source: { source: "github", repo: "acme/by-github", sha: PINNED } },
];
const EXCLUDED = [
  { name: "elsewhere", source: { source: "url", url: "https://gitlab.example.com/acme/x.git", sha: PINNED } },
  { name: "lookalike", source: { source: "url", url: "https://github.com.example.com/acme/x.git", sha: PINNED } },
  { name: "runs-command", source: { source: "command", command: "acme path", mode: "link" } },
  { name: "from-npm", source: { source: "npm", package: "acme" } },
  { name: "unpinned", source: { source: "github", repo: "acme/unpinned", ref: "main" } },
  { name: "escapes", source: "./../outside" },
  { name: "Not A Name", source: "./plugins/x" },
  inside("ndf"),
  // 一覧の側の中身が、選択の行に残せる長さを超えるもの
  inside("too-long", { skills: ["./".padEnd(5000, "x")] }),
];

function setup({ on = [] as string[] } = {}) {
  const hub = { plugins: [...LISTED, ...EXCLUDED] as unknown, failure: null as Error | null, fetches: 0 };
  const get = async (path: string): Promise<Readonly<Record<string, unknown>>> => {
    if (path === "") return { default_branch: "main" };
    if (path === "/branches/main") return { commit: { sha: HEAD } };
    if (path === `/contents/.claude-plugin/marketplace.json?ref=${HEAD}`) return { content: Buffer.from(JSON.stringify({ plugins: hub.plugins })).toString("base64") };
    throw new GithubContentsError("access");
  };
  const github = {
    publicContents: async (repository: string) => {
      expect(repository).toBe(OFFICIAL);
      hub.fetches += 1;
      if (hub.failure !== null) throw hub.failure;
      return { get };
    },
  } as unknown as GithubApp;
  const lines: string[] = [];
  const copies = memoryCopies();
  const w = world({ github, copies, logSink: (line) => lines.push(line) });
  for (const name of ["plugins", ...on]) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on: true, updated_at: "2026-12-01T00:00:00.000Z" } as never));
  const search = (item: object = {}) => w.read(ME, "plugin_catalog.list", { source: "official", ...item });
  const names = async (item: object = {}) => (await search(item)).items.map((entry) => entry["name"]);
  return { w, hub, copies, lines, search, names };
}

describe("公式の一覧", () => {
  it("足せるものだけを、入れる所（リポジトリ・パス・SHA）と一緒に、名前の順に返す", async () => {
    const at = setup();
    const entry = (name: string, place: object, title: string, description: string) => ({ source: "official", name, title: { en: title, ja: null }, description: { en: description, ja: null }, kind: "plugin", place, url: null });
    expect(await at.search()).toEqual({
      ok: true,
      items: [
        entry("by-github", { repository: "acme/by-github", path: "", commit_sha: PINNED }, "by-github", ""),
        entry("by-subdir", { repository: "acme/mono", path: "tools/kit", commit_sha: PINNED }, "by-subdir", "ＳＱＬ を書く"),
        entry("by-url", { repository: "acme/by-url", path: "", commit_sha: PINNED }, "by-url", "Reviews Pull Requests"),
        // 一覧のリポジトリの中のものは、一覧を読んだコミットに固定する
        entry("inside", { repository: OFFICIAL, path: "plugins/inside", commit_sha: HEAD }, "Inside Kit", "about inside"),
      ],
      next_cursor: null,
    });
  });

  it("空白で区切った語がすべて名前か用途にあるものを、大文字小文字と全角半角を分けずに探す。種類で絞れ、続きを読める", async () => {
    const at = setup();
    expect(await at.names({ query: " requests  REVIEWS " })).toEqual(["by-url"]);
    expect(await at.names({ query: "sql" })).toEqual(["by-subdir"]);
    expect(await at.names({ query: "requests sql" })).toEqual([]);
    expect(await at.names({ kind: "connector" })).toEqual([]);
    const first = await at.search({ limit: 3 });
    expect(await at.names({ limit: 3, cursor: (first as unknown as { next_cursor: string }).next_cursor })).toEqual(["inside"]);
  });

  it("1 時間に 1 回までしか取得しない。過ぎた後の検索が取得し直す", async () => {
    const at = setup();
    await at.search();
    at.hub.plugins = [inside("newer")];
    at.w.now.ms += FETCH_INTERVAL_MS - 1;
    expect(await at.names()).toHaveLength(LISTED.length);
    expect(at.hub.fetches).toBe(1);
    at.w.now.ms += 1;
    expect(await at.names()).toEqual(["newer"]);
    expect(await at.names()).toEqual(["newer"]);
    expect(at.hub.fetches).toBe(2);
  });

  it("並んだ検索のうち 1 つだけが取得する", async () => {
    const at = setup();
    await at.search();
    at.w.now.ms += FETCH_INTERVAL_MS;
    const answers = await Promise.all([at.names(), at.names(), at.names()]);
    expect(answers.map((each) => each.length)).toEqual([4, 4, 4]);
    expect(at.hub.fetches).toBe(2);
  });

  it.each([
    ["GitHub に届かない", (hub: ReturnType<typeof setup>["hub"]) => void (hub.failure = new Error("unreachable"))],
    ["GitHub の呼び出しの上限", (hub: ReturnType<typeof setup>["hub"]) => void (hub.failure = new GithubContentsError("rate"))],
    ["一覧の形が違う", (hub: ReturnType<typeof setup>["hub"]) => void (hub.plugins = "x")],
    ["足せるものが 1 件も無い", (hub: ReturnType<typeof setup>["hub"]) => void (hub.plugins = EXCLUDED)],
  ])("一覧を読めない間は、前の写しを返し、次の 1 時間まで取得し直さない（%s）", async (_, breakIt) => {
    const at = setup();
    const before = await at.search();
    breakIt(at.hub);
    at.w.now.ms += FETCH_INTERVAL_MS;
    expect(await at.search()).toEqual(before);
    expect(await at.search()).toEqual(before);
    expect(at.hub.fetches).toBe(2);
    expect(at.lines.filter((line) => line.includes("検索の元を取得できない"))).toHaveLength(1);
  });

  it("前の写しも無ければ 503 catalog_unavailable で断り、読めるようになった次の取得から返す", async () => {
    const at = setup();
    at.hub.failure = new Error("unreachable");
    expect(await at.search()).toEqual(refusal(503, "catalog_unavailable"));
    at.hub.failure = null;
    at.w.now.ms += FETCH_INTERVAL_MS;
    expect(await at.names()).toHaveLength(LISTED.length);
  });

  it("壊れた写しは、無いものとして取得し直す", async () => {
    const at = setup();
    at.copies.texts.set("official", { text: "{", tag: "broken" });
    expect(await at.names()).toHaveLength(LISTED.length);
  });

  it("前の版が置いた、url の無い写しを読める", async () => {
    const at = setup();
    await at.search();
    const { text, tag } = at.copies.texts.get("official")!;
    at.copies.texts.set("official", { text: text.replaceAll(',"url":null', ""), tag });
    expect((await at.search()).items).toMatchObject(LISTED.map(() => ({ url: null })));
    expect(at.hub.fetches).toBe(1);
  });

  it("検索の語を、操作の記録にもログにも残さない", async () => {
    const at = setup();
    await at.search({ query: "acme-private-word" });
    expect(JSON.stringify([at.w.table.rows("audit"), at.lines])).not.toContain("acme-private-word");
  });
});

describe("コネクタの宣言", () => {
  it("本人に出せる種類だけを返し、まだ出せない種類は返さない。GitHub は読まない", async () => {
    // Figma のトグルは既定で On、Notion は Off
    const off = setup({ on: ["connectors"] });
    expect(await off.names({ source: "connectors" })).toEqual(["figma"]);
    const at = setup({ on: ["connectors", "connectors.notion"] });
    expect((await at.search({ source: "connectors", query: "ページ" })).items).toMatchObject([{ source: "connectors", name: "notion", kind: "connector", title: { ja: "Notion" }, place: null }]);
    expect(at.hub.fetches).toBe(0);
  });
});

describe("取得を待つ長さ", () => {
  afterEach(() => void vi.useRealTimers());

  it("取得が終わらなければ、関数の期限の前に諦めて前の写しを返す", async () => {
    vi.useFakeTimers();
    const copies = memoryCopies();
    const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {});
    const entry = { source: "official", name: "kept", title: { en: "kept", ja: null }, description: { en: "", ja: null }, kind: "plugin", place: null, url: null } as const;
    await readThroughCopy({ copies, log, nowMs: 0 }, "official", async () => [entry]);
    const answer = readThroughCopy({ copies, log, nowMs: FETCH_INTERVAL_MS }, "official", () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(9000);
    expect(await answer).toEqual([entry]);
  });
});

describe("createCatalogCopies", () => {
  const failure = (status: number) => new S3ServiceException({ name: "Refused", $fault: "client", $metadata: { httpStatusCode: status } });
  const storeOf = (answer: (command: GetObjectCommand | PutObjectCommand) => unknown) => {
    const sent: object[] = [];
    const send = async (command: GetObjectCommand | PutObjectCommand) => {
      sent.push(command.input);
      return answer(command);
    };
    return { sent, store: createCatalogCopies({ send } as never, "amzn-s3-demo-bucket") };
  };

  it("読んだ版を条件に置き、まだ無ければ、無いことを条件にする", async () => {
    const { sent, store } = storeOf((command) => (command instanceof GetObjectCommand ? { ETag: "v1", Body: { transformToString: async () => "{}" } } : { ETag: "v2" }));
    expect(await store.read("official")).toEqual({ text: "{}", tag: "v1" });
    expect(await store.replace("official", "{}", "v1")).toBe("v2");
    await store.replace("official", "{}", null);
    expect(sent).toMatchObject([{ Key: "official.json" }, { Key: "official.json", IfMatch: "v1" }, { IfNoneMatch: "*" }]);
  });

  it("1 行ずつ読むときは、流れの切れ目が行や文字の途中でも、元の行に戻す", async () => {
    const bytes = Buffer.from("一行目\n{\"name\":\"二\"}\n三");
    const { store } = storeOf(() => ({ ETag: "v1", Body: (async function* () { for (let at = 0; at < bytes.length; at += 4) yield bytes.subarray(at, at + 4); })() }));
    const { lines, tag } = (await store.readLines("mcp_registry"))!;
    const read: string[] = [];
    for await (const line of lines) read.push(line);
    expect(read).toEqual(["一行目", '{"name":"二"}', "三"]);
    expect(tag).toBe("v1");
  });

  it("写しが無いときと、条件が外れたときは null にし、ほかの失敗は投げる", async () => {
    expect(await storeOf(() => { throw new NoSuchKey({ message: "none", $metadata: {} }); }).store.read("official")).toBeNull();
    for (const status of [409, 412]) expect(await storeOf(() => { throw failure(status); }).store.replace("official", "{}", "v1")).toBeNull();
    const denied = storeOf(() => { throw failure(403); }).store;
    await expect(denied.read("official")).rejects.toThrow();
    await expect(denied.replace("official", "{}", "v1")).rejects.toThrow();
  });
});
