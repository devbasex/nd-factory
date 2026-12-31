import { extensionCookies } from "@nd-factory/contracts/browser-extension";
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeChrome } from "./fake-chrome.ts";

// ログインの型のコネクタのために渡す Cookie（docs/nd-factory/connectors.md の「ログインの型」）。渡してよいサイトの一覧は、テストの中だけのもの

vi.mock("../../../packages/contracts/generated/connector-logins.json", () => ({ default: { notion: "https://hr.example.com" } }));

const ADDED = "https://nd.example.com";
const TAB = 3;
/** Chrome が返す形の Cookie */
const cookie = (name: string, domain: string, over: object = {}) => ({ name, value: `${name}-secret`, domain, path: "/", expires: -1, size: 10, httpOnly: true, secure: true, session: true, sameSite: "Lax", priority: "Medium", sourceScheme: "Secure", sourcePort: 443, ...over });

async function start(cookies: object[]) {
  const { state, events } = fakeChrome({ patterns: [`${ADDED}:443/*`] });
  state.cookies = cookies;
  vi.resetModules();
  await import("../src/background.ts");
  const ask = (connector = "notion", origin = ADDED) => new Promise<unknown>((resolve) => void events.message.fire({ type: "nd-extension:cookies-request", connector }, { origin, tab: { id: TAB } }, resolve));
  return { state, ask };
}

afterEach(() => vi.unstubAllGlobals());

describe("サービスの Cookie", () => {
  it("宣言のオリジンへ送られるものだけを渡し、認証の側とほかのサイトのものは渡さない。読み終えたらタブから外れる", async () => {
    const { state, ask } = await start([
      cookie("sid", "hr.example.com", { path: "/app" }),
      cookie("company", ".example.com"),
      cookie("google", ".google.com"),
      cookie("accounts", "accounts.google.com"),
      cookie("idp", "login.example.com"),
      cookie("embedded", "hr.example.com", { partitionKey: { topLevelSite: "https://other.example.net", hasCrossSiteAncestor: true } }),
    ]);
    const answer = extensionCookies.parse(await ask());
    expect(answer).toEqual({
      type: "nd-extension:cookies",
      connector: "notion",
      outcome: "read",
      cookies: [
        { name: "sid", value: "sid-secret", domain: "hr.example.com", path: "/app", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
        { name: "company", value: "company-secret", domain: ".example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
      ],
    });
    expect(state.commands).toEqual([[TAB, "Storage.getCookies"]]);
    expect([...state.attached]).toEqual([]);
  });

  it.each(["figma", "constructor", "https://mail.google.com"])("宣言にログインの型として無い %s では、Chrome から何も読まない", async (connector) => {
    const { state, ask } = await start([cookie("google", ".google.com")]);
    expect(await ask(connector)).toEqual({ type: "nd-extension:cookies", connector, outcome: "unknown" });
    expect(state.commands).toEqual([]);
  });

  it("足していないオリジンのページには答えない", async () => {
    const { state, ask } = await start([cookie("sid", "hr.example.com")]);
    expect(await ask("notion", "https://other.example.com")).toBeUndefined();
    expect(state.commands).toEqual([]);
  });

  it("預かれない大きさなら、一部だけを渡さずに、読めなかったと答える", async () => {
    const { state, ask } = await start([cookie("sid", "hr.example.com", { value: "x".repeat(40_000) })]);
    expect(await ask()).toEqual({ type: "nd-extension:cookies", connector: "notion", outcome: "failed" });
    expect([...state.attached]).toEqual([]);
  });
});
