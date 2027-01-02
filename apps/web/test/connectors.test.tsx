import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { itemReasonsOf } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECTOR_FLOW_KEY, keepConnectorReturn, saveConnectorFlow, takeConnectorReturn } from "../src/app/connector-flow.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { type ConnectorTeams, REVOKE_STEPS } from "../src/screens/me-connectors.tsx";
import { PluginList } from "../src/screens/me-plugins.tsx";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 「プラグイン」のページのコネクタの、戻りの受け取りと、断られた理由の文（docs/nd-factory/connector-connections.md の「ページ」）。
// 別のオリジンへ出て戻る通しと見え方は e2e/connectors.spec.ts が見る

type Item = Record<string, unknown>;
type Answer = { ok: true; item: unknown } | { ok: true; items: unknown[]; next_cursor: string | null } | { ok: false; status: number; reason: string };

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const STATE = "01935b4e-7c2a-7d10-8f3e-00000000fbf0";
const [TEAM, TEAM_B] = [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme" }, { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a002", name: "取引先 B" }];
const B = "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01";
const ISS = "https://mcp.example.com";
const connection = (n: number, over: Item = {}): Item => ({
  connection_id: `cnn_01935b4e-7c2a-7d10-8f3e-00000000fb0${n}`,
  connector: "notion",
  host: null,
  team_id: TEAM.team_id,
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

type Options = { rows?: Item[]; answers?: Record<string, (item: Item) => Answer>; custom?: boolean; ready?: boolean; selected?: "default" | typeof B; canList?: () => boolean; plugins?: Item[]; online?: boolean; noConnectors?: boolean; off?: readonly string[]; on?: readonly string[]; locale?: "ja" | "en"; at?: string; projects?: ReadonlyMap<string, string> | null; teams?: ConnectorTeams };

const [WEB, API] = ["prj_01935b4e-7c2a-7d10-8f3e-00000000a011", "prj_01935b4e-7c2a-7d10-8f3e-00000000a012"];
const PROJECTS: ReadonlyMap<string, string> = new Map([[WEB, "acme-web"], [API, "acme-api"]]);

function open({ rows = [], answers = {}, ready = true, selected, canList = () => true, plugins = [], online = true, noConnectors = false, off = [], on = [], custom = false, locale = "ja", at, projects = PROJECTS, teams = [TEAM] }: Options = {}) {
  const sent: { name: string; item: Item }[] = [];
  const counts: unknown[] = [];
  let isOnline = online;
  const client = {
    call: async (name: string, [item]: readonly Item[]) => {
      sent.push({ name, item: item! });
      const list = (items: Item[]) => ({ ok: true, items, next_cursor: null });
      const result = name === "plugins.list" ? (answers[name]?.(item!) ?? list(plugins)) : name === "connections.list" ? (canList() ? list(rows) : { ok: false, status: 503, reason: "unavailable" }) : answers[name]!(item!);
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R14">;
  const io = {
    online: () => isOnline,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const flags = new Map(noConnectors ? [] : [["connectors", true], ["connectors.notion", true], ["connectors.figma", true], ["connectors.hubspot", true], ["connectors.custom", custom], ...on.map((name) => [name, true])].filter(([name]) => !off.includes(name as string)) as [string, boolean][]);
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
    connect: () => {
      isOnline = true;
      rerender(view(true));
    },
    choose: (one: "default" | typeof B) => rerender(view(true, groupOf(one))),
  };
}

/** 許可のページから戻ったところ */
const comeBack = (search = `?code=acme-code&state=${STATE}&iss=${encodeURIComponent(ISS)}`) => {
  saveConnectorFlow(sessionStorage, { connector: "notion", state: STATE });
  keepConnectorReturn(sessionStorage, search);
};

/** 名前で欄を見つけて選ぶ */
const choose = (host: ParentNode, label: string, value: string) =>
  act(() => {
    const id = [...host.querySelectorAll("label")].find(({ textContent }) => textContent === label)!.htmlFor;
    const select = document.getElementById(id) as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("戻りの保存", () => {
  it("始めた記録と合う戻りだけを、認可コードと発行元つきで 1 度だけ渡す", () => {
    comeBack();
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
    saveConnectorFlow(sessionStorage, { connector: "notion", state: STATE });
    expect(takeConnectorReturn(sessionStorage)).toBeNull();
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
  const TEAMS = [TEAM, TEAM_B];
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
    expect(page.host.querySelector("select")).toBeNull();
    expect(page.calls("connections.create")).toEqual([{ connector: "figma", team_id: TEAMS[0]!.team_id, idempotency_key: expect.any(String) }]);
  });

  it("チームが 2 つ以上なら、選んだチームのアプリでつなぐ", async () => {
    const page = open({ teams: TEAMS, at: ADD, answers: missing });
    await until(() => expect(offer(page)).not.toBeNull());
    choose(page.host, "接続を使うチーム", TEAM_B.team_id);
    await connect(page);
    await until(() => expect(page.calls("connections.create")).toMatchObject([{ team_id: TEAMS[1]!.team_id }]));
  });

  it("チームが無ければ、接続のボタンの代わりに、チームに入ると接続できることを出す", async () => {
    const page = open({ teams: [], at: ADD });
    await until(() => expect(page.host.textContent).toContain("チームに入ると接続できます"));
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

describe("Google Workspace", () => {
  const row = connection(1, { connector: "google_workspace" });

  it("取り消しが届かなければ、Google アカウントで取り消す手順を出す", async () => {
    const rows = [row];
    const page = open({ rows, on: ["connectors.google_workspace"], answers: { "connections.delete": (): Answer => (rows.pop(), { ok: true, item: { connection_id: row["connection_id"], connector: "google_workspace", revoked: false } }) } });
    await until(() => expect(page.host.querySelector('[data-connector="google_workspace"]')).not.toBeNull());
    click(page.host.querySelector('[aria-label="Google Workspace のほかの操作"]'));
    click(buttonNamed(page.host, "切断する"));
    await until(() => expect(page.note()).toContain("myaccount.google.com/connections"));
  });

  it("トグルが Off なら、つないだ行があっても出さない", async () => {
    const page = open({ rows: [row, connection(2, { connector: "figma" })] });
    await until(() => expect(page.host.textContent).toContain("Figma"));
    expect(page.host.textContent).not.toContain("Google Workspace");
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

describe("接続とチーム", () => {
  const ADD = "/me?item=plugins&add=1";
  const undecided = (over: Item = {}) => connection(1, { team_id: null, account_group: "any", ...over });
  const moved = (team_id: string): Answer => ({ ok: true, item: { connection_id: undecided()["connection_id"], connector: "notion", team_id, account_group: "default", state: "connected", enabled: true, version: 2 } });
  const rowOf = (page: ReturnType<typeof open>, n: number) => page.host.querySelectorAll('[data-connector="notion"]')[n]!;
  const ready = (page: ReturnType<typeof open>, rows = 1) => until(() => expect(page.host.querySelectorAll('[data-connector="notion"]')).toHaveLength(rows));
  const choices = (host: ParentNode) => [...host.querySelectorAll<HTMLOptionElement>("option")].filter(({ disabled }) => !disabled).map(({ textContent }) => textContent);

  it("選んでいるアカウントグループに関わらず、どのチームの行も、使うチームの名前と一緒に出す", async () => {
    const page = open({ selected: B, teams: [TEAM, TEAM_B], rows: [connection(1), connection(2, { team_id: TEAM_B.team_id })] });
    await ready(page, 2);
    expect([rowOf(page, 0), rowOf(page, 1)].map((one) => one.querySelector('[data-part="team"]')?.textContent)).toEqual(["使うチーム: acme", "使うチーム: 取引先 B"]);
    expect(page.host.querySelector('[data-part="team-choice"]')).toBeNull();
  });

  it("チームが 1 つの人には、行にも追加のページにもチームの名前を出さない", async () => {
    const page = open({ rows: [connection(1)] });
    await ready(page);
    expect(page.host.textContent).not.toContain("acme");
    const adding = open({ at: ADD });
    await until(() => expect(adding.host.querySelector('[data-offer="notion"] button')).not.toBeNull());
    expect(adding.host.querySelector("select")).toBeNull();
  });

  it("選ぶ前の接続は、使えないことを出し、選んだチームだけを送って、そのチームで使うようにする", async () => {
    const page = open({ teams: [TEAM, TEAM_B], rows: [undecided()], answers: { "connections.update": () => moved(TEAM_B.team_id) } });
    await ready(page);
    expect(rowOf(page, 0).textContent).toContain("チームが未定");
    expect(rowOf(page, 0).textContent).not.toContain("どのグループでも使う");
    expect(rowOf(page, 0).querySelector('[role="switch"]')).toBeNull();
    expect(choices(rowOf(page, 0))).toEqual(["acme", "取引先 B"]);
    // 選ぶまでは押せない
    expect(buttonNamed(page.host, "このチームで使う")!.disabled).toBe(true);
    choose(page.host, "使うチーム", TEAM_B.team_id);
    click(buttonNamed(page.host, "このチームで使う"));
    await until(() => expect(rowOf(page, 0).textContent).toContain("Notion を「取引先 B」で使うようにしました"));
    expect(page.calls("connections.update")).toEqual([{ connection_id: undecided()["connection_id"], version: 1, team_id: TEAM_B.team_id }]);
    expect(rowOf(page, 0).querySelector('[data-part="team-choice"]')).toBeNull();
    expect(rowOf(page, 0).querySelector('[role="switch"]')).not.toBeNull();
    expect(buttonNamed(page.host, "元に戻す")).toBeUndefined();
  });

  it("同じ種類をもうつないであるチームは選ばせず、選べるチームが無ければ、選ぶ欄の代わりにそのことを出す", async () => {
    const page = open({ teams: [TEAM, TEAM_B], rows: [undecided(), connection(2)] });
    await ready(page, 2);
    expect(choices(rowOf(page, 0))).toEqual(["取引先 B"]);
    const full = open({ rows: [undecided(), connection(2)] });
    await ready(full, 2);
    expect(rowOf(full, 0).textContent).toContain("選べるチームがありません");
    expect(rowOf(full, 0).querySelector("select")).toBeNull();
  });

  it("会社が合わずに断られたら、チームを選ぶ欄を残し、変わっていないことと次にすることを出す", async () => {
    const page = open({ rows: [undecided()], answers: { "connections.update": () => ({ ok: false, status: 409, reason: "connection_company_mismatch" }) } });
    await ready(page);
    click(buttonNamed(page.host, "このチームで使う"));
    await until(() => expect(rowOf(page, 0).textContent).toContain("使うチームを変更していません"));
    expect(rowOf(page, 0).querySelector('[data-part="team-choice"]')).not.toBeNull();
  });

  it("つなぐ先のチームを要求に入れ、アカウントグループは送らない。つないであるかは、選んだチームで見る", async () => {
    const page = open({ at: ADD, selected: B, teams: [TEAM, TEAM_B], rows: [connection(1)], answers: { "connections.create": () => ({ ok: false, status: 503, reason: "connector_unreachable" }) } });
    const offer = () => page.host.querySelector('[data-offer="notion"]')!;
    await until(() => expect(offer()?.textContent).toContain("接続済み"));
    expect(offer().querySelector("button")).toBeNull();
    expect(choices(page.host)).toEqual(["acme", "取引先 B"]);
    choose(page.host, "接続を使うチーム", TEAM_B.team_id);
    click(offer().querySelector("button"));
    await until(() => expect(page.calls("connections.create")).toEqual([{ connector: "notion", team_id: TEAM_B.team_id, idempotency_key: expect.any(String) }]));
  });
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

  const LARGE = refusedAtLimit("plugin_too_large", 30 * 1024 * 1024, 20 * 1024 * 1024);
  it.each([
    ["値が付いていれば、今の値・上限・減らし方を理由の下に出す", LARGE, capacityWords(LARGE.capacity)],
    ["値が付いていなければ、理由の文だけを出す", { ok: false, status: 409, reason: "plugin_too_large" } as const, undefined],
  ])("新しいバージョンが大きすぎて読めないとき、%s", async (_name, answer, words) => {
    const page = open({ noConnectors: true, plugins: [TOOLS], answers: { "plugin_catalog.get": () => answer } });
    await until(() => expect(page.host.querySelector('[data-part="has-new"]')).not.toBeNull());
    openMore(page.host);
    await until(() => expect(page.host.querySelector('[data-part="new-version"] [data-reason="plugin_too_large"]')).not.toBeNull());
    expect(capacityTextOf(page.host.querySelector('[data-part="new-version"]')!)).toBe(words);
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

  it("選んでいるアカウントグループを替えても、プラグインとコネクタの一覧、使うプロジェクトは変わらない", async () => {
    const page = open({ selected: "default", plugins: [{ ...TOOLS, project_ids: [WEB] }], rows: [connection(1), connection(2, { enabled: false })], answers: { "plugin_catalog.get": () => folderOf() } });
    await until(() => expect(page.host.querySelectorAll("[data-plugin], [data-connector]")).toHaveLength(3));
    openMore(page.host);
    await until(() => expect(page.host.querySelector('[data-part="differences"]')).not.toBeNull());
    const before = page.host.querySelector("[data-plugin]")!.outerHTML;
    page.choose(B);
    expect(page.host.querySelectorAll("[data-plugin], [data-connector]")).toHaveLength(3);
    expect(page.host.querySelector('[data-group="off"] [data-connector]')).not.toBeNull();
    expect(page.host.querySelector("[data-plugin]")!.outerHTML).toBe(before);
    expect(page.calls("plugins.list")).toEqual([expect.not.objectContaining({ account_group: expect.anything() })]);
  });
});

// 現状固定（#3816）
describe("つないだ行の操作", () => {
  const ID = connection(1)["connection_id"];
  const HOST = "mcp.example.com";
  const custom = connection(1, { connector: "custom_a1", host: HOST });
  const updated = (): Answer => ({ ok: true, item: { connection_id: ID, connector: "notion", account_group: "default", state: "connected", enabled: true, version: 2 } });
  const openMenu = async (options: Options, name = "Notion") => {
    const page = open(options);
    await until(() => expect(page.host.querySelector(`[aria-label="${name} のほかの操作"]`)).not.toBeNull());
    click(page.host.querySelector(`[aria-label="${name} のほかの操作"]`));
    return page;
  };
  const labeled = (page: ReturnType<typeof open>, text: string) => [...page.host.querySelectorAll('[data-part="projects"] label')].find((label) => label.textContent === text)!.querySelector("input");

  it("使うかの切り替えは、その値だけを読んだ版つきで送る", async () => {
    const page = open({ rows: [connection(1)], answers: { "connections.update": updated } });
    await until(() => expect(page.host.querySelector('[role="switch"]')).not.toBeNull());
    click(page.host.querySelector('[role="switch"]'));
    await until(() => expect(page.calls("connections.update")).toEqual([{ connection_id: ID, version: 1, enabled: false }]));
    await until(() => expect(page.host.querySelector('[data-connector="notion"]')?.textContent).toContain("Notion を無効にしました"));
  });

  it("使うプロジェクトは、押した 1 か所だけを変えて送る", async () => {
    const page = await openMenu({ rows: [connection(1, { project_ids: [WEB] })], answers: { "connections.update": updated } });
    click(labeled(page, "acme-api"));
    await until(() => expect(page.calls("connections.update")).toEqual([{ connection_id: ID, version: 1, add_project_ids: [API] }]));
  });

  it("取り消しが相手に届いたら、手順の文を出さない", async () => {
    const rows = [connection(1)];
    const page = await openMenu({ rows, answers: { "connections.delete": () => (rows.pop(), { ok: true, item: { connection_id: ID, connector: "notion", revoked: true } }) } });
    click(buttonNamed(page.host, "切断する"));
    await until(() => expect(page.note()).toBe("Notion を切断し、預けたログインを消しました。もう一度接続すれば戻ります"));
    expect(page.calls("connections.delete")).toEqual([{ connection_id: ID, idempotency_key: expect.any(String) }]);
  });

  it("自分で足したコネクタの取り消しが届かなければ、相手のホストと、自分で足したもの向けの手順を出す", async () => {
    const page = await openMenu({ rows: [custom], custom: true, answers: { "connections.delete": () => ({ ok: true, item: { connection_id: ID, connector: "custom_a1", revoked: false } }), "connection_tools.list": () => ({ ok: true, items: [], next_cursor: null }) } }, HOST);
    click(buttonNamed(page.host, "切断する"));
    await until(() => expect(page.note()).toContain(createI18n("ja", "UTC", () => NOW).t("screens.connectors.custom.revokeSteps")));
    expect(page.note()).toContain(HOST);
  });

  it("自分で足したコネクタのつなぎ直しは、接続を指して送り、戻ったときに出すホストを覚える", async () => {
    const create = (): Answer => ({ ok: true, item: { state: STATE, authorize_url: "#allowed", expires_at: "2099-01-01T00:00:00.000Z" } });
    const page = await openMenu({ rows: [custom], custom: true, answers: { "connections.create": create, "connection_tools.list": () => ({ ok: true, items: [], next_cursor: null }) } }, HOST);
    click(page.host.querySelector(`[aria-label="${HOST} に接続し直す"]`));
    await until(() => expect(JSON.parse(sessionStorage.getItem(CONNECTOR_FLOW_KEY) ?? "null")).toEqual({ connector: "custom_a1", host: HOST, state: STATE }));
    expect(page.calls("connections.create")).toEqual([{ connector: "custom_a1", connection_id: ID, idempotency_key: expect.any(String) }]);
  });

  it("始めた記録の無い戻りは、送らずに、続けられなかったことを出す", async () => {
    keepConnectorReturn(sessionStorage, `?code=acme-code&state=${STATE}`);
    const page = open();
    await until(() => expect(page.note()).toBe(createI18n("ja", "UTC", () => NOW).t("errors.reason.connection_flow_invalid")));
    expect(page.calls("connections.complete")).toEqual([]);
  });

  it("つながらないまま開いたら、つながったときに読む", async () => {
    const page = open({ rows: [connection(1)], online: false });
    await act(async () => {});
    expect(page.calls("connections.list")).toEqual([]);
    page.connect();
    await until(() => expect(page.host.querySelector('[data-connector="notion"]')).not.toBeNull());
  });
});

describe("自分で足すコネクタ（#3755）", () => {
  const ADD = "/me?item=plugins&add=1";
  const URL_ = "https://mcp.example.com/mcp";
  const HOST = "mcp.example.com";
  const CUSTOM = connection(1, { connector: "custom_a1", host: HOST });
  const ID = CUSTOM["connection_id"];
  const listOf = (items: unknown[], next_cursor: string | null = null): Answer => ({ ok: true, items, next_cursor });
  const entry = (name: string, url = URL_) => ({ source: "mcp_registry", name: `com.example/${name}`, title: { en: name, ja: null }, description: { en: `Read ${name}`, ja: null }, kind: "connector", place: null, url });
  const catalog = (...found: unknown[]) => ({ "plugin_catalog.list": ({ source }: Item) => listOf(source === "mcp_registry" ? found : []) });
  const menuItems = (host: HTMLElement) => {
    click(host.querySelector('[data-part="plugin-add"] .nd-menu-button'));
    return [...host.querySelectorAll("[data-menu-item]")];
  };
  const search = (host: HTMLElement, word: string) => typeInto(host.querySelector('input[type="search"]'), word);
  const registrySearches = (page: ReturnType<typeof open>) => page.calls("plugin_catalog.list").filter(({ source }) => source === "mcp_registry");
  const registry = (host: HTMLElement) => host.querySelector('[data-group="registry"]');

  // 2 つの入口。どちらも、足す URL を渡すと「接続する」まで進める
  const byForm = async (page: ReturnType<typeof open>, url: string) => {
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    click(menuItems(page.host).at(-1)!);
    typeInto(page.host.querySelector('[data-part="custom-url"] input'), url);
    click(page.host.querySelector('[data-part="custom-url"] button[type="submit"]'));
  };
  const byRegistry = async (page: ReturnType<typeof open>) => {
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    search(page.host, "weather");
    await until(() => expect(registry(page.host)?.querySelector("[data-offer] button")).toBeTruthy());
    click(registry(page.host)!.querySelector("[data-offer] button"));
  };
  const ENTRANCES = [["URL の欄", byForm], ["MCP Registry のまとまり", byRegistry]] as const;

  it("トグルがどちらも On なら、メニューに「URL でコネクタを追加」を出し、語で探すと MCP Registry に当たったものを出す", async () => {
    const page = open({ at: ADD, custom: true, answers: catalog(entry("weather")) });
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    expect(menuItems(page.host).map((item) => item.textContent)).toContainEqual(expect.stringContaining("URL でコネクタを追加"));
    expect(registry(page.host)).toBeNull();
    search(page.host, " weather ");
    await until(() => expect(registry(page.host)?.querySelector('[data-offer="com.example/weather"]')?.textContent).toContain(HOST));
    expect(registry(page.host)!.textContent).toContain("審査していません");
    expect(registrySearches(page)).toEqual([{ source: "mcp_registry", query: "weather", limit: 20 }]);
  });

  it.each([
    ["connectors.custom", { custom: false }],
    ["connectors", { custom: true, off: ["connectors"] }],
  ])("トグル %s が Off なら、URL の欄も MCP Registry のまとまりも出さず、読みにも行かない", async (_flag, options) => {
    const page = open({ at: ADD, answers: catalog(entry("weather")), ...options });
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    expect(menuItems(page.host)).toHaveLength(1);
    search(page.host, "weather");
    await until(() => expect(page.host.querySelector('[data-part="nothing"]')).not.toBeNull());
    expect(registry(page.host)).toBeNull();
    expect(registrySearches(page)).toEqual([]);
  });

  it("用意した種類が 1 つも使えなくても、URL の欄を出す", async () => {
    const page = open({ at: ADD, custom: true, off: ["connectors.notion", "connectors.figma", "connectors.hubspot"], answers: catalog() });
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    expect(menuItems(page.host)).toHaveLength(2);
  });

  it("「続きを表示」で、続きの行を足す", async () => {
    const answers = { "plugin_catalog.list": ({ source, cursor }: Item) => (source !== "mcp_registry" ? listOf([]) : cursor === undefined ? listOf([entry("one")], "next") : listOf([entry("two")])) };
    const page = open({ at: ADD, custom: true, answers });
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    search(page.host, "o");
    await until(() => expect(buttonNamed(page.host, "続きを表示")).toBeDefined());
    click(buttonNamed(page.host, "続きを表示"));
    await until(() => expect(registry(page.host)!.querySelectorAll("[data-offer]")).toHaveLength(2));
    expect(buttonNamed(page.host, "続きを表示")).toBeUndefined();
  });

  it("MCP Registry を読めなければ、その理由を出し、見つからないとは言わず、読み直せる", async () => {
    let isUp = false;
    const answers = { "plugin_catalog.list": ({ source }: Item): Answer => (source !== "mcp_registry" ? listOf([]) : isUp ? listOf([entry("weather")]) : { ok: false, status: 503, reason: "catalog_unavailable" }) };
    const page = open({ at: ADD, custom: true, answers });
    await until(() => expect(page.host.querySelector('[data-part="plugin-add"]')).not.toBeNull());
    search(page.host, "weather");
    await until(() => expect(page.host.querySelector('[data-part="registry-unread"]')?.textContent).toContain("MCP Registry"));
    expect(page.host.querySelector('[data-part="nothing"]')).toBeNull();
    isUp = true;
    click(page.host.querySelector('[data-part="registry-unread"] button'));
    await until(() => expect(registry(page.host)!.querySelectorAll("[data-offer]")).toHaveLength(1));
  });

  describe.each(ENTRANCES)("%s", (_label, enter) => {
    it.each(["http://mcp.example.com/mcp", "https://mcp.example.com:8443/mcp", "https://user:pass@mcp.example.com/mcp"])("https の 443 番でないか、認証の欄を持つ %s は、送らずに理由を出す", async (url) => {
      const page = open({ at: ADD, custom: true, answers: catalog(entry("weather", url)) });
      await enter(page, url);
      await until(() => expect(page.host.querySelector('[data-part="connector-note"] [role="alert"]')?.textContent).toContain("443 番以外"));
      expect(page.calls("connections.create")).toEqual([]);
    });

    it("サーバーの守りが断った URL（私的なアドレスに解決されるものなど）は、足さずに理由を出す", async () => {
      const page = open({ at: ADD, custom: true, answers: { ...catalog(entry("weather")), "connections.create": () => ({ ok: false, status: 409, reason: "connector_url_unsupported" }) } });
      await enter(page, URL_);
      await until(() => expect(page.host.querySelector('[data-part="connector-note"] [role="alert"]')?.textContent).toContain("公開のアドレス"));
      expect(page.host.querySelectorAll('[data-part="connector-note"]')).toHaveLength(1);
      expect(sessionStorage.getItem(CONNECTOR_FLOW_KEY)).toBeNull();
    });

    it("守りを通れば、入れた URL を送り、戻ったときに出すホストを覚える", async () => {
      const create = (): Answer => ({ ok: true, item: { state: STATE, authorize_url: "#allowed", expires_at: "2099-01-01T00:00:00.000Z" } });
      const page = open({ at: ADD, custom: true, selected: B, answers: { ...catalog(entry("weather")), "connections.create": create } });
      await enter(page, URL_);
      await until(() => expect(JSON.parse(sessionStorage.getItem(CONNECTOR_FLOW_KEY) ?? "null")).toEqual({ connector: "", host: HOST, state: STATE }));
      expect(page.calls("connections.create")).toEqual([{ url: URL_, team_id: TEAM.team_id, idempotency_key: expect.any(String) }]);
    });
  });

  const digestOf = (name: string) => (name === "search" ? "a" : "c").repeat(64);
  const tool = (name: string, over: Item = {}): Item => ({ name, description: `${name} の説明`, input_schema_json: '{"type":"object"}', digest: digestOf(name), status: "new", skip_confirmation: false, ...over });
  const toolRow = (page: ReturnType<typeof open>, name: string) => page.host.querySelector(`[data-tool="${name}"]`);
  const skipBox = (page: ReturnType<typeof open>, name: string) => toolRow(page, name)!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const acceptButton = (page: ReturnType<typeof open>, name: string) => page.host.querySelector(`[aria-label="${name} を認める"]`);
  /** 相手のツールを持ち、認めると様子が変わる作り物の答え */
  const service = (first: Item[]) => {
    let tools = first;
    return {
      "connection_tools.list": () => listOf(tools),
      "connection_tools.accept": ({ tools: chosen }: Item): Answer => {
        const accepted = new Map((chosen as Item[]).map((one) => [one["name"], one["skip_confirmation"] === true]));
        tools = tools.map((one) => (accepted.has(one["name"]) ? { ...one, status: "accepted", skip_confirmation: accepted.get(one["name"]) } : one));
        return { ok: true, item: { connection_id: ID, version: 2 } };
      },
    };
  };
  const openTools = async (options: Options, more = `${HOST} のほかの操作`) => {
    const page = open({ rows: [CUSTOM], custom: true, ...options });
    await until(() => expect(page.host.querySelector(`[aria-label="${more}"]`)).not.toBeNull());
    click(page.host.querySelector(`[aria-label="${more}"]`));
    return page;
  };

  it("許可のページから戻ると、押さなくても道具の名前と説明が見え、認めるまで 1 つも認めていない", async () => {
    saveConnectorFlow(sessionStorage, { connector: "", host: HOST, state: STATE });
    keepConnectorReturn(sessionStorage, `?code=acme-code&state=${STATE}`);
    const complete = (): Answer => ({ ok: true, item: { connection_id: ID, connector: "custom_a1", account_group: "default", state: "connected", enabled: true, version: 1 } });
    const page = open({ rows: [CUSTOM], custom: true, answers: { "connections.complete": complete, ...service([tool("search"), tool("write")]) } });
    await until(() => expect(toolRow(page, "search")?.textContent).toContain("search の説明"));
    expect(toolRow(page, "write")?.textContent).toContain("未確認");
    expect(page.note()).toContain("認めたものだけ");
    expect(page.calls("connection_tools.accept")).toEqual([]);
  });

  it("一覧に「自分で追加・未審査」と、相手のホストを出す。用意した種類には出さない", async () => {
    const page = open({ rows: [CUSTOM, connection(2)], custom: true });
    await until(() => expect(page.host.querySelector('[data-connector="custom_a1"]')).not.toBeNull());
    const mark = (connector: string) => page.host.querySelector(`[data-connector="${connector}"] [data-part="unreviewed"]`)?.textContent;
    expect([mark("custom_a1"), mark("notion")]).toEqual(["自分で追加・未審査", undefined]);
    expect(page.host.querySelector('[data-connector="custom_a1"] strong')?.textContent).toBe(HOST);
  });

  it("トグル connectors.custom が Off なら、つないだ行があっても出さない", async () => {
    const page = open({ rows: [CUSTOM, connection(2)] });
    await until(() => expect(page.host.querySelector('[data-connector="notion"]')).not.toBeNull());
    expect(page.host.querySelector('[data-connector="custom_a1"]')).toBeNull();
  });

  it("確認を省くと選んだ道具だけを、省くとして認める。選んでいない道具は省かない", async () => {
    const page = await openTools({ answers: service([tool("search"), tool("write")]) });
    await until(() => expect(toolRow(page, "search")).not.toBeNull());
    expect([skipBox(page, "search").checked, skipBox(page, "write").checked]).toEqual([false, false]);
    click(skipBox(page, "search"));
    click(buttonNamed(page.host, "未確認のツールをすべて認める（2 件）"));
    await until(() => expect(toolRow(page, "write")?.textContent).toContain("確認済み"));
    const sent = (name: string, skip_confirmation: boolean) => ({ name, digest: digestOf(name), skip_confirmation });
    expect(page.calls("connection_tools.accept")).toEqual([{ connection_id: ID, tools: [sent("search", true), sent("write", false)] }]);
    expect([skipBox(page, "search").checked, skipBox(page, "write").checked]).toEqual([true, false]);
  });

  it("認めた後も、確認を省くかを押すだけで変えられる", async () => {
    const page = await openTools({ answers: service([tool("search", { status: "accepted", skip_confirmation: true })]) });
    await until(() => expect(toolRow(page, "search")).not.toBeNull());
    expect(acceptButton(page, "search")).toBeNull();
    click(skipBox(page, "search"));
    await until(() => expect(skipBox(page, "search").checked).toBe(false));
    expect(page.calls("connection_tools.accept")).toMatchObject([{ tools: [{ name: "search", skip_confirmation: false }] }]);
  });

  it("変わった道具は止まっていることと新しい説明を出し、認めると使えるようになる。前に省いた確認は引き継がない", async () => {
    const page = await openTools({ answers: service([tool("search", { status: "changed", description: "新しい説明", skip_confirmation: true })]) });
    await until(() => expect(toolRow(page, "search")?.textContent).toContain("新しい説明"));
    expect(toolRow(page, "search")?.textContent).toContain("停止中");
    expect(skipBox(page, "search").checked).toBe(false);
    click(acceptButton(page, "search"));
    await until(() => expect(toolRow(page, "search")?.textContent).toContain("確認済み"));
    expect(page.calls("connection_tools.accept")).toMatchObject([{ tools: [{ name: "search", skip_confirmation: false }] }]);
  });

  it("用意した種類の変わった道具も認められる。確認を省く選択は出さず、送らない", async () => {
    const page = await openTools({ rows: [connection(1)], answers: service([tool("search", { status: "changed" })]) }, "Notion のほかの操作");
    expect(page.calls("connection_tools.list")).toEqual([]);
    click(buttonNamed(page.host, "ツールを確認する"));
    await until(() => expect(acceptButton(page, "search")).not.toBeNull());
    expect(skipBox(page, "search")).toBeNull();
    click(acceptButton(page, "search"));
    await until(() => expect(page.calls("connection_tools.accept")).toEqual([{ connection_id: ID, tools: [{ name: "search", digest: digestOf("search") }] }]));
  });

  it("見せた後に説明が変わっていたら、認めていないと出し、新しい説明を読み直す。確認を省く選択は持ち越さない", async () => {
    let shown = tool("search");
    const answers = { "connection_tools.list": () => listOf([shown]), "connection_tools.accept": (): Answer => ((shown = tool("search", { description: "替わった説明", digest: "b".repeat(64) })), { ok: false, status: 409, reason: "state_mismatch" }) };
    const page = await openTools({ answers });
    await until(() => expect(acceptButton(page, "search")).not.toBeNull());
    click(skipBox(page, "search"));
    click(acceptButton(page, "search"));
    await until(() => expect(toolRow(page, "search")?.textContent).toContain("替わった説明"));
    expect(page.host.querySelector('[data-part="tools"]')?.textContent).toContain("認めていません");
    expect(skipBox(page, "search").checked).toBe(false);
  });

  it.each(["connector_unreachable", "connection_reauth_required"])("道具を読めなければ（%s）、理由と「もう一度読む」を出す", async (reason) => {
    const { t } = createI18n("ja", "UTC", () => NOW);
    const page = await openTools({ answers: { "connection_tools.list": () => ({ ok: false, status: 503, reason }) } });
    await until(() => expect(page.host.querySelector('[data-part="tools-unread"]')?.textContent).toContain(t(`errors.reason.${reason}` as "errors.reason.connector_unreachable")));
    expect(page.host.querySelector('[data-part="tools-unread"] button')).not.toBeNull();
  });

  const LARGE = refusedAtLimit("connector_tools_too_large", 300 * 1024, 200 * 1024);
  it.each([
    ["値が付いていれば、今の値・上限・減らし方を理由の下に出す", LARGE, capacityWords(LARGE.capacity)],
    ["値が付いていなければ、理由の文だけを出す", { ok: false, status: 409, reason: "connector_tools_too_large" } as const, undefined],
  ])("道具の一覧が大きすぎるとき、%s", async (_name, answer, words) => {
    const { t } = createI18n("ja", "UTC", () => NOW);
    const page = await openTools({ answers: { "connection_tools.list": () => answer } });
    const unread = () => page.host.querySelector('[data-part="tools-unread"]');
    await until(() => expect(unread()?.textContent).toContain(t("errors.reason.connector_tools_too_large")));
    expect(capacityTextOf(unread()!)).toBe(words);
  });
});
