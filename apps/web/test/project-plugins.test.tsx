import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KIT_SHA, pluginRow } from "../e2e/support/plugins-world.ts";
import { buttonNamed, click, unmountAll } from "./support/render.tsx";
import { handlerOf, list, PROJECT_ID, resetBrowser, type Row, section, settingsScreen, TEAM_A, TEAM_B, until } from "./support/project-settings-world.tsx";

// プロジェクトの設定の「プラグイン」（docs/nd-factory/connectors.md の「コネクタの出し方」。#2423）

beforeEach(resetBrowser);
afterEach(unmountAll);

const OTHER = "prj_01935b4e-7c2a-7d10-8f3e-00000000a099";
const TEAMS = [{ team_id: TEAM_A, name: "acme" }, { team_id: TEAM_B, name: "acme-lab" }];
// 2 つ以上あると、前はその名前を出していた
const GROUPS = { read: "read", groups: [{ account_group: "default", name: "仕事" }, { account_group: "acg_1", name: "副業" }], reload: () => {} } as never;
const ON = new Map([["plugins", true], ["connectors", true], ["connectors.notion", true]]);
const TOOLS = pluginRow(1, { name: "tools", kind: "plugin", project_ids: [PROJECT_ID, OTHER], commit_sha: KIT_SHA });
const NOTES = pluginRow(2, { name: "notes", enabled: false, project_ids: [PROJECT_ID] });
const NOTION: Row = { connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01", connector: "notion", host: null, team_id: TEAM_A, account_group: "default", state: "connected", access: "read", enabled: true, stopped_teams: [], project_ids: [OTHER], future_projects: true, owner_only: false, connected_at: "2026-01-01T00:00:00.000Z", version: 1 };

type Options = { plugins?: Row[]; connections?: Row[]; flags?: ReadonlyMap<string, boolean>; role?: "owner" | "member"; over?: Partial<Record<string, (item: Row) => unknown>> };

function open({ plugins = [TOOLS, NOTES], connections = [NOTION], flags = ON, role = "owner", over = {} }: Options = {}) {
  let version = 1;
  const updated = (row: Row) => () => ({ ok: true, item: { ...row, version: (version += 1) } });
  const view = settingsScreen(handlerOf({ "plugins.list": () => list(plugins), "connections.list": () => list(connections), "secrets.list": () => list([]), "plugins.update": updated(TOOLS), "connections.update": updated(NOTION), ...over }), { flags, role, feed: { teams: TEAMS, accountGroups: GROUPS }, at: `/p/${PROJECT_ID}/settings?item=plugins` });
  const area = () => section(view.host, "plugins");
  const box = (name: string) => area().querySelector<HTMLInputElement>(`[data-use="${name}"] input`);
  return {
    ...view,
    area,
    box,
    value: () => view.host.querySelector('[data-item="plugins"] .nd-settings-name small')?.textContent,
    sent: (name: string) => view.named(name).map(({ item: { idempotency_key: _key, ...item } }) => item),
  };
}

describe("プロジェクトの「プラグイン」", () => {
  it.each(["owner", "member"] as const)("%s が、入れたものをこのプロジェクトだけ外せ、元に戻せる", async (role) => {
    const page = open({ role });
    await until(() => expect(page.value()).toBe("3 件中 1 件を使う"));
    expect(page.box("tools")!.checked).toBe(true);
    click(page.box("tools"));
    await until(() => expect(page.area().textContent).toContain("では tools を使いません"));
    expect([page.box("tools")!.checked, page.value()]).toEqual([false, "3 件中 0 件を使う"]);
    click(buttonNamed(page.area(), "元に戻す"));
    await until(() => expect(page.area().textContent).toContain("tools を元に戻しました"));
    const { plugin_id } = TOOLS;
    expect(page.sent("plugins.update")).toEqual([
      { plugin_id, version: 1, remove_project_ids: [PROJECT_ID] },
      { plugin_id, version: 2, add_project_ids: [PROJECT_ID] },
    ]);
  });

  it("選んでいないコネクタはチェックを付けず、公開のリポジトリのあるプロジェクトでは初めは使わないことを添え、選ぶと使う", async () => {
    const page = open();
    await until(() => expect(page.box("Notion")).not.toBeNull());
    expect(page.box("Notion")!.checked).toBe(false);
    expect(page.area().querySelector('[data-part="use-connectors"]')!.textContent).toContain("公開のリポジトリを含むプロジェクトでは、初めは使いません");
    click(page.box("Notion"));
    await until(() => expect(page.value()).toBe("3 件中 2 件を使う"));
    // 値は送信を待たずに変わるので、送られるまで待つ
    await until(() => expect(page.sent("connections.update")).toEqual([{ connection_id: NOTION["connection_id"], version: 1, add_project_ids: [PROJECT_ID] }]));
  });

  it("無効のものと、このプロジェクトのチームが止めているコネクタに、印を付ける", async () => {
    const page = open({ connections: [{ ...NOTION, stopped_teams: [{ team_id: TEAM_A, name: "acme" }] }] });
    await until(() => expect(page.value()).toBe("3 件中 1 件を使う"));
    const badges = (name: string) => [...page.area().querySelectorAll(`[data-use="${name}"] .nd-badge`)].map((badge) => badge.textContent);
    expect([badges("tools"), badges("notes"), badges("Notion")]).toEqual([["プラグイン"], ["無効", "Skill"], ["コネクタ", "acme", "チームで停止中"]]);
  });

  it("コネクタの行は接続のチームの名前で見分けさせ、アカウントグループの名前は出さない。チームが決まっていなければ何も添えない", async () => {
    const rows = [NOTION, { ...NOTION, connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb02", team_id: TEAM_B }, { ...NOTION, connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb03", team_id: null, account_group: "any" }];
    const page = open({ connections: rows });
    await until(() => expect(page.area().querySelectorAll('[data-use="Notion"]')).toHaveLength(3));
    const badges = [...page.area().querySelectorAll('[data-use="Notion"]')].map((row) => [...row.querySelectorAll(".nd-badge")].map((badge) => badge.textContent));
    expect(badges).toEqual([["コネクタ", "acme"], ["コネクタ", "acme-lab"], ["コネクタ"]]);
  });

  it("何も入れていなければ、そう出して追加する所へ案内し、足りないものには数えない", async () => {
    const page = open({ plugins: [], connections: [] });
    await until(() => expect(page.area().querySelector('[data-part="nothing"]')).not.toBeNull());
    expect(page.area().querySelector('a[href="/me?item=plugins"]')).not.toBeNull();
    expect(page.host.querySelector('[data-part="need"]')!.textContent).not.toContain("プラグイン");
  });

  it("読めなければ、何も無いとは出さず、「もう一度読む」で読み直す", async () => {
    let isDown = true;
    const page = open({ connections: [], over: { "plugins.list": () => (isDown ? { ok: false, status: 503, reason: "unavailable" } : list([TOOLS])) } });
    await until(() => expect(page.area().querySelector('[data-part="plugins-unread"]')).not.toBeNull());
    expect(page.area().querySelector('[data-part="nothing"]')).toBeNull();
    isDown = false;
    click(buttonNamed(page.area(), "もう一度読む"));
    await until(() => expect(page.value()).toBe("1 件中 1 件を使う"));
  });

  it("使えるコネクタの種類が無ければコネクタを読まず、トグル plugins が Off なら項目ごと出さない", async () => {
    const page = open({ flags: new Map([["plugins", true]]) });
    await until(() => expect(page.value()).toBe("2 件中 1 件を使う"));
    expect(page.named("connections.list")).toEqual([]);
    unmountAll();
    const off = open({ flags: new Map() });
    await until(() => expect(off.host.querySelector('[data-item="secrets"]')).not.toBeNull());
    expect([off.host.querySelector('[data-item="plugins"]'), off.host.querySelector('[data-part="guide"]'), off.named("plugins.list")]).toEqual([null, null, []]);
  });
});
