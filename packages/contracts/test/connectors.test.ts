import { describe, expect, it } from "vitest";
import type { z } from "zod";
import connectorsFlag from "../data/feature-flags/connectors.json" with { type: "json" };
import googleFlag from "../data/feature-flags/connectors.google_workspace.json" with { type: "json" };
import { cookiesOf } from "../src/connector-login.ts";
import { CONNECTORS, connectors, connectorsOn, connectorToolOf, customConnectorOf, customConnectorsOn, isConnectorEndpoint, type OauthConnector } from "../src/connectors.ts";
import { FEATURE_DISABLED, FEATURE_FLAG_NAMES } from "../src/feature-flags.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { readRow, writeRow } from "../src/row-codec.ts";
import { CONNECTOR_ROWS } from "../src/rows/connectors.ts";
import { ROW_CASES } from "./fixtures/rows.ts";

// コネクタの種類の宣言と、表 connectors の行の形（docs/nd-factory/connectors.md の「種類の宣言」「保管と更新」）

const notion = CONNECTORS.find((one) => one.id === "notion") as OauthConnector;

describe("種類の宣言", () => {
  it("宣言にある道具だけを、読む・書くの区別と一緒に返す", () => {
    expect(connectorToolOf(notion, "notion-search")).toMatchObject({ name: "notion-search", access: "read" });
    expect(connectorToolOf(notion, "notion-update-page")).toMatchObject({ name: "notion-update-page", access: "write", target: "page_id" });
    // 相手の MCP サーバーにあっても、宣言に無い道具は無いものとして扱う
    for (const name of ["notion-delete-pages", "notion-Search", "", "constructor"]) expect(connectorToolOf(notion, name)).toBeNull();
  });

  it("宣言にある URL だけを、送ってよい先とする。本人のブラウザーが開く許可のページへは送らない", () => {
    for (const { use, url } of notion.endpoints) expect(isConnectorEndpoint(notion, url), use).toBe(use !== "authorize");
    expect(isConnectorEndpoint(notion, "HTTPS://MCP.NOTION.COM:443/mcp")).toBe(true);
  });

  it.each([
    "http://mcp.notion.com/mcp",
    "https://mcp.notion.com/",
    "https://mcp.notion.com/mcp/",
    "https://mcp.notion.com/mcp/../admin",
    "https://mcp.notion.com:8443/mcp",
    "https://mcp.notion.com/mcp?to=https://example.com",
    "https://mcp.notion.com.example.com/mcp",
    "https://mcp.notion.com@example.com/mcp",
    "https://user:pass@mcp.notion.com/mcp",
    "https://example.com/mcp",
    "/mcp",
    "",
  ])("宣言に無い URL %j を断る", (url) => {
    expect(isConnectorEndpoint(notion, url)).toBe(false);
  });

  it.each<[string, (one: OauthConnector) => unknown]>([
    ["https でない URL", (one) => ({ ...one, endpoints: [{ use: "mcp", url: "http://mcp.notion.com/mcp" }] })],
    ["重なる道具", (one) => ({ ...one, tools: [...one.tools, { ...one.tools[0], access: "write" }] })],
    ["読む・書くの区別の無い道具", (one) => ({ ...one, tools: [{ ...one.tools[0], access: undefined }] })],
    ["ほかの種類のトグル", (one) => ({ ...one, flag: "connectors" })],
    ["定義に無いトグル", (one) => ({ ...one, id: "example", flag: "connectors.example" })],
    ["許可のページの URL の無い OAuth の型", (one) => ({ ...one, endpoints: one.endpoints.filter(({ use }) => use !== "authorize") })],
    ["登録の URL の無い自動の登録", (one) => ({ ...one, endpoints: one.endpoints.filter(({ use }) => use !== "register") })],
    ["MCP サーバーも REST API の送り先も無い道具", (one) => ({ ...one, endpoints: one.endpoints.filter(({ use }) => use !== "mcp") })],
    ["送る MCP サーバーの分からない道具", (one) => ({ ...one, tools: [{ ...one.tools[0], server: "docs" }] })],
    ["会社を見分けるのに、チームのアプリを使わない", (one) => ({ ...one, company_claim: "hd", scopes: { read: ["openid"], write: ["openid"] } })],
    ["会社を見分けるのに、書くときに ID token を受ける権限を求めない", (one) => ({ ...one, app: "team", company_claim: "hd", scopes: { read: ["openid"], write: [] } })],
    ["知らない欄", (one) => ({ ...one, client_secret: "example" })],
  ])("%sのある宣言は読めない", (_name, broken) => {
    expect(connectors.safeParse([notion]).success).toBe(true);
    expect(connectors.safeParse([broken(notion)]).success).toBe(false);
  });

  const login = {
    id: "notion",
    name: notion.name,
    use: notion.use,
    type: "login",
    origin: "https://hr.example.com",
    tools: [{ name: "list", access: "read", label: { ja: "見る", en: "List" }, description: "List my records", input_schema: { type: "object" } }],
    flag: "connectors.notion",
  };
  it("ログインの型は、アプリの登録と URL の一覧を持たずに読める", () => {
    expect(connectors.safeParse([login]).success).toBe(true);
  });

  it.each([
    ["オリジンの無い", { origin: undefined }],
    ["https でないオリジン", { origin: "http://hr.example.com" }],
    ["パスの付いたオリジン", { origin: "https://hr.example.com/login" }],
    ["引数の形の無い道具", { tools: [{ ...login.tools[0], input_schema: undefined }] }],
    ["アプリの登録の欄", { app: "auto" }],
    ["ほかの種類のトグル", { flag: "connectors" }],
  ])("ログインの型で、%sのある宣言は読めない", (_name, over) => {
    expect(connectors.safeParse([{ ...login, ...over }]).success).toBe(false);
  });

  it.each<[string, (tool: OauthConnector["tools"][number]) => unknown]>([
    ["書く道具", (tool) => ({ ...tool, access: "write" })],
    ["必ず渡すとは限らない値を URL に入れる道具", (tool) => ({ ...tool, rest: { ...tool.rest, input_schema: { ...tool.rest!.input_schema, required: [] } } })],
    ["https でない URL の道具", (tool) => ({ ...tool, rest: { ...tool.rest, url: "http://api.figma.com/v1/files/{file_key}" } })],
  ])("REST API の種類に、%sは宣言できない", (_name, broken) => {
    const figma = CONNECTORS.find((one): one is OauthConnector => one.id === "figma")!;
    expect(connectors.safeParse([figma]).success).toBe(true);
    expect(connectors.safeParse([{ ...figma, tools: [broken(figma.tools[0]!)] }]).success).toBe(false);
  });

  it("id の重なる宣言は読めない", () => {
    expect(connectors.safeParse([notion, notion]).success).toBe(false);
  });
});

