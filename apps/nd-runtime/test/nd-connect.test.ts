import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { AUTH_WAIT_PATH } from "@nd-factory/contracts/connectors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// nd-connect --wait（session/nd-connect.sh。#4298）。偽の中継を手元のポートで待たせ、時計（date）と待ち（sleep）は偽のコマンドに替えて、本物の時間を待たずに進める。
// 返す文の出典は issues/4052/design.md の「切れたときの依頼」

const ENTRY = fileURLToPath(new URL("../session/nd-connect.sh", import.meta.url));
const ID = "car_01890a5d-ac96-774b-bcce-0000000000a1";
const FRONT = "https://app.example.com/me?item=plugins";
// 中継の答えに相手の許可の URL とコードが混ざっても、出さないことを見る
const LEAK = { authorize_url: "https://login.example.net/authorize?user_code=ACME-1234", code: "ACME-1234", message: "open https://login.example.net/device" };
type Answer = { status: number; body?: object };
const state = (name: string): Answer => ({ status: 200, body: { state: name, connector: "notion", url: FRONT, ...LEAK } });

let root: string;
let relay: Server;
let asked: string[];
let authorizations: (string | undefined)[];
/** n 回目（0 から）の問い合わせへの答え */
let answerOf: (n: number) => Answer;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-connect-"));
  asked = [];
  authorizations = [];
  relay = createServer(({ method, url, headers }, response) => {
    const { status, body } = answerOf(asked.length);
    asked.push(`${method} ${url}`);
    authorizations.push(headers.authorization);
    response.writeHead(status).end(body === undefined ? "" : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  await mkdir(join(root, "secrets", "connector"), { recursive: true });
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "clock"), "1000000");
  await writeFile(join(root, "bin", "date"), '#!/bin/bash\ncat "$CLOCK"\n', { mode: 0o755 });
  // 1 回の待ちで進める秒は STEP で替える。無ければ頼まれた秒だけ進める
  await writeFile(join(root, "bin", "sleep"), '#!/bin/bash\necho $(($(cat "$CLOCK") + ${STEP:-$1})) > "$CLOCK.next" && mv "$CLOCK.next" "$CLOCK"\n', { mode: 0o755 });
  await writeFile(join(root, "secrets", "connector", "proof"), "acme-proof");
  await writeFile(join(root, "secrets", "connector", "mcp.json"), JSON.stringify({ mcpServers: { connectors: { type: "http", url: `http://127.0.0.1:${(relay.address() as AddressInfo).port}/` } } }));
});
afterEach(async () => {
  await new Promise((resolve) => relay.close(resolve));
  await rm(root, { recursive: true, force: true });
});

const run = async (args: readonly string[], more: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
  await new Promise((resolve) => {
    execFile("bash", [ENTRY, ...args], { env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: root, CLOCK: join(root, "clock"), ND_SECRETS: join(root, "secrets"), ...more } }, (error, stdout, stderr) =>
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr }),
    );
  });
const wait = (more?: Record<string, string>) => run(["--wait", ID], more);
const elapsed = async () => Number(await readFile(join(root, "clock"), "utf8")) - 1_000_000;

describe("待ちが終わる", () => {
  it("認証が済むと、済んだことを返して 0 で終わる。2 回目からは、初めの答えの種類を添えて聞く", async () => {
    answerOf = (n) => state(n < 2 ? "waiting" : "done");
    expect(await wait()).toEqual({ code: 0, stdout: "認証が済みました。同じ呼び出しをもう一度行ってください\n", stderr: "" });
    expect(asked).toEqual([`GET ${AUTH_WAIT_PATH}${ID}`, `GET ${AUTH_WAIT_PATH}${ID}?connector=notion`, `GET ${AUTH_WAIT_PATH}${ID}?connector=notion`]);
    expect(new Set(authorizations)).toEqual(new Set(["Bearer acme-proof"]));
  });

  it("「今回は認証しない」なら、そう答えたことを返す", async () => {
    answerOf = (n) => state(n === 0 ? "waiting" : "declined");
    expect(await wait()).toEqual({ code: 1, stdout: "", stderr: "利用者が、今回は認証しないと答えました。この種類を使わずに進めるか、できないことを伝えてください\n" });
  });

  it("30 分で終わり、残りを報告するよう返す。30 分の前には終わらない", async () => {
    answerOf = () => state("waiting");
    // 0・899・1798 秒では待ち続け、2697 秒で終わる
    const { code, stderr } = await wait({ STEP: "899" });
    expect(code).toBe(75);
    expect(stderr).toContain("30 分待ちましたが、認証されていません。依頼は残っています。この種類の要る作業を止めて、残りを報告してください");
    expect(asked).toHaveLength(4);
  });

  it("ちょうど 30 分たてば終わる", async () => {
    answerOf = () => state("waiting");
    expect((await wait({ STEP: "900" })).code).toBe(75);
    expect(await elapsed()).toBe(30 * 60);
  });

  it("依頼が無ければ、待たずに、もう一度呼ぶよう返す", async () => {
    answerOf = () => ({ status: 404 });
    expect(await wait()).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining("もう一度行う") });
    expect(await elapsed()).toBe(0);
  });
});

describe("中継に聞けない", () => {
  it("待ち始めた後の一時的な失敗では、待つのをやめない", async () => {
    answerOf = (n) => [state("waiting"), { status: 503 }, { status: 401 }][n] ?? state("done");
    expect((await wait()).code).toBe(0);
  });

  it("失敗したまま 30 分たてば、認証されていないとは言わずに終わる", async () => {
    answerOf = (n) => (n === 0 ? state("waiting") : { status: 503 });
    const { code, stderr } = await wait({ STEP: "900" });
    expect(code).toBe(1);
    expect(stderr).toMatch(/確かめられなくなりました.*残りを報告/);
  });

  it("初めから聞けなければ、待たずに理由を返す", async () => {
    answerOf = () => ({ status: 401 });
    expect(await wait()).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining("401") });
    expect(await elapsed()).toBe(0);
  });

  it("証明の無いセッションでは、使えないと返す", async () => {
    await rm(join(root, "secrets", "connector"), { recursive: true });
    expect(await wait()).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining("コネクタを使えません") });
  });
});

describe("出す文", () => {
  it.each(["waiting", "declined", "done"])("中継の答えが %s でも、出す URL はフロントのものだけで、相手の許可の URL とコードを出さない", async (last) => {
    answerOf = (n) => state(n === 0 ? "waiting" : last);
    const { stdout, stderr } = await wait({ STEP: "900" });
    const text = stdout + stderr;
    expect(text).not.toBe("");
    expect(text.match(/https?:\/\/\S+/g) ?? []).toEqual(last === "waiting" ? [FRONT] : []);
    expect(text).not.toContain("ACME-1234");
  });
});

describe("打ち方の誤り", () => {
  it.each([[[]], [["--wait"]], [["--wait", "../commands/gwscli"]], [["aws", "s3"]]])("%j は、中継に聞かずに使い方を返す", async (args) => {
    expect(await run(args)).toEqual({ code: 2, stdout: "", stderr: expect.stringContaining("nd-connect --wait") });
    expect(asked).toEqual([]);
  });
});
