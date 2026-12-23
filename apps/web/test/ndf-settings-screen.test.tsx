import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteClient, RouteScreenProps, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { NdfSettingsScreen } from "../src/screens/ndf-settings.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// ndf設定（R23）の一覧の「設定可能な項目だけ」の絞り込み（#957）と、スコープを先に選ぶ形（#1571）。docs/nd-factory/detail/ndf-settings.md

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

type Machine = { machine_id: string; name: string; state: string };
const PC_A: Machine = { machine_id: "mch_a", name: "acme-pc", state: "online" };

async function open(
  at: string,
  { state = "online", row = reading(), repositoryWritable = true, device = null as ScreenIo["device"], deviceOpening = false, sessions = [SES], machines = undefined as Machine[] | undefined, rowOf = (_machineId: string): Row | null => row, userValues = [] as Row[], repositories = [] as string[] } = {},
) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => {
      const item = items[0]!;
      calls.push({ name, item });
      const machineId = item["machine_id"] as string;
      const found = rowOf(machineId);
      const result = name === "ndf_settings.list" ? { ok: true, items: found === null ? [] : [{ ...found, machine_id: machineId, place: item["place"] }], next_cursor: null } : { ok: true, item: { machine_id: machineId, repository_writable: repositoryWritable, user_values: userValues, user_problems: [], changes: [], pulls: [] } };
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
    machines: (machines ?? [{ ...PC_A, state }]).map((m) => ({ ...m, paused: false, places: [] })),
    repositories: repositories.map((github_repo) => ({ project_id: "prj_a", github_repo })),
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
  return Object.assign(host, { calls });
}
// 読み出しの約束が片付くまで進める
const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

const keys = (host: HTMLElement) => [...host.querySelectorAll("[data-ndf-key]")].map((e) => e.getAttribute("data-ndf-key")!.replace("flow.", ""));
const only = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const count = (host: HTMLElement) => host.querySelector('[data-part="ndf-count"]')!.textContent;
const labelOf = (select: HTMLSelectElement) => select.closest("label")?.textContent ?? select.labels?.[0]?.textContent ?? "";
// 表示する場所の選択を、見出しの名前で引く
const selectNamed = (host: HTMLElement, name: string) => [...host.querySelectorAll("select")].find((s) => labelOf(s).startsWith(name));
const choose = async (select: HTMLSelectElement | undefined, value: string) => {
  act(() => {
    select!.value = value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
};
const search = (host: HTMLElement, text: string) => typeInto([...host.querySelectorAll("input")].find((i) => i.type !== "checkbox" && !i.matches(".nd-settings-find")), text);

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
    const host = await open("/me/ndf-settings?scope=pc", { state: "offline" });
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
    const host = await open("/me/ndf-settings", { sessions: [SES, "ses_other"] });
    click(only(host));
    expect(keys(host)).toHaveLength(DEFINITIONS.length);
    click(buttonNamed(host, "リポジトリ"));
    await settle();
    expect(only(host).checked).toBe(false);
    await choose(selectNamed(host, "リポジトリ"), "acme/api");
    expect(selectNamed(host, "リポジトリ")!.value).toBe("acme/api");
    expect(only(host).checked).toBe(false);
    expect(keys(host)).toHaveLength(DEFINITIONS.length);
  });

  it("設定可能な項目が 1 つも無ければ、理由を 1 行で出す", async () => {
    // セッションの無いリポジトリでは、リポジトリの値を読めない
    const noRepository = await open("/me/ndf-settings?scope=repo&place=mch_a/acme/api", { repositories: ["acme/api"] });
    expect(keys(noRepository)).toEqual([]);
    expect(noRepository.querySelector('[data-part="ndf-none-settable"]')!.textContent).toContain("セッション（相談でないもの）を始めてください");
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
  const placeOf = (host: HTMLElement) => selectNamed(host, "リポジトリ")?.value;
  const AT = "/me/ndf-settings?scope=repo";

  it("最後に開いたセッションのリポジトリを出す（#1374）", async () => {
    const device = deviceOf(async () => ({ kind: "value", value: { machine_id: "mch_a", container_id: OTHER, session_id: "organizer-1" } }));
    expect(placeOf(await open(AT, { device, sessions }))).toBe("acme/api");
  });

  it.each([
    ["残していない", async () => ({ kind: "none" })],
    ["前の版の形の値", async () => ({ kind: "value", value: { organizer_id: "org_1" } })],
    ["読めない", async () => Promise.reject(new Error("読めない"))],
  ])("%s なら、動いているセッションのある先頭のリポジトリを出す", async (_name, readSnapshot) => {
    expect(placeOf(await open(AT, { device: deviceOf(readSnapshot), sessions }))).toBe("acme/api");
  });

  it("端末のデータを開いている間と、読み終わるまでは場所を決めず、使えなければ動いているセッションのある先頭のリポジトリを出す", async () => {
    expect(placeOf(await open(AT, { deviceOpening: true, sessions }))).not.toBe("acme/api");
    expect(placeOf(await open(AT, { device: deviceOf(() => new Promise(() => {})), sessions }))).not.toBe("acme/api");
    expect(placeOf(await open(AT, { sessions }))).toBe("acme/api");
  });
});