describe("ログインの型の Cookie", () => {
  it("サービスのオリジンへ送られるものだけを残し、認証の側と、隣や下のホストのものは残さない", () => {
    const cookie = (domain: string) => ({ name: domain, value: "v", domain, path: "/", expires: -1, httpOnly: true, secure: true });
    const kept = ["hr.example.com", ".hr.example.com", ".example.com", "HR.example.com"];
    const dropped = [".google.com", "example.com", "accounts.google.com", "pay.example.com", "a.hr.example.com", "xhr.example.com", "r.example.com"];
    expect(cookiesOf("https://hr.example.com", [...kept, ...dropped].map(cookie)).map(({ name }) => name)).toEqual(kept);
  });
});

describe("トグル", () => {
  const ids = (...on: string[]) => connectorsOn(new Map(FEATURE_FLAG_NAMES.map((name) => [name, on.includes(name)]))).map((one) => one.id);

  it("全体と種類の両方のトグルが On のときだけ、その種類を出す", () => {
    expect(ids("connectors", "connectors.notion")).toEqual(["notion"]);
    expect(ids("connectors")).toEqual([]);
    expect(ids("connectors.notion")).toEqual([]);
    expect(connectorsOn(new Map())).toEqual([]);
  });

  it("自分で足したコネクタも、全体と専用の両方のトグルが On のときだけ使える", () => {
    const isOn = (...on: string[]) => customConnectorsOn(new Map(on.map((name) => [name, true])));
    expect([isOn("connectors", "connectors.custom"), isOn("connectors"), isOn("connectors.custom")]).toEqual([true, false, false]);
  });

  it("コネクタの操作は、どれも Off の間に断る理由を持つ", () => {
    const open = OPERATIONS.filter(({ name }) => /(?:^|\.)(?:connector|connections\.)/.test(name)).filter(({ reasons }) => !reasons.some(({ code }) => code === FEATURE_DISABLED.code));
    expect(open.map(({ name }) => name)).toEqual([]);
  });
});

