import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { itemReasonsOf } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECTOR_FLOW_KEY, keepConnectorReturn, returnedGroup, saveConnectorFlow, takeConnectorReturn } from "../src/app/connector-flow.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { type ConnectorTeams, REVOKE_STEPS } from "../src/screens/me-connectors.tsx";
import { PluginList } from "../src/screens/me-plugins.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 「プラグイン」のページのコネクタの、戻りの受け取りと、断られた理由の文（docs/nd-factory/connector-connections.md の「ページ」）。
// 別のオリジンへ出て戻る通しと見え方は e2e/connectors.spec.ts が見る

type Item = Record<string, unknown>;
type Answer = { ok: true; item: unknown } | { ok: false; status: number; reason: string };

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const STATE = "01935b4e-7c2a-7d10-8f3e-00000000fbf0";
const B = "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01";
const ISS = "https://mcp.example.com";
const connection = (n: number, over: Item = {}): Item => ({
  connection_id: `cnn_01935b4e-7c2a-7d10-8f3e-00000000fb0${n}`,
  connector: "notion",
  host: null,
  account_group: "default",
  state: "connected",
  access: "read",
  enabled: true,
  stopped_teams: [],
  project_ids: [],
  future_projects: true,
  owner_only: false,
  connected_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});
const CONFIRMED: Answer = { ok: true, item: { connection_id: connection(1)["connection_id"], connector: "notion", account_group: "default", state: "connected", enabled: true, version: 1 } };

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
});
afterEach(unmountAll);

type Options = { rows?: Item[]; answers?: Record<string, () => Answer>; ready?: boolean; selected?: "default" | typeof B; canList?: () => boolean; plugins?: Item[]; online?: boolean; noConnectors?: boolean; off?: readonly string[]; locale?: "ja" | "en"; at?: string; projects?: ReadonlyMap<string, string> | null; teams?: ConnectorTeams };

const [WEB, API] = ["prj_01935b4e-7c2a-7d10-8f3e-00000000a011", "prj_01935b4e-7c2a-7d10-8f3e-00000000a012"];
const PROJECTS: ReadonlyMap<string, string> = new Map([[WEB, "acme-web"], [API, "acme-api"]]);