describe("スコープを先に選び、そのスコープに要るものだけを下で選ぶ（#1571）", () => {
  const PC_B: Machine = { machine_id: "mch_b", name: "acme-note", state: "online" };
  const fieldNames = (host: HTMLElement) => [...host.querySelectorAll('[data-part="ndf-place"] select, [data-part="ndf-place"] [data-part="ndf-only-choice"]')].map((e) => (e instanceof HTMLSelectElement ? labelOf(e) : e.textContent!.split(":")[0]));
  const scopeGroup = (host: HTMLElement) => host.querySelector('[aria-labelledby="ndf-scope-label"]')!;
  const userValue = (host: HTMLElement, key: string) => host.querySelector(`[data-ndf-key="flow.${key}"] [data-part="user-value"]`)?.textContent;

  it("ユーザーでは所有PC もリポジトリも選ばせず、ユーザーの値か「未設定」と既定の値を出し、PC によって違う効いている値は出さない", async () => {
    const host = await open("/me/ndf-settings", { machines: [PC_A, PC_B], userValues: [{ key: "flow.everywhere", value: "7" }] });
    expect(host.querySelector('[data-part="ndf-place"]')).toBeNull();
    expect(host.querySelector("select")).toBeNull();
    expect(userValue(host, "everywhere")).toBe("7");
    expect(userValue(host, "host_only")).toBe("未設定（既定: 1）");
    expect(host.querySelector('[data-part="effective"]')).toBeNull();
    expect(host.textContent).not.toContain("既定で決定");
    expect(host.querySelector('[data-part="ndf-user-note"]')!.textContent).toContain("所有PC かリポジトリの値が優先されることがあります");
    // 行を開いても、スコープごとの効いている値の表は出さない
    click(host.querySelector('[data-ndf-key="flow.host_only"] button'));
    await settle();
    expect(host.querySelector('[data-ndf-key="flow.host_only"] table')).toBeNull();
    expect(host.querySelector('[data-ndf-key="flow.host_only"] [data-part="ndf-edit"]')).not.toBeNull();
  });

  it("所有PC では、所有PC の欄だけを出し、「PC だけ」を読む", async () => {
    const host = await open("/me/ndf-settings?scope=pc&place=mch_a/acme/web", { machines: [PC_A, PC_B] });
    expect(fieldNames(host)).toEqual(["所有PC"]);
    expect(scopeGroup(host).compareDocumentPosition(host.querySelector('[data-part="ndf-place"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.calls.filter((c) => c.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: "mch_a", place: "pc" });
    expect(host.textContent).not.toContain("選ばない（PC だけ）");
  });

  it("リポジトリでは、リポジトリ・所有PC の順に出し、動いているセッションのある PC を初めから選ぶ。PC が 1 台なら名前だけを書く", async () => {
    const two = await open("/me/ndf-settings?scope=repo", { machines: [PC_B, PC_A], repositories: ["acme/api"] });
    expect(fieldNames(two)).toEqual(["リポジトリ", "所有PC"]);
    expect(selectNamed(two, "リポジトリ")!.value).toBe("acme/web");
    // セッションのある PC だけが候補で、1 台なので欄にしない
    expect(two.querySelector('[data-part="ndf-only-choice"]')!.textContent).toBe("所有PC: acme-pc");
    expect(two.calls.filter((c) => c.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: "mch_a", place: SES });
  });

  it("PC がすべてオフラインでも、前に届いた定義でユーザーの値を読む", async () => {
    const host = await open("/me/ndf-settings", { machines: [{ ...PC_A, state: "offline" }, { ...PC_B, state: "offline" }], userValues: [{ key: "flow.everywhere", value: "7" }] });
    expect(userValue(host, "everywhere")).toBe("7");
    expect(host.querySelector('[data-part="ndf-old"]')).toBeNull();
  });

  it("定義が 1 つも届いていなければ、次にすることを出す", async () => {
    const host = await open("/me/ndf-settings", { machines: [{ ...PC_A, state: "offline" }, { ...PC_B, state: "offline" }], rowOf: () => null });
    const missing = host.querySelector('[data-part="ndf-missing"]')!;
    expect(missing.textContent).toContain("設定項目の定義が、まだどの PC からも届いていません");
    expect(missing.textContent).toContain("PC がオンラインで、nd ランタイムが最新のバージョンかを確認してください");
  });

  it("PC ごとに NDF の版が違うとき、いちばん新しい NDF の定義を使う", async () => {
    const newer = { ...reading([...DEFINITIONS, definition("flow.added")]), ndf_version: "12.10.0", values: [...DEFINITIONS, definition("flow.added")].map(({ key }) => ({ key, scope: "default", value: "1", path: null, merged: [], unused: [] })) };
    const host = await open("/me/ndf-settings", { machines: [PC_A, PC_B], rowOf: (machineId) => (machineId === "mch_b" ? newer : reading()) });
    expect(keys(host)).toEqual(["everywhere", "host_only", "added"]);
    expect(host.querySelector('[data-part="ndf-read"]')!.textContent).toContain("acme-note の NDF 12.10.0");
  });

  it("スコープを行き来しても、選んだ PC とリポジトリ、Pull Request の作成前の変更が残る", async () => {
    const machines = [PC_A, PC_B];
    const host = await open(`/me/ndf-settings?scope=pc&key=flow.everywhere`, { machines, sessions: [SES, "ses_other"] });
    await choose(selectNamed(host, "所有PC"), "mch_b");
    click(buttonNamed(host, "リポジトリ"));
    await settle();
    await choose(selectNamed(host, "リポジトリ"), "acme/api");
    await choose(selectNamed(host, "リポジトリ"), "acme/web");
    typeInto(host.querySelector('[data-ndf-key="flow.everywhere"] input'), "8");
    click(buttonNamed(host, "変更に加える"));
    await settle();
    expect(host.querySelector('[data-part="ndf-drafts"]')!.textContent).toContain("リポジトリの変更 1 件");
    click(buttonNamed(host, "ユーザー"));
    await settle();
    click(buttonNamed(host, "所有PC"));
    await settle();
    expect(selectNamed(host, "所有PC")!.value).toBe("mch_b");
    click(buttonNamed(host, "リポジトリ"));
    await settle();
    expect(selectNamed(host, "リポジトリ")!.value).toBe("acme/web");
    expect(host.querySelector('[data-part="ndf-drafts"]')!.textContent).toContain("リポジトリの変更 1 件");
  });
});
