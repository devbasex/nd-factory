import type { ExtensionAnswer } from "@nd-factory/contracts/browser-extension";
import type { ServiceCookie } from "@nd-factory/contracts/connector-login";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { PluginList } from "../src/screens/me-plugins.tsx";
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 「プラグイン」のページの、ログインの型の種類（docs/nd-factory/connector-connections.md の「ログインの受け取り」）。偽にするのは API と拡張機能の答えだけである。
// 種類の宣言は、トグルの定義にある id を借りた、テストの中だけのもの

vi.mock("../../../packages/contracts/data/connectors.json", () => ({
  default: [
    {
      id: "notion",
      name: { ja: "作り物の勤怠", en: "Fake HR" },
      use: { ja: "勤怠を見る", en: "See attendance" },
      type: "login",
      origin: "https://hr.example.com",
      tools: [{ name: "list", access: "read", label: { ja: "見る", en: "List" }, description: "List", input_schema: { type: "object" } }],
      flag: "connectors.notion",
    },
  ],
}));

type Item = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const ID = "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01";
const ADD = "/me?item=plugins&add=1";
const COOKIE: ServiceCookie = { name: "sid", value: "session-secret", domain: "hr.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" };
const READ: ExtensionAnswer = { type: "nd-extension:cookies", connector: "notion", outcome: "read", cookies: [COOKIE] };
const TEAM = { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" };
const connection = (state: "connected" | "reauth_required"): Item => ({ connection_id: ID, connector: "notion", host: null, team_id: TEAM.team_id, account_group: "default", state, access: "read", enabled: true, stopped_teams: [], project_ids: [], future_projects: true, owner_only: false, connected_at: "2026-01-01T00:00:00.000Z", version: 1 });

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
  document.documentElement.setAttribute("data-nd-browser-extension", "2026.1231.1.1");
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.documentElement.removeAttribute("data-nd-browser-extension");
});

/** 拡張機能の代わり。`answer` が null なら、頼みを知らない前の版として黙る。届いた頼みを返す */
function extension(answer: ExtensionAnswer | null) {
  const asked: unknown[] = [];
  vi.spyOn(window, "postMessage").mockImplementation((request: unknown) => {
    asked.push(request);
    if (answer !== null) queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { source: window, data: answer })));
  });
  return asked;
}

