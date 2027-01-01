import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, RouteScreenProps, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { NdfSettingsScreen } from "../src/screens/ndf-settings.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { io as writableIo, settle as settleWrite } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// ndf設定（R23）の一覧の「設定可能な項目だけ」の絞り込み（#957）と、スコープを先に選ぶ形（#1571）。docs/nd-factory/detail/ndf-settings.md

type Row = Record<string, unknown>;
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";
// 書き込みは ID の形を検査するので、本物と同じ形にする
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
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
const PC_A: Machine = { machine_id: MACHINE, name: "acme-pc", state: "online" };

async function open(
  at: string,
  { state = "online", row = reading(), repositoryWritable = true, device = null as ScreenIo["device"], deviceOpening = false, kind = "ready", sessions = [SES], machines = undefined as Machine[] | undefined, rowOf = (_machineId: string): Row | null => row, userValues = [] as Row[], repositories = [] as string[], changed = {} as Row, containerState = "running", online = true, epochMs = () => NOW, listed = async (): Promise<ApiReply | null> => null, refusal = (_name: string): string | null => null } = {},
) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => {
      const item = items[0]!;
      calls.push({ name, item });
      const other = name === "ndf_settings.list" ? await listed() : null;
      if (other !== null) return other;
      const reason = refusal(name);
      if (reason !== null) return { kind: "response", status: 200, result: { ok: true, results: [{ ok: false, status: 409, reason }] as never }, retryAfter: null, date: null, owner: SESSION };
      const machineId = item["machine_id"] as string;
      const found = rowOf(machineId);
      const result = name === "ndf_settings.list" ? { ok: true, items: found === null ? [] : [{ ...found, machine_id: machineId, place: item["place"] }], next_cursor: null } : { ok: true, item: { machine_id: machineId, repository_writable: repositoryWritable, user_values: userValues, user_problems: [], changes: [], pulls: [], ...changed } };
      return { kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R23">;
  const io: ScreenIo = {
    online: () => online,
    readTime: async () => null,
    device,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs } as ScreenIo["clock"],
  };
  const feed = {
    ...NO_FEED,
    kind,
    machines: (machines ?? [{ ...PC_A, state }]).map((m) => ({ ...m, paused: false, places: [] })),
    repositories: repositories.map((github_repo) => ({ project_id: PROJECT, github_repo })),
    // 2 つ目からのセッションは、別のリポジトリ
    containers: sessions.map((session_id) => ({ machine_id: MACHINE, session_id, project_id: PROJECT, repository: session_id === SES ? "acme/web" : "acme/api", name: "画面の直し", state: containerState, consultation: null })),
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
    const noRepository = await open(`/me/ndf-settings?scope=repo&place=${MACHINE}/acme/api`, { repositories: ["acme/api"] });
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
    const device = deviceOf(async () => ({ kind: "value", value: { machine_id: MACHINE, container_id: OTHER, session_id: "organizer-1" } }));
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

describe("場所を選べないとき", () => {
  it.each([
    ["写しの無いオフライン", { kind: "uncached" }, "オンラインになると表示できますセッションの一覧へ移る"],
    ["読めなかった", { kind: "error" }, "今は利用できませんもう一度"],
    ["読んでいる", { kind: "loading" }, "読み込んでいます"],
    ["所有PC が無い", { machines: [] }, "PC を登録すると、NDF の設定を表示できます"],
  ])("%s なら、スコープも選ばせず、その旨だけを出す", async (_name, given, expected) => {
    const host = await open("/me/ndf-settings", given);
    expect(host.querySelector('[aria-labelledby="ndf-scope-label"]')).toBeNull();
    expect(host.textContent).toContain(expected);
  });

  it("リポジトリが 1 つも無ければ、スコープは選べるまま、その旨を出す", async () => {
    const host = await open("/me/ndf-settings?scope=repo", { sessions: [], repositories: [] });
    expect(host.querySelector('[aria-labelledby="ndf-scope-label"]')).not.toBeNull();
    expect(host.querySelector('[data-part="ndf-no-repository"]')).not.toBeNull();
    expect(host.querySelector('[data-part="ndf-place"]')).toBeNull();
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
    const host = await open(`/me/ndf-settings?scope=pc&place=${MACHINE}/acme/web`, { machines: [PC_A, PC_B] });
    expect(fieldNames(host)).toEqual(["所有PC"]);
    expect(scopeGroup(host).compareDocumentPosition(host.querySelector('[data-part="ndf-place"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.calls.filter((c) => c.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: MACHINE, place: "pc" });
    expect(host.textContent).not.toContain("選ばない（PC だけ）");
  });

  it("リポジトリでは、リポジトリ・所有PC の順に出し、動いているセッションのある PC を初めから選ぶ。PC が 1 台なら名前だけを書く", async () => {
    const two = await open("/me/ndf-settings?scope=repo", { machines: [PC_B, PC_A], repositories: ["acme/api"] });
    expect(fieldNames(two)).toEqual(["リポジトリ", "所有PC"]);
    expect(selectNamed(two, "リポジトリ")!.value).toBe("acme/web");
    // セッションのある PC だけが候補で、1 台なので欄にしない
    expect(two.querySelector('[data-part="ndf-only-choice"]')!.textContent).toBe("所有PC: acme-pc");
    expect(two.calls.filter((c) => c.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: MACHINE, place: SES });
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

describe("スコープごとの値（#1571）", () => {
  it("リポジトリでは、今効いている値と決めたスコープを出し、開くと、使わなかった値と理由と、値の無いスコープを表で読める。表示しない値と知らないキーも知らせる", async () => {
    const row = {
      ...reading(),
      values: [
        { key: "flow.everywhere", scope: "repo", value: "5", path: ".ndf/config.toml", merged: [], unused: [{ scope: "user", value: "3", path: null, reason: "overridden" }] },
        { key: "flow.repo_only", scope: "default", value: "1", path: null, merged: [], unused: [] },
        { key: "flow.command", scope: "repo", value: null, omitted: "command", path: ".ndf/config.toml", merged: [], unused: [] },
      ],
      unknown: [{ key: "old.key", scope: "repo", path: ".ndf/config.toml" }],
    };
    const host = await open("/me/ndf-settings?scope=repo", { row });
    const setting = (key: string) => host.querySelector<HTMLElement>(`[data-ndf-key="flow.${key}"]`)!;
    expect(setting("everywhere").querySelector('[data-part="effective"]')!.textContent).toBe("5");
    expect([setting("everywhere").textContent, setting("repo_only").textContent]).toEqual([expect.stringContaining("リポジトリで決定"), expect.stringContaining("既定で決定")]);
    click(setting("everywhere").querySelector("button"));
    await settle();
    const lines = [...setting("everywhere").querySelectorAll("table tr")].map((tr) => tr.textContent ?? "");
    const line = (scope: string) => lines.filter((text) => text.startsWith(scope)).join();
    expect([line("リポジトリ"), line("ユーザー"), line("所有PC")]).toEqual([expect.stringContaining("今効いている値"), expect.stringContaining("ほかのスコープの値を優先"), expect.stringContaining("値なし")]);
    expect(host.querySelector('[data-part="ndf-unknown"]')!.textContent).toContain("old.key");
    click(only(host));
    await settle();
    expect(setting("command").querySelector('[data-part="effective"]')!.textContent).toBe("設定あり（値は表示しません）");
  });
});

describe("値を読めないとき", () => {
  const REPO = "/me/ndf-settings?scope=repo";
  const unsupported = (): Row => ({ ...reading(null), values: [], problem: { code: "unsupported", text: "" } });

  it("PC がオフラインなら、読み取った時刻と前の値を出す", async () => {
    const host = await open(REPO, { state: "offline", row: { ...reading(), read_at: "2026-01-02T00:00:00.000Z" } });
    expect(host.querySelector('[data-part="ndf-old"]')!.textContent).toContain("PC がオフライン");
    expect(host.querySelector('[data-part="ndf-read"]')!.textContent).toContain("2026/01/02");
    expect(host.querySelector('[data-ndf-key="flow.everywhere"] [data-part="effective"]')!.textContent).toBe("1");
  });

  it("この NDF で表示できなければ、動いているセッションだけを、そこから確かめずに再起動できる（#1494）", async () => {
    installLocks();
    const host = await open(REPO, { row: unsupported(), device: writableIo.device });
    click(host.querySelector('[data-problem="unsupported"] [data-control="restart"]'));
    await settleWrite();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.calls.filter((call) => call.name === "session_containers.restart").map((call) => call.item)).toEqual([{ machine_id: MACHINE, session_id: SES }]);
    const stopped = await open(REPO, { row: unsupported(), containerState: "stopped" });
    expect(stopped.querySelector('[data-problem="unsupported"]')).not.toBeNull();
    expect(stopped.querySelector('[data-control="restart"]')).toBeNull();
  });

  it("値がまだ届いていなければ、読み取っていると出す", async () => {
    const host = await open("/me/ndf-settings?scope=pc", { rowOf: () => null });
    expect(host.querySelector('[data-part="ndf-missing"]')!.textContent).toContain("PC から読み取っています");
  });

  // 構造を変える前の振る舞いを固定する（#3310）
  it("値を読んでいる間は読み込み中を出し、読めなければやり直しを、つながらず写しも無ければその旨を出す", async () => {
    const loading = await open(REPO, { listed: () => new Promise(() => {}) });
    expect(loading.querySelector('[data-part="ndf-place"] ~ [data-state="loading"]')).not.toBeNull();
    expect(loading.querySelector('[data-part="ndf-missing"]')).toBeNull();
    const failed = await open(REPO, { listed: async () => ({ kind: "response", status: 500, result: null, retryAfter: null, date: null, owner: SESSION }) as unknown as ApiReply });
    const before = failed.calls.filter((call) => call.name === "ndf_settings.list").length;
    click(failed.querySelector('[role="alert"] button'));
    await settle();
    expect(failed.calls.filter((call) => call.name === "ndf_settings.list").length).toBe(before + 1);
    const offline = await open(REPO, { online: false, listed: async () => ({ kind: "offline" }) as unknown as ApiReply });
    expect(offline.querySelector('[data-part="ndf-missing"]')).toBeNull();
    expect(offline.querySelector('[data-state="offlineNotCached"]')).not.toBeNull();
  });

  it("届かない値と古い値は短い間隔で読み直し、45 秒を過ぎたらやめて次にすることを出す", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      let now = NOW;
      const later = async (ms: number) => {
        now += ms;
        await act(async () => vi.advanceTimersByTimeAsync(3_000));
        await settle();
      };
      const reads = (host: Awaited<ReturnType<typeof open>>) => host.calls.filter((call) => call.name === "ndf_settings.list").length;
      const missing = await open("/me/ndf-settings?scope=pc", { rowOf: () => null, epochMs: () => now });
      const text = () => missing.querySelector('[data-part="ndf-missing"]')!.textContent;
      const first = reads(missing);
      await later(3_000);
      expect(reads(missing)).toBe(first + 1);
      expect(text()).not.toContain("PC がオンラインで");
      await later(45_000);
      expect(text()).not.toContain("PC から読み取っています");
      expect(text()).toContain("PC がオンラインで、nd ランタイムが最新のバージョンかを確認してください");

      const old = await open(REPO, { row: { ...reading(), read_at: new Date(now - 60_001).toISOString() }, epochMs: () => now });
      expect(old.querySelector('[data-part="ndf-read"]')!.textContent).toContain("PC から読み直しています");
      await later(45_001);
      expect(old.querySelector('[data-part="ndf-read"]')!.textContent).not.toContain("PC から読み直しています");
      const fresh = await open(REPO, { row: { ...reading(), read_at: new Date(now - 60_000).toISOString() }, epochMs: () => now });
      expect(fresh.querySelector('[data-part="ndf-read"]')!.textContent).not.toContain("PC から読み直しています");
    } finally {
      vi.useRealTimers();
    }
  });

  it("NDF に反映できていないスコープはユーザーのほかで、PC の知らせはどのスコープでも出す。版が無ければ版を書かない", async () => {
    const row = { ...reading(), ndf_version: null, undelivered: [{ scope: "user", text: "形が違う" }] };
    const changed = { user_problems: [{ machine_id: MACHINE, name: "acme-pc", text: "書けない" }] };
    const parts = (host: HTMLElement) => [...host.querySelectorAll('[data-part^="ndf-"]')].map((e) => e.getAttribute("data-part")).filter((name) => ["ndf-read", "ndf-old", "ndf-user-note", "ndf-undelivered", "ndf-user-problem"].includes(name!));
    const repo = await open(REPO, { row, changed });
    expect(parts(repo)).toEqual(["ndf-read", "ndf-undelivered", "ndf-user-problem"]);
    expect(repo.querySelector('[data-part="ndf-undelivered"]')!.textContent).toBe("この場所の NDF に、ユーザーの設定を反映できていません。形が違う");
    expect(repo.querySelector('[data-part="ndf-user-problem"]')!.textContent).toBe("acme-pc の NDF に、ユーザーの設定を反映できていません。書けない");
    expect(repo.querySelector('[data-part="ndf-read"]')!.textContent).toMatch(/^読み取り /);
    const user = await open("/me/ndf-settings", { row, changed });
    expect(parts(user)).toEqual(["ndf-read", "ndf-user-note", "ndf-user-problem"]);
  });

  it("表示できない理由は、種類の文と、あれば PC の文を出し、再起動は unsupported だけに出す", async () => {
    const host = await open(REPO, { row: { ...unsupported(), problem: { code: "format_unknown", text: "format 9" } } });
    const problem = host.querySelector('[data-problem="format_unknown"]')!;
    expect([...problem.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["この NDF の設定の形を、PC の nd ランタイムが読めません。nd ランタイムを更新してください。", "format 9"]);
    expect(problem.querySelector('[data-control="restart"]')).toBeNull();
  });

  it("選んだリポジトリに動いているセッションが無ければ、読めない理由と読む方法を出し、「PC だけ」の値を読む（#1374）", async () => {
    const host = await open(`/me/ndf-settings?scope=repo&place=${MACHINE}/acme/api`, { repositories: ["acme/web", "acme/api"] });
    const notice = host.querySelector('[data-part="ndf-no-session"]')!.textContent;
    expect(notice).toContain("acme/api のセッションがこの所有PC にないため、リポジトリの値を読めません");
    expect(notice).toContain("このリポジトリのセッションを始めると読めます");
    expect(host.calls.filter((call) => call.name === "ndf_settings.list").at(-1)!.item["place"]).toBe("pc");
  });
});

describe("値の変更", () => {
  const KEY = "flow.turns";
  const CHANGE = "nsc_01935b4e-7c2a-7d10-8f3e-00000000f001";
  const at = new Date(NOW).toISOString();
  const turns = (): Row => ({
    ...reading([definition(KEY, { unit: "回", rule: { type: "integer", minimum: 1, maximum: 9 } })]),
    values: [{ key: KEY, scope: "repo", value: "5", path: null, merged: [], unused: [] }],
  });
  const change = (over: Row = {}): Row => ({ change_id: CHANGE, scope: "pc", key: KEY, value: "8", state: "pending", current: null, text: "", delivered: null, created_at: at, updated_at: at, ...over });
  const pull = (over: Row = {}): Row => ({ change_id: CHANGE, repository: "acme/web", changes: [{ key: KEY, value: "8" }], state: "open", number: 42, conflicts: [], problem: null, text: "", created_at: at, updated_at: at, ...over });
  const edit = (scope: string, options: Parameters<typeof open>[1]) => open(`/me/ndf-settings?scope=${scope}&key=${KEY}`, { row: turns(), device: writableIo.device, ...options });
  const press = async (host: HTMLElement, name: string) => {
    click(buttonNamed(host, name));
    await settleWrite();
  };
  const sent = (host: Awaited<ReturnType<typeof open>>, name: string) => host.calls.filter((call) => call.name === name).map((call) => call.item);

  beforeEach(() => {
    installLocks();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => void vi.useRealTimers());

  it("所有PC の値の行き違いは、2 つの値を見せ、今の値から選び直せる（#752）", async () => {
    const host = await edit("pc", { changed: { changes: [change({ state: "conflict", current: "6" })], user_problems: [{ machine_id: MACHINE, name: "acme-pc", text: "形が違う" }] } });
    expect(host.querySelector('[data-part="ndf-edit"]')!.textContent).toContain("今の値は 6 回、保存しようとした値は 8 回");
    expect(host.querySelector('[data-part="ndf-user-problem"]')!.textContent).toContain("acme-pc");
    await press(host, "8 回 に変更");
    expect(sent(host, "ndf_setting_changes.create")).toEqual([expect.objectContaining({ scope: "pc", value: "8", expected: "6" })]);
  });

  it.each([
    ["runtime_outdated", "update"],
    ["ndf_setting_not_read", "connect"],
  ])("%s で断られたら、理由と次の一手を出し、入力を残し、もう一度押すまで送らない（#3658）", async (reason, next) => {
    let refused = true;
    const host = await edit("pc", { refusal: (name: string) => (refused && name === "ndf_setting_changes.create" ? reason : null) });
    typeInto(input(host), "8");
    await press(host, "保存");
    const step = () => host.querySelector('[data-part="refusal-next"]');
    expect(step()?.getAttribute("data-next")).toBe(next);
    expect(step()?.querySelector("a")?.getAttribute("href")).toContain(MACHINE);
    expect(input(host).value).toBe("8");
    refused = false;
    expect(sent(host, "ndf_setting_changes.create")).toHaveLength(1);
    await press(host, "同じ内容でもう一度");
    expect(sent(host, "ndf_setting_changes.create")).toEqual([1, 2].map(() => expect.objectContaining({ scope: "pc", value: "8" })));
    expect(step()).toBeNull();
  });

  it("前の nd ランタイムで変えられない値には、理由の下に更新へ進む一手を出す（#3658）", async () => {
    const host = await edit("repo", { repositoryWritable: false });
    expect(host.querySelector('[data-blocked="runtimeRepository"] [data-next="update"] a')?.getAttribute("href")).toContain(MACHINE);
  });

  it("反映前の変更があって PC がつながっていなければ、接続の確認を出す（#3658）", async () => {
    const host = await edit("pc", { state: "offline", changed: { changes: [change()] } });
    expect(host.querySelector('[data-part="ndf-change"] [data-part="machine-offline"] a')?.getAttribute("href")).toContain(MACHINE);
  });

  // 反映を待つ間の読み直しの間隔だけを進め、変えた値を受け取らせる
  const receive = async () => {
    act(() => void vi.advanceTimersByTime(3_000));
    await settleWrite();
  };
  const input = (host: HTMLElement) => host.querySelector<HTMLInputElement>('[data-part="ndf-edit"] input')!;
  const textAt = (host: HTMLElement, name: string) => host.querySelector(`[data-part="${name}"]`)?.textContent;

  it("所有PC の値は、範囲の外なら送らず、保存すると「反映前」と出し、PC が反映すると値が変わる（#752）", async () => {
    const changed: Row = {};
    const row = turns();
    const host = await edit("pc", { changed, row });
    expect(textAt(host, "ndf-edit")).toContain("今はリポジトリの値が効いています");
    typeInto(input(host), "10");
    await press(host, "保存");
    expect(textAt(host, "ndf-edit")).toContain("設定できない値です");
    expect(sent(host, "ndf_setting_changes.create")).toEqual([]);
    typeInto(input(host), "8");
    changed["changes"] = [change()];
    await press(host, "保存");
    expect(sent(host, "ndf_setting_changes.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, scope: "pc", key: KEY, value: "8", expected: null })]);
    expect(textAt(host, "ndf-change")).toContain("反映前");
    expect(textAt(host, "ndf-changes")).toContain(`所有PCの ${KEY} を 8 回 に変更`);
    changed["changes"] = [change({ state: "applied" })];
    row["values"] = [{ key: KEY, scope: "pc", value: "8", path: "~/.config/ndf/settings/pc.json", merged: [], unused: [] }];
    row["read_at"] = row["received_at"] = new Date(NOW + 1_000).toISOString();
    await receive();
    expect(textAt(host, "effective")).toBe("8 回");
    expect(textAt(host, "ndf-change")).toBeUndefined();
    expect(textAt(host, "ndf-changes")).toContain("反映済み");
  });

  it("ユーザーの値は、PC のファイルにだけある値を先に見せ、保存すると渡せた台数を出し、続けて直すと前の値を添えて送る（#752）", async () => {
    const changed: Row = {};
    const row = { ...turns(), values: [{ key: KEY, scope: "repo", value: "5", path: null, merged: [], unused: [{ scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", reason: "overridden" }] }] };
    const host = await edit("user", { changed, row });
    expect(textAt(host, "ndf-file-only")).toContain("3 回");
    typeInto(input(host), "4");
    Object.assign(changed, { user_values: [{ key: KEY, value: "4" }], changes: [change({ scope: "user", value: "4", state: "applied", delivered: { done: 1, total: 2, here_at: null } })] });
    await press(host, "保存");
    expect(textAt(host, "ndf-change")).toContain("反映前");
    expect(textAt(host, "ndf-change")).toContain("反映済み 1 / 2 台");
    expect(input(host).value).toBe("4");
    typeInto(input(host), "6");
    await press(host, "保存");
    expect(sent(host, "ndf_setting_changes.create")).toEqual([expect.objectContaining({ scope: "user", value: "4", expected: null }), expect.objectContaining({ scope: "user", value: "6", expected: "4" })]);
  });

  it("リポジトリの値の変更は取り消せ、削除と、値の無いキーへの追加をためて 1 つの Pull Request にし、マージするまで番号を出す（#752）", async () => {
    const MODE = "review.mode";
    const changed: Row = {};
    const row = {
      ...reading([definition(KEY, { unit: "回", rule: { type: "integer", minimum: 1, maximum: 9 } }), definition(MODE, { rule: { type: "string", enum: ["low", "high"] } })]),
      values: [
        { key: KEY, scope: "repo", value: "5", path: null, merged: [], unused: [], after_removal: [{ removed: "repo", scope: "user", value: "3", path: null }] },
        { key: MODE, scope: "default", value: '"low"', path: null, merged: [], unused: [] },
      ],
    };
    const host = await edit("repo", { changed, row });
    const drafts = () => textAt(host, "ndf-drafts") ?? "";
    const setting = (key: string) => host.querySelector<HTMLElement>(`[data-ndf-key="${key}"]`)!;
    expect(textAt(host, "ndf-edit")).toContain("acme/web の .ndf/ を Pull Request で変更します");
    typeInto(input(host), "8");
    await press(host, "変更に加える");
    expect(setting(KEY).textContent).toContain("Pull Request の作成前");
    expect(drafts()).toContain("リポジトリの変更 1 件");
    await press(setting(KEY), "取り消す");
    expect(drafts()).not.toContain("リポジトリの変更");
    expect(input(host).value).toBe("5");
    // 削除は確かめずにためる。次に効く値は、ボタンの横にいつも書く
    expect(textAt(host, "ndf-remove-note")).toContain("ユーザーの値（3 回）が効きます");
    await press(host, "値を削除");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    click(setting(MODE).querySelector("button"));
    await choose(setting(MODE).querySelector("select")!, '"high"');
    await press(setting(MODE), "変更に加える");
    expect(drafts()).toContain("リポジトリの変更 2 件");
    expect(sent(host, "ndf_setting_pulls.create")).toEqual([]);
    const changes = [{ key: KEY, value: null }, { key: MODE, value: '"high"' }];
    changed["pulls"] = [pull({ changes, state: "handed", number: null })];
    await press(host.querySelector<HTMLElement>('[data-part="ndf-drafts"]')!, "Pull Request を作成");
    expect(sent(host, "ndf_setting_pulls.create")).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, place: SES, changes: [{ key: KEY, value: null, expected: "5" }, { key: MODE, value: '"high"', expected: null }] })]);
    expect(drafts()).not.toContain("リポジトリの変更 2 件");
    expect(setting(MODE).textContent).toContain("Pull Request を作成中");
    // PC が作ると、番号を出す。次の変更は、開いている Pull Request の値から始める
    changed["pulls"] = [pull({ changes })];
    await receive();
    expect(setting(MODE).textContent).toContain("Pull Request で変更中");
    expect([...setting(MODE).querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toContainEqual(["#42", "https://github.com/acme/web/pull/42"]);
    expect(setting(MODE).querySelector("select")!.value).toBe('"high"');
    expect(textAt(host, "ndf-pulls")).toContain(`${KEY} を削除`);
  });

  it("PC に渡る前の変更は取り下げられる（#752）", async () => {
    const host = await edit("pc", { changed: { changes: [change()] } });
    await press(host, "変更を取り下げる");
    expect(sent(host, "ndf_setting_changes.withdraw")).toEqual([{ machine_id: MACHINE, change_id: CHANGE }]);
  });

  it("ユーザーの値の削除は確かめずに送り、「元に戻す」で削除する前の値を送る（#1544）", async () => {
    const changed: Row = { user_values: [{ key: KEY, value: "3" }] };
    const host = await edit("user", { changed });
    expect(host.querySelector('[data-part="ndf-remove-note"]')!.textContent).toContain("所有PC かリポジトリの値、無ければ既定の値が効きます");
    changed["user_values"] = [];
    await press(host, "値を削除");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[data-part="user-value"]')!.textContent).toContain("未設定");
    await press(host, "元に戻す");
    expect(sent(host, "ndf_setting_changes.create")).toEqual([expect.objectContaining({ value: null, expected: "3" }), expect.objectContaining({ value: "3", expected: null })]);
  });

  it("リポジトリの値の行き違いは今の値から選び直せ、作る前の変更は取り下げられる（#752）", async () => {
    const waiting = CHANGE.replace("f001", "f002");
    const host = await edit("repo", { changed: { pulls: [pull({ state: "pending", number: null, change_id: waiting, changes: [{ key: "flow.other", value: "1" }] }), pull({ state: "conflict", number: null, conflicts: [{ key: KEY, current: "6" }] })] } });
    expect(host.querySelector('[data-part="ndf-edit"]')!.textContent).toContain("今の値は 6 回、保存しようとした値は 8 回");
    await press(host, "変更に加え直す");
    // 値の欄の横にも同じ名前のボタンがあるので、ためた変更の帯の中を押す
    await press(host.querySelector<HTMLElement>('[data-part="ndf-drafts"]')!, "Pull Request を作成");
    expect(sent(host, "ndf_setting_pulls.create")).toEqual([expect.objectContaining({ changes: [{ key: KEY, value: "8", expected: "6" }] })]);
    await press(host, "変更を取り下げる");
    expect(sent(host, "ndf_setting_changes.withdraw")).toEqual([{ machine_id: MACHINE, change_id: waiting }]);
  });

  // 現状固定テスト（#3930）: リポジトリの値の欄が、Pull Request の状態とためた変更ごとに出すもの
  it.each([
    ["pending", { number: null }, "8 回", false],
    ["failed", { number: null, problem: "push_refused", changes: [{ key: KEY, value: null }] }, "削除", true],
    ["open", {}, "8 回", false],
  ])("リポジトリの値の Pull Request が %s なら、変更の中身を出し、作れなかったときだけ加え直せる", async (state, over, text, canRedo) => {
    const host = await edit("repo", { changed: { pulls: [pull({ state, ...over })] } });
    const line = host.querySelector<HTMLElement>('[data-part="ndf-change"]')!;
    expect(line.textContent).toContain(text);
    expect([...line.querySelectorAll("button")].map((button) => button.textContent)).toEqual(canRedo ? ["変更に加え直す"] : []);
    expect(host.querySelector('[data-part="ndf-draft"]')).toBeNull();
    await press(host, "値を削除");
    expect(host.querySelector('[data-part="ndf-change"]')).toBeNull();
    expect(host.querySelector('[data-part="ndf-draft"]')).not.toBeNull();
  });

  it.each(["merged", "closed"])("リポジトリの値の Pull Request が %s なら、変更の行を出さない", async (state) => {
    const host = await edit("repo", { changed: { pulls: [pull({ state })] } });
    expect(host.querySelector('[data-part="ndf-edit"]')).not.toBeNull();
    expect(host.querySelector('[data-part="ndf-change"]')).toBeNull();
  });

  it("プロジェクトに足したリポジトリの .ndf/ の用意は、最近の変更に Pull Request の番号と出す（#1601）", async () => {
    const host = await edit("repo", { changed: { pulls: [pull({ changes: [], prepare: true })] } });
    const pulls = host.querySelector('[data-part="ndf-pulls"]')!;
    expect(pulls.textContent).toContain("プロジェクトに追加したリポジトリに、NDF の設定（.ndf/）を追加");
    expect(pulls.querySelector("a")!.getAttribute("href")).toBe("https://github.com/acme/web/pull/42");
  });
});

describe("上限で切った一覧の残りの数", () => {
  const notes = (host: HTMLElement) => [...host.querySelectorAll('[data-part="remaining"]')].map((note) => note.textContent);
  const openFirst = async (host: HTMLElement) => {
    click(host.querySelector('[data-ndf-key="flow.everywhere"] button'));
    await settle();
  };

  it("値・定義・知らないキーと、開いた行の使わなかった値・重ねたスコープ・置けるスコープに、残りの数と全部を見る方法を出す", async () => {
    const row = reading(DEFINITIONS.map((d) => ({ ...d, scopes_rest: 6 })));
    const values = (row["values"] as Row[]).map((value) => ({ ...value, rest: { unused: 4, merged: 5 } }));
    const host = await open("/me/ndf-settings?scope=pc", { row: { ...row, values, rest: { values: 1, definitions: 2, unknown: 3 } } });
    expect(notes(host)).toEqual([expect.stringMatching(/1 件.*ndf settings list/), expect.stringMatching(/2 件.*ndf settings schema/), expect.stringMatching(/3 件.*unknown-setting/)]);
    await openFirst(host);
    expect(notes(host).slice(0, 3)).toEqual([expect.stringMatching(/4 件.*unused/), expect.stringMatching(/5 件.*merged/), expect.stringMatching(/6 件.*scopes/)]);
  });

  it("残りの数の無い前の版のデータでは、一覧をそのまま出し、残りの数を出さない", async () => {
    const host = await open("/me/ndf-settings?scope=pc");
    await openFirst(host);
    expect(keys(host)).toContain("everywhere");
    expect(notes(host)).toEqual([]);
  });
});
