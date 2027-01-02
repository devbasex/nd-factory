import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { type RegisteredTool, SECRET_TOOLS, type SecretTool, toolLabelOf } from "@nd-factory/contracts/secret-tools";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createTranslator, secretToolKey } from "../src/i18n/translate.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { type SecretAsk, SecretList } from "../src/screens/secrets.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";

// シークレットの一覧・登録・変更・削除（F44。docs/nd-factory/detail/secrets.md の「フロント」）。値は作り物だけを使う

type Row = Record<string, unknown>;
type SecretHolder = Parameters<typeof SecretList>[0]["holder"];
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const PROJECT_B = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const USER: SecretHolder = { holder: "user" };
const TEAM: SecretHolder = { holder: "team", team_id: TEAM_A };
const PROJECT: SecretHolder = { holder: "project", project_id: PROJECT_A };
const VALUE = "example-secret-value";
const t = createTranslator("ja");

const secretRow = (over: Row = {}): Row => ({
  secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401",
  holder_id: TEAM_A,
  name: "ACME_API_KEY",
  kind: "env",
  delivery: "always",
  description: null,
  project_ids: [PROJECT_A],
  has_value: true,
  tool: null,
  value_updated_at: null,
  sso_region: null,
  updated_by: "usr_01935b4e-7c2a-7d10-8f3e-000000000001",
  updated_at: "2026-01-01T00:00:00.000Z",
  version: 3,
  ...over,
});

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const FRAME: FrameState = {
  projectNames: new Map([[PROJECT_A, "acme-web"], [PROJECT_B, "acme-lab"]]),
  projectTeams: new Map([[PROJECT_A, TEAM_A], [PROJECT_B, TEAM_B]]),
  teams: null,
  role: () => "unknown",
};

