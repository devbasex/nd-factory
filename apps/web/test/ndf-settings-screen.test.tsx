import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteClient, RouteScreenProps, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { NdfSettingsScreen } from "../src/screens/ndf-settings.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// ndf設定（R23）の一覧の「設定可能な項目だけ」の絞り込み（#957。docs/nd-factory/detail/ndf-settings.md）

type Row = Record<string, unknown>;
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";
const ALL_SCOPES = ["user", "pc", "repo"];
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };

const definition = (key: string, over: Row = {}): Row => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ALL_SCOPES, pending: false, settable: true, rule: { type: "integer" }, ...over });
const DEFINITIONS = [
  definition("flow.everywhere"),
  definition("flow.repo_only", { scopes: ["repo"] }),
  definition("flow.host_only", { scopes: ["user", "pc"] }),
  definition("flow.command", { class: "command" }),
  definition("flow.guard", { class: "guard" }),
  definition("flow.list", { rule: undefined }),
  definition("flow.managed", { managed: "concurrency" }),
  definition("flow.pending", { pending: true }),
];
// どのスコープにも値が無い（すべて既定のまま）
const reading = (definitions: Row[] | null = DEFINITIONS): Row => ({
  ndf_version: "12.3.19",
  problem: null,
  definitions,
  values: DEFINITIONS.map(({ key }) => ({ key, scope: "default", value: "1", path: null, merged: [], unused: [] })),
  unknown: [],
  read_at: new Date(NOW).toISOString(),
  received_at: new Date(NOW).toISOString(),
});

afterEach(unmountAll);

