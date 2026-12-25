import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { type RegisteredTool, SECRET_TOOLS, type SecretTool, toolLabelOf } from "@nd-factory/contracts/secret-tools";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createTranslator, secretToolKey } from "../src/i18n/translate.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { SecretList } from "../src/screens/secrets.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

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
function screen(holder: SecretHolder, rows: Row[][], options: { editable?: boolean; online?: boolean; frame?: FrameState; answer?: unknown | ((item: Row, nth: number) => unknown) } = {}) {
  const calls: { name: string; item: Row }[] = [];
  let reads = 0;
  const answerOf = (item: Row) => (typeof options.answer === "function" ? options.answer(item, calls.filter((c) => c.name !== "secrets.list").length) : (options.answer ?? { ok: true, item: secretRow() }));
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => {
      calls.push({ name, item: items[0]! });
      const result = name === "secrets.list" ? { ok: true, items: rows[Math.min(reads++, rows.length - 1)], next_cursor: null } : answerOf(items[0]!);
      return { kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R9">;
  const io: ScreenIo = {
    online: () => options.online ?? true,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW } as ScreenIo["clock"],
  };
  const { host } = render(<SecretList client={client} io={io} frame={options.frame ?? FRAME} holder={holder} editable={options.editable ?? true} returnTo="/me" />);
  return { host, called: () => calls.map((c) => c.name), sent: (name: string) => calls.filter((c) => c.name === name).map((c) => c.item) };
}

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      return check();
    } catch {
      // まだ終わっていない
    }
  }
  check();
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
  it("渡すプロジェクトを選びすぎると、選ぶ枠と結んだ文を出して送らない（現状固定。#1101）", async () => {
    const projectTeams = new Map(Array.from({ length: 101 }, (_, i) => [`prj_01935b4e-7c2a-7d10-8f3e-${String(i).padStart(12, "0")}`, TEAM_A]));
    const { host, sent } = screen(USER, [[]], { frame: { ...FRAME, projectTeams } });
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, "値"), VALUE);
    for (const box of host.querySelectorAll('input[type="checkbox"]')) click(box);
    click(exact(host, "登録"));
    const group = host.querySelector("fieldset.nd-choices")!;
    const error = group.querySelector("span.nd-error")!;
    expect(error.textContent).toBe("プロジェクトが多すぎます");
    expect(group.getAttribute("aria-describedby")).toBe(error.id);
    expect(sent("secrets.create")).toEqual([]);
  });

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
    await until(() => expect(secretOf(host, "ACME_API_KEY")?.textContent).toContain("値が未登録です"));
    expect(sent("secrets.create")[0]).toEqual({ ...PROJECT, name: "ACME_API_KEY", kind: "env", delivery: "always", description: "見本の用途", idempotency_key: expect.any(String) });
  });

  it("同じ名前を断られたら、シークレットの理由を出し、書いた内容を残す。送り直すと冪等キーを替える", async () => {
    const { host, sent } = screen(PROJECT, [[]], { answer: { ok: false, status: 409, reason: "name_taken" } });
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, PURPOSE), "見本の用途");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("同じ名前のシークレットが既にあります。一覧から変更してください"));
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
    ["aws_access_key", "SSO の設定ファイル"],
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

  it("登録済みの名前は、値を書く前に知らせて送らず、その行の変更へ移れる", async () => {
    const { host } = screen(USER, [[secretRow({ name: "OPENAI_API_KEY" })]]);
    await openNew(host, "openai");
    expect(host.querySelector('[data-part="taken"]')!.textContent).toContain("OPENAI_API_KEY は既に登録されています");
    expect(field(host, OPENAI)).toBeNull();
    // 別の名前で登録できるよう、名前の欄を開いて見せる
    expect(host.querySelector<HTMLDetailsElement>('[data-part="secret-more"]')!.open).toBe(true);
    expect(exact(host, "登録")!.disabled).toBe(true);
    click(exact(host, "OPENAI_API_KEY を変更"));
    expect(field(host, "新しい値")).not.toBeNull();
  });

  it("ファイルの大きさをバイトで示し、上限を超えたら減らすよう案内して送らない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "aws_sso");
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

describe("シークレットの変更", () => {
  it("今の内容から始まり、値を空にすると値を送らずに、読んだときの版を添えて変更する", async () => {
    const { host, sent } = screen(TEAM, [[secretRow({ description: "説明" })]]);
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    click(exact(secretOf(host, "ACME_API_KEY")!, "変更"));
    // 押した行のすぐ下に、値の欄を出す
    expect(secretOf(host, "ACME_API_KEY")!.nextElementSibling!.querySelector('[data-part="secret-form"]')).not.toBeNull();
    expect(field(host, "名前")).toBeNull();
    expect(field(host, "新しい値")!.value).toBe("");
    choose(host, "渡すとき", "ask");
    click(exact(host, "保存"));
    await until(() => expect(host.textContent).toContain("シークレットを変更しました"));
    expect(sent("secrets.update")).toEqual([{ ...TEAM, secret_id: secretRow()["secret_id"], version: 3, kind: "env", delivery: "ask", description: "説明", project_ids: [PROJECT_A] }]);
  });

  it("用途を空にして保存すると、null を送って消す", async () => {
    const { host, sent } = screen(TEAM, [[secretRow({ description: "説明" })]]);
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    click(exact(secretOf(host, "ACME_API_KEY")!, "変更"));
    typeInto(field(host, "何に使うか"), "");
    click(exact(host, "保存"));
    await until(() => expect(sent("secrets.update")).toEqual([expect.objectContaining({ description: null })]));
  });

  it.each([
    [{ name: "OPENAI_API_KEY", tool: "openai" }, "OpenAI API のモデルの呼び出し", null],
    [{}, "", "見本の用途"],
  ])("前からある用途の無いもの（%j）に「用途が未入力」と出し、変更の欄から用途を保存できる", async (over, shown, typed) => {
    const row = secretRow(over);
    const { host, sent } = screen(TEAM, [[row]]);
    await until(() => expect(secretOf(host, String(row["name"]))!.textContent).toContain("用途が未入力"));
    click(exact(secretOf(host, String(row["name"]))!, "変更"));
    expect(field(host, "何に使うか")!.value).toBe(shown);
    if (typed !== null) typeInto(field(host, "何に使うか"), typed);
    click(exact(host, "保存"));
    await until(() => expect(sent("secrets.update")).toEqual([expect.objectContaining({ description: typed ?? shown })]));
  });

  it("保存済みの値がある変更の欄で目のボタンを押しても、欄は空のままで、値を読みに行かない", async () => {
    const { host, called } = screen(TEAM, [[secretRow({ has_value: true })]]);
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    click(exact(secretOf(host, "ACME_API_KEY")!, "変更"));
    const before = called();
    click(eye(host));
    expect([field(host, "新しい値")!.type, field(host, "新しい値")!.value]).toEqual(["text", ""]);
    expect(called()).toEqual(before);
  });

  it("先に変更されていたら理由を出し、読み直した内容と版から書き直させる", async () => {
    const { host, sent } = screen(TEAM, [[secretRow()], [secretRow({ version: 4, description: "ほかの人の変更" })]], { answer: { ok: false, status: 409, reason: "version_mismatch" } });
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    click(exact(secretOf(host, "ACME_API_KEY")!, "変更"));
    typeInto(field(host, "新しい値"), VALUE);
    click(exact(host, "保存"));
    await until(() => expect(field(host, "何に使うか")!.value).toBe("ほかの人の変更"));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("先に変更されました");
    expect(field(host, "新しい値")!.value).toBe("");
    await until(() => expect(exact(host, "保存")!.disabled).toBe(false));
    click(exact(host, "保存"));
    await until(() => expect(sent("secrets.update").map((item) => item["version"])).toEqual([3, 4]));
  });
});

describe("シークレットの削除と、読むだけの人", () => {
  it("削除は、漏れた値を発行元で無効にするよう確かめてから、版を添えて送る", async () => {
    const { host, sent } = screen(PROJECT, [[secretRow()], []]);
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    click(exact(secretOf(host, "ACME_API_KEY")!, "削除"));
    expect(dialog(host)!.textContent).toContain("発行元のサービスでも無効にしてください");
    expect(dialog(host)!.textContent).toContain("すでに始まったシェルとプロセスにも残ります");
    expect(sent("secrets.delete")).toEqual([]);
    click(exact(dialog(host)!, "削除"));
    await until(() => expect(secretOf(host, "ACME_API_KEY")).toBeNull());
    expect(sent("secrets.delete")).toEqual([{ ...PROJECT, secret_id: secretRow()["secret_id"], version: 3 }]);
  });

  it("メンバーには一覧だけを出し、登録・変更・削除を出さない", async () => {
    const { host } = screen(TEAM, [[secretRow()]], { editable: false });
    await until(() => expect(secretOf(host, "ACME_API_KEY")).not.toBeNull());
    expect(host.querySelectorAll("button")).toHaveLength(0);
    // 変えた値は、動いているセッションの次のシェルから届く
    expect(host.textContent).toContain("値の変更と削除は、動いているセッションにも届き、次に始まるシェルから反映されます");
  });

  it("オフラインでは一覧を読まずにそう書き、登録を押せない", async () => {
    const { host, sent } = screen(USER, [[secretRow()]], { online: false });
    await until(() => expect(buttonNamed(host, "シークレットを登録")!.disabled).toBe(true));
    expect(secretOf(host, "ACME_API_KEY")).toBeNull();
    expect(sent("secrets.list")).toEqual([]);
  });
});