// 送られた順に、その操作の応答を 1 つずつ返す。尽きたら最後の応答を返し続ける
function screen(holder: SecretHolder, rows: Row[][], options: { editable?: boolean; online?: boolean | (() => boolean); frame?: FrameState; flags?: ReadonlyMap<string, boolean>; ask?: SecretAsk; onList?: (list: readonly unknown[] | null) => void; answer?: unknown | ((item: Row, nth: number) => unknown) } = {}) {
  const calls: { name: string; item: Row }[] = [];
  let reads = 0;
  const answerOf = (item: Row) => (typeof options.answer === "function" ? options.answer(item, calls.filter((c) => c.name !== "secrets.list").length) : (options.answer ?? { ok: true, item: secretRow() }));
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => {
      calls.push({ name, item: items[0]! });
      const result = name === "secrets.list" ? { ok: true, items: rows[Math.min(reads++, rows.length - 1)], next_cursor: null } : await answerOf(items[0]!);
      return { kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R9">;
  const io: ScreenIo = {
    online: () => (typeof options.online === "function" ? options.online() : (options.online ?? true)),
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW } as ScreenIo["clock"],
  };
  const drawn = (ask = options.ask) => (
    <FeatureFlagsContext value={options.flags ?? new Map()}>
      <SecretList client={client} io={io} frame={options.frame ?? FRAME} holder={holder} editable={options.editable ?? true} returnTo="/me" {...(ask === undefined ? {} : { ask })} {...(options.onList === undefined ? {} : { onList: options.onList })} />
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(drawn());
  return { host, redraw: (ask?: SecretAsk) => rerender(drawn(ask)), called: () => calls.map((c) => c.name), sent: (name: string) => calls.filter((c) => c.name === name).map((c) => c.item) };
}

// 値の欄の目のボタン
const eye = (host: HTMLElement) => host.querySelector(".nd-secret-input > button");
const secretOf = (host: HTMLElement, name: string) => host.querySelector(`[data-secret="${name}"]`);
const field = (host: HTMLElement, label: string) => {
  const found = [...host.querySelectorAll("label")].find((l) => l.textContent === label);
  return found === undefined ? null : host.querySelector<HTMLInputElement>(`#${CSS.escape(found.htmlFor)}`);
};
const choose = (host: HTMLElement, label: string, value: string) =>
  act(() => {
    const select = field(host, label) as unknown as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
const projectsShown = (host: HTMLElement) => [...host.querySelectorAll('input[type="checkbox"]')].map((box) => box.closest("label")?.textContent);
const exact = (host: Element, name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name);
const dialog = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="dialog"]');

// 登録を開く。tool を渡せば、そのツールを選ぶ。渡さなければ「その他」の自由入力の欄を出す
async function openNew(host: HTMLElement, tool?: string) {
  await openPicker(host);
  click(host.querySelector(`[data-tool="${tool ?? "other"}"]`));
}
async function openPicker(host: HTMLElement) {
  await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
  click(buttonNamed(host, "シークレットを登録"));
}
// 書きかけの値が、端末の保存領域（localStorage・sessionStorage）にあるか
// 渡すプロジェクトの候補が 2 つ以上なら選ばないと登録できないので、最初の候補を選ぶ
const chooseFirstProject = (host: HTMLElement) => click(host.querySelector('[data-part="projects"] input[type="checkbox"]'));
const stored = (value: string) => JSON.stringify({ ...window.localStorage, ...window.sessionStorage }).includes(value);
// まとめて登録する値の 1 つのまとまりと、その値の欄
const entry = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-entry="${name}"]`)!;
const valueOf = (host: HTMLElement, name: string) => entry(host, name).querySelector<HTMLInputElement>(".nd-field input");
const tools = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-tool]")].map((b) => b.dataset["tool"]).filter((id) => id !== "other");
// ツールの値の欄の名前
const labelsOf = (id: string) => (SECRET_TOOLS.find((tool) => tool.id === id) as RegisteredTool).labels.map((label) => label.ja);
const OPENAI = labelsOf("openai")[0]!;
const PURPOSE = "何のキーか（必須）";

beforeEach(() => {
  window.sessionStorage.clear();
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("シークレットの登録", () => {
  it("名前・値・渡すプロジェクトを自分の置き場へ送り、確定したら一覧へ戻る。値はフロントにも端末にも残らない", async () => {
    const { host, sent } = screen(USER, [[], [secretRow()]]);
    await openNew(host);
    // 自分の置き場は、見えるプロジェクトのすべてから選べる
    expect(projectsShown(host)).toEqual(["acme-web", "acme-lab"]);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    expect(field(host, "値")!.type).toBe("password");
    typeInto(field(host, "値"), VALUE);
    click(host.querySelector('input[type="checkbox"]'));
    click(exact(host, "登録"));
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    expect(sent("secrets.create")).toEqual([{ holder: "user", name: "ACME_API_KEY", kind: "env", delivery: "always", description: "見本の用途", value: VALUE, project_ids: [PROJECT_A], idempotency_key: expect.any(String) }]);
    expect(host.textContent).toContain("シークレットを登録しました");
    expect(document.documentElement.outerHTML).not.toContain(VALUE);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(VALUE);
  });

  it("名前の形が外れるか値が空なら、欄に理由を出して送らない", async () => {
    const { host, sent } = screen(TEAM, [[]]);
    await openNew(host);
    typeInto(field(host, "名前"), "acme-key");
    click(exact(host, "登録"));
    expect(field(host, "名前")!.getAttribute("aria-invalid")).toBe("true");
    expect(field(host, "値")!.getAttribute("aria-invalid")).toBe("true");
    expect(sent("secrets.create")).toEqual([]);
  });

  it("チームの置き場では、そのチームのプロジェクトだけを選べ、候補が 1 つなら選んでおく", async () => {
    const { host, sent } = screen(TEAM, [[]]);
    await openNew(host);
    expect(projectsShown(host)).toEqual(["acme-web"]);
    expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
    expect(sent("secrets.create")[0]).toMatchObject({ project_ids: [PROJECT_A] });
  });

  it("渡すプロジェクトが 2 つ以上あるときは、選ばないと登録できない。前回の選び方は引き継がない", async () => {
    const { host, sent } = screen(USER, [[], [secretRow()]]);
    await openNew(host);
    expect(projectsShown(host)).toEqual(["acme-web", "acme-lab"]);
    expect([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((box) => box.checked)).toEqual([false, false]);
    // 選ぶ枠は畳まずに、登録の前に出す
    expect(host.querySelector('[data-part="secret-more"] [data-part="projects"]')).toBeNull();
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    const group = host.querySelector('[data-part="projects"]')!;
    expect(group.querySelector("span.nd-error")!.textContent).toBe("渡すプロジェクトを選んでください");
    expect(sent("secrets.create")).toEqual([]);
    click(host.querySelectorAll('input[type="checkbox"]')[1]!);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
    expect(sent("secrets.create")[0]).toMatchObject({ project_ids: [PROJECT_B] });
    await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
    await openNew(host);
    expect([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((box) => box.checked)).toEqual([false, false]);
  });

  it.each([["自由入力", undefined], ["ツール", "slack"]])("%sの欄では、送る欄のすべての後に「登録」が 1 組だけあり、渡し方と渡すときは既定のまま畳む", async (_label, tool) => {
    const { host } = screen(USER, [[]]);
    await openNew(host, tool);
    const buttons = [...host.querySelectorAll("button")].filter((b) => b.textContent === "登録");
    expect(buttons).toHaveLength(1);
    for (const input of host.querySelectorAll('[data-part="secret-form"] :is(input, select, textarea)')) expect(input.compareDocumentPosition(buttons[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const more = host.querySelector<HTMLDetailsElement>('[data-part="secret-more"]')!;
    expect(more.open).toBe(false);
    expect(more.querySelector("summary")!.textContent).toContain(tool === undefined ? "（環境変数・いつも渡す）" : "（環境変数・開始時に選んだ回だけ渡す）");
  });

  it("ツールの分からない名前では「何のキーか」を書かせ、空なら欄に理由を出して送らない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    expect(field(host, PURPOSE)!.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("何のキーかを入力してください");
    expect(sent("secrets.create")).toEqual([]);
    // 外れた最初の欄へ移る
    expect(document.activeElement).toBe(field(host, PURPOSE));
    // 決まったツールの名前なら、そのツールとして登録する
    typeInto(field(host, "名前"), "OPENAI_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toEqual([expect.objectContaining({ name: "OPENAI_API_KEY", tool: "openai" })]));
  });

  it("用途に秘密の形の文字があれば、理由を出して送らない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "openai");
    // 秘密の形の検査に当たらないよう、分けて書く
    typeInto(field(host, "何に使うか"), ["ghp", "EXAMPLE"].join("_"));
    typeInto(field(host, OPENAI), VALUE);
    click(exact(host, "登録"));
    expect(field(host, "何に使うか")!.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("シークレットの値のような文字があります");
    expect(sent("secrets.create")).toEqual([]);
  });

  it("ツールを選ばずに決まったツールの名前を入れたら、そのツールの案内を名前の下に出す", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host);
    expect(host.querySelector('[data-part="tool-guide"]')).toBeNull();
    typeInto(field(host, "名前"), "OPENAI_API_KEY");
    expect(host.querySelector('[data-part="tool-guide"]')!.textContent).toContain(t(secretToolKey("openai", "how")));
  });

  it("プロジェクトの置き場では、値の無い名前だけを登録でき、一覧に値が無いと出す", async () => {
    const { host, sent } = screen(PROJECT, [[], [secretRow({ has_value: false, project_ids: null })]]);
    await openNew(host);
    expect(projectsShown(host)).toEqual([]);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    click(exact(host, "登録"));
    await until(() => expect(secretOf(host, "ACME_API_KEY")?.textContent).toContain("値が未登録"));
    expect(sent("secrets.create")[0]).toEqual({ ...PROJECT, name: "ACME_API_KEY", kind: "env", delivery: "always", description: "見本の用途", idempotency_key: expect.any(String) });
  });

  it("同じ名前を断られたら、シークレットの理由を出し、書いた内容を残す。送り直すと冪等キーを替える", async () => {
    const { host, sent } = screen(PROJECT, [[]], { answer: { ok: false, status: 409, reason: "name_taken" } });
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("同じ名前のシークレットが既にあります。一覧から値を入れ替えてください"));
    expect(field(host, "値")!.value).toBe(VALUE);
    await until(() => expect(exact(host, "登録")!.disabled).toBe(false));
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(2));
    const [first, second] = sent("secrets.create");
    expect(first!["idempotency_key"]).not.toBe(second!["idempotency_key"]);
  });

  it("ファイルの値は改行を含めて送る", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host);
    typeInto(field(host, "名前"), "NPM_CONFIG_USERCONFIG");
    typeInto(field(host, PURPOSE), "見本の用途");
    choose(host, "渡し方", "file");
    typeInto(field(host, "値"), "line-1\nline-2\n");
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
    expect(sent("secrets.create")[0]).toMatchObject({ kind: "file", value: "line-1\nline-2\n", tool: "npmrc" });
  });

  it("書きかけの欄のキャンセルは、確かめずに一覧へ戻り、「入力に戻る」で同じ入力に戻せる。値は端末の保存領域に残らない", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, "値"), VALUE);
    click(host.querySelectorAll('input[type="checkbox"]')[1]!);
    expect(stored(VALUE)).toBe(false);
    click(exact(host, "キャンセル"));
    expect(dialog(host)).toBeNull();
    expect(field(host, "値")).toBeNull();
    expect(host.querySelector('[data-part="kept"]')!.textContent).toContain("入力をキャンセルしました");
    expect(stored(VALUE)).toBe(false);
    click(exact(host, "入力に戻る"));
    expect([field(host, "名前")!.value, field(host, "値")!.value]).toEqual(["ACME_API_KEY", VALUE]);
    expect([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((box) => box.checked)).toEqual([false, true]);
    expect(host.querySelector('[data-part="kept"]')).toBeNull();
    expect(stored(VALUE)).toBe(false);
  });

  it("見せたまま欄を閉じても、開き直したときは伏せた状態に戻る", async () => {
    const { host } = screen(PROJECT, [[]]);
    await openNew(host);
    typeInto(field(host, "値"), VALUE);
    click(eye(host));
    expect(field(host, "値")!.type).toBe("text");
    click(exact(host, "キャンセル"));
    click(exact(host, "入力に戻る"));
    expect([field(host, "値")!.type, field(host, "値")!.value]).toEqual(["password", VALUE]);
  });

  it("見せたまま送ると、断られて値が残っても、伏せた状態に戻る", async () => {
    const { host, sent } = screen(PROJECT, [[]], { answer: { ok: false, status: 409, reason: "name_taken" } });
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    typeInto(field(host, "値"), VALUE);
    click(eye(host));
    click(exact(host, "登録"));
    await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(sent("secrets.create")).toHaveLength(1);
    expect([field(host, "値")!.type, field(host, "値")!.value]).toEqual(["password", VALUE]);
  });

  it("検索に当たるツールが無ければ、入れた語を名前にした自由入力の欄をその場に出し、検索し直しても書いた値を残す", async () => {
    const { host } = screen(PROJECT, [[]]);
    await openPicker(host);
    const form = () => host.querySelector('[data-part="secret-form"]');
    const shown = () => form() !== null && form()!.closest("[hidden]") === null;
    typeInto(field(host, "ツールを検索"), "acme-inventory");
    expect(host.textContent).toContain("このまま自由入力で登録できます");
    expect([shown(), field(host, "名前")!.value]).toEqual([true, "ACME_INVENTORY"]);
    typeInto(field(host, "ツールを検索"), " 1acme inventory key。");
    expect(field(host, "名前")!.value).toBe("ACME_INVENTORY_KEY");
    typeInto(field(host, "値"), VALUE);
    typeInto(field(host, "ツールを検索"), "slack");
    expect([shown(), tools(host)]).toEqual([false, ["slack"]]);
    typeInto(field(host, "ツールを検索"), "在庫");
    expect([shown(), field(host, "名前")!.value, field(host, "値")!.value]).toEqual([true, "", VALUE]);
    // 別のツールを選んでも、書いた値へ「入力に戻る」で戻せる
    typeInto(field(host, "ツールを検索"), "slack");
    click(host.querySelector('[data-tool="slack"]'));
    click(exact(host, "キャンセル"));
    click(exact(host, "入力に戻る"));
    expect(field(host, "値")!.value).toBe(VALUE);
  });

  it("欄の中の Esc は、書きかけでも確かめずに一覧へ戻り、「入力に戻る」を出す", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    act(() => void field(host, "名前")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(dialog(host)).toBeNull();
    expect(field(host, "名前")).toBeNull();
    expect(exact(host, "入力に戻る")).toBeDefined();
  });

  it("何も書いていない欄のキャンセルは、戻すものが無いので知らせを出さない", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host);
    click(exact(host, "キャンセル"));
    expect(buttonNamed(host, "シークレットを登録")).toBeDefined();
    expect(host.querySelector('[data-part="kept"]')).toBeNull();
  });
});

describe("登録で選ぶツール", () => {
  it.each([["アカウント", USER], ["チーム", TEAM], ["プロジェクト", PROJECT]])("%s の置き場でも、登録を押すとツールの一覧から始まり、検索で絞れる", async (_label, holder) => {
    const { host } = screen(holder, [[]]);
    await openPicker(host);
    expect(tools(host)).toHaveLength(SECRET_TOOLS.length);
    expect(host.querySelector('[data-part="secret-form"]')).toBeNull();
    // 自由入力は登録できるものの後に置き、登録しないものは畳む
    const rows = [...host.querySelectorAll<HTMLElement>("[data-tool]")].map((b) => b.dataset["tool"]!);
    expect(rows.slice(0, rows.indexOf("other"))).toEqual(SECRET_TOOLS.filter((tool) => "names" in tool).map((tool) => tool.id));
    const elsewhere = host.querySelector<HTMLDetailsElement>('[data-part="tools-elsewhere"]')!;
    expect(elsewhere.open).toBe(false);
    // フロントの名前・別の呼び方・何の値か・環境変数の名前のどれでも当たる
    for (const [query, found] of [["slack", ["slack"]], ["GCLOUD adc", ["gcp_adc"]], ["秘密鍵", ["ssh"]], ["KUBECONFIG", ["kubernetes"]], ["github", ["github"]]] as const) {
      typeInto(field(host, "ツールを検索"), query);
      expect(tools(host)).toEqual(found);
    }
    // 登録しないものも、検索では畳まずに出す
    expect(host.querySelector<HTMLDetailsElement>('[data-part="tools-elsewhere"]')!.open).toBe(true);
    typeInto(field(host, "ツールを検索"), "無いツール");
    expect(tools(host)).toEqual([]);
  });

  it.each(SECRET_TOOLS.filter((tool) => "names" in tool))("$id は、案内と発行の場所、名前・用途・渡し方・渡すときの初期値を出し、そのまま登録した用途が AI に渡す文に載る", async (tool) => {
    const { host, sent } = screen(PROJECT, [[]]);
    const text = (part: "how" | "scope") => t(secretToolKey(tool.id, part));
    await openNew(host, tool.id);
    const guide = host.querySelector('[data-part="tool-guide"]')!;
    expect(guide.textContent).toContain(text("how"));
    expect(guide.textContent).toContain(text("scope"));
    expect(guide.querySelector("a")!.getAttribute("href")).toBe(tool.url);
    expect([...host.querySelectorAll("[data-entry] > code")].map((code) => code.textContent)).toEqual(tool.names);
    expect(field(host, "何に使うか")!.value).toBe(tool.description.ja);
    expect([field(host, "渡し方")!.value, field(host, "渡すとき")!.value]).toEqual([tool.kind, tool.delivery]);
    // 設定ファイルを貼る欄は、開始 URL とリージョンの欄の後ろのボタンで開く
    if (tool.id === "aws_sso") click(exact(host, "設定ファイルを貼る"));
    for (const { ja } of tool.labels) typeInto(field(host, ja), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(tool.names.length));
    for (const item of sent("secrets.create")) {
      expect(item).toMatchObject({ tool: tool.id, description: tool.description.ja });
      const { name, kind, description } = item as { name: string; kind: "env" | "file"; description: string };
      expect(secretsNoticeText([{ name, kind, description, label: toolLabelOf({ name, tool: tool.id }) ?? undefined, again: false }], [])).toContain(`${tool.description.ja}`);
    }
  });

  it("どのツールの文も、日本語と英語の翻訳にある", () => {
    for (const locale of ["ja", "en"] as const) {
      const translate = createTranslator(locale);
      const parts = (tool: SecretTool) => (tool.group === "login" ? [] : tool.group === "refused" ? (["reason", "how"] as const) : (["how", "scope"] as const));
      // 無い文は、キーがそのまま返る
      expect(SECRET_TOOLS.flatMap((tool) => parts(tool).map((part) => secretToolKey(tool.id, part))).filter((key) => translate(key) === key)).toEqual([]);
    }
  });

  it("初期値を変えて登録できる", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "openai");
    typeInto(field(host, "名前"), "ACME_OPENAI_KEY");
    typeInto(field(host, "何に使うか"), "検証用の見本");
    choose(host, "渡すとき", "ask");
    typeInto(field(host, OPENAI), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
    expect(sent("secrets.create")[0]).toMatchObject({ name: "ACME_OPENAI_KEY", tool: "openai", kind: "env", delivery: "ask", description: "検証用の見本", value: VALUE });
  });

  it("選び直しは確かめない。選ぶ前も、別のツールを選んだ後も、前の入力に「入力に戻る」で戻せる", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host, "openai");
    typeInto(field(host, OPENAI), VALUE);
    click(exact(host, "ツールを選び直す"));
    expect(dialog(host)).toBeNull();
    expect(tools(host)).toHaveLength(SECRET_TOOLS.length);
    click(exact(host, "入力に戻る"));
    expect(field(host, OPENAI)!.value).toBe(VALUE);
    click(exact(host, "ツールを選び直す"));
    click(host.querySelector('[data-tool="slack"]'));
    expect(dialog(host)).toBeNull();
    expect(entry(host, "SLACK_BOT_TOKEN")).not.toBeNull();
    click(exact(host, "キャンセル"));
    click(exact(host, "入力に戻る"));
    expect(host.textContent).toContain("OpenAI のシークレットを登録");
    expect(field(host, OPENAI)!.value).toBe(VALUE);
    expect(stored(VALUE)).toBe(false);
  });

  it("同じツールのシークレットがもうあれば、違いを書き足すよう案内し、登録は止めない", async () => {
    const { host, sent } = screen(PROJECT, [[secretRow({ name: "ACME_OPENAI_KEY", tool: "openai" })]]);
    await openNew(host, "openai");
    expect(host.querySelector('[data-part="same-tool"]')!.textContent).toContain("違い（本番用・検証用など）");
    typeInto(field(host, OPENAI), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
  });

  it.each(["github", "claude", "codex", "kiro"])("%s は値の欄を出さず、NDF の認証へのリンクを出す", async (name) => {
    const { host } = screen(USER, [[]]);
    await openNew(host, name);
    expect(host.querySelector('a[href="/me/machines?item=auth"]')!.textContent).toBe("NDF の認証を開く");
    expect(host.querySelectorAll("input, textarea, select")).toHaveLength(0);
  });

  it.each([
    ["aws_access_key", "SSO の開始 URL とリージョン"],
    ["gcp_service_account_key", "Workload Identity 連携"],
  ])("%s は値の欄を出さず、断る理由と代わりの方法を出す", async (name, instead) => {
    const { host } = screen(USER, [[]]);
    await openNew(host, name);
    expect(host.textContent).toContain("漏れても自動では止まらないため、登録できません");
    expect(host.textContent).toContain(instead);
    expect(host.querySelectorAll("input, textarea, select")).toHaveLength(0);
  });

  it("まとめて登録する途中で失敗したら、済んだものを示し、残りだけを送り直して一覧へ戻る", async () => {
    const { host, sent } = screen(USER, [[]], { answer: (_item: Row, nth: number) => (nth === 2 ? { ok: false, status: 400, reason: "value_too_long" } : { ok: true, item: secretRow() }) });
    await openNew(host, "slack");
    for (const name of ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_TEAM_ID"]) typeInto(valueOf(host, name), `example-${name}`);
    chooseFirstProject(host);
    click(exact(host, "登録"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("値が長すぎます"));
    await until(() => expect(exact(host, "登録")!.disabled).toBe(false));
    expect(entry(host, "SLACK_BOT_TOKEN").textContent).toContain("登録しました");
    expect(valueOf(host, "SLACK_BOT_TOKEN")).toBeNull();
    expect(valueOf(host, "SLACK_TEAM_ID")!.value).toBe("example-SLACK_TEAM_ID");
    click(exact(host, "登録"));
    await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
    expect(sent("secrets.create").map((item) => item["name"])).toEqual(["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_CHANNEL_ID", "SLACK_TEAM_ID"]);
  });

  // 現状固定（#3116）。登録の欄を部品に分ける前の、欄の並びと注意を記す
  it.each([
    ["ツールを選んだ欄", "redash", ["div:REDASH_URL", "div:REDASH_API_KEY", "p", "p", "div", "p", "fieldset:projects", "details:secret-more", "p", "p", "div"], ["名前（URL）", "名前（API キー）"]],
    ["自由入力の欄", undefined, ["div", "p", "div", "p", "div", "p", "fieldset:projects", "details:secret-more", "p", "p", "div"], []],
  ] as const)("欄の並び: %s", async (_label, tool, parts, names) => {
    const { host } = screen(USER, [[]]);
    await openNew(host, tool);
    const form = host.querySelector<HTMLElement>('[data-part="secret-form"]')!;
    expect([...form.children].map((part) => [part.tagName.toLowerCase(), (part as HTMLElement).dataset["part"] ?? (part as HTMLElement).dataset["entry"]].filter((text) => text !== undefined).join(":"))).toEqual(parts);
    const more = form.querySelector<HTMLDetailsElement>('[data-part="secret-more"]')!;
    expect(more.open).toBe(false);
    expect([...more.querySelectorAll("label")].map((label) => label.textContent)).toEqual([...names, "渡し方", "渡すとき"]);
    expect(more.querySelector("summary")!.textContent).toContain("環境変数");
  });

  it("名前の形が外れると、畳んだ欄を開いてその名前へ移り、プロジェクトの理由は選ぶ欄に結び付ける", async () => {
    const { host, sent } = screen(USER, [[]]);
    await openNew(host, "openai");
    typeInto(field(host, OPENAI), VALUE);
    typeInto(field(host, "名前"), "1-bad");
    click(exact(host, "登録"));
    expect(host.querySelector<HTMLDetailsElement>('[data-part="secret-more"]')!.open).toBe(true);
    const projects = host.querySelector('[data-part="projects"]')!;
    expect(document.getElementById(projects.getAttribute("aria-describedby")!)!.textContent).toBe(t("screens.secrets.chooseProjects"));
    expect(document.activeElement).toBe(projects.querySelector("input"));
    expect(field(host, "名前")!.getAttribute("aria-invalid")).toBe("true");
    expect(sent("secrets.create")).toEqual([]);
  });

  it("続けて送る間は、登録を押せない", async () => {
    const pressable: boolean[] = [];
    const { host, sent } = screen(USER, [[]], { answer: () => (pressable.push(!exact(document.body, "登録")!.disabled), { ok: true, item: secretRow() }) });
    await openNew(host, "redash");
    for (const name of ["REDASH_URL", "REDASH_API_KEY"]) typeInto(valueOf(host, name), VALUE);
    chooseFirstProject(host);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(2));
    expect(pressable).toEqual([false, false]);
  });

  it("空の値は登録しない。どの値も空なら、最初の欄に理由を出して送らない", async () => {
    const { host, sent } = screen(USER, [[]]);
    await openNew(host, "redash");
    expect(host.textContent).toContain("空の値は登録しません");
    chooseFirstProject(host);
    click(exact(host, "登録"));
    expect(valueOf(host, "REDASH_URL")!.getAttribute("aria-invalid")).toBe("true");
    expect(sent("secrets.create")).toEqual([]);
    typeInto(valueOf(host, "REDASH_API_KEY"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
    expect(sent("secrets.create").map((item) => item["name"])).toEqual(["REDASH_API_KEY"]);
  });

  it("プロジェクトの置き場では、空の値を名前だけで登録し、外した値は登録しない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "slack");
    const team = entry(host, "SLACK_TEAM_ID").querySelector('input[type="checkbox"]')!;
    expect(team.closest("label")!.textContent).toBe("SLACK_TEAM_ID も登録する");
    click(team);
    typeInto(valueOf(host, "SLACK_BOT_TOKEN"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
    expect(sent("secrets.create").map((item) => [item["name"], item["value"]])).toEqual([["SLACK_BOT_TOKEN", VALUE], ["SLACK_CHANNEL_ID", undefined]]);
  });

  it("登録済みの名前は、値を書く前に知らせて送らず、その行の値の入れ替えへ移れる", async () => {
    const { host } = screen(USER, [[secretRow({ name: "OPENAI_API_KEY" })]]);
    await openNew(host, "openai");
    expect(host.querySelector('[data-part="taken"]')!.textContent).toContain("OPENAI_API_KEY は既に登録されています");
    expect(field(host, OPENAI)).toBeNull();
    // 別の名前で登録できるよう、名前の欄を開いて見せる
    expect(host.querySelector<HTMLDetailsElement>('[data-part="secret-more"]')!.open).toBe(true);
    expect(exact(host, "登録")!.disabled).toBe(true);
    click(exact(host, "OPENAI_API_KEY の値を入れ替える"));
    expect(field(host, "新しい値")).not.toBeNull();
  });

  it.each([
    ["プロジェクトの置き場では、2 つとも空なら名前だけを登録する", PROJECT, "", "", [undefined]],
    ["プロジェクトの置き場でも、片方だけなら送らない", PROJECT, "https://acme.awsapps.example/start", "", []],
    ["ほかの置き場では、2 つとも空なら送らない", TEAM, "", "", []],
  ] as const)("AWS の開始 URL とリージョン: %s", async (_label, holder, url, region, values) => {
    const { host, sent } = screen(holder, [[]]);
    await openNew(host, "aws_sso");
    typeInto(field(host, "開始 URL（start URL）"), url);
    typeInto(field(host, "SSO のリージョン"), region);
    click(exact(host, "登録"));
    await until(() => expect(values.length === 0 ? field(host, "SSO のリージョン")!.getAttribute("aria-invalid") : buttonNamed(host, "シークレットを登録")).toBeTruthy());
    expect(sent("secrets.create").map((item) => item["value"])).toEqual(values);
    if (values.length === 0) expect(field(host, "SSO のリージョン")!.getAttribute("aria-invalid")).toBe("true");
  });

  it("AWS の開始 URL とリージョンは、形が外れていれば欄の下に理由を出して送らず、直すと前後の空白を除いて送る", async () => {
    const { host, sent } = screen(USER, [[]]);
    await openNew(host, "aws_sso");
    const [url, region] = ["開始 URL（start URL）", "SSO のリージョン"];
    const reason = (label: string) => host.querySelector(`#${CSS.escape(field(host, label)!.getAttribute("aria-describedby") ?? "none")}`)?.textContent;
    typeInto(field(host, url), "http://acme.awsapps.example/start");
    typeInto(field(host, region), "Oregon");
    chooseFirstProject(host);
    click(exact(host, "登録"));
    await until(() => expect(reason(url)).toContain("https:// で始まる URL を入力してください"));
    expect(reason(region)).toContain("us-west-2");
    expect(document.activeElement).toBe(field(host, url));
    expect(sent("secrets.create")).toEqual([]);
    typeInto(field(host, url), "https://acme.awsapps.example/start");
    typeInto(field(host, region), " us-west-2 ");
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
    expect(sent("secrets.create")[0]).toMatchObject({ name: "AWS_CONFIG_FILE", kind: "file", tool: "aws_sso", value: { start_url: "https://acme.awsapps.example/start", region: "us-west-2" } });
    expect(stored("acme.awsapps.example")).toBe(false);
  });

  it("書きかけの開始 URL とリージョンも、キャンセルした後に「入力に戻る」で戻せる", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host, "aws_sso");
    typeInto(field(host, "SSO のリージョン"), "us-west-2");
    click(exact(host, "キャンセル"));
    click(exact(host, "入力に戻る"));
    expect(field(host, "SSO のリージョン")!.value).toBe("us-west-2");
  });

  it("ファイルの大きさをバイトで示し、上限を超えたら減らすよう案内して送らない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "aws_sso");
    click(exact(host, "設定ファイルを貼る"));
    typeInto(field(host, "SSO の設定ファイル"), "あ".repeat(10_922));
    expect(host.textContent).toContain("値の大きさ: 32,766 / 32,768 バイト");
    expect(host.querySelector('[data-part="too-big"]')).toBeNull();
    typeInto(field(host, "SSO の設定ファイル"), "あ".repeat(10_923));
    expect(host.querySelector('[data-part="too-big"]')!.textContent).toContain("使う profile だけ");
    click(exact(host, "登録"));
    expect(field(host, "SSO の設定ファイル")!.getAttribute("aria-invalid")).toBe("true");
    expect(sent("secrets.create")).toEqual([]);
  });
});

