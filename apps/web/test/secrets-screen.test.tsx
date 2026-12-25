import { SECRET_TOOLS, type SecretTool } from "@nd-factory/contracts/secret-tools";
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

// 登録の欄を開く。tool を渡せば、畳んだ欄の「ツールから選ぶ」から、そのツールを選ぶ
async function openNew(host: HTMLElement, tool?: string) {
  await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
  click(buttonNamed(host, "シークレットを登録"));
  if (tool === undefined) return;
  click(exact(host, "ツールから選ぶ"));
  click(exact(host, tool));
}
// 書きかけの値が、端末の保存領域（localStorage・sessionStorage）にあるか
// 渡すプロジェクトの候補が 2 つ以上なら選ばないと登録できないので、最初の候補を選ぶ
const chooseFirstProject = (host: HTMLElement) => click(host.querySelector('[data-part="projects"] input[type="checkbox"]'));
const stored = (value: string) => JSON.stringify({ ...window.localStorage, ...window.sessionStorage }).includes(value);
// まとめて登録する値の 1 つの枠
const entry = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-entry="${name}"]`)!;
const tools = (host: HTMLElement) => [...host.querySelectorAll('[data-part="secret-tools"] [role="group"] button')].map((b) => b.textContent);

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
    typeInto(field(host, "何に使うキーか"), "見本の用途");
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
    expect(host.querySelector('[data-part="defaults"]')!.textContent).toBe("環境変数・いつも渡す・渡すプロジェクト: acme-web");
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, "何に使うキーか"), "見本の用途");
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
    typeInto(field(host, "何に使うキーか"), "見本の用途");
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

  it("登録を押すと、名前・値・「登録」が先に並び、ツールと残りの欄は既定のまま後ろに畳む", async () => {
    const { host } = screen(PROJECT, [[]]);
    await openNew(host);
    expect(tools(host)).toEqual([]);
    const order = [field(host, "名前"), field(host, "値"), exact(host, "登録"), host.querySelector('[data-part="secret-more"]')];
    for (const [i, element] of order.slice(1).entries()) expect(order[i]!.compareDocumentPosition(element!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelector<HTMLDetailsElement>('[data-part="secret-more"]')!.open).toBe(false);
    expect([field(host, "渡し方")!.value, field(host, "渡すとき")!.value]).toEqual(["env", "always"]);
  });

  it("ツールの分からない名前では「何に使うキーか」を書かせ、空なら欄に理由を出して送らない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    expect(field(host, "何に使うキーか")!.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("何に使うキーかを入力してください");
    expect(sent("secrets.create")).toEqual([]);
    // 決まったツールの名前なら、書かなくても、そのツールとして登録できる
    typeInto(field(host, "名前"), "OPENAI_API_KEY");
    expect(field(host, "何に使うキーか")).toBeNull();
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toEqual([expect.objectContaining({ name: "OPENAI_API_KEY", tool: "openai" })]));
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
    typeInto(field(host, "何に使うキーか"), "見本の用途");
    click(exact(host, "登録"));
    await until(() => expect(secretOf(host, "ACME_API_KEY")?.textContent).toContain("値が未登録"));
    expect(sent("secrets.create")[0]).toEqual({ ...PROJECT, name: "ACME_API_KEY", kind: "env", delivery: "always", description: "見本の用途", idempotency_key: expect.any(String) });
  });

  it("同じ名前を断られたら、シークレットの理由を出し、書いた内容を残す。送り直すと冪等キーを替える", async () => {
    const { host, sent } = screen(PROJECT, [[]], { answer: { ok: false, status: 409, reason: "name_taken" } });
    await openNew(host);
    typeInto(field(host, "名前"), "ACME_API_KEY");
    typeInto(field(host, "何に使うキーか"), "見本の用途");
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
    typeInto(field(host, "何に使うキーか"), "見本の用途");
    typeInto(field(host, "値"), VALUE);
    click(eye(host));
    click(exact(host, "登録"));
    await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(sent("secrets.create")).toHaveLength(1);
    expect([field(host, "値")!.type, field(host, "値")!.value]).toEqual(["password", VALUE]);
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
  it.each([["アカウント", USER], ["チーム", TEAM], ["プロジェクト", PROJECT]])("%s の置き場でも、登録の欄からツールを選べ、検索で絞れる", async (_label, holder) => {
    const { host } = screen(holder, [[]]);
    await openNew(host);
    click(exact(host, "ツールから選ぶ"));
    expect(tools(host)).toHaveLength(SECRET_TOOLS.length);
    // フロントの名前・別の呼び方・環境変数の名前のどれでも当たる
    for (const [query, found] of [["slack", ["Slack"]], ["GCLOUD adc", ["Google Cloud（ユーザーの ADC）"]], ["KUBECONFIG", ["Kubernetes"]], ["無いツール", []]] as const) {
      typeInto(field(host, "ツールを検索"), query);
      expect(tools(host)).toEqual(found);
    }
    expect(host.textContent).toContain("当てはまるツールがありません");
    expect(exact(host, "その他")).toBeDefined();
  });

  it.each(SECRET_TOOLS.filter((tool) => "names" in tool))("$id は、案内と発行の場所、名前・渡し方・渡すときの初期値を出す", async (tool) => {
    const { host } = screen(USER, [[]]);
    const text = (part: "name" | "how" | "scope") => t(secretToolKey(tool.id, part));
    await openNew(host, text("name"));
    const guide = host.querySelector('[data-part="tool-guide"]')!;
    expect(guide.textContent).toContain(text("how"));
    expect(guide.textContent).toContain(text("scope"));
    expect(guide.querySelector("a")!.getAttribute("href")).toBe(tool.url);
    const names = [...host.querySelectorAll("label")].filter((l) => l.textContent === "名前").map((l) => host.querySelector<HTMLInputElement>(`#${CSS.escape(l.htmlFor)}`)!.value);
    expect(names).toEqual(tool.names);
    expect([field(host, "渡し方")!.value, field(host, "渡すとき")!.value]).toEqual([tool.kind, tool.delivery]);
  });

  it("どのツールの文も、日本語と英語の翻訳にある", () => {
    for (const locale of ["ja", "en"] as const) {
      const translate = createTranslator(locale);
      const parts = (tool: SecretTool) => (tool.group === "login" ? (["name"] as const) : tool.group === "refused" ? (["name", "reason", "how"] as const) : (["name", "how", "scope"] as const));
      // 無い文は、キーがそのまま返る
      expect(SECRET_TOOLS.flatMap((tool) => parts(tool).map((part) => secretToolKey(tool.id, part))).filter((key) => translate(key) === key)).toEqual([]);
    }
  });

  it("初期値を変えて登録できる", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "OpenAI API");
    typeInto(field(host, "名前"), "ACME_OPENAI_KEY");
    choose(host, "渡すとき", "ask");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(1));
    expect(sent("secrets.create")[0]).toMatchObject({ name: "ACME_OPENAI_KEY", tool: "openai", kind: "env", delivery: "ask", value: VALUE });
  });

  it("選び直しは確かめない。選ばずに戻れば入力が残り、別のツールを選んだら前の入力に「入力に戻る」で戻せる", async () => {
    const { host } = screen(USER, [[]]);
    await openNew(host, "OpenAI API");
    typeInto(field(host, "値"), VALUE);
    click(exact(host, "ツールを選び直す"));
    expect(dialog(host)).toBeNull();
    click(exact(host.querySelector('[data-part="secret-tools"]')!, "キャンセル"));
    expect(field(host, "値")!.value).toBe(VALUE);
    click(exact(host, "ツールを選び直す"));
    click(exact(host, "Slack"));
    expect(dialog(host)).toBeNull();
    expect(host.querySelector('[data-entry="SLACK_BOT_TOKEN"]')).not.toBeNull();
    click(exact(host, "キャンセル"));
    click(exact(host, "入力に戻る"));
    expect(host.textContent).toContain("OpenAI API のシークレットを登録");
    expect(field(host, "値")!.value).toBe(VALUE);
    expect(stored(VALUE)).toBe(false);
  });

  it.each(["GitHub", "Claude", "Codex", "Kiro"])("%s は値の欄を出さず、NDF の認証へのリンクを出す", async (name) => {
    const { host } = screen(USER, [[]]);
    await openNew(host, name);
    expect(host.querySelector('a[href="/me/machines?item=auth"]')!.textContent).toBe("NDF の認証を開く");
    expect(host.querySelectorAll("input, textarea, select")).toHaveLength(0);
  });

  it.each([
    ["AWS のアクセスキー", "AWS（SSO の設定）"],
    ["Google Cloud のサービスアカウントのキー", "Workload Identity 連携"],
  ])("%s は値の欄を出さず、断る理由と代わりの方法を出す", async (name, instead) => {
    const { host } = screen(USER, [[]]);
    await openNew(host, name);
    expect(host.textContent).toContain("漏れても自動では止まらないため、登録できません");
    expect(host.textContent).toContain(instead);
    expect(host.querySelectorAll("input, textarea, select")).toHaveLength(0);
  });

  it("まとめて登録する途中で失敗したら、済んだものを示し、残りだけを送り直して一覧へ戻る", async () => {
    const { host, sent } = screen(USER, [[]], { answer: (_item: Row, nth: number) => (nth === 2 ? { ok: false, status: 400, reason: "value_too_long" } : { ok: true, item: secretRow() }) });
    await openNew(host, "Slack");
    for (const name of ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_TEAM_ID"]) typeInto(field(entry(host, name), "値"), `example-${name}`);
    chooseFirstProject(host);
    click(exact(host, "登録"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("値が長すぎます"));
    await until(() => expect(exact(host, "登録")!.disabled).toBe(false));
    expect(entry(host, "SLACK_BOT_TOKEN").textContent).toContain("登録しました");
    expect(field(entry(host, "SLACK_BOT_TOKEN"), "値")).toBeNull();
    expect(field(entry(host, "SLACK_TEAM_ID"), "値")!.value).toBe("example-SLACK_TEAM_ID");
    click(exact(host, "登録"));
    await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
    expect(sent("secrets.create").map((item) => item["name"])).toEqual(["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID", "SLACK_CHANNEL_ID", "SLACK_TEAM_ID"]);
  });

  it("続けて送る間は、登録を押せない", async () => {
    const pressable: boolean[] = [];
    const { host, sent } = screen(USER, [[]], { answer: () => (pressable.push(!exact(document.body, "登録")!.disabled), { ok: true, item: secretRow() }) });
    await openNew(host, "Redash");
    for (const name of ["REDASH_URL", "REDASH_API_KEY"]) typeInto(field(entry(host, name), "値"), VALUE);
    chooseFirstProject(host);
    click(exact(host, "登録"));
    await until(() => expect(sent("secrets.create")).toHaveLength(2));
    expect(pressable).toEqual([false, false]);
  });

  it("要らない値は外して登録できる", async () => {
    const { host, sent } = screen(USER, [[]]);
    await openNew(host, "Redash");
    click(entry(host, "REDASH_URL").querySelector('input[type="checkbox"]'));
    typeInto(field(entry(host, "REDASH_API_KEY"), "値"), VALUE);
    chooseFirstProject(host);
    click(exact(host, "登録"));
    await until(() => expect(buttonNamed(host, "シークレットを登録")).toBeDefined());
    expect(sent("secrets.create").map((item) => item["name"])).toEqual(["REDASH_API_KEY"]);
  });

  it("登録済みの名前は、値を書く前に知らせて送らず、その行の値の入れ替えへ移れる", async () => {
    const { host } = screen(USER, [[secretRow({ name: "OPENAI_API_KEY" })]]);
    await openNew(host, "OpenAI API");
    expect(host.querySelector('[data-part="taken"]')!.textContent).toContain("OPENAI_API_KEY は既に登録されています");
    expect(field(host, "値")).toBeNull();
    expect(exact(host, "登録")!.disabled).toBe(true);
    click(exact(host, "OPENAI_API_KEY の値を入れ替える"));
    expect(field(host, "新しい値")).not.toBeNull();
  });

  it("ファイルの大きさをバイトで示し、上限を超えたら減らすよう案内して送らない", async () => {
    const { host, sent } = screen(PROJECT, [[]]);
    await openNew(host, "AWS（SSO の設定）");
    typeInto(field(host, "値"), "あ".repeat(10_922));
    expect(host.textContent).toContain("値の大きさ: 32,766 / 32,768 バイト");
    expect(host.querySelector('[data-part="too-big"]')).toBeNull();
    typeInto(field(host, "値"), "あ".repeat(10_923));
    expect(host.querySelector('[data-part="too-big"]')!.textContent).toContain("使う profile だけ");
    click(exact(host, "登録"));
    expect(field(host, "値")!.getAttribute("aria-invalid")).toBe("true");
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
