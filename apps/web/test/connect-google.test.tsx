import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECTOR_FLOW_KEY, keepConnectorReturn, saveConnectorFlow, takeConnectorReturn } from "../src/app/connector-flow.ts";
import type { RouteScreenProps, ScreenIo } from "../src/app/operations.ts";
import { teamConnectorsPath } from "../src/routes/route-table.ts";
import { ConnectGoogleScreen, SCOPE_NAMES } from "../src/screens/connect-google.tsx";
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// Google につなぐページ（docs/nd-factory/google-connection.md の「つなぐ流れ」「様子」）。起動が戻りを受けて URL から認可コードを消すところは boot.test.ts、幅ごとの見え方は e2e/connect-google.spec.ts が見る

type Item = Record<string, unknown>;
type Answer = { ok: true; item: unknown } | { ok: true; items: unknown[]; next_cursor: null } | { ok: false; status: number; reason: string; missing_scopes?: string[]; account?: string | null; company_domains?: string[] };

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const OTHER = "team_01935b4e-7c2a-7d10-8f3e-00000000a009";
const STATE = "01935b4e-7c2a-7d10-8f3e-00000000fbf0";
const CONNECTION = "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01";
const ELSEWHERE = "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb02";
const row = (over: Item = {}): Item => ({ connection_id: CONNECTION, connector: "google_workspace", team_id: TEAM, account_group: "default", state: "connected", ...over });
const list = (items: unknown[]): Answer => ({ ok: true, items, next_cursor: null });
const refusal = (status: number, reason: string): Answer => ({ ok: false, status, reason });

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
  window.location.hash = "";
});
afterEach(unmountAll);

type Options = { team?: string; role?: "owner" | "member"; off?: readonly string[]; rows?: readonly Item[]; create?: () => Answer; complete?: () => Answer; online?: boolean };

/** 相手の許可のページの代わりに、同じページの #allowed へ移る */
const started = (): Answer => ({ ok: true, item: { state: STATE, authorize_url: "#allowed", expires_at: "2099-01-01T00:00:00.000Z" } });
const saved = (): Answer => ({ ok: true, item: { ...row(), enabled: true, version: 1 } });

