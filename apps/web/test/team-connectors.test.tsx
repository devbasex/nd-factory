import { CONNECTORS, type Connector, type OauthConnector } from "@nd-factory/contracts/connectors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { TeamConnectors } from "../src/screens/team-connectors.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 設定の「チーム」のコネクタの項目（docs/nd-factory/connector-connections.md の「チームのページ」）。
// 書く道具の有無と登録の要否を組み合わせて見るので、作り物の種類を渡す。トグルでの出し分けは team-screen.test.tsx が見る

type Item = Record<string, unknown>;
type Answer = { ok: true; item: unknown } | { ok: false; status: number; reason: string };

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const SECRET = "example-value-1";
const typeOf = (id: string, name: string, app: "auto" | "team", accesses: readonly ("read" | "write")[] = ["read", "write"]) => ({ id, name: { ja: name, en: name }, use: { ja: "ファイルの検索", en: "Search files" }, type: "oauth", app, tools: accesses.map((access) => ({ name: `acme-${access}`, access })) }) as unknown as Connector;
const TYPES = [typeOf("acme_wiki", "Acme Wiki", "auto"), typeOf("acme_drive", "Acme Drive", "team"), typeOf("acme_chat", "Acme Chat", "team")];
const limitRow = (connector: string, limit: string | null = null, version: number | null = null): Item => ({ connector, limit, version });
const app = (connector: string, version = 1): Item => ({ connector, updated_at: "2026-01-01T00:00:00.000Z", version });

beforeEach(() => installLocks());
afterEach(unmountAll);

const company = (over: Item = {}): Item => ({ team_id: TEAM, company_domains: [], google_cloud_projects: [], aws_accounts: [], version: null, ...over });
const ACME = company({ company_domains: ["example.com"], google_cloud_projects: ["acme-prod"], aws_accounts: ["123456789012"], version: 4 });

type Options = { owner?: boolean; companyRow?: Item; hd?: string; types?: readonly Connector[]; apps?: Item[]; limits?: Item[]; refuse?: Answer; canList?: () => boolean };