async function open(at: string, { state = "online", row = reading(), repositoryWritable = true, device = null as ScreenIo["device"], deviceOpening = false, sessions = [SES] } = {}) {
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => {
      const item = items[0]!;
      const result = name === "ndf_settings.list" ? { ok: true, items: [{ ...row, machine_id: "mch_a", place: item["place"] }], next_cursor: null } : { ok: true, item: { machine_id: "mch_a", repository_writable: repositoryWritable, user_values: [], user_problems: [], changes: [], pulls: [] } };
      return { kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R23">;
  const io: ScreenIo = {
    online: () => true,
    readTime: async () => null,
    device,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW } as ScreenIo["clock"],
  };
  const feed = {
    ...NO_FEED,
    kind: "ready",
    machines: [{ machine_id: "mch_a", name: "acme-pc", state, paused: false, places: [] }],
    // 2 つ目からのセッションは、別のリポジトリ
    containers: sessions.map((session_id) => ({ machine_id: "mch_a", session_id, project_id: "prj_a", repository: session_id === SES ? "acme/web" : "acme/api", name: "画面の直し", state: "running", consultation: null })),
  } as unknown as SessionFeed;
  const props = { client, io, frame: { deviceOpening } } as unknown as RouteScreenProps<"R23">;
  const { host } = render(
    <SessionFeedContext value={feed}>
      <NdfSettingsScreen {...props} />
    </SessionFeedContext>,
    {},
    at,
  );
  await settle();
  return host;
}
// 読み出しの約束が片付くまで進める
const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

const keys = (host: HTMLElement) => [...host.querySelectorAll("[data-ndf-key]")].map((e) => e.getAttribute("data-ndf-key")!.replace("flow.", ""));
const only = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const count = (host: HTMLElement) => host.querySelector('[data-part="ndf-count"]')!.textContent;
// 表示する場所の 2 つ目の選択（リポジトリ）。1 つ目は所有PC
const repositoryOf = (host: HTMLElement) => host.querySelectorAll("select")[1]!;
const search = (host: HTMLElement, text: string) => typeInto([...host.querySelectorAll("input")].find((i) => i.type !== "checkbox"), text);

describe("設定可能な項目だけの絞り込み", () => {
  it.each([
    ["user", "ユーザー", ["everywhere", "host_only"]],
    ["pc", "所有PC", ["everywhere", "host_only"]],
    ["repo", "リポジトリ", ["everywhere", "repo_only"]],
  ])("初めから ON で、値が 1 つも無くても、%s で設定可能なキーだけを並べて隠した件数を出す", async (scope, name, expected) => {
    const host = await open(`/me/ndf-settings?scope=${scope}`);
    expect(only(host).checked).toBe(true);
    expect(only(host).closest("label")!.textContent).toContain(`${name}で設定可能な項目だけ`);
    expect(keys(host)).toEqual(expected);
    expect(count(host)).toBe(`${expected.length} 件 ・ ほかに設定できない項目 ${DEFINITIONS.length - expected.length} 件`);
  });

  it("PC がオフラインでも、設定可能なキーが並ぶ", async () => {
    const host = await open("/me/ndf-settings", { state: "offline" });
    expect(host.querySelector('[data-part="ndf-old"]')).not.toBeNull();
    expect(keys(host)).toEqual(["everywhere", "host_only"]);
  });

  it("nd ランタイムが古くて今だけ変えられないキーは残し、コマンドと守りのキーは外す", async () => {
    const old = DEFINITIONS.map(({ settable: _settable, rule: _rule, ...rest }) => rest);
    expect(keys(await open("/me/ndf-settings", { row: reading(old) }))).toEqual(["everywhere", "host_only", "list"]);
    expect(keys(await open("/me/ndf-settings?scope=repo", { repositoryWritable: false }))).toEqual(["everywhere", "repo_only"]);
  });

  it("定義がまだ届いていない間は、すべてのキーを並べる", async () => {
    expect(keys(await open("/me/ndf-settings", { row: reading(null) }))).toHaveLength(DEFINITIONS.length);
  });

  it("検索に合うものが隠れた側にだけあれば件数を出し、押すと絞り込みを外して並べる", async () => {
    const host = await open("/me/ndf-settings");
    search(host, "command");
    expect(keys(host)).toEqual([]);
    expect(host.textContent).not.toContain("当てはまる設定はありません");
    click(buttonNamed(host, "設定できない項目に 1 件あります"));
    expect(only(host).checked).toBe(false);
    expect(keys(host)).toEqual(["command"]);
    search(host, "どこにも無い語");
    expect(count(host)).toBe("当てはまる設定はありません");
  });

  it("OFF にするとすべてのキーが並び、スコープと場所を切り替えても OFF のまま", async () => {
    const host = await open("/me/ndf-settings");
    click(only(host));
    expect(keys(host)).toHaveLength(DEFINITIONS.length);
    click(buttonNamed(host, "リポジトリ"));
    expect(only(host).checked).toBe(false);
    const place = repositoryOf(host);
    act(() => {
      place.value = "mch_a/pc";
      place.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(repositoryOf(host).value).toBe("mch_a/pc");
    expect(only(host).checked).toBe(false);
    expect(keys(host)).toHaveLength(DEFINITIONS.length);
  });

  it("設定可能な項目が 1 つも無ければ、理由を 1 行で出す", async () => {
    const noRepository = await open("/me/ndf-settings?scope=repo&place=mch_a/pc");
    expect(keys(noRepository)).toEqual([]);
    expect(noRepository.querySelector('[data-part="ndf-none-settable"]')!.textContent).toContain("表示する場所でリポジトリを選び");
    const none = await open("/me/ndf-settings", { row: reading(DEFINITIONS.map((d) => ({ ...d, scopes: ["repo"] }))) });
    expect(none.querySelector('[data-part="ndf-none-settable"]')!.textContent).toBe("ユーザーで設定可能な項目はありません。");
  });
});

describe("廃止したコンテナのスコープ（#1196）", () => {
  const scopeButtons = (host: HTMLElement) => [...host.querySelectorAll('[aria-labelledby="ndf-scope-label"] button')].map((b) => b.textContent);

  it("スコープの選択にコンテナが無く、URL で選んでもユーザーの値を出す", async () => {
    const host = await open("/me/ndf-settings?scope=container");
    expect(scopeButtons(host)).toEqual(["ユーザー", "所有PC", "リポジトリ"]);
    expect(only(host).closest("label")!.textContent).toContain("ユーザーで設定可能な項目だけ");
    expect(keys(host)).toEqual(["everywhere", "host_only"]);
  });

  it("コンテナのスコープに残っている値は、使われないと案内して読むだけで出す。知らないキーとは分ける", async () => {
    const unknown = [
      { key: "flow.left", scope: "container", path: "~/.config/ndf/settings/container.json" },
      { key: "future.key", scope: "user", path: "~/.config/ndf/settings/user.json" },
    ];
    const host = await open("/me/ndf-settings", { row: { ...reading(), unknown } });
    const retired = host.querySelector('[data-part="ndf-retired"]')!;
    expect(retired.textContent).toContain("flow.left");
    expect(retired.textContent).toContain("所有PC かリポジトリのスコープに書き直してください");
    expect(retired.querySelector("input, button")).toBeNull();
    const other = host.querySelector('[data-part="ndf-unknown"]')!;
    expect([other.textContent?.includes("future.key"), other.textContent?.includes("flow.left")]).toEqual([true, false]);
  });
});

describe("最初に出す場所", () => {
  const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000c002";
  const sessions = [SES, OTHER];
  const deviceOf = (readSnapshot: () => Promise<unknown>) => ({ readSnapshot }) as unknown as NonNullable<ScreenIo["device"]>;
  const placeOf = (host: HTMLElement) => host.querySelectorAll("select")[1]?.value;

  it("最後に開いたセッションのリポジトリを出す（#1374）", async () => {
    const device = deviceOf(async () => ({ kind: "value", value: { machine_id: "mch_a", container_id: OTHER, session_id: "organizer-1" } }));
    expect(placeOf(await open("/me/ndf-settings", { device, sessions }))).toBe("mch_a/acme/api");
  });

  it.each([
    ["残していない", async () => ({ kind: "none" })],
    ["前の版の形の値", async () => ({ kind: "value", value: { organizer_id: "org_1" } })],
    ["読めない", async () => Promise.reject(new Error("読めない"))],
  ])("%s なら、動いているセッションのある先頭のリポジトリを出す", async (_name, readSnapshot) => {
    expect(placeOf(await open("/me/ndf-settings", { device: deviceOf(readSnapshot), sessions }))).toBe("mch_a/acme/api");
  });

  it("端末のデータを開いている間と、読み終わるまでは場所を決めず、使えなければ動いているセッションのある先頭のリポジトリを出す", async () => {
    expect(placeOf(await open("/me/ndf-settings", { deviceOpening: true, sessions }))).not.toBe("mch_a/acme/api");
    expect(placeOf(await open("/me/ndf-settings", { device: deviceOf(() => new Promise(() => {})), sessions }))).not.toBe("mch_a/acme/api");
    expect(placeOf(await open("/me/ndf-settings", { sessions }))).toBe("mch_a/acme/api");
  });
});