function open({ rows = [], at, isDown = () => false }: { rows?: Item[]; at?: string; isDown?: () => boolean } = {}) {
  const sent: { name: string; item: Item }[] = [];
  const client = {
    call: async (name: string, [item]: readonly Item[]) => {
      sent.push({ name, item: item! });
      if (name === "connections.login" && isDown()) return { kind: "response", status: 200, result: { ok: true, results: [{ ok: false, status: 503, reason: "connector_unreachable" }] }, retryAfter: null, date: null, owner: SESSION };
      if (name === "connections.login") rows.splice(0, rows.length, connection("connected"));
      const result = name === "connections.login" ? { ok: true, item: { connection_id: ID, connector: "notion", account_group: "default", state: "connected", enabled: true, version: 1 } } : { ok: true, items: name === "connections.list" ? [...rows] : [], next_cursor: null };
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R14">;
  const io = {
    online: () => true,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const flags = new Map([["connectors", true], ["connectors.notion", true]]);
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <PluginList {...{ client, io, group: undefined, projects: new Map(), teams: [TEAM] }} ready onCount={() => undefined} />
    </FeatureFlagsContext>,
    createI18n("ja", "UTC", () => NOW),
    at,
  );
  return {
    host,
    note: () => host.querySelector('[data-part="connector-note"]')?.textContent ?? "",
    logins: () => sent.filter(({ name }) => name === "connections.login").map(({ item }) => item),
    others: () => sent.filter(({ name }) => name === "connections.create"),
  };
}
const pressConnect = async (page: ReturnType<typeof open>) => {
  await until(() => expect(page.host.querySelector('[aria-label="作り物の勤怠 に接続する"]')).not.toBeNull());
  click(page.host.querySelector('[aria-label="作り物の勤怠 に接続する"]'));
};

describe("ログインの型の種類", () => {
  it("つないでいなければ「接続する」と受け取るものを出し、押すと Cookie を受け取ってつなぐ。押すまでは何も求めない", async () => {
    const asked = extension(READ);
    const page = open({ at: ADD });
    await until(() => expect(page.host.querySelector('[data-part="login"]')?.textContent).toContain("hr.example.com のログイン（Cookie）だけ"));
    expect(asked).toEqual([]);
    await pressConnect(page);
    await until(() => expect(page.note()).toContain("作り物の勤怠 に接続しました"));
    expect(asked).toEqual([{ type: "nd-extension:cookies-request", connector: "notion" }]);
    expect(page.logins()).toEqual([{ connector: "notion", cookies: [COOKIE], team_id: TEAM.team_id, idempotency_key: expect.any(String) }]);
    expect(page.others()).toEqual([]);
    await until(() => expect(page.host.querySelector('[aria-label="作り物の勤怠 に接続する"]')).toBeNull());
    expect(page.host.innerHTML + JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain("session-secret");
  });

  it("ログインが切れていれば「再ログイン」を出し、押すと同じ接続に Cookie を渡し直す", async () => {
    extension(READ);
    const page = open({ rows: [connection("reauth_required")] });
    await until(() => expect(page.host.querySelector('[data-part="reauth"]')?.textContent).toContain("「再ログイン」を押してください"));
    click(buttonNamed(page.host, "作り物の勤怠 に再ログインする") ?? page.host.querySelector('[aria-label="作り物の勤怠 に再ログインする"]'));
    await until(() => expect(page.note()).toContain("接続しました"));
    expect(page.logins()).toEqual([{ connector: "notion", cookies: [COOKIE], connection_id: ID, idempotency_key: expect.any(String) }]);
    await until(() => expect(page.host.querySelector('[data-part="reauth"]')).toBeNull());
  });

  // 現状固定（#3816）
  it("相手が答えなければ、「確認し直す」で、Chrome に求め直さずに同じログインをもう一度送れる", async () => {
    const asked = extension(READ);
    let isDown = true;
    const page = open({ at: ADD, isDown: () => isDown });
    await pressConnect(page);
    await until(() => expect(buttonNamed(page.host, "確認し直す")).toBeDefined());
    isDown = false;
    click(buttonNamed(page.host, "確認し直す"));
    await until(() => expect(page.note()).toContain("作り物の勤怠 に接続しました"));
    expect(asked).toHaveLength(1);
    expect(page.logins().map(({ cookies }) => cookies)).toEqual([[COOKIE], [COOKIE]]);
  });

  it("頼みを知らない前の版の拡張機能なら、何も送らずに、更新が要ることを出す", async () => {
    const asked = extension(null);
    const page = open({ at: ADD });
    await pressConnect(page);
    expect(asked).toHaveLength(1);
    await vi.waitFor(() => expect(page.note()).toContain("拡張機能の更新が必要です"), { timeout: 5_000 });
    expect(page.logins()).toEqual([]);
    expect(page.host.querySelector('[aria-label="作り物の勤怠 に接続する"]')).not.toBeNull();
  });

  it.each([
    ["種類を知らない前の版", { type: "nd-extension:cookies", connector: "notion", outcome: "unknown" }, "拡張機能の更新が必要です"],
    ["Cookie が 1 つも無い", { ...READ, cookies: [] }, "作り物の勤怠 にログインしてから"],
    ["Chrome から読めない", { type: "nd-extension:cookies", connector: "notion", outcome: "failed" }, "受け取れませんでした"],
  ] as const)("%sなら、何も送らずに、次にすることを出す", async (_label, answer, words) => {
    extension(answer as ExtensionAnswer);
    const page = open({ at: ADD });
    await pressConnect(page);
    await until(() => expect(page.note()).toContain(words));
    expect(page.logins()).toEqual([]);
  });

  it("拡張機能が無ければ、求めずに、追加の案内を出す", async () => {
    document.documentElement.removeAttribute("data-nd-browser-extension");
    const asked = extension(READ);
    const page = open({ at: ADD });
    await pressConnect(page);
    await until(() => expect(page.note()).toContain("この Chrome に拡張機能が無いか"));
    expect([asked, page.logins()]).toEqual([[], []]);
  });
});