function open({ rows = [], answers = {}, ready = true, selected, canList = () => true, plugins = [], online = true, noConnectors = false, off = [], locale = "ja", at, projects = PROJECTS, teams = [] }: Options = {}) {
  const sent: { name: string; item: Item }[] = [];
  const counts: unknown[] = [];
  const client = {
    call: async (name: string, [item]: readonly Item[]) => {
      sent.push({ name, item: item! });
      const list = (items: Item[]) => ({ ok: true, items, next_cursor: null });
      const result = name === "plugins.list" ? (answers[name]?.() ?? list(plugins)) : name === "connections.list" ? (canList() ? list(rows) : { ok: false, status: 503, reason: "unavailable" }) : answers[name]!();
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R14">;
  const io = {
    online: () => online,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const flags = new Map(noConnectors ? [] : [["connectors", true], ["connectors.notion", true], ["connectors.figma", true], ["connectors.hubspot", true]].filter(([name]) => !off.includes(name as string)) as [string, boolean][]);
  const groupOf = (one: Options["selected"]) => (one === undefined ? undefined : { selected: one, name: "取引先 B", places: [] });
  const view = (isReady: boolean, group = groupOf(selected)) => (
    <FeatureFlagsContext value={flags}>
      <PluginList {...{ client, io, group, projects, teams }} ready={isReady} onCount={(count) => void counts.push(count)} />
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(view(ready), createI18n(locale, "UTC", () => NOW), at);
  return {
    host,
    counts,
    note: () => host.querySelector('[data-part="connector-note"]')?.textContent ?? "",
    calls: (name: string) => sent.filter((call) => call.name === name).map(({ item }) => item),
    letReady: () => rerender(view(true)),
    choose: (one: "default" | typeof B) => rerender(view(true, groupOf(one))),
  };
}

/** 許可のページから戻ったところ */
const comeBack = (search = `?code=acme-code&state=${STATE}&iss=${encodeURIComponent(ISS)}`) => {
  saveConnectorFlow(sessionStorage, { connector: "notion", state: STATE, group: B });
  keepConnectorReturn(sessionStorage, search);
};

describe("戻りの保存", () => {
  it("始めた記録と合う戻りだけを、認可コードと発行元つきで 1 度だけ渡す", () => {
    comeBack();
    expect(returnedGroup(sessionStorage)).toBe(B);
    expect(takeConnectorReturn(sessionStorage)).toEqual({ connector: "notion", returned: { state: STATE, code: "acme-code", iss: ISS } });
    expect(takeConnectorReturn(sessionStorage)).toBeNull();
    expect(sessionStorage.getItem(CONNECTOR_FLOW_KEY)).toBeNull();
  });

  it.each([
    ["相手のページで断った", `?error=access_denied&state=${STATE}`, "refused"],
    ["始めた記録と state が違う", "?code=stolen&state=other", "lost"],
  ])("%s戻りは、認可コードを渡さない", (_label, search, failed) => {
    comeBack(search);
    expect(sessionStorage.getItem(CONNECTOR_FLOW_KEY)).not.toContain("stolen");
    expect(takeConnectorReturn(sessionStorage)?.returned).toEqual({ failed });
  });

  it("始めた記録が無くても、続けられなかったと分かる。戻る前は何も渡さない", () => {
    keepConnectorReturn(sessionStorage, "?code=stolen&state=x");
    expect(takeConnectorReturn(sessionStorage)).toEqual({ connector: null, returned: { failed: "lost" } });
    saveConnectorFlow(sessionStorage, { connector: "notion", state: STATE, group: B });
    expect(takeConnectorReturn(sessionStorage)).toBeNull();
    expect(returnedGroup(sessionStorage)).toBeNull();
  });
});

describe("戻りの受け取り", () => {
  it("送信の口がそろってから 1 度だけ送り、つないだと出す", async () => {
    comeBack();
    const page = open({ ready: false, answers: { "connections.complete": () => CONFIRMED } });
    await until(() => expect(page.calls("connections.list")).toHaveLength(1));
    expect(page.calls("connections.complete")).toEqual([]);
    page.letReady();
    await until(() => expect(page.note()).toContain("Notion に接続しました"));
    expect(page.calls("connections.complete")).toEqual([{ state: STATE, code: "acme-code", iss: ISS, idempotency_key: expect.any(String) }]);
  });

  it("相手のページで断ったら、送らずに、つないでいないことと次にすることを出す", async () => {
    comeBack(`?error=access_denied&state=${STATE}`);
    const page = open();
    await until(() => expect(page.note()).toContain("Notion に接続していません"));
    expect(page.calls("connections.complete")).toEqual([]);
  });

  it("相手が答えなければ、「確認し直す」で同じ認可コードをもう一度送れる", async () => {
    comeBack();
    let isDown = true;
    const page = open({ answers: { "connections.complete": () => (isDown ? { ok: false, status: 503, reason: "connector_unreachable" } : CONFIRMED) } });
    await until(() => expect(buttonNamed(page.host, "確認し直す")).toBeDefined());
    isDown = false;
    click(buttonNamed(page.host, "確認し直す"));
    await until(() => expect(page.note()).toContain("Notion に接続しました"));
    expect(new Set(page.calls("connections.complete").map((item) => item["code"]))).toEqual(new Set(["acme-code"]));
  });
});

describe("断られた理由と結果", () => {
  const { t } = createI18n("ja", "UTC", () => NOW);
  // 途中という答えと、相手が答えないことは、断りでなく、結果を確かめられない状態として出す
  const reasons = (["connections.complete", "connections.delete"] as const).flatMap((name) => itemReasonsOf(OPERATIONS.find((op) => op.name === name)!).filter(({ code }) => code !== "in_progress" && code !== "connector_unreachable").map(({ code, status }) => [name, code, status] as const));
  it.each(reasons)("%s の %s は、分からない理由の文にしない", async (name, reason, status) => {
    if (name === "connections.complete") comeBack();
    const page = open({ rows: [connection(1)], answers: { [name]: () => ({ ok: false, status, reason }) } });
    if (name === "connections.delete") {
      await until(() => expect(page.host.querySelector('[data-connector="notion"]')).not.toBeNull());
      click(page.host.querySelector('[aria-label="Notion のほかの操作"]'));
      click(buttonNamed(page.host, "切断する"));
    }
    await until(() => expect(page.host.querySelector('[data-part="connector-note"] [role="alert"]')).not.toBeNull());
    expect(page.note()).not.toContain(t("errors.reason.unknown"));
  });

  it("取り消しが届かなかったときの手順を、どの種類も持つ", () => {
    expect(CONNECTORS.map(({ id }) => id).filter((id) => REVOKE_STEPS[id] === undefined)).toEqual([]);
  });

  it("コネクタを読めなければ、何も無いとは出さず、読み直すと行が出る", async () => {
    let isUp = false;
    const page = open({ rows: [connection(1)], canList: () => isUp });
    await until(() => expect(page.host.querySelector('[data-part="connectors-unread"]')).not.toBeNull());
    expect(page.host.querySelector('[data-part="nothing"]')).toBeNull();
    isUp = true;
    click(buttonNamed(page.host, "もう一度読む"));
    await until(() => expect(page.host.querySelector('[data-connector="notion"]')).not.toBeNull());
  });
});

it.each([undefined, "/me?item=plugins&add=1"])("今の宣言の種類では、ログインの型の種類も「再ログイン」も出さない（%s）", async (at) => {
  expect(CONNECTORS.filter(({ type }) => type === "login")).toEqual([]);
  const page = open({ at, rows: [connection(1, { state: "reauth_required" }), connection(2, { connector: "figma" }), connection(3, { connector: "kaonavi" })] });
  await until(() => expect(page.host.textContent).toContain("Notion"));
  expect(page.host.querySelector('[data-part="login"], [data-connector="kaonavi"], [data-offer="kaonavi"]')).toBeNull();
  expect(page.host.textContent).not.toContain("再ログイン");
});

describe("チームのアプリでつなぐ種類", () => {
  const TEAMS = [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" }, { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a002", name: "取引先 B" }];
  const ADD = "/me?item=plugins&add=1";
  const missing = { "connections.create": (): Answer => ({ ok: false, status: 409, reason: "connector_app_missing" }) };
  const offer = (page: ReturnType<typeof open>) => page.host.querySelector('[data-offer="figma"]')!;
  const connect = async (page: ReturnType<typeof open>) => {
    await until(() => expect(offer(page)?.querySelector('[aria-label="Figma に接続する"]')).not.toBeNull());
    click(offer(page).querySelector('[aria-label="Figma に接続する"]'));
  };

  it("チームが 1 つなら選ばせずに送り、アプリが未登録なら、だれに何を頼むかを出す", async () => {
    const page = open({ teams: TEAMS.slice(0, 1), at: ADD, answers: missing });
    await connect(page);
    await until(() => expect(page.note()).toContain("チームのオーナーに"));
    expect(offer(page).querySelector("select")).toBeNull();
    expect(page.calls("connections.create")).toEqual([{ connector: "figma", team_id: TEAMS[0]!.team_id, idempotency_key: expect.any(String) }]);
  });

  it("チームが 2 つ以上なら、選んだチームのアプリでつなぐ", async () => {
    const page = open({ teams: TEAMS, at: ADD, answers: missing });
    await until(() => expect(offer(page)?.querySelector("select")).not.toBeNull());
    act(() => {
      const select = offer(page).querySelector("select")!;
      select.value = TEAMS[1]!.team_id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await connect(page);
    await until(() => expect(page.calls("connections.create")).toMatchObject([{ team_id: TEAMS[1]!.team_id }]));
  });

  it("チームが無ければ、接続のボタンの代わりに、チームに入ると接続できることを出す", async () => {
    const page = open({ teams: [], at: ADD });
    await until(() => expect(offer(page)?.textContent).toContain("チームに入ると接続できます"));
    expect(offer(page).querySelector("button")).toBeNull();
  });

  it("書く道具が無いので、書く範囲を選ばせない。つなぎ直しは接続だけを指す", async () => {
    const page = open({ rows: [connection(1, { connector: "figma" })], teams: TEAMS, answers: missing });
    await until(() => expect(page.host.querySelector('[data-connector="figma"]')).not.toBeNull());
    click(page.host.querySelector('[aria-label="Figma のほかの操作"]'));
    expect(page.host.querySelector('[data-part="access"]')).toBeNull();
    click(page.host.querySelector('[aria-label="Figma に接続し直す"]'));
    await until(() => expect(page.calls("connections.create")).toEqual([{ connector: "figma", connection_id: connection(1)["connection_id"], idempotency_key: expect.any(String) }]));
  });
});

describe("HubSpot", () => {
  const TEAMS = [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" }];
  const ADD = "/me?item=plugins&add=1";
  const row = connection(1, { connector: "hubspot" });

  it("アプリが未登録なら、チームのオーナーによる登録が要ることを出す", async () => {
    const page = open({ teams: TEAMS, at: ADD, answers: { "connections.create": () => ({ ok: false, status: 409, reason: "connector_app_missing" }) } });
    // 初めは 2 種類だけが並ぶ
    await until(() => expect(buttonNamed(page.host, "すべて表示")).toBeDefined());
    click(buttonNamed(page.host, "すべて表示"));
    await until(() => expect(page.host.querySelector('[aria-label="HubSpot に接続する"]')).not.toBeNull());
    click(page.host.querySelector('[aria-label="HubSpot に接続する"]'));
    await until(() => expect(page.note()).toMatch(/まだアプリを登録していません。チームのオーナーに/));
  });

  it.each([
    ["ja", "HubSpot のほかの操作", "切断する", ["届きませんでした", "接続されたアプリ", "アンインストール"]],
    ["en", "More actions for HubSpot", "Disconnect", ["did not receive the request to revoke access", "Connected Apps", "uninstall"]],
  ] as const)("取り消しが届かなければ、行を消し、届かなかったことと HubSpot で取り消す手順を出す（%s）", async (locale, more, disconnect, words) => {
    const rows = [row];
    const answers = { "connections.delete": (): Answer => (rows.pop(), { ok: true, item: { connection_id: row["connection_id"], connector: "hubspot", revoked: false } }) };
    const page = open({ rows, answers, locale });
    await until(() => expect(page.host.querySelector('[data-connector="hubspot"]')).not.toBeNull());
    click(page.host.querySelector(`[aria-label="${more}"]`));
    click(buttonNamed(page.host, disconnect));
    await until(() => expect(page.note()).toContain(words[0]));
    for (const word of words) expect(page.note()).toContain(word);
    await until(() => expect(page.host.querySelector('[data-connector="hubspot"]')).toBeNull());
  });

  it.each([undefined, ADD])("種類のトグルが Off なら、つないだ行があっても出さない（%s）", async (at) => {
    const page = open({ rows: [row, connection(2, { connector: "figma" })], teams: TEAMS, at, off: ["connectors.notion", "connectors.hubspot"] });
    await until(() => expect(page.host.textContent).toContain("Figma"));
    expect(page.host.textContent).not.toContain("HubSpot");
  });
});

it("選んでいるアカウントグループの行と、「どのグループでも使う」行だけを出す", async () => {
  const page = open({ selected: B, rows: [connection(1), connection(2, { account_group: "any" }), connection(3, { account_group: B })] });
  await until(() => expect(page.host.querySelectorAll('[data-connector="notion"]')).toHaveLength(2));
  expect(page.host.textContent).toContain("どのグループでも使う");
});

it("初めは読み取りだけで、「書き込みも」を選ぶとその範囲だけを送り、「元に戻す」で戻せる", async () => {
  let row = connection(1);
  const page = open({
    rows: [row],
    answers: {
      "connections.update": () => {
        const { access } = page.calls("connections.update").at(-1)!;
        row = { ...row, access, version: (row["version"] as number) + 1 };
        return { ok: true, item: { connection_id: row["connection_id"], connector: "notion", account_group: "default", state: "connected", enabled: true, version: row["version"] } };
      },
    },
  });
  await until(() => expect(page.host.querySelector('[data-connector="notion"]')).not.toBeNull());
  click(page.host.querySelector('[aria-label="Notion のほかの操作"]'));
  const choices = () => [...page.host.querySelectorAll<HTMLInputElement>('[data-part="access"] input')];
  expect(choices().map(({ checked }) => checked)).toEqual([true, false]);
  click(choices()[1]);
  await until(() => expect(page.host.querySelector('[data-save-part="access"]')?.textContent).toContain("Notion への書き込みを許可しました"));
  expect(choices().map(({ checked }) => checked)).toEqual([false, true]);
  expect(page.calls("connections.update")).toEqual([{ connection_id: row["connection_id"], version: 1, access: "write" }]);
  click(buttonNamed(page.host, "元に戻す"));
  await until(() => expect(page.calls("connections.update").at(-1)).toEqual({ connection_id: row["connection_id"], version: 2, access: "read" }));
});

// 現状固定（#3424）
describe("プラグインの一覧", () => {
  const plugin = (n: number, name: string, over: Item = {}): Item => ({ plugin_id: `plg_01935b4e-7c2a-7d10-8f3e-00000000f90${n}`, name, kind: "plugin", repository: "acme/skills", path: name, commit_sha: "a".repeat(40), latest_commit_sha: null, contents: [{ kind: "hook", name: "Stop" }], enabled: true, project_ids: [WEB, API], future_projects: true, added_by_agent: false, unplaced_reasons: [], version: 1, ...over });
  const NOTES = plugin(1, "notes", { kind: "skill", contents: [{ kind: "skill", name: "notes" }] });
  const TOOLS = plugin(2, "tools", { enabled: false });
  const rowsOf = (host: HTMLElement) =>
    [...host.querySelectorAll("section[data-group]")].map((group) => [group.getAttribute("data-group"), ...[...group.querySelectorAll("h3, [data-plugin], [data-connector]")].map((e) => e.getAttribute("data-plugin") ?? e.getAttribute("data-connector") ?? e.textContent)]);
  const kindButton = (host: HTMLElement, n: number) => host.querySelectorAll(".nd-plugin-kinds button")[n];
  const nothing = (host: HTMLElement) => host.querySelector('[data-part="nothing"]')?.textContent;

  it("有効と無効のまとまりに、コネクタを先に分けて並べ、合わせた数を返す", async () => {
    const page = open({ plugins: [NOTES, TOOLS], rows: [connection(1)] });
    await until(() => expect(rowsOf(page.host)).toEqual([["on", "コネクタ", "notion", "その他のプラグイン", "notes"], ["off", "tools"]]));
    expect(page.counts.at(0)).toBeNull();
    expect(page.counts.at(-1)).toEqual({ all: 3, enabled: 2 });
  });

  it("種類と検索の語で絞り、当てはまるものが無ければそう出す", async () => {
    const page = open({ plugins: [NOTES, TOOLS], rows: [connection(1)] });
    await until(() => expect(rowsOf(page.host)).toHaveLength(2));
    click(kindButton(page.host, 1));
    expect(rowsOf(page.host)).toEqual([["on", "コネクタ", "notion"]]);
    expect(page.host.querySelector('[data-part="built-in"]')).toBeNull();
    click(kindButton(page.host, 2));
    expect(rowsOf(page.host)).toEqual([["on", "notes"]]);
    expect(page.host.querySelector('[data-part="built-in"]')).not.toBeNull();
    click(kindButton(page.host, 0));
    typeInto(page.host.querySelector('input[type="search"]'), " NOTI ");
    expect(rowsOf(page.host)).toEqual([["on", "コネクタ", "notion"]]);
    expect(nothing(page.host)).toBeUndefined();
    typeInto(page.host.querySelector('input[type="search"]'), "zzz");
    expect(rowsOf(page.host)).toEqual([]);
    expect(nothing(page.host)).toBe("当てはまるものは入っていません");
    expect(page.host.querySelector('[data-part="add-first"]')).toBeNull();
  });

  it("1 つも入れていなければ、追加するページへ案内する", async () => {
    const page = open({ noConnectors: true });
    await until(() => expect(page.host.querySelector('[data-part="add-first"]')).not.toBeNull());
    expect(nothing(page.host)).toContain("まだ何も追加していません");
    expect(page.counts.at(-1)).toEqual({ all: 0, enabled: 0 });
    expect(page.calls("connections.list")).toEqual([]);
  });

  it("押すとすぐ有効と無効のまとまりを移り、フォーカスを行に戻して、元に戻せる", async () => {
    const page = open({ noConnectors: true, plugins: [NOTES], answers: { "plugins.update": () => ({ ok: true, item: { ...NOTES, version: 2 } }) } });
    await until(() => expect(rowsOf(page.host)).toEqual([["on", "notes"]]));
    click(page.host.querySelector('[data-plugin="notes"] [role="switch"]'));
    await until(() => expect(rowsOf(page.host)).toEqual([["off", "notes"]]));
    expect(document.activeElement).toBe(page.host.querySelector('[data-plugin="notes"] [role="switch"]'));
    await until(() => expect(buttonNamed(page.host, "元に戻す")).toBeDefined());
    expect(page.calls("plugins.update")).toMatchObject([{ plugin_id: NOTES["plugin_id"], version: 1, enabled: false }]);
  });

  it("削除すると、結果と「元に戻す」を一覧の上に出す", async () => {
    const page = open({ noConnectors: true, plugins: [NOTES], answers: { "plugins.delete": () => ({ ok: true, item: { plugin_id: NOTES["plugin_id"] } }) } });
    await until(() => expect(rowsOf(page.host)).toEqual([["on", "notes"]]));
    click(page.host.querySelector('[data-plugin="notes"] button[aria-expanded]'));
    click(buttonNamed(page.host, "削除する"));
    await until(() => expect(page.host.querySelector('[data-part="removal"] button')).not.toBeNull());
    expect(page.calls("plugins.delete")).toMatchObject([{ plugin_id: NOTES["plugin_id"] }]);
  });

  it("つながらなければ、読まずにそう出す。グループを選ぶ人には、どのグループでも同じであることを添える", async () => {
    const offline = open({ online: false, selected: B });
    await until(() => expect(offline.host.querySelectorAll('[data-part="plugins"] > [role="status"]').length).toBeGreaterThan(0));
    expect(offline.host.querySelectorAll('[data-part="plugins"] > .nd-note')).toHaveLength(1);
    expect(offline.calls("plugins.list")).toEqual([]);
  });

  it("一覧を読めなければ、何も無いとは出さず、「もう一度読む」で読み直す", async () => {
    const answers: Record<string, () => Answer> = { "plugins.list": () => ({ ok: false, status: 503, reason: "unavailable" }) };
    const page = open({ noConnectors: true, plugins: [NOTES], answers });
    await until(() => expect(page.host.querySelector('[data-part="plugins"] > [role="alert"]')).not.toBeNull());
    expect(nothing(page.host)).toBeUndefined();
    expect(page.counts).toEqual([null]);
    delete answers["plugins.list"];
    click(buttonNamed(page.host, "もう一度読む"));
    await until(() => expect(rowsOf(page.host)).toEqual([["on", "notes"]]));
    expect(page.host.querySelector('[data-part="plugins"] > [role="alert"]')).toBeNull();
  });

  it("追加するページの検索は、コネクタを先に並べ、語で絞り、種類で切り替える", async () => {
    const page = open({ at: "/me?item=plugins&add=1", selected: B, answers: { "plugin_catalog.list": () => ({ ok: true, items: [], next_cursor: null }) as unknown as Answer } });
    const groups = () => [...page.host.querySelectorAll("section[data-group]")].map((group) => group.getAttribute("data-group"));
    await until(() => expect(page.host.querySelector('[data-offer="notion"] button')).not.toBeNull());
    expect(groups()).toEqual(["connectors"]);
    expect(page.host.querySelector('[data-part="connect-in"]')?.textContent).toContain("取引先 B");
    click(kindButton(page.host, 2));
    expect(groups()).toEqual([]);
    click(kindButton(page.host, 1));
    typeInto(page.host.querySelector('input[type="search"]'), "zzz");
    expect(groups()).toEqual([]);
    expect(nothing(page.host)).toContain("zzz");
  });
});

describe("新しいバージョンと使うプロジェクト", () => {
  const [OLD, NEW] = ["a".repeat(40), "b".repeat(40)];
  const TOOLS: Item = {
    plugin_id: "plg_01935b4e-7c2a-7d10-8f3e-00000000f901", name: "tools", kind: "plugin", repository: "acme/tools", path: "", commit_sha: OLD, latest_commit_sha: NEW, contents: [{ kind: "skill", name: "ship" }, { kind: "hook", name: "Stop" }],
    enabled: true, project_ids: [WEB, API], future_projects: true, added_by_agent: false, unplaced_reasons: [], version: 1,
  };
  const changed = (version: number, over: Item = {}): Answer => ({ ok: true, item: { ...TOOLS, version, ...over } });
  const folderOf = (over: Item = {}): Answer => ({ ok: true, item: { repository: "acme/tools", commit_sha: NEW, plugins: [{ path: "", name: "tools", kind: "plugin", contents: [{ kind: "skill", name: "ship" }, { kind: "command", name: "status" }], secret_names: [], mcp_hosts: [], problem: null, ...over }], omitted: 0 } });
  const openMore = (host: HTMLElement, row = '[data-plugin="tools"]') => click(host.querySelector(`${row} .nd-plugin-row button[aria-expanded]`));
  const boxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('[data-part="projects"] input')];
  const shown = (host: HTMLElement) => boxes(host).map((box) => [box.closest("label")!.textContent, box.checked]);

  it("新しいバージョンがあれば印を出し、「⋯」に変わる中身を出す。押すまで何も送らない", async () => {
    const page = open({ noConnectors: true, plugins: [TOOLS], answers: { "plugin_catalog.get": () => folderOf() } });
    await until(() => expect(page.host.querySelector('[data-part="has-new"]')?.textContent).toBe("新しいバージョンあり"));
    expect(page.calls("plugin_catalog.get")).toEqual([]);
    openMore(page.host);
    await until(() => expect(page.host.querySelector('[data-part="differences"]')?.textContent).toBe("増えるもの: コマンド statusなくなるもの: フック Stop"));
    expect(page.calls("plugin_catalog.get")).toMatchObject([{ repository: "acme/tools", path: "", commit_sha: NEW }]);
    expect(page.calls("plugins.update")).toEqual([]);
  });

  it("「更新する」を押すと、見せた SHA に替えて印を消し、「元に戻す」で前の SHA に戻す", async () => {
    let [row, version] = [TOOLS, 1];
    const page = open({
      noConnectors: true,
      answers: {
        "plugins.list": () => ({ ok: true, items: [row], next_cursor: null }) as unknown as Answer,
        "plugin_catalog.get": () => folderOf(),
        "plugins.update": () => {
          version += 1;
          row = { ...TOOLS, version, ...(version === 2 ? { commit_sha: NEW, latest_commit_sha: null } : {}) };
          return changed(version);
        },
      },
    });
    await until(() => expect(page.host.querySelector('[data-part="has-new"]')).not.toBeNull());
    openMore(page.host);
    click(buttonNamed(page.host, "更新する"));
    await until(() => expect(page.host.textContent).toContain("tools を更新しました"));
    expect(page.host.querySelector('[data-part="has-new"], [data-part="new-version"]')).toBeNull();
    click(buttonNamed(page.host, "元に戻す"));
    await until(() => expect(page.host.textContent).toContain("tools を元に戻しました"));
    expect(page.host.querySelector('[data-part="has-new"]')).not.toBeNull();
    expect(page.calls("plugins.update")).toMatchObject([{ version: 1, commit_sha: NEW }, { version: 2, commit_sha: OLD }]);
  });

  it("新しいバージョンが使えないものなら、理由を出して「更新する」を出さない。中身を読めないだけなら、理由と「更新する」を出す", async () => {
    const page = open({ noConnectors: true, plugins: [TOOLS], answers: { "plugin_catalog.get": () => folderOf({ problem: "plugin_needs_writable_folder" }) } });
    await until(() => expect(page.host.querySelector("[data-plugin]")).not.toBeNull());
    openMore(page.host);
    await until(() => expect(page.host.querySelector('[data-reason="plugin_needs_writable_folder"]')).not.toBeNull());
    expect(buttonNamed(page.host, "更新する")).toBeUndefined();

    const limited = open({ noConnectors: true, plugins: [TOOLS], answers: { "plugin_catalog.get": () => ({ ok: false, status: 503, reason: "github_rate_limited" }) } });
    await until(() => expect(limited.host.querySelector("[data-plugin]")).not.toBeNull());
    openMore(limited.host);
    await until(() => expect(limited.host.textContent).toContain("変わる中身を読めませんでした"));
    expect(buttonNamed(limited.host, "更新する")).toBeDefined();
  });

  it("使うプロジェクトは、押した 1 つだけを送り、元に戻せる。これから作るプロジェクトも選べる", async () => {
    let version = 1;
    const page = open({ noConnectors: true, plugins: [{ ...TOOLS, latest_commit_sha: null }], answers: { "plugins.update": () => changed((version += 1)) } });
    await until(() => expect(page.host.querySelector("[data-plugin]")).not.toBeNull());
    openMore(page.host);
    expect(shown(page.host)).toEqual([["acme-web", true], ["acme-api", true], ["これから作成するプロジェクトでも使う", true]]);
    click(boxes(page.host)[1]);
    await until(() => expect(page.host.textContent).toContain("「acme-api」では tools を使いません"));
    expect(shown(page.host)[1]).toEqual(["acme-api", false]);
    click(buttonNamed(page.host, "元に戻す"));
    await until(() => expect(page.host.textContent).toContain("tools を元に戻しました"));
    click(boxes(page.host)[2]);
    await until(() => expect(page.host.textContent).toContain("これから作成するプロジェクトでは tools を使いません"));
    expect(shown(page.host).map(([, on]) => on)).toEqual([true, true, false]);
    const { plugin_id } = TOOLS;
    expect(page.calls("plugins.update").map(({ idempotency_key: _key, ...item }) => item)).toEqual([
      { plugin_id, version: 1, remove_project_ids: [API] },
      { plugin_id, version: 2, add_project_ids: [API] },
      { plugin_id, version: 3, future_projects: false },
    ]);
  });

  it("コネクタも同じ所で選べ、公開のリポジトリを含むプロジェクトでは初めは使わないことを添える", async () => {
    const page = open({ rows: [connection(1, { project_ids: [WEB] })], answers: { "connections.update": () => ({ ...CONFIRMED, item: { ...connection(1), version: 2 } }) as Answer } });
    await until(() => expect(page.host.querySelector("[data-connector]")).not.toBeNull());
    openMore(page.host, '[data-connector="notion"]');
    expect(shown(page.host).slice(0, 2)).toEqual([["acme-web", true], ["acme-api", false]]);
    expect(page.host.querySelector('[data-part="projects"]')?.textContent).toContain("公開のリポジトリを含むプロジェクトでは、初めは使いません");
    click(boxes(page.host)[1]);
    await until(() => expect(page.host.textContent).toContain("「acme-api」で Notion を使います"));
    expect(page.calls("connections.update")).toMatchObject([{ connection_id: connection(1)["connection_id"], version: 1, add_project_ids: [API] }]);
  });

  it("プロジェクトを読めていなければ、そう出す", async () => {
    const page = open({ noConnectors: true, plugins: [{ ...TOOLS, latest_commit_sha: null }], projects: null });
    await until(() => expect(page.host.querySelector("[data-plugin]")).not.toBeNull());
    openMore(page.host);
    expect(page.host.textContent).toContain("プロジェクトの一覧を読めていません");
    expect(shown(page.host)).toEqual([["これから作成するプロジェクトでも使う", true]]);
  });

  it("選んでいるアカウントグループを替えても、プラグインの一覧と使うプロジェクトは変わらない", async () => {
    const page = open({ selected: "default", plugins: [{ ...TOOLS, project_ids: [WEB] }], rows: [connection(1), connection(2, { account_group: B, enabled: false })], answers: { "plugin_catalog.get": () => folderOf() } });
    await until(() => expect(page.host.querySelectorAll("[data-plugin], [data-connector]")).toHaveLength(2));
    openMore(page.host);
    await until(() => expect(page.host.querySelector('[data-part="differences"]')).not.toBeNull());
    const before = page.host.querySelector("[data-plugin]")!.outerHTML;
    page.choose(B);
    expect(page.host.querySelector('[data-group="off"] [data-connector]')).not.toBeNull();
    expect(page.host.querySelector("[data-plugin]")!.outerHTML).toBe(before);
    expect(page.calls("plugins.list")).toEqual([expect.not.objectContaining({ account_group: expect.anything() })]);
  });
});