/** 登録を持つ作り物のサーバー。秘密は受け取るだけで、返さない */
function open({ owner = true, types = TYPES, apps = [], limits = types.map(({ id }) => limitRow(id)), refuse, canList = () => true, companyRow = company(), hd }: Options = {}) {
  const sent: { name: string; item: Item }[] = [];
  const server = { apps, limits, refuse, company: companyRow };
  const write = (name: string, item: Item): Answer => {
    if (server.refuse !== undefined) return server.refuse;
    if (name === "connector_companies.update") {
      server.company = { ...item, version: ((item["version"] as number | null) ?? 0) + 1 };
      return { ok: true, item: server.company };
    }
    const connector = item["connector"] as string;
    if (name === "connector_limits.update") {
      const chosen = limitRow(connector, item["limit"] as string | null, item["limit"] === null ? null : ((item["version"] as number | null) ?? 0) + 1);
      server.limits = server.limits.map((one) => (one["connector"] === connector ? chosen : one));
      return { ok: true, item: chosen };
    }
    const others = server.apps.filter((one) => one["connector"] !== connector);
    if (name === "connector_apps.delete") {
      server.apps = others;
      return { ok: true, item: { connector } };
    }
    if (item["company_domains"] !== undefined) server.company = { ...server.company, company_domains: item["company_domains"], version: 1 };
    const row = app(connector, name === "connector_apps.create" ? 1 : (item["version"] as number) + 1);
    server.apps = [...others, row];
    return { ok: true, item: row };
  };
  const client = {
    call: async (name: string, [item]: readonly Item[]) => {
      sent.push({ name, item: item! });
      const one = { "connector_companies.get": server.company, "users.get": { logins: [{ idp: "github" }, { idp: "google", ...(hd === undefined ? {} : { hosted_domain: hd }) }] } }[name];
      const result = one !== undefined ? { ok: true, item: one } : !name.endsWith(".list") ? write(name, item!) : canList() ? { ok: true, items: name === "connector_limits.list" ? server.limits : server.apps, next_cursor: null } : { ok: false, status: 503, reason: "unavailable" };
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R9">;
  const io = {
    online: () => true,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const { host } = render(<TeamConnectors {...{ client, io, owner, types }} teamId={TEAM} returnTo={`/t/${TEAM}`} />, createI18n("ja", "UTC", () => NOW));
  const row = (connector: string) => host.querySelector<HTMLElement>(`[data-connector="${connector}"]`)!;
  const field = (label: string) => [...host.querySelectorAll<HTMLInputElement>("[data-part='app-form'] input")].find((input) => host.querySelector(`label[for="${input.id}"]`)?.textContent?.startsWith(label));
  return {
    host,
    server,
    row,
    field,
    form: () => host.querySelector<HTMLElement>("[data-part='app-form']"),
    buttons: (connector: string) => [...row(connector).querySelectorAll("button")].map((button) => button.textContent),
    calls: (name: string) => sent.filter((call) => call.name === name).map(({ item }) => item),
    fill: (id: string, secret: string) => {
      typeInto(field("クライアント ID"), id);
      typeInto(field("クライアントの秘密"), secret);
    },
  };
}

/** 秘密が、文にも属性にも欄の値にも残っていない */
const expectNoSecret = (host: HTMLElement) => {
  expect(host.innerHTML).not.toContain(SECRET);
  expect([...host.querySelectorAll("input")].map((input) => input.value)).not.toContain(SECRET);
};

describe("オーナー", () => {
  it("アプリを登録でき、登録した後のページと開き直した欄に秘密を出さない", async () => {
    const page = open();
    await until(() => expect(page.row("acme_drive").textContent).toContain("未登録"));
    click(buttonNamed(page.row("acme_drive"), "アプリを登録"));
    expect(page.form()?.textContent).toContain(`${window.location.origin}/connectors/return`);
    expect(document.activeElement).toBe(page.field("クライアント ID"));
    expect(page.field("クライアントの秘密")?.type).toBe("password");
    page.fill("client-a", SECRET);
    click(buttonNamed(page.form()!, "登録"));
    await until(() => expect(page.row("acme_drive").textContent).toContain("登録済み"));
    expect(page.row("acme_drive").textContent).toContain("Acme Drive のアプリを登録しました");
    expect(page.calls("connector_apps.create")).toEqual([{ team_id: TEAM, connector: "acme_drive", client_id: "client-a", client_secret: SECRET, idempotency_key: expect.any(String) }]);
    expect(page.row("acme_chat").textContent).toContain("未登録");
    expect(page.form()).toBeNull();
    expectNoSecret(page.host);

    click(buttonNamed(page.row("acme_drive"), "入れ替える"));
    expect(page.field("クライアントの秘密")?.value).toBe("");
    expectNoSecret(page.host);
  });

  it.each([
    ["空のままなら、クライアント ID を送らずに秘密だけを入れ替える", "", {}],
    ["入れると、別のアプリに替える", "client-b", { client_id: "client-b" }],
  ])("クライアント ID を%s", async (_label, id, sentId) => {
    const page = open({ apps: [app("acme_drive", 3)] });
    await until(() => expect(buttonNamed(page.row("acme_drive"), "入れ替える")).toBeDefined());
    click(buttonNamed(page.row("acme_drive"), "入れ替える"));
    page.fill(id, SECRET);
    click(buttonNamed(page.form()!, "入れ替え"));
    await until(() => expect(page.row("acme_drive").textContent).toContain("Acme Drive のアプリを入れ替えました"));
    expect(page.calls("connector_apps.update")).toEqual([{ team_id: TEAM, connector: "acme_drive", version: 3, client_secret: SECRET, ...sentId }]);
    expectNoSecret(page.host);
  });

  it("削除は、戻せないことを確かめてから送り、未登録に戻す", async () => {
    const page = open({ apps: [app("acme_drive", 2)] });
    await until(() => expect(buttonNamed(page.row("acme_drive"), "削除")).toBeDefined());
    click(buttonNamed(page.row("acme_drive"), "削除"));
    const dialog = page.host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("全員が接続し直すまで使えません");
    expect(page.calls("connector_apps.delete")).toEqual([]);
    click(buttonNamed(dialog, "削除"));
    await until(() => expect(page.row("acme_drive").textContent).toContain("未登録"));
    expect(page.calls("connector_apps.delete")).toEqual([{ team_id: TEAM, connector: "acme_drive", version: 2 }]);
    expect(page.row("acme_drive").textContent).toContain("Acme Drive のアプリを削除しました");
  });

  it("空の欄と、空白の入った秘密は、送らずに欄の下へ理由を出す", async () => {
    const page = open();
    await until(() => expect(buttonNamed(page.row("acme_drive"), "アプリを登録")).toBeDefined());
    click(buttonNamed(page.row("acme_drive"), "アプリを登録"));
    click(buttonNamed(page.form()!, "登録"));
    expect(page.form()?.textContent).toContain("クライアント ID を入力してください");
    expect(page.form()?.textContent).toContain("クライアントの秘密を入力してください");
    page.fill("client-a", "with space");
    click(buttonNamed(page.form()!, "登録"));
    expect(page.form()?.textContent).toContain("空白・改行・全角の文字が入っています");
    expect(page.calls("connector_apps.create")).toEqual([]);
  });

  it("キャンセルすると、入力した秘密を捨て、開いたボタンへ戻る", async () => {
    const page = open();
    await until(() => expect(buttonNamed(page.row("acme_drive"), "アプリを登録")).toBeDefined());
    const opener = buttonNamed(page.row("acme_drive"), "アプリを登録")!;
    opener.focus();
    click(opener);
    page.fill("client-a", SECRET);
    click(buttonNamed(page.form()!, "キャンセル"));
    expect(page.form()).toBeNull();
    expect(document.activeElement).toBe(opener);
    click(opener);
    expectNoSecret(page.host);
  });

  it.each([
    ["connector_app_taken", 409, "先にアプリが登録されています"],
    ["connector_app_unneeded", 400, "アプリの登録は不要です"],
    ["feature_disabled", 404, "今はコネクタを使えません"],
  ])("%s で断られたら、理由をその行に出し、入力を残す", async (reason, status, text) => {
    const page = open({ refuse: { ok: false, status, reason } });
    await until(() => expect(buttonNamed(page.row("acme_drive"), "アプリを登録")).toBeDefined());
    click(buttonNamed(page.row("acme_drive"), "アプリを登録"));
    page.fill("client-a", SECRET);
    click(buttonNamed(page.form()!, "登録"));
    await until(() => expect(page.row("acme_drive").querySelector('[data-part="connector-note"]')?.textContent).toContain(text));
    expect(page.field("クライアント ID")?.value).toBe("client-a");
  });
});

const GOOGLE = CONNECTORS.find((type): type is OauthConnector => type.id === "google_workspace" && type.type === "oauth")!;
const DOMAINS_LABEL = "会社のドメイン";
const inputIn = (part: Element | null, label: string) => [...(part?.querySelectorAll("label") ?? [])].find(({ textContent }) => textContent?.startsWith(label))?.parentElement?.querySelector("input");

describe("Google のアプリの登録に要る会社のドメイン", () => {
  const openGoogle = async (options: Options) => {
    const page = open({ types: [GOOGLE], ...options });
    await until(() => expect(buttonNamed(page.row(GOOGLE.id), "アプリを登録")).toBeDefined());
    click(buttonNamed(page.row(GOOGLE.id), "アプリを登録"));
    page.fill("client-a", SECRET);
    return { ...page, register: () => click(buttonNamed(page.form()!, "登録")) };
  };

  it("登録するオーナーの Google アカウントの会社が初めから入り、そのまま登録できる", async () => {
    const page = await openGoogle({ hd: "example.com" });
    expect(page.field(DOMAINS_LABEL)?.value).toBe("example.com");
    expect(page.form()?.textContent).toContain("あなたの Google アカウントの会社です");
    page.register();
    await until(() => expect(page.row(GOOGLE.id).textContent).toContain("登録済み"));
    expect(page.calls("connector_apps.create")).toMatchObject([{ company_domains: ["example.com"] }]);
    expect(page.host.querySelector('[data-part="team-company"] dd')?.textContent).toBe("example.com");
  });

  it("会社が分からなければ空の欄で求め、空か形の違う値では送らず、入れれば登録できる", async () => {
    const page = await openGoogle({});
    expect(page.field(DOMAINS_LABEL)?.value).toBe("");
    page.register();
    expect(page.form()?.textContent).toContain("会社のドメインを入力してください");
    typeInto(page.field(DOMAINS_LABEL), "me@example.com");
    page.register();
    expect(page.form()?.textContent).toContain("ドメインだけを入力してください");
    expect(page.calls("connector_apps.create")).toEqual([]);
    typeInto(page.field(DOMAINS_LABEL), "Example.com、 example.org,example.com");
    page.register();
    await until(() => expect(page.row(GOOGLE.id).textContent).toContain("登録済み"));
    expect(page.calls("connector_apps.create")).toMatchObject([{ company_domains: ["example.com", "example.org"] }]);
  });

  it("決めてあるドメインがあれば、アカウントの会社でなくそれを出し、変えなければ送らない", async () => {
    const page = await openGoogle({ hd: "example.net", companyRow: ACME });
    expect(page.field(DOMAINS_LABEL)?.value).toBe("example.com");
    page.register();
    await until(() => expect(page.row(GOOGLE.id).textContent).toContain("登録済み"));
    expect(page.calls("connector_apps.create")[0]).not.toHaveProperty("company_domains");
  });
});

describe("会社のドメインと使ってよい先", () => {
  const section = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="team-company"]')!;
  const valuesIn = (host: HTMLElement) => [...section(host).querySelectorAll("dd")].map(({ textContent }) => textContent);

  it("オーナーは、今の値を見て変え、保存できる", async () => {
    const page = open({ companyRow: ACME });
    await until(() => expect(valuesIn(page.host)).toEqual(["example.com", "acme-prod", "123456789012"]));
    click(buttonNamed(section(page.host), "編集"));
    typeInto(inputIn(section(page.host), DOMAINS_LABEL), "example.com, example.org");
    typeInto(inputIn(section(page.host), "使ってよい Google Cloud"), "acme-prod, acme-data");
    typeInto(inputIn(section(page.host), "使ってよい AWS"), "1234");
    click(buttonNamed(section(page.host), "保存"));
    expect(section(page.host).textContent).toContain("12 桁の数字で入力してください");
    expect(page.calls("connector_companies.update")).toEqual([]);
    typeInto(inputIn(section(page.host), "使ってよい AWS"), "");
    click(buttonNamed(section(page.host), "保存"));
    await until(() => expect(valuesIn(page.host)).toEqual(["example.com, example.org", "acme-prod, acme-data", "未登録"]));
    expect(section(page.host).textContent).toContain("会社の設定を保存しました");
    expect(section(page.host).querySelector("input")).toBeNull();
    expect(page.calls("connector_companies.update")).toEqual([{ team_id: TEAM, version: 4, company_domains: ["example.com", "example.org"], google_cloud_projects: ["acme-prod", "acme-data"], aws_accounts: [] }]);
  });

  it("Google のアプリがあるのにドメインが空なら、オーナーに欄を開いて求め、保存すると今の値になる", async () => {
    const page = open({ types: [GOOGLE], apps: [app(GOOGLE.id)], hd: "example.com" });
    await until(() => expect(section(page.host)?.textContent).toContain("会社のドメインを登録してください"));
    expect(inputIn(section(page.host), DOMAINS_LABEL)?.value).toBe("example.com");
    click(buttonNamed(section(page.host), "保存"));
    await until(() => expect(valuesIn(page.host)).toEqual(["example.com", "未登録", "未登録"]));
    expect(page.calls("connector_companies.update")).toMatchObject([{ version: null, company_domains: ["example.com"] }]);
  });

  it.each([
    ["決めてある", ACME, ["example.com", "acme-prod", "123456789012"]],
    ["空の", company(), ["未登録", "未登録", "未登録"]],
  ])("メンバーには、%s値だけを見せ、変える操作を出さず、本人の行も読まない", async (_label, companyRow, shown) => {
    const page = open({ owner: false, types: [GOOGLE], apps: [app(GOOGLE.id)], companyRow });
    await until(() => expect(valuesIn(page.host)).toEqual(shown));
    expect(section(page.host).querySelectorAll("button, input")).toHaveLength(0);
    expect(section(page.host).textContent).toContain("変更できるのは、チームのオーナーです");
    expect(page.calls("users.get")).toEqual([]);
  });

  it("保存の前にほかのオーナーが変えていたら、断られた理由を出し、入力を残す", async () => {
    const page = open({ companyRow: ACME, refuse: { ok: false, status: 409, reason: "version_mismatch" } });
    await until(() => expect(buttonNamed(section(page.host), "編集")).toBeDefined());
    click(buttonNamed(section(page.host), "編集"));
    typeInto(inputIn(section(page.host), DOMAINS_LABEL), "example.org");
    click(buttonNamed(section(page.host), "保存"));
    await until(() => expect(section(page.host).querySelector('[data-part="connector-note"] [role="alert"]')).not.toBeNull());
    expect(inputIn(section(page.host), DOMAINS_LABEL)?.value).toBe("example.org");
  });
});

describe("アプリを作る手順", () => {
  const openForm = async (type: Connector) => {
    const page = open({ types: [type] });
    await until(() => expect(buttonNamed(page.row(type.id), "アプリを登録")).toBeDefined());
    click(buttonNamed(page.row(type.id), "アプリを登録"));
    return { form: page.form()!, steps: [...page.form()!.querySelectorAll('[data-part="google-app-steps"] > li')] };
  };
  const linksIn = (element: Element | undefined) => [...(element?.querySelectorAll("a") ?? [])].map(({ href }) => href);

  it("Google の欄に、設計の手順を、設定のページのリンクと一緒に順に出す", async () => {
    const { steps } = await openForm(GOOGLE);
    const expected = [
      ["有効に", "/projectcreate"],
      ["「内部」", "/auth/audience"],
      ["「データアクセス」", "/auth/scopes"],
      ["「ウェブ アプリケーション」", "/auth/clients"],
    ] as const;
    expect(steps).toHaveLength(expected.length + 1);
    for (const [index, [text, path]] of expected.entries()) {
      expect(steps[index]?.textContent).toContain(text);
      expect(linksIn(steps[index])).toContain(`https://console.cloud.google.com${path}`);
    }
    expect(steps[4]?.textContent).toContain("ID と秘密");
    expect(document.activeElement).toBe(steps[0]?.querySelector("a"));
  });

  it("宣言にある MCP サーバーのサービスを、すべて有効にする一覧に出す", async () => {
    const { steps } = await openForm(GOOGLE);
    const servers = GOOGLE.endpoints.filter(({ use }) => use === "mcp").map(({ url }) => `https://console.cloud.google.com/apis/library/${new URL(url).host}`);
    expect(servers).not.toEqual([]);
    expect(linksIn(steps[0])).toEqual(expect.arrayContaining(servers));
  });

  it("クライアントを作る手順に、AI のエージェント用を選ぶことと、選ばないと断られることを出す", async () => {
    const { steps } = await openForm(GOOGLE);
    expect(steps[3]?.textContent).toContain("Use this client for an AI-powered agent");
    expect(steps[3]?.textContent).toContain("MCP サーバーが接続を断ります");
  });

  it("宣言に足した権限も重ねずに出し、権限と戻り先の URL を押してコピーできる", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    try {
      const added = "https://www.googleapis.com/auth/example.readonly";
      const { steps } = await openForm({ ...GOOGLE, scopes: { ...GOOGLE.scopes, read: [...GOOGLE.scopes.read, added] } });
      const scopes = [...GOOGLE.scopes.read, added].join("\n");
      expect(steps[2]?.querySelector("pre")?.textContent).toBe(scopes);
      click(steps[2]?.querySelector("button"));
      click(steps[3]?.querySelector("button"));
      await until(() => expect(writeText.mock.calls).toEqual([[scopes], [`${window.location.origin}/connectors/return`]]));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(CONNECTORS.filter((type) => type.type === "oauth" && type.app === "team" && type.id !== "google_workspace"))("$id の案内は、管理ページでアプリを作る 1 文と戻り先の URL のまま", async (type) => {
    const { form, steps } = await openForm(type);
    expect(steps).toEqual([]);
    expect(linksIn(form)).toEqual([]);
    expect([...form.querySelectorAll("p")].slice(0, 2).map((line) => line.textContent)).toEqual([`${type.name.ja} の管理ページで社内用のアプリを作り、許可の後の戻り先に、次の URL を登録してください。`, `${window.location.origin}/connectors/return コピー`]);
    expect(document.activeElement).toBe(form.querySelector("input"));
  });
});

describe("チームの上限", () => {
  const choices = (page: ReturnType<typeof open>, connector: string) => [...page.row(connector).querySelectorAll<HTMLInputElement>('[data-part="limit"] input[type="radio"]')];
  const chosen = (page: ReturnType<typeof open>, connector: string) => choices(page, connector).find((input) => input.checked)?.closest("label")?.textContent;

  it("オーナーは、登録の要らない種類も、確認を挟まずに停止・読み取りだけ・読み書きへ変えられる", async () => {
    const page = open();
    await until(() => expect(chosen(page, "acme_wiki")).toContain("読み書き"));
    for (const [at, label, done] of [[2, "停止", "停止しました"], [1, "読み取りだけ", "読み取りだけにしました"], [0, "読み書き", "読み書きできるようにしました"]] as const) {
      click(choices(page, "acme_wiki")[at]);
      await until(() => expect(chosen(page, "acme_wiki")).toContain(label));
      await until(() => expect(page.row("acme_wiki").querySelector('[data-part="connector-note"]')?.textContent).toContain(done));
    }
    const target = { team_id: TEAM, connector: "acme_wiki" };
    expect(page.calls("connector_limits.update")).toEqual([
      { ...target, limit: "stopped", version: null },
      { ...target, limit: "read_only", version: 1 },
      { ...target, limit: null, version: 2 },
    ]);
    expect(chosen(page, "acme_drive")).toContain("読み書き");
  });

  it("メンバーには今の範囲だけを出し、選ぶ欄を出さない", async () => {
    const page = open({ owner: false, limits: [limitRow("acme_wiki", "stopped", 1), limitRow("acme_drive", "read_only", 1), limitRow("acme_chat")] });
    const shown = (connector: string) => page.row(connector).querySelector('[data-part="limit"]')?.textContent;
    await until(() => expect(shown("acme_wiki")).toContain("停止"));
    expect(shown("acme_drive")).toContain("読み取りだけ");
    expect(shown("acme_chat")).toContain("読み書き");
    expect(page.host.querySelectorAll("input, button")).toHaveLength(0);
  });

  it("書く道具の無い種類は、読み取りだけと停止の 2 つから選ばせ、読み書きできるとは出さない", async () => {
    const page = open({ types: [typeOf("acme_design", "Acme Design", "team", ["read"])], limits: [limitRow("acme_design", "read_only", 1)] });
    await until(() => expect(chosen(page, "acme_design")).toContain("読み取りだけ"));
    expect(choices(page, "acme_design")).toHaveLength(2);
    for (const [at, done] of [[1, "停止しました"], [0, "読み取りだけにしました"]] as const) {
      click(choices(page, "acme_design")[at]);
      await until(() => expect(page.row("acme_design").querySelector('[data-part="connector-note"]')?.textContent).toContain(done));
    }
    expect(page.calls("connector_limits.update").map(({ limit }) => limit)).toEqual(["stopped", null]);
    expect(page.row("acme_design").textContent).not.toContain("読み書き");
  });

  it("書く道具の無い種類は、メンバーにも読み取りだけと出す", async () => {
    const page = open({ owner: false, types: [typeOf("acme_design", "Acme Design", "team", ["read"])] });
    await until(() => expect(page.row("acme_design").querySelector('[data-part="limit"]')?.textContent).toContain("読み取りだけ"));
  });

  it("断られたら理由をその行に出し、選んだ範囲を変えない", async () => {
    const page = open({ refuse: { ok: false, status: 404, reason: "feature_disabled" } });
    await until(() => expect(choices(page, "acme_wiki")).toHaveLength(3));
    click(choices(page, "acme_wiki")[2]);
    await until(() => expect(page.row("acme_wiki").querySelector('[data-part="connector-note"]')?.textContent).toContain("今はコネクタを使えません"));
    expect(chosen(page, "acme_wiki")).toContain("読み書き");
  });

  it("アカウントグループの名前も欄も出さない", async () => {
    const page = open({ apps: [app("acme_drive")] });
    await until(() => expect(choices(page, "acme_wiki")).toHaveLength(3));
    expect(page.host.textContent).not.toContain("グループ");
    expect(page.host.querySelector('select, [data-part="account-groups"]')).toBeNull();
  });
});

describe("種類の行", () => {
  it("メンバーには、登録の有無だけを出し、変える操作を出さない", async () => {
    const page = open({ owner: false, apps: [app("acme_drive")] });
    await until(() => expect(page.row("acme_drive").textContent).toContain("登録済み"));
    expect(page.row("acme_chat").textContent).toContain("オーナーがアプリを登録するまで、メンバーは接続できません");
    expect(page.host.querySelectorAll("button")).toHaveLength(0);
  });

  it("登録の要らない種類は、オーナーにも登録のボタンを出さない", async () => {
    const page = open({ types: TYPES.slice(0, 1) });
    await until(() => expect(page.calls("connector_apps.list")).toHaveLength(1));
    expect(page.row("acme_wiki").textContent).toContain("アプリの登録は不要です");
    expect(page.buttons("acme_wiki")).toEqual([]);
  });

  it("使える種類が 1 つも無ければ、そのことを出し、登録を読まない", () => {
    const page = open({ types: [] });
    expect(page.host.textContent).toContain("使えるコネクタは、まだありません");
    expect(page.calls("connector_apps.list")).toEqual([]);
  });

  it("登録を読めなければ、未登録と出さずに読み直しを出し、読めたら操作を出す", async () => {
    let isDown = true;
    const page = open({ canList: () => !isDown });
    await until(() => expect(page.host.querySelector('[data-part="connectors-unread"]')).not.toBeNull());
    expect(page.row("acme_drive").textContent).not.toContain("未登録");
    expect(page.buttons("acme_drive")).toEqual([]);
    isDown = false;
    click(buttonNamed(page.host.querySelector<HTMLElement>('[data-part="connectors-unread"]')!, "もう一度読む"));
    await until(() => expect(page.buttons("acme_drive")).toEqual(["アプリを登録"]));
  });
});