function open({ team = TEAM, role = "member", off = [], rows = [], create = started, complete = saved, online = true }: Options = {}) {
  const sent: { name: string; item: Item }[] = [];
  const state = { online, rows };
  const answers: Record<string, () => Answer> = {
    "feature_flags.get": () => ({ ok: true, item: { flags: ["connectors", "connectors.google_workspace"].map((name) => ({ name, on: !off.includes(name) })) } }),
    "teams.list": () => list([{ team_id: TEAM, name: "サンプル", my_role: role }]),
    "connections.list": () => list([...state.rows]),
    "connections.create": create,
    "connections.complete": complete,
  };
  const client = {
    call: async (name: string, [item]: readonly Item[]) => {
      sent.push({ name, item: item! });
      return { kind: "response", status: 200, result: { ok: true, results: [answers[name]!()] }, retryAfter: null, date: null, owner: SESSION };
    },
  };
  const io = {
    online: () => state.online,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const { host } = render(<ConnectGoogleScreen {...({ client, io } as unknown as RouteScreenProps<"R31">)} />, {}, `/connect/google-workspace?team=${team}`);
  return {
    host,
    state,
    text: () => host.textContent ?? "",
    title: () => host.querySelector("h1")?.textContent,
    calls: (name: string) => sent.filter((call) => call.name === name).map(({ item }) => item),
    names: () => [...new Set(sent.map(({ name }) => name))].toSorted(),
    again: () => click(buttonNamed(host, "もう一度接続する")),
  };
}
type Page = ReturnType<typeof open>;

const shows = (page: Page, title: string) => until(() => expect(page.title()).toBe(title));
const left = () => until(() => expect(window.location.hash).toBe("#allowed"));
/** つなぐページから始めて、Google の許可のページから戻ったところ */
const comeBack = (search = `?code=acme-code&state=${STATE}`) => {
  saveConnectorFlow(sessionStorage, { connector: "google_workspace", state: STATE, team: TEAM });
  return keepConnectorReturn(sessionStorage, search);
};

describe("開いたとき", () => {
  it("ボタンを押さずに、そのチームのアプリの許可のページへ、使う範囲を「書く」として移る。会社のアカウントを選ぶことを出す", async () => {
    const page = open();
    await left();
    expect(page.calls("connections.create")).toEqual([{ connector: "google_workspace", team_id: TEAM, access: "write", idempotency_key: expect.any(String) }]);
    expect(page.title()).toBe("Google へ移ります");
    expect(page.text()).toContain("会社の Google アカウントを選んでください");
    expect(JSON.parse(sessionStorage.getItem(CONNECTOR_FLOW_KEY)!)).toEqual({ connector: "google_workspace", state: STATE, team: TEAM });
  });

  it("つながっていれば、Google へ移らずにそのことを出す", async () => {
    const page = open({ rows: [row()] });
    await shows(page, "Google に接続しました");
    expect(page.calls("connections.create")).toEqual([]);
  });

  it("再認証が要る接続は、範囲もチームも指さずにつなぎ直す", async () => {
    const page = open({ rows: [row({ state: "reauth_required" })] });
    await left();
    expect(page.calls("connections.create")).toEqual([{ connector: "google_workspace", connection_id: CONNECTION, idempotency_key: expect.any(String) }]);
  });

  it("別のチームでつないでいても「接続済み」にせず、開いたチームの接続を始める。アカウントグループは読まず、送らない", async () => {
    const page = open({ rows: [row({ connection_id: ELSEWHERE, team_id: OTHER }), row({ connection_id: ELSEWHERE, team_id: null }), row({ connection_id: ELSEWHERE, connector: "notion" })] });
    await left();
    expect(page.calls("connections.create")).toEqual([{ connector: "google_workspace", team_id: TEAM, access: "write", idempotency_key: expect.any(String) }]);
    expect(page.names()).toEqual(["connections.create", "connections.list", "feature_flags.get", "teams.list"]);
  });

  it("再認証が要る接続が別のチームにあっても、開いたチームの接続だけを見る", async () => {
    const page = open({ rows: [row({ connection_id: ELSEWHERE, team_id: OTHER, state: "reauth_required" }), row()] });
    await shows(page, "Google に接続しました");
    expect(page.calls("connections.create")).toEqual([]);
  });

  it.each<[string, Options]>([
    ["トグル connectors が Off", { off: ["connectors"] }],
    ["トグル connectors.google_workspace が Off", { off: ["connectors.google_workspace"] }],
    ["自分が入っていないチーム", { team: OTHER }],
  ])("%sなら、ほかのページと同じ「見つからない」だけを出し、接続を読みも始めもしない", async (_name, options) => {
    const page = open(options);
    await until(() => expect(page.host.querySelector('[data-state="notFound"]')).not.toBeNull());
    expect(page.text()).toBe("Google への接続見つからないか、見る権限がありませんセッションの一覧へ移る");
    expect(page.names()).toEqual(["feature_flags.get", "teams.list"]);
    expect(window.location.hash).toBe("");
  });

  it.each(["feature_disabled", "not_found"])("始める操作が 404 %s で断られても、同じ「見つからない」を出す", async (reason) => {
    const page = open({ create: () => refusal(404, reason) });
    await until(() => expect(page.host.querySelector('[data-state="notFound"]')).not.toBeNull());
    expect(page.text()).not.toContain("サンプル");
  });

  it("アプリの登録が無ければ、メンバーにはチームのオーナーに頼むことを出す", async () => {
    const page = open({ create: () => refusal(409, "connector_app_missing") });
    await shows(page, "チームの登録がまだありません");
    expect(page.text()).toContain("チームのオーナーに、設定の「チーム」の「コネクタ」での登録を頼んでください");
    expect(page.text()).not.toContain("アプリを登録する");
  });

  it("アプリの登録が無ければ、オーナーには登録のページへの道を出す", async () => {
    const page = open({ role: "owner", create: () => refusal(409, "connector_app_missing") });
    await shows(page, "チームの登録がまだありません");
    expect([...page.host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["アプリを登録する", `/t/${TEAM}?item=connectors`]]);
  });

  it("オフラインでは、オンラインになってから押すことを出し、押すと始める", async () => {
    const page = open({ online: false });
    await shows(page, "オフラインです");
    expect(page.text()).toContain("オンラインになってから、もう一度押してください");
    expect(page.calls("connections.create")).toEqual([]);
    page.state.online = true;
    page.again();
    await left();
  });
});

describe("Google から戻ったとき", () => {
  it("認可コードを 1 度だけ送って接続を終え、会話の AI が自動で続けることを出す", async () => {
    expect(comeBack()).toBe(TEAM);
    const page = open();
    await shows(page, "Google に接続しました");
    expect(page.text()).toContain("会話の AI が、自動で続きを進めます");
    expect(page.calls("connections.complete")).toEqual([{ state: STATE, code: "acme-code", idempotency_key: expect.any(String) }]);
    expect(page.calls("connections.create")).toEqual([]);
    expect(sessionStorage.getItem(CONNECTOR_FLOW_KEY)).toBeNull();
  });

  it.each<[string, string, Answer | null, string, string]>([
    ["許可しなかった", `?error=access_denied&state=${STATE}`, null, "接続していません", "何も保存していません"],
    ["権限が足りない", `?code=acme-code&state=${STATE}`, { ok: false, status: 409, reason: "connection_scope_missing", missing_scopes: ["https://www.googleapis.com/auth/drive.readonly"] }, "権限が足りません", "ドライブのファイルの読み取り"],
    ["期限が切れたか、始めた本人でない", `?code=acme-code&state=${STATE}`, refusal(409, "connection_flow_invalid"), "続きから進められません", "始めたときと違うアカウントでサインインしています"],
    ["始めた記録と合わない", "?code=acme-code&state=other", null, "続きから進められません", "もう一度接続してください"],
    ["Google が認可コードを断った", `?code=acme-code&state=${STATE}`, refusal(409, "connection_code_rejected"), "接続できませんでした", "許可を受け付けませんでした"],
  ])("%sときは、理由を出し、押すとつなぎ始める", async (_name, search, complete, title, text) => {
    comeBack(search);
    const page = open(complete === null ? {} : { complete: () => complete });
    await shows(page, title);
    expect(page.text()).toContain(text);
    expect(page.calls("connections.complete")).toHaveLength(complete === null ? 0 : 1);
    expect(page.calls("connections.create")).toEqual([]);
    page.again();
    await left();
  });

  const mismatch = (account: string | null) => (): Answer => ({ ok: false, status: 409, reason: "connection_company_mismatch", account, company_domains: ["example.com", "example.org"] });
  const facts = (page: Page) => [...page.host.querySelectorAll("dd")].map((dd) => dd.textContent);

  it("会社が合わなければ、選んだアカウントと使える会社を出し、押すとつなぎ始める", async () => {
    comeBack();
    const page = open({ complete: mismatch("me@example.net") });
    await shows(page, "会社の違うアカウントです");
    expect(facts(page)).toEqual(["me@example.net", "example.com", "example.org"]);
    page.again();
    await left();
  });

  it("選んだアカウントが分からなければ、そのことと使える会社を出す", async () => {
    comeBack();
    const page = open({ complete: mismatch(null) });
    await shows(page, "会社の違うアカウントです");
    expect(facts(page)).toEqual(["確認できませんでした", "example.com", "example.org"]);
  });

  it.each<["owner" | "member", string, (string | null)[]]>([
    ["member", "チームのオーナーに、設定の「チーム」の「コネクタ」での登録を頼んでください", ["会話へ戻る"]],
    ["owner", "会社のドメイン（example.com など）をチーム「サンプル」に登録してください", ["会社のドメインを登録する"]],
  ])("会社のドメインが空なら、%s に、オーナーが登録する案内を出す", async (role, text, links) => {
    comeBack();
    const page = open({ role, complete: () => refusal(409, "domain_missing") });
    await shows(page, "会社のドメインの登録がまだありません");
    expect(page.text()).toContain(text);
    expect([...page.host.querySelectorAll("a")].map((a) => a.textContent)).toEqual(links);
    // 移った先で登録できることは、team-screen.test.tsx が見る
    if (role === "owner") expect(page.host.querySelector("a")?.getAttribute("href")).toBe(teamConnectorsPath(TEAM));
  });

  it("つなぐページから始めた戻りは「プラグイン」のページに渡さず、「プラグイン」のページから始めた戻りはつなぐページに渡さない", () => {
    comeBack();
    expect(takeConnectorReturn(sessionStorage)).toBeNull();
    expect(takeConnectorReturn(sessionStorage, OTHER)).toBeNull();
    expect(takeConnectorReturn(sessionStorage, TEAM)).not.toBeNull();
    saveConnectorFlow(sessionStorage, { connector: "google_workspace", state: STATE });
    expect(keepConnectorReturn(sessionStorage, `?code=acme-code&state=${STATE}`)).toBeNull();
    expect(takeConnectorReturn(sessionStorage, TEAM)).toBeNull();
    expect(takeConnectorReturn(sessionStorage)).not.toBeNull();
  });
});

it("求める権限のすべてに、利用者に出す名前がある", () => {
  const google = CONNECTORS.find(({ id }) => id === "google_workspace")!;
  const scopes = google.type === "oauth" ? Object.values(google.scopes).flat() : [];
  expect(Object.keys(SCOPE_NAMES).toSorted()).toEqual([...new Set(scopes)].toSorted());
});