describe("表 connectors の行", () => {
  it("有効か・使う範囲の列が無い、前からある接続の行を、列の無いまま読む", () => {
    const { codec } = CONNECTOR_ROWS.find((spec) => spec.name === "connector_connection")!;
    const { enabled: _enabled, scope: _scope, ...before } = ROW_CASES["connector_connection"]!.sample;
    const read = readRow(codec, writeRow(codec, before));
    expect(read).toMatchObject({ ok: true, row: before });
    expect(read.ok && ["enabled", "scope"].filter((name) => name in (read.row as object))).toEqual([]);
  });

  describe("自分で足したコネクタの宣言", () => {
    const { codec } = CONNECTOR_ROWS.find((spec) => spec.name === "connector_connection")!;
    const { sample } = ROW_CASES["connector_connection"]!;
    const url = "https://mcp.example.com/mcp";
    const tools = [{ name: "find", access: "read" }, { name: "post", access: "write" }];
    const saved = tools.map(({ name }) => ({ name, description: name, input_schema: { type: "object" } }));
    const rowOf = (over: object = {}) => ({ ...sample, connector: "custom_a1", custom: { url, tools }, tools: saved, ...over });
    const isReadable = (row: object) => codec.latest.schema.safeParse({ ...row, schema_version: 2 }).success;

    it("書いた宣言を同じ形で読み、送る先を本人が入れた URL だけにする", () => {
      const read = readRow(codec, writeRow(codec, rowOf()));
      expect(read).toMatchObject({ ok: true, row: { custom: { url, tools } } });
      const connector = customConnectorOf(rowOf() as Parameters<typeof customConnectorOf>[0])!;
      expect(connector).toMatchObject({ id: "custom_a1", name: { ja: "mcp.example.com" }, tools });
      expect([url, "https://mcp.example.com/other"].map((one) => isConnectorEndpoint(connector, one))).toEqual([true, false]);
    });

    it("相手から見つけた許可の先へも送れる。道具を認めていない宣言は、道具を 1 つも持たない", () => {
      const authorization = { issuer: "https://auth.example.com", token_url: "https://auth.example.com/token", revoke_url: "https://auth.example.com/revoke" };
      const row = rowOf({ custom: { url, tools: [], authorization } });
      expect(readRow(codec, writeRow(codec, row))).toMatchObject({ ok: true, row });
      const connector = customConnectorOf(row as Parameters<typeof customConnectorOf>[0])!;
      expect(connector).toMatchObject({ tools: [], issuer: authorization.issuer });
      expect([authorization.token_url, authorization.revoke_url, "https://auth.example.com/other"].map((one) => isConnectorEndpoint(connector, one))).toEqual([true, true, false]);
    });

    it.each<[string, object]>([
      ["https でない token の URL", { custom: { url, tools, authorization: { issuer: "https://auth.example.com", token_url: "http://auth.example.com/token" } } }],
      ["https でない URL", { custom: { url: "http://mcp.example.com/mcp", tools } }],
      ["443 番でない URL", { custom: { url: "https://mcp.example.com:8443/mcp", tools } }],
      ["認証の欄を持つ URL", { custom: { url: "https://user:pass@mcp.example.com/mcp", tools } }],
      ["説明を保存していない道具", { tools: saved.slice(1) }],
      ["用意した種類の ID", { connector: "notion" }],
      ["宣言の無い、自分で足したコネクタの ID", { custom: undefined }],
    ])("%sの行は受けない", (_name, over) => {
      expect([isReadable(rowOf()), isReadable(rowOf(over))]).toEqual([true, false]);
    });
  });

  it.each(CONNECTOR_ROWS.map((spec) => [spec.name, spec] as const))("%s: 書いた行を同じ形で読み、並びの鍵がその行の種類だけに当たる", (name, { codec }) => {
    const row = codec.latest.schema.parse(ROW_CASES[name]!.sample);
    expect(row).toEqual(ROW_CASES[name]!.sample);
    const written = writeRow(codec, row);
    expect(readRow(codec, written)).toMatchObject({ ok: true, row });
    expect(CONNECTOR_ROWS.filter((spec) => spec.skPattern!.test(String(written["sk"]))).map((spec) => spec.name)).toEqual([name]);
  });

  it("上書きの行だけが、書き換えを照らす version を持つ", () => {
    for (const { codec, writes } of CONNECTOR_ROWS) expect("version" in (codec.latest.schema as z.ZodObject).shape).toBe(writes === "overwrite");
  });

  it("接続・アプリの登録・証明の行に token・秘密・証明の値を足して書いても、保存する行に残らない", () => {
    const leaked = { access_token: "example-token", refresh_token: "example-token", client_secret: "example-token", proof: "example-token" };
    for (const name of ["connector_connection", "connector_app", "connector_proof"]) {
      const { codec } = CONNECTOR_ROWS.find((spec) => spec.name === name)!;
      expect(JSON.stringify(writeRow(codec, { ...ROW_CASES[name]!.sample, ...leaked }))).not.toContain("example-token");
    }
  });
});

describe("会社の取り違えを止め終えるまで Off にするトグル（#4088）", () => {
  it("connectors は、既定が Off", () => {
    expect(connectorsFlag.defaultValue).toBe(false);
  });

  it("connectors.google_workspace は、既定が Off で、手元の中継の反映まで On にしない理由を持つ", () => {
    expect(googleFlag).toMatchObject({ defaultValue: false, offReason: "`connectors.google_workspace` は、順の 7（手元の中継）の反映まで、利用者に On にしない。" });
  });
});
