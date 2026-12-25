import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { type Connector, CONNECTORS, connectors, connectorsOn, connectorToolOf, isConnectorEndpoint } from "../src/connectors.ts";
import { FEATURE_DISABLED, FEATURE_FLAG_NAMES } from "../src/feature-flags.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { readRow, writeRow } from "../src/row-codec.ts";
import { CONNECTOR_ROWS } from "../src/rows/connectors.ts";
import { TABLES } from "../src/tables.ts";
import { AT, id, INC } from "./fixtures/rows.ts";

// コネクタの種類の宣言と、表 connectors の行の形（docs/nd-factory/connectors.md の「種類の宣言」「保管と更新」）

const notion = CONNECTORS.find((one) => one.id === "notion")!;

describe("種類の宣言", () => {
  it("宣言にある道具だけを、読む・書くの区別と一緒に返す", () => {
    expect(connectorToolOf(notion, "notion-search")).toEqual({ name: "notion-search", access: "read" });
    expect(connectorToolOf(notion, "notion-update-page")).toEqual({ name: "notion-update-page", access: "write" });
    // 相手の MCP サーバーにあっても、宣言に無い道具は無いものとして扱う
    for (const name of ["notion-delete-pages", "notion-Search", "", "constructor"]) expect(connectorToolOf(notion, name)).toBeNull();
  });

  it("宣言にある URL だけを、送ってよい先とする", () => {
    for (const { url } of notion.endpoints) expect(isConnectorEndpoint(notion, url)).toBe(true);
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

  it.each<[string, (one: Connector) => unknown]>([
    ["https でない URL", (one) => ({ ...one, endpoints: [{ use: "mcp", url: "http://mcp.notion.com/mcp" }] })],
    ["重なる道具", (one) => ({ ...one, tools: [...one.tools, { name: "notion-search", access: "write" }] })],
    ["読む・書くの区別の無い道具", (one) => ({ ...one, tools: [{ name: "notion-search" }] })],
    ["ほかの種類のトグル", (one) => ({ ...one, flag: "connectors" })],
    ["定義に無いトグル", (one) => ({ ...one, id: "example", flag: "connectors.example" })],
    ["知らない欄", (one) => ({ ...one, client_secret: "example" })],
  ])("%sのある宣言は読めない", (_name, broken) => {
    expect(connectors.safeParse([notion]).success).toBe(true);
    expect(connectors.safeParse([broken(notion)]).success).toBe(false);
  });

  it("id の重なる宣言は読めない", () => {
    expect(connectors.safeParse([notion, notion]).success).toBe(false);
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

  it("コネクタの操作は、どれも Off の間に断る理由を持つ", () => {
    const open = OPERATIONS.filter(({ name }) => /(?:^|\.)connector/.test(name)).filter(({ reasons }) => !reasons.some(({ code }) => code === FEATURE_DISABLED.code));
    expect(open.map(({ name }) => name)).toEqual([]);
  });
});

const base = { schema_version: 1, incarnation: INC };
const TEAM = id("team", 1);
const USR = id("usr", 1);
const CIPHERTEXT = new Uint8Array([1, 2, 3]);
const SAMPLES: Readonly<Record<string, Record<string, unknown>>> = {
  connector_connection: { ...base, version: 1, connection_id: id("cnn", 1), holder_id: USR, connector: "notion", app: { kind: "auto", client_id: "client-1" }, access: "read", state: "connected", tools: [{ name: "notion-search", description: "Search", input_schema: { type: "object" }, changed: { description: "New", input_schema: {} } }], tools_read_at: AT, connected_at: AT, updated_at: AT },
  connector_value: { ...base, version: 1, target_id: id("cnn", 1), holder_id: USR, ciphertext: CIPHERTEXT, token_expires_at: AT, refresh_started_at: AT, refresh_retried: true, updated_at: AT },
  connector_app: { ...base, version: 1, app_id: id("cap", 1), holder_id: TEAM, connector: "slack", client_id: "client-1", updated_by: USR, updated_at: AT },
  connector_limit: { ...base, version: 1, holder_id: TEAM, connector: "slack", limit: "read_only", updated_by: USR, updated_at: AT },
  connector_confirmation: { ...base, version: 1, confirmation_id: id("cnf", 1), holder_id: USR, connection_id: id("cnn", 1), session_id: id("ses", 1), tool: "notion-update-page", arguments_ciphertext: CIPHERTEXT, state: "waiting", created_at: AT, expires_at: AT, expire_at: 1_900_000_000 },
  connector_proof: { ...base, proof_sha256: "a".repeat(64), user_id: USR, session_id: id("ses", 1), machine_id: id("mch", 1), session_started_at: AT, expires_at: AT, expire_at: 1_900_000_000 },
};

describe("表 connectors の行", () => {
  it.each(CONNECTOR_ROWS.map((spec) => [spec.name, spec] as const))("%s: 書いた行を同じ形で読み、並びの鍵がその行の種類だけに当たる", (name, { codec }) => {
    const row = codec.latest.schema.parse(SAMPLES[name]);
    expect(row).toEqual(SAMPLES[name]);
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
      expect(JSON.stringify(writeRow(codec, { ...SAMPLES[name], ...leaked }))).not.toContain("example-token");
    }
  });

  it("行の種類の名前がほかの表と重ならず、今はどの表にも入っていない（スタックに表を作らない）", () => {
    const used = new Set(Object.values(TABLES).flatMap(({ rows }) => rows.map((row) => row.name)));
    expect(CONNECTOR_ROWS.filter(({ name }) => used.has(name))).toEqual([]);
  });
});
