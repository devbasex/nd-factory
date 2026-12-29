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
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";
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

type Options = { rows?: Item[]; answers?: Record<string, () => Answer>; ready?: boolean; selected?: "default" | typeof B; canList?: () => boolean };

function open({ rows = [], answers = {}, ready = true, selected, canList = () => true }: Options = {}) {
  const sent: { name: string; item: Item }[] = [];
  const client = {
    call: async (name: string, [item]: readonly Item[]) => {
      sent.push({ name, item: item! });
      const list = (items: Item[]) => ({ ok: true, items, next_cursor: null });
      const result = name === "plugins.list" ? list([]) : name === "connections.list" ? (canList() ? list(rows) : { ok: false, status: 503, reason: "unavailable" }) : answers[name]!();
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
  const group = selected === undefined ? undefined : { selected, name: "取引先 B", places: [] };
  const view = (isReady: boolean) => (
    <FeatureFlagsContext value={flags}>
      <PluginList {...{ client, io, group }} ready={isReady} onCount={() => {}} />
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(view(ready), createI18n("ja", "UTC", () => NOW));
  return {
    host,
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