// 行を押して詳細を開く
async function openRow(host: HTMLElement, name = "ACME_API_KEY") {
  await until(() => expect(secretOf(host, name)).not.toBeNull());
  click(secretOf(host, name)!.querySelector("[data-open]"));
}
const part = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-save-part="${name}"]`)!;
const HOLDER_ID = { secret_id: secretRow()["secret_id"] };

describe("シークレットの詳細", () => {
  it("一覧の行に、ツールと何の値か・用途・渡す先を出し、用途と値の無いものに印を付ける。開くのは 1 件だけ", async () => {
    const openai = secretRow({ secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f402", name: "OPENAI_API_KEY", tool: "openai", description: "検証用", has_value: false });
    const { host } = screen(TEAM, [[secretRow(), openai]]);
    await openRow(host);
    expect(secretOf(host, "ACME_API_KEY")!.textContent).toContain("用途が未入力");
    expect(secretOf(host, "OPENAI_API_KEY")!.textContent).toMatch(/OpenAI・API キー.*値が未登録.*検証用.*acme-web・いつも渡す.*値を入力/);
    await openRow(host, "OPENAI_API_KEY");
    expect(host.querySelectorAll('[data-part="secret-detail"]')).toHaveLength(1);
    // 全体の「保存」は無い
    expect(exact(host, "保存")).toBeUndefined();
  });

  it("用途が無くツールも分からなければ、「用途を書く」から保存できる", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()]]);
    await openRow(host);
    click(exact(host, "用途を書く"));
    typeInto(part(host, "use").querySelector("textarea"), "見本の用途");
    click(exact(host, "保存"));
    await until(() => expect(sent("secrets.update")).toEqual([{ ...TEAM, ...HOLDER_ID, version: 3, description: "見本の用途" }]));
  });

  it("値の入れ替えは値だけを版を添えて送り、空では送れない。終わると欄が消え、「元に戻す」を出さない", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()], [secretRow({ version: 4, value_updated_at: "2026-01-02T00:00:00.000Z" })]], { answer: { ok: true, item: secretRow({ version: 4, value_updated_at: "2026-01-02T00:00:00.000Z" }) } });
    await until(() => expect(exact(host, "値を入れ替える")).toBeDefined());
    click(exact(host, "値を入れ替える"));
    expect(document.activeElement).toBe(field(host, "新しい値"));
    expect(exact(host, "入れ替える")!.disabled).toBe(true);
    expect(host.textContent).toContain("前の値には戻せません");
    typeInto(field(host, "新しい値"), VALUE);
    click(exact(host, "入れ替える"));
    await until(() => expect(part(host, "value").textContent).toContain("値を入れ替えました"));
    expect(sent("secrets.update")).toEqual([{ ...TEAM, ...HOLDER_ID, version: 3, value: VALUE }]);
    expect(field(host, "新しい値")).toBeNull();
    expect(part(host, "value").textContent).toContain("最後に入れ替えた日時: 2026/01/02");
    expect(exact(host, "元に戻す")).toBeUndefined();
    expect(document.documentElement.outerHTML).not.toContain(VALUE);
  });

  it("AWS の開始 URL とリージョンは 1 つずつ直し、直した方だけを送る。形が外れていれば送らず、リージョンだけ元に戻せる", async () => {
    const aws = (over: Row) => secretRow({ name: "AWS_CONFIG_FILE", kind: "file", tool: "aws_sso", sso_region: "us-east-1", ...over });
    let row = aws({});
    const { host, sent } = screen(USER, [[row]], {
      answer: (item: Row) => {
        const { region } = item["value"] as Row;
        row = aws({ version: (item["version"] as number) + 1, ...(region === undefined ? {} : { sso_region: region }) });
        return { ok: true, item: row };
      },
    });
    const save = async (label: string, typed: string) => {
      typeInto(field(host, label), typed);
      click(exact(host, "保存"));
      await until(() => expect(exact(host, "保存")?.disabled ?? false).toBe(false));
    };
    // 一覧の「値を入れ替える」は、開始 URL の欄を開く
    await until(() => expect(exact(host, "値を入れ替える")).toBeDefined());
    click(exact(host, "値を入れ替える"));
    await save("開始 URL（start URL）", "http://acme.awsapps.example/start");
    expect(part(host, "start_url").querySelector(".nd-error")!.textContent).toContain("https:// で始まる URL を入力してください");
    expect(sent("secrets.update")).toEqual([]);
    await save("開始 URL（start URL）", "https://acme.awsapps.example/start");
    await until(() => expect(part(host, "start_url").textContent).toContain("開始 URL を変更しました"));
    expect(exact(host, "元に戻す")).toBeUndefined();
    expect(stored("acme.awsapps.example")).toBe(false);

    click(part(host, "region").querySelector('[data-edit="region"]'));
    expect(field(host, "SSO のリージョン")!.value).toBe("us-east-1");
    await save("SSO のリージョン", "Oregon");
    expect(part(host, "region").querySelector(".nd-error")!.textContent).toContain("us-west-2 のような形");
    await save("SSO のリージョン", "us-west-2");
    await until(() => expect(part(host, "region").textContent).toContain("SSO のリージョンを変更しました"));
    click(exact(host, "元に戻す"));
    await until(() => expect(part(host, "region").textContent).toContain("元に戻しました"));
    expect(sent("secrets.update").map((item) => item["value"])).toEqual([{ start_url: "https://acme.awsapps.example/start" }, { region: "us-west-2" }, { region: "us-east-1" }]);
  });

  it("設定ファイルを貼って登録した AWS は、開始 URL とリージョンに分けず、値の入れ替えのままにする", async () => {
    const { host } = screen(USER, [[secretRow({ name: "AWS_CONFIG_FILE", kind: "file", tool: "aws_sso" })]]);
    await until(() => expect(exact(host, "値を入れ替える")).toBeDefined());
    click(exact(host, "値を入れ替える"));
    expect(field(host, "新しい値")).not.toBeNull();
    expect(host.querySelector('[data-save-part="start_url"]')).toBeNull();
  });

  it("渡し方は、値と一緒にだけ変える", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()]]);
    await until(() => expect(exact(host, "値を入れ替える")).toBeDefined());
    click(exact(host, "値を入れ替える"));
    choose(host, "渡し方", "file");
    expect(exact(host, "入れ替える")!.disabled).toBe(true);
    typeInto(field(host, "新しい値"), "line-1\nline-2");
    click(exact(host, "入れ替える"));
    await until(() => expect(sent("secrets.update")).toEqual([{ ...TEAM, ...HOLDER_ID, version: 3, kind: "file", value: "line-1\nline-2" }]));
  });

  it("値の入れ替えで重なったら、今の状態を出し、入れた値を欄に残して、次は今の版で送る", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()], [secretRow({ version: 4, description: "ほかの人の変更" })]], {
      answer: (_item: Row, nth: number) => (nth === 1 ? { ok: false, status: 409, reason: "version_mismatch" } : { ok: true, item: secretRow({ version: 5 }) }),
    });
    await until(() => expect(exact(host, "値を入れ替える")).toBeDefined());
    click(exact(host, "値を入れ替える"));
    typeInto(field(host, "新しい値"), VALUE);
    click(exact(host, "入れ替える"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("入力した値はまだ送っていません"));
    expect(field(host, "新しい値")!.value).toBe(VALUE);
    expect(part(host, "use").textContent).toContain("ほかの人の変更");
    click(exact(host, "入れ替える"));
    await until(() => expect(sent("secrets.update").map((item) => item["version"])).toEqual([3, 4]));
  });

  it("値の無いものは「値を入力」と「登録」で終わり、前の値に戻せないとは書かない", async () => {
    const { host, sent } = screen(PROJECT, [[secretRow({ has_value: false, project_ids: null })]]);
    await openRow(host);
    expect(part(host, "value").textContent).toContain("セッションには渡りません");
    expect(part(host, "projects").textContent).toContain("このプロジェクトだけに渡します");
    expect(host.querySelectorAll('[data-save-part="projects"] input')).toHaveLength(0);
    click(exact(host, "値を入力"));
    expect(host.textContent).not.toContain("前の値には戻せません");
    typeInto(field(host, "新しい値"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(host.textContent).toContain("値を登録しました"));
    expect(sent("secrets.update")).toEqual([{ ...PROJECT, ...HOLDER_ID, version: 3, value: VALUE }]);
  });

  it("書きかけの値は、キャンセルしても行を閉じても「入力に戻る」で戻せる。端末の保存領域には残らない", async () => {
    const { host } = screen(TEAM, [[secretRow()]]);
    await until(() => expect(exact(host, "値を入れ替える")).toBeDefined());
    click(exact(host, "値を入れ替える"));
    typeInto(field(host, "新しい値"), VALUE);
    click(exact(host, "キャンセル"));
    expect(part(host, "value").textContent).toContain("入力をキャンセルしました");
    expect(document.activeElement).toBe(exact(host, "値を入れ替える"));
    click(exact(host, "入力に戻る"));
    expect(field(host, "新しい値")!.value).toBe(VALUE);
    await openRow(host);
    expect(host.querySelector('[data-part="secret-detail"]')).toBeNull();
    click(exact(host, "入力に戻る"));
    expect(field(host, "新しい値")!.value).toBe(VALUE);
    expect(stored(VALUE)).toBe(false);
  });

  it("渡すプロジェクトは押すとすぐ、変えた項目だけを送る", async () => {
    const { host, sent } = screen(USER, [[secretRow()]], { answer: (item: Row) => ({ ok: true, item: secretRow({ version: 4, project_ids: item["project_ids"] }) }) });
    await openRow(host);
    expect(projectsShown(host)).toEqual(["acme-web", "acme-lab", "いつも渡す"]);
    click(host.querySelectorAll('[data-save-part="projects"] input')[1]!);
    await until(() => expect(part(host, "projects").textContent).toContain("acme-lab へ渡すようにしました"));
    expect(sent("secrets.update")).toEqual([{ ...USER, ...HOLDER_ID, version: 3, project_ids: [PROJECT_A, PROJECT_B] }]);
  });

  it.each([
    { name: "いつも渡すをオフ", part: "when", row: {}, sent: { delivery: "ask" }, done: "開始時に選んだ回だけ渡すようにしました", back: { delivery: "always" }, wide: false },
    { name: "いつも渡すをオン", part: "when", row: { delivery: "ask" }, sent: { delivery: "always" }, done: "いつも渡すようにしました", back: { delivery: "ask" }, wide: true },
    { name: "渡すプロジェクトをオフ", part: "projects", row: {}, sent: { project_ids: [] }, done: "acme-web へ渡さないようにしました", back: { project_ids: [PROJECT_A] }, wide: false },
  ])("$name にするとすぐ送り、「元に戻す」で前の状態を送る。渡していた間があるときだけ、そのことを書く", async ({ part: name, row, sent: fields, done, back, wide }) => {
    const { host, sent } = screen(USER, [[secretRow(row)]], { answer: (item: Row) => ({ ok: true, item: secretRow({ ...row, ...("delivery" in item ? { delivery: item["delivery"] } : { project_ids: item["project_ids"] }), version: (item["version"] as number) + 1 }) }) });
    await openRow(host);
    click(part(host, name).querySelector("input"));
    await until(() => expect(part(host, name).textContent).toContain(done));
    click(exact(host, "元に戻す"));
    await until(() => expect(part(host, name).textContent).toContain("元に戻しました"));
    expect(part(host, name).textContent!.includes("この間に開始したセッション")).toBe(wide);
    expect(sent("secrets.update")).toEqual([{ ...USER, ...HOLDER_ID, version: 3, ...fields }, { ...USER, ...HOLDER_ID, version: 4, ...back }]);
  });

  it("応答を待つ間に続けて押しても、押したとおりに見え、前の結果の版で 1 件ずつ送る", async () => {
    let version = 3;
    const free: (() => void)[] = [];
    const answer = (item: Row) => new Promise((resolve) => free.push(() => resolve({ ok: true, item: secretRow({ version: ++version, project_ids: item["project_ids"] }) })));
    const { host, sent } = screen(USER, [[secretRow({ project_ids: [] })]], { answer });
    await openRow(host);
    const boxes = () => [...host.querySelectorAll<HTMLInputElement>('[data-save-part="projects"] input')];
    click(boxes()[0]);
    click(boxes()[1]);
    await until(() => expect(sent("secrets.update")).toHaveLength(1));
    expect(boxes().map((box) => box.checked)).toEqual([true, true]);
    expect(part(host, "projects").querySelector('[role="status"]')!.textContent).toBe("保存しています");
    free[0]!();
    await until(() => expect(sent("secrets.update")).toHaveLength(2));
    free[1]!();
    await until(() => expect(part(host, "projects").textContent).toContain("acme-lab へ渡すようにしました"));
    expect(sent("secrets.update").map((item) => [item["version"], item["project_ids"]])).toEqual([[3, [PROJECT_A]], [4, [PROJECT_A, PROJECT_B]]]);
  });

  it("書いた用途は「直す」から前の文を直し、保存すると欄が消えて「元に戻す」を出す", async () => {
    const { host, sent } = screen(TEAM, [[secretRow({ description: "前の用途" })]], { answer: (item: Row) => ({ ok: true, item: secretRow({ description: item["description"], version: 4 }) }) });
    await openRow(host);
    click(part(host, "use").querySelector('[data-edit="use"]'));
    const input = () => part(host, "use").querySelector("textarea");
    expect(input()!.value).toBe("前の用途");
    typeInto(input(), " ");
    expect(exact(host, "保存")!.disabled).toBe(true);
    typeInto(input(), " 次の用途 ");
    click(exact(host, "保存"));
    await until(() => expect(part(host, "use").textContent).toContain("用途を保存しました"));
    expect(input()).toBeNull();
    expect(exact(host, "元に戻す")).toBeDefined();
    expect(sent("secrets.update")).toEqual([{ ...TEAM, ...HOLDER_ID, version: 3, description: "次の用途" }]);
  });

  it("大きすぎる値は送らずに理由を出す。理由は「入力に戻る」では残り、開き直すと消える", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()]]);
    await openRow(host);
    const invalid = () => field(host, "新しい値")!.getAttribute("aria-invalid");
    click(exact(host, "値を入れ替える"));
    typeInto(field(host, "新しい値"), "a".repeat(32_769));
    click(exact(host, "入れ替える"));
    expect(invalid()).toBe("true");
    click(exact(host, "キャンセル"));
    click(exact(host, "入力に戻る"));
    expect(invalid()).toBe("true");
    click(exact(host, "キャンセル"));
    click(exact(host, "値を入れ替える"));
    expect(invalid()).not.toBe("true");
    expect(sent("secrets.update")).toEqual([]);
  });

  it("渡し方の変え方は、値を入れ替えられる人と形のときだけ書く", async () => {
    const shown = async (over: Row, editable: boolean) => {
      const { host } = screen(TEAM, [[secretRow(over)]], { editable });
      await openRow(host);
      return part(host, "how").textContent!.includes("渡し方は、値と一緒に");
    };
    expect([await shown({}, true), await shown({}, false), await shown({ kind: "file", tool: "aws_sso", sso_region: "us-east-1" }, true)]).toEqual([true, false, false]);
  });

  it("用途が無くツールが分かれば案を出し、1 回で保存できる。英語では英語の文を出す", async () => {
    const { host, sent } = screen(TEAM, [[secretRow({ name: "OPENAI_API_KEY", tool: "openai" })]]);
    await openRow(host, "OPENAI_API_KEY");
    expect(part(host, "use").textContent).toContain("案: OpenAI API のモデルの呼び出し");
    click(exact(host, "この文を保存"));
    await until(() => expect(sent("secrets.update")).toEqual([{ ...TEAM, ...HOLDER_ID, version: 3, description: "OpenAI API のモデルの呼び出し" }]));
  });

  it("閉じた後に保存できなかったと分かったら、一覧の上に名前を添えて出す", async () => {
    const { host } = screen(TEAM, [[secretRow()]], { answer: { ok: false, status: 403, reason: "forbidden" } });
    await openRow(host);
    click(host.querySelector('[data-save-part="when"] input'));
    click(secretOf(host, "ACME_API_KEY")!.querySelector("[data-open]"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("ACME_API_KEY: 保存できませんでした"));
  });
});

describe("シークレットの削除と、読むだけの人", () => {
  it("削除は詳細の終わりから、漏れた値を発行元で無効にするよう確かめて、版を添えて送る", async () => {
    const { host, sent } = screen(PROJECT, [[secretRow()], []]);
    await openRow(host);
    click(exact(host, "削除"));
    expect(dialog(host)!.textContent).toContain("発行元のサービスでも無効にしてください");
    expect(dialog(host)!.textContent).toContain("すでに始まったシェルとプロセスにも残ります");
    expect(sent("secrets.delete")).toEqual([]);
    click(exact(dialog(host)!, "削除"));
    await until(() => expect(secretOf(host, "ACME_API_KEY")).toBeNull());
    expect(sent("secrets.delete")).toEqual([{ ...PROJECT, ...HOLDER_ID, version: 3 }]);
  });

  it("メンバーには読む所だけを出し、変えられるのはオーナーだけだと書く", async () => {
    const { host } = screen(TEAM, [[secretRow()]], { editable: false });
    await openRow(host);
    expect([...host.querySelectorAll("button")].map((b) => b.hasAttribute("data-open"))).toEqual([true]);
    expect(host.querySelectorAll("input:enabled")).toHaveLength(0);
    expect(host.textContent).toContain("変更できるのはチームのオーナーだけです");
    // 変えた値は、動いているセッションの次のシェルから届く
    expect(host.textContent).toContain("値の変更と削除は、動いているセッションにも届き、次に始まるシェルから反映されます");
  });

  it("オフラインで開いたら一覧を読まずにそう書き、登録も出さない", async () => {
    const { host, sent } = screen(USER, [[secretRow()]], { online: false });
    await until(() => expect(host.textContent).toContain("オンラインになると表示できます"));
    expect(buttonNamed(host, "シークレットを登録")).toBeUndefined();
    expect(secretOf(host, "ACME_API_KEY")).toBeNull();
    expect(sent("secrets.list")).toEqual([]);
  });
});

// 現状固定（#3264）: 一覧の部品を分ける前の振る舞い
describe("外からの頼みと、読み直し・取りやめ", () => {
  const SSO = secretRow({ secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f403", name: "AWS_SSO", tool: "aws", sso_region: "us-west-2" });

  it("登録の欄を頼まれたら開き、同じ頼みでは閉じた後に開き直さない", async () => {
    const ask = { secretId: null };
    const { host, redraw } = screen(TEAM, [[secretRow()]], { ask });
    await until(() => expect(host.querySelector('[data-tool="other"]')).not.toBeNull());
    click(exact(host, "キャンセル"));
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    redraw(ask);
    expect(host.querySelector('[data-tool="other"]')).toBeNull();
    redraw({ secretId: null });
    expect(host.querySelector('[data-tool="other"]')).not.toBeNull();
  });

  it.each([["値", secretRow(), "value"], ["AWS の開始 URL", SSO, "start_url"]])("行を頼まれたら、その行の%sの欄を開いてフォーカスする", async (_, row, opened) => {
    const { host, redraw } = screen(TEAM, [[row]]);
    await until(() => expect(secretOf(host, String(row["name"]))).not.toBeNull());
    redraw({ secretId: String(row["secret_id"]) });
    const input = part(host, opened).querySelector("[data-save-field] input, [data-save-field] textarea");
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("読めた一覧を親へ返し、中身が同じ間は描き直しても返し直さない", async () => {
    const lists: (readonly unknown[] | null)[] = [];
    const onList = (list: readonly unknown[] | null) => void lists.push(list);
    const { host, redraw } = screen(TEAM, [[secretRow()]], { onList });
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    redraw();
    expect(lists).toEqual([null, [secretRow()]]);
  });

  it("オフラインで開いた後につながったら読み、また切れても一覧を出したまま知らせる", async () => {
    let online = false;
    const { host, redraw } = screen(TEAM, [[secretRow()]], { online: () => online });
    await until(() => expect(host.textContent).toContain("オンラインになると表示できます"));
    online = true;
    redraw();
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    expect(host.querySelector('[data-part="lost"]')).toBeNull();
    await openRow(host);
    online = false;
    redraw();
    expect(host.querySelector('[data-part="lost"]')?.textContent).toBe("接続が切れました。オンラインになると変更できます");
    expect(secretOf(host, "ACME_API_KEY")).not.toBeNull();
    // 読めるが、変える操作はどれも押せない
    expect(host.querySelectorAll("input:enabled")).toHaveLength(0);
    expect(["シークレットを登録", "値を入れ替える"].map((name) => buttonNamed(host, name)!.disabled)).toEqual([true, true]);
    online = true;
    redraw();
    expect(host.querySelectorAll("input:enabled").length).toBeGreaterThan(0);
  });

  it("削除の確認を閉じたら、送らずに行を残す", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()]]);
    await openRow(host);
    click(exact(host, "削除"));
    click(exact(dialog(host)!, "キャンセル"));
    expect(dialog(host)).toBeNull();
    expect(sent("secrets.delete")).toEqual([]);
    expect(secretOf(host, "ACME_API_KEY")).not.toBeNull();
  });

  it("削除が終わったら、消えた行の代わりに登録のボタンへフォーカスを移す", async () => {
    const { host } = screen(TEAM, [[secretRow()], []]);
    await openRow(host);
    click(exact(host, "削除"));
    click(exact(dialog(host)!, "削除"));
    await until(() => expect(document.activeElement).toBe(host.querySelector('[data-opens="new"]')));
  });

  it("結果の分からない削除は、確認の後に同じ中身をもう一度送る", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()]], { answer: (_item: Row, nth: number) => (nth === 1 ? { ok: false, status: 409, reason: "in_progress" } : { ok: true, item: secretRow() }) });
    await openRow(host);
    click(exact(host, "削除"));
    click(exact(dialog(host)!, "削除"));
    await until(() => expect(buttonNamed(host, "新しく送る")?.disabled).toBe(false));
    click(buttonNamed(host, "新しく送る"));
    const before = sent("secrets.delete").length;
    click(exact(dialog(host)!, "新しく送る"));
    await until(() => expect(sent("secrets.delete")).toHaveLength(before + 1));
    expect(sent("secrets.delete").at(-1)).toEqual({ ...TEAM, ...HOLDER_ID, version: 3 });
    // 送り終わる前に終えると、結果が jsdom の消えた後に届く（#3550）
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeUndefined());
  });
});

// 別のプロジェクトへ渡したことの表示と取りやめ（#3674）。docs/nd-factory/detail/secrets.md の「設定のページで見る・取りやめる」
describe("シークレットの渡し先", () => {
  const own = (over: Row = {}) => secretRow({ holder_id: PROJECT_A, project_ids: null, ...over });
  const received = own({ name: "ACME_SHARED_KEY", received: true });
  const SHARED = { shared: { project_ids: [PROJECT_B], has_unseen: false } };
  const UNSEEN = { shared: { project_ids: [], has_unseen: true } };
  const ON = new Map([["secret_shares", true]]);
  const frameAs = (roleInB: string): FrameState => ({ ...FRAME, teams: [{ team_id: TEAM_A, name: "acme", my_role: "owner" }, { team_id: TEAM_B, name: "acme-lab", my_role: roleInB }] });
  const FROM_B = { side: "from", project_id: PROJECT_A, ...HOLDER_ID, to_project_id: PROJECT_B };
  const partOf = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-save-part="projects"]')!;
  const open = async (host: HTMLElement, name = "ACME_API_KEY") => {
    await until(() => expect(secretOf(host, name)).not.toBeNull());
    click(secretOf(host, name)!.querySelector("[data-open]"));
  };

  it("両方のチームの持ち主が見える渡し先を取りやめると、確かめずに送り、一覧から渡し先が消える", async () => {
    const { host, sent } = screen(PROJECT, [[own(SHARED)], [own()]], { frame: frameAs("owner"), flags: ON });
    await open(host);
    expect(partOf(host).querySelector('[data-part="shared-to"]')!.textContent).toContain("acme-lab");
    expect(partOf(host).textContent).not.toContain("外でも使われています");
    click(exact(partOf(host), "取りやめる"));
    await until(() => expect(partOf(host).querySelector('[data-part="shared-to"]')).toBeNull());
    expect(dialog(host)).toBeNull();
    expect(sent("secret_shares.delete")).toEqual([FROM_B]);
  });

  it.each([
    ["渡し先のチームの持ち主でない", "member", ON],
    ["トグル secret_shares が Off", "owner", new Map<string, boolean>()],
  ])("%s人は渡し直せないので、確かめてから取りやめる", async (_name, role, flags) => {
    const { host, sent } = screen(PROJECT, [[own(SHARED)], [own()]], { frame: frameAs(role), flags });
    await open(host);
    click(exact(partOf(host), "取りやめる"));
    expect(dialog(host)!.textContent).toContain("acme-lab");
    expect(sent("secret_shares.delete")).toEqual([]);
    click(exact(dialog(host)!, "取りやめる"));
    await until(() => expect(partOf(host).querySelector('[data-part="shared-to"]')).toBeNull());
    expect(sent("secret_shares.delete")).toEqual([FROM_B]);
  });

  it("見えない渡し先は外で使われていることだけを出し、確かめてからまとめて取りやめる", async () => {
    const { host, sent } = screen(PROJECT, [[own(UNSEEN)], [own()]], { frame: frameAs("owner"), flags: ON });
    await open(host);
    expect(partOf(host).textContent).toContain("このプロジェクトの外でも使われています");
    expect(partOf(host).querySelector('[data-part="shared-to"]')).toBeNull();
    click(exact(partOf(host), "見えない渡し先をすべて取りやめる"));
    expect(sent("secret_shares.delete")).toEqual([]);
    click(exact(dialog(host)!, "取りやめる"));
    await until(() => expect(host.textContent).not.toContain("外でも使われています"));
    expect(sent("secret_shares.delete")).toEqual([{ side: "from_unseen", project_id: PROJECT_A, ...HOLDER_ID }]);
  });

  it("渡されたものは、渡されたことと取りやめるだけを持ち主に出し、取りやめると一覧から消える", async () => {
    const { host, sent } = screen(PROJECT, [[received], []], { frame: frameAs("owner"), flags: ON });
    await until(() => expect(secretOf(host, "ACME_SHARED_KEY")?.textContent).toContain("ほかのプロジェクトから渡されています"));
    await open(host, "ACME_SHARED_KEY");
    const row = secretOf(host, "ACME_SHARED_KEY")!;
    expect([...row.querySelectorAll("button:not([data-open])")].map((b) => b.textContent)).toEqual(["取りやめる"]);
    expect(row.querySelectorAll("input:enabled")).toHaveLength(0);
    click(exact(row, "取りやめる"));
    click(exact(dialog(host)!, "取りやめる"));
    await until(() => expect(secretOf(host, "ACME_SHARED_KEY")).toBeNull());
    expect(sent("secret_shares.delete")).toEqual([{ side: "to", project_id: PROJECT_A, ...HOLDER_ID }]);
  });

  it("持ち主でない人には、渡し先と渡されたことだけを出し、取りやめるボタンを出さない", async () => {
    const { host } = screen(PROJECT, [[own({ shared: { project_ids: [PROJECT_B] } }), { ...received, secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f402" }]], { editable: false });
    await open(host);
    expect(partOf(host).textContent).toContain("acme-lab");
    expect(exact(host, "取りやめる")).toBeUndefined();
    await open(host, "ACME_SHARED_KEY");
    expect(partOf(host).textContent).toContain("ほかのプロジェクトから渡されています");
    expect(exact(host, "取りやめる")).toBeUndefined();
  });

  // API は、見えない渡し先があることをメンバーに返さない。渡し先が無い応答は、メンバーには「ほかに渡していない」を意味しない（#3896）
  it.each([
    ["持ち主には、このプロジェクトだけに渡すと出す", true, "このプロジェクトだけに渡します"],
    ["持ち主でない人には、ほかに渡しているかを断定しない", false, "このプロジェクトに渡します"],
  ])("渡し先が返らないとき、%s", async (_name, editable, text) => {
    const { host } = screen(PROJECT, [[own()]], { editable });
    await open(host);
    expect(secretOf(host, "ACME_API_KEY")!.querySelector('[data-part="where"]')!.textContent).toContain(text);
    expect(partOf(host).textContent).toContain(text);
    expect(host.textContent).not.toContain("外でも使われています");
  });

  it("取りやめを断られたら理由を出し、渡し先を残す", async () => {
    const { host } = screen(PROJECT, [[own(SHARED)]], { frame: frameAs("owner"), flags: ON, answer: { ok: false, status: 403, reason: "role_insufficient" } });
    await open(host);
    click(exact(partOf(host), "取りやめる"));
    await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(partOf(host).querySelector('[data-part="shared-to"]')).not.toBeNull();
  });

  it.each([
    ["見える渡し先", SHARED, "次の渡し先でも使えなくなります: acme-lab", "このプロジェクトの外でも使えなくなります"],
    ["見えない渡し先", UNSEEN, "このプロジェクトの外でも使えなくなります", "次の渡し先でも"],
  ])("削除の確認に、使えなくなる%sを出す", async (_name, over, shown, hidden) => {
    const { host } = screen(PROJECT, [[own(over)]]);
    await open(host);
    click(exact(host, "削除"));
    expect(dialog(host)!.textContent).toContain(shown);
    expect(dialog(host)!.textContent).not.toContain(hidden);
  });

  it("渡していないものの削除の確認には、渡し先を出さない", async () => {
    const { host } = screen(PROJECT, [[own()]]);
    await open(host);
    click(exact(host, "削除"));
    expect(dialog(host)!.querySelector('[data-part="lost-shares"]')).toBeNull();
  });

  it("渡されたものと同じ名前を登録しようとしたら、理由を出し、値の入れ替えを出さない", async () => {
    const { host } = screen(PROJECT, [[received]]);
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_SHARED_KEY");
    const taken = host.querySelector('[data-part="taken"]')!;
    expect(taken.textContent).toContain("ほかのプロジェクトから渡された");
    expect(taken.querySelector("button")).toBeNull();
  });
});
