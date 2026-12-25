import { describe, expect, it } from "vitest";
import { browserRequest, connectionAnswer, connectionRequest, connectionSignatureText, extensionReload } from "../src/browser-extension.ts";
import { browserConnectionInstruction, browserConnectionsCreateRequest, sessionInstructionsRequest, sessionInstructionsResponse } from "../src/operations/machine-endpoint.ts";

// 手元の Chrome へつなぐときの形（docs/nd-factory/local-browser.md の「つなぐときのやり取り」と「nd ランタイムとの間の形」）

const connection_id = "bcn_01935b4e-7c2a-7d10-8f3e-000000000001";
const session_id = "ses_01935b4e-7c2a-7d10-8f3e-000000000002";
const origins = ["https://staging.example.com"];
const accepts = (shape: { safeParse(value: unknown): { success: boolean } }, value: unknown) => shape.safeParse(value).success;

describe("ページと拡張機能のやり取り", () => {
  it.each([
    { type: "nd-extension:signature-request", connection_id, challenge: "c".repeat(43) },
    { type: "nd-extension:connect", connection_id, origins },
    { type: "nd-extension:command", connection_id, channel: 1, request: { op: "tabs" } },
    { type: "nd-extension:disconnect", connection_id },
  ])("ページからの $type を受け、接続の ID が無ければ断る", (message) => {
    expect(accepts(connectionRequest, message)).toBe(true);
    expect(accepts(connectionRequest, { ...message, connection_id: undefined })).toBe(false);
  });

  it.each([
    { type: "nd-extension:signature", connection_id, signature: "s".repeat(86) },
    { type: "nd-extension:scope", connection_id, origins, tab_count: 1 },
    { type: "nd-extension:reply", connection_id, channel: 1, reply: { ok: true, result: {} } },
    { type: "nd-extension:event", connection_id, event: { event: "tab_closed", tab: 1 } },
    { type: "nd-extension:disconnected", connection_id, reason: "icon" },
  ])("拡張機能からの $type を受け、接続の ID が無ければ断る", (message) => {
    expect(accepts(connectionAnswer, message)).toBe(true);
    expect(accepts(connectionAnswer, { ...message, connection_id: undefined })).toBe(false);
  });

  it("オリジンを挙げない接続の頼みも受ける", () => {
    expect(accepts(connectionRequest, { type: "nd-extension:connect", connection_id, origins: [] })).toBe(true);
  });

  it("つないでから頼まれたオリジンが積み重なって 100 個を超えても、範囲の知らせを受ける", () => {
    const many = Array.from({ length: 101 }, (_, n) => `https://a${String(n)}.example.com`);
    expect(accepts(connectionAnswer, { type: "nd-extension:scope", connection_id, origins: many, tab_count: 1 })).toBe(true);
  });

  it("読み込み直しの答えは、決めた 3 つだけを受ける", () => {
    for (const when of ["now", "disconnected", "unchanged"]) expect(accepts(extensionReload, { type: "nd-extension:reload", when })).toBe(true);
    expect(accepts(extensionReload, { type: "nd-extension:reload", when: "later" })).toBe(false);
  });

  it("範囲の知らせに、タブの題と URL を載せられない", () => {
    expect(accepts(connectionAnswer, { type: "nd-extension:scope", connection_id, origins, tab_count: 1, tabs: [{ url: "https://staging.example.com/a", title: "a" }] })).toBe(false);
  });

  it.each(["file:///etc/passwd", "chrome://settings", "javascript:alert(1)"])("%s は新しいタブで開けない", (url) => {
    expect(accepts(browserRequest, { op: "open", url })).toBe(false);
  });

  it("空のタブと https のページは新しいタブで開ける", () => {
    for (const url of ["about:blank", "https://staging.example.com/a"]) expect(accepts(browserRequest, { op: "open", url })).toBe(true);
  });

  it("命令は、`<領域>.<命令>` の形なら名前を問わず受ける", () => {
    const command = (method: string) => ({ op: "command", tab: 1, session: null, method, params: {} });
    for (const method of ["Page.navigate", "Storage.getCookies", "Fetch.enable", "WebAuthn.addVirtualAuthenticator"]) expect(accepts(browserRequest, command(method))).toBe(true);
    for (const method of ["", "Page", "Page.navigate.x", "Page.navigate "]) expect(accepts(browserRequest, command(method))).toBe(false);
  });

  it("署名する文は、オリジン・接続・1 回だけの値のどれが違っても変わる", () => {
    const challenge = "c".repeat(43);
    const other = "d".repeat(43);
    const texts = [
      connectionSignatureText("https://nd.example.com", connection_id, challenge),
      connectionSignatureText("https://fake.example.com", connection_id, challenge),
      connectionSignatureText("https://nd.example.com", connection_id.replace(/1$/, "3"), challenge),
      connectionSignatureText("https://nd.example.com", connection_id, other),
    ];
    expect(new Set(texts).size).toBe(texts.length);
  });
});

describe("nd ランタイムとの間の形", () => {
  const create = { session_id, generation: 1, purpose: "表示の崩れを見る", origins };
  const instruction = { session_id, connection_id, relay_url: "wss://relay.example.com/ws", ticket: "t".repeat(43) };

  it("接続の頼みは、目的を持ち、オリジンは空でもよく、ほかの項目を断る", () => {
    for (const asked of [origins, []]) expect(accepts(browserConnectionsCreateRequest, { ...create, origins: asked })).toBe(true);
    for (const over of [{ purpose: " " }, { developer_mode: true }]) expect(accepts(browserConnectionsCreateRequest, { ...create, ...over })).toBe(false);
  });

  it("接続の指示は、暗号化した WebSocket の URL だけを受ける", () => {
    expect(accepts(browserConnectionInstruction, instruction)).toBe(true);
    expect(accepts(browserConnectionInstruction, { ...instruction, relay_url: "ws://relay.example.com/ws" })).toBe(false);
  });

  it("接続の指示は、付けても付けなくても、指示の一覧の形に合う", () => {
    const response = { instructions: [], request_interval_seconds: 60 };
    for (const value of [response, { ...response, browsers: [instruction] }]) expect(accepts(sessionInstructionsResponse, value)).toBe(true);
    for (const value of [{}, { browsers: true }]) expect(accepts(sessionInstructionsRequest, value)).toBe(true);
  });
});
