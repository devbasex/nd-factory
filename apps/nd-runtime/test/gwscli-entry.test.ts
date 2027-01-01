import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { GWSCLI_TOKEN_PATH } from "@nd-factory/contracts/connectors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// gwscli の入口（session/gwscli.sh。#3956）。偽の中継を手元のポートで待たせ、受け取った引数と環境変数を出す偽の本物へ渡すまでを見る

const ENTRY = fileURLToPath(new URL("../session/gwscli.sh", import.meta.url));
const TOKEN = "acme-access-token";
const CONNECT_URL = "https://app.example.com/connect/google-workspace?team=team_1";

let root: string;
let relay: Server;
let asked: { method: string | undefined; url: string | undefined; authorization: string | undefined }[];
let answer: { status: number; body?: object };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-gwscli-entry-"));
  asked = [];
  answer = { status: 200, body: { access_token: TOKEN } };
  relay = createServer(({ method, url, headers }, response) => {
    asked.push({ method, url, authorization: headers.authorization });
    response.writeHead(answer.status).end(answer.body === undefined ? "" : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  // 偽の本物。token は長さだけを出し、値は出さない
  await writeFile(join(root, "real"), '#!/bin/bash\nprintf "args:%s\\n" "$*"; [ "${GWSCLI_OAUTH_TOKEN-}" = acme-access-token ] && echo "with token"; exit "${REAL_EXIT:-0}"\n', { mode: 0o755 });
  await mkdir(join(root, "secrets", "connector"), { recursive: true });
  await mkdir(join(root, "tmp"));
  await writeFile(join(root, "secrets", "connector", "proof"), "acme-proof");
  await register(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/`);
});
afterEach(async () => {
  await new Promise((resolve) => relay.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const register = (url: string) => writeFile(join(root, "secrets", "connector", "mcp.json"), JSON.stringify({ mcpServers: { connectors: { type: "http", url } } }));

const gwscli = async (args: readonly string[], more: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  await new Promise((resolve) => {
    execFile("bash", [ENTRY, ...args], { env: { PATH: env["PATH"] ?? "", HOME: root, TMPDIR: join(root, "tmp"), ND_SECRETS: join(root, "secrets"), ND_GWSCLI_REAL: join(root, "real"), ...more } }, (error, stdout, stderr) =>
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr }),
    );
  });

const SEARCH = ["drive", "search_files", "--query", "title contains '月 次'"];

describe("Google を読み書きする操作", () => {
  it("中継から受け取った token を、本物の環境変数にだけ入れる。引数・出力・ファイルには無く、本物の終了コードを返す", async () => {
    const result = await gwscli(SEARCH, { REAL_EXIT: "7" });
    expect(result).toEqual({ code: 7, stdout: `args:${SEARCH.join(" ")}\nwith token\n`, stderr: "" });
    expect(asked).toEqual([{ method: "POST", url: GWSCLI_TOKEN_PATH, authorization: "Bearer acme-proof" }]);
    const written = (await readdir(root, { recursive: true, withFileTypes: true })).filter((one) => one.isFile() && one.name !== "real").map((one) => join(one.parentPath, one.name));
    expect(written.map((path) => path.slice(root.length + 1)).sort()).toEqual(["secrets/connector/mcp.json", "secrets/connector/proof"]);
    for (const path of written) expect(await readFile(path, "utf8")).not.toContain(TOKEN);
  });

  it("打つたびに、token を受け取り直す", async () => {
    await gwscli(SEARCH);
    await gwscli(SEARCH);
    expect(asked).toHaveLength(2);
  });

  it("つないでいなければ、理由とつなぐ URL を標準エラーに出し、本物を動かさずに 1 で終わる", async () => {
    answer = { status: 403, body: { message: `Google Workspace is not connected. Open ${CONNECT_URL}` } };
    expect(await gwscli(SEARCH)).toEqual({ code: 1, stdout: "", stderr: `gwscli: Google Workspace is not connected. Open ${CONNECT_URL}\n` });
  });

  it.each([
    ["中継が理由の無い失敗を返した", { status: 503 }],
    ["中継の答えに token が無い", { status: 200, body: {} }],
  ])("%sときは、理由を出し、本物を動かさずに 1 で終わる", async (_name, given) => {
    answer = given;
    expect(await gwscli(SEARCH)).toEqual({ code: 1, stdout: "", stderr: expect.stringMatching(/^gwscli: ./) });
  });

  it("中継に届かなければ、理由を出し、本物を動かさずに 1 で終わる", async () => {
    await register("http://127.0.0.1:1/");
    expect(await gwscli(SEARCH)).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining("届かず") });
  });

  it.each([401, 404])("中継が %i（証明が通らないか、トグルが Off）なら、token を入れずに本物をそのまま動かす", async (status) => {
    answer = { status };
    expect(await gwscli(SEARCH)).toEqual({ code: 0, stdout: `args:${SEARCH.join(" ")}\n`, stderr: "" });
  });

  it("証明が無ければ、中継に聞かずに本物をそのまま動かす", async () => {
    await rm(join(root, "secrets", "connector"), { recursive: true });
    expect(await gwscli(SEARCH)).toEqual({ code: 0, stdout: `args:${SEARCH.join(" ")}\n`, stderr: "" });
  });
});

describe("Google を読まない操作", () => {
  it.each([[[]], [["auth", "login", "drive"]], [["help"]], [["help", "drive"]], [["version"]], [["commands", "drive"]], [["--help"]], [["drive"]], [["drive", "search_files", "--help"]], [["docs", "update_doc", "--show-scopes"]]])("%j は、つないでいなくても token を求めずに本物へそのまま渡し、本物の出力と終了コードを返す", async (args) => {
    answer = { status: 403, body: { message: "not connected" } };
    expect(await gwscli(args, { REAL_EXIT: "3" })).toEqual({ code: 3, stdout: `args:${args.join(" ")}\n`, stderr: "" });
    expect(asked).toEqual([]);
  });
});
