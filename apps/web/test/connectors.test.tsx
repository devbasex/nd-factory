import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { itemReasonsOf } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECTOR_FLOW_KEY, keepConnectorReturn, returnedGroup, saveConnectorFlow, takeConnectorReturn } from "../src/app/connector-flow.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { REVOKE_STEPS } from "../src/screens/me-connectors.tsx";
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

type Options = { rows?: Item[]; answers?: Record<string, () => Answer>; ready?: boolean; selected?: "default" | typeof B; canList?: () => boolean; plugins?: Item[]; online?: boolean; noConnectors?: boolean; at?: string };

function open({ rows = [], answers = {}, ready = true, selected, canList = () => true, plugins = [], online = true, noConnectors = false, at }: Options = {}) {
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
  const flags = new Map(noConnectors ? [] : [["connectors", true], ["connectors.notion", true]]);
  const group = selected === undefined ? undefined : { selected, name: "取引先 B", places: [] };
  const view = (isReady: boolean) => (
    <FeatureFlagsContext value={flags}>
      <PluginList {...{ client, io, group }} ready={isReady} onCount={(count) => void counts.push(count)} />
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(view(ready), createI18n("ja", "UTC", () => NOW), at);
  return {
    host,
    counts,
    note: () => host.querySelector('[data-part="connector-note"]')?.textContent ?? "",
    calls: (name: string) => sent.filter((call) => call.name === name).map(({ item }) => item),
    letReady: () => rerender(view(true)),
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

it("選んでいるアカウントグループの行と、「どのグループでも使う」行だけを出す", async () => {
  const page = open({ selected: B, rows: [connection(1), connection(2, { account_group: "any" }), connection(3, { account_group: B })] });
  await until(() => expect(page.host.querySelectorAll('[data-connector="notion"]')).toHaveLength(2));
  expect(page.host.textContent).toContain("どのグループでも使う");
});

// 現状固定（#3424）
describe("プラグインの一覧", () => {
  const plugin = (n: number, name: string, over: Item = {}): Item => ({ plugin_id: `plg_01935b4e-7c2a-7d10-8f3e-00000000f90${n}`, name, kind: "plugin", repository: "acme/skills", path: name, commit_sha: "a".repeat(40), contents: [{ kind: "hook", name: "Stop" }], enabled: true, added_by_agent: false, unplaced_reasons: [], version: 1, ...over });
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
