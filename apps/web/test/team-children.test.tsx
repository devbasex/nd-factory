import teamDoc from "@nd-factory/contracts/generated/dummy/teams.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, Role, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { TeamScreen } from "../src/screens/team.tsx";
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";

// 設定の「チーム」の「チャイルドモード」と「子ども」（#3303。docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」「子どもを足す」）。
// 応答は、書いた操作を覚える作り物の API が返す

type Row = Record<string, unknown>;
const TEAM = (teamDoc as unknown as { normal: { item: Row }[] }).normal[0]!.item;
const TEAM_ID = TEAM["team_id"] as string;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const YEAR = new Date(NOW).getUTCFullYear();

const device = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
} as unknown as ScreenDevice;
const io: ScreenIo = {
  online: () => true,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
};
const reply = (result: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION });

const childId = (n: number) => `usr_01935b4e-7c2a-7d10-8f3e-00000000b30${n}`;
const childOf = (n: number, over: Row = {}): Row => ({ user_id: childId(n), nickname: `こども${n}`, birth_year: YEAR - 12, birth_month: 6, stage: "g5", stage_fixed: false, added_at: "2026-01-02T00:00:00.000Z", version: 1, ...over });

// 書いた操作を覚える API。refuse に理由があれば、その操作を断り、何も変えない
function server(start: { childMode?: boolean; children?: Row[]; refuse?: Record<string, string> } = {}) {
  let childMode = start.childMode ?? true;
  let version = 1;
  let active = start.children ?? [];
  let removed: Row[] = [];
  const refuse = start.refuse ?? {};
  const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });
  const replies: Record<string, (item: Row) => unknown> = {
    "teams.get": () => ({ ok: true, item: { ...TEAM, version, ...(childMode ? { child_mode: true } : {}) } }),
    "team_child_modes.update": (item) => {
      childMode = item["child_mode"] === true;
      version += 1;
      return { ok: true, item: { team_id: TEAM_ID, version, child_mode: childMode } };
    },
    "children.list": (item) => list(item["removed"] === true ? removed : active),
    "children.create": ({ nickname, birth_year, birth_month, stage, stage_fixed }) => {
      const row = childOf(active.length + 1, { nickname, birth_year, birth_month, stage, stage_fixed });
      active = [...active, row];
      return { ok: true, item: { user_id: row["user_id"], version: 1 } };
    },
    "children.update": ({ team_id: _team, version: before, ...profile }) => {
      active = active.map((row) => (row["user_id"] === profile["user_id"] ? { ...row, ...profile, version: Number(before) + 1 } : row));
      return { ok: true, item: { user_id: profile["user_id"], version: Number(before) + 1 } };
    },
    "children.delete": ({ user_id }) => {
      const restore_until = "2026-02-01T00:00:00.000Z";
      removed = active.filter((row) => row["user_id"] === user_id).map((row) => ({ ...row, version: 2, restore_until }));
      active = active.filter((row) => row["user_id"] !== user_id);
      return { ok: true, item: { user_id, version: 2, restore_until } };
    },
    "children.restore": ({ user_id }) => {
      active = [...active, ...removed.map(({ restore_until: _until, ...row }) => ({ ...row, version: 3 }))];
      removed = [];
      return { ok: true, item: { user_id, version: 3 } };
    },
  };
  return (name: string, item: Row): unknown => {
    const reason = refuse[name];
    if (reason !== undefined) return { ok: false, status: 409, reason };
    return replies[name]?.(item) ?? (name.endsWith(".list") ? list([]) : { ok: true, item: {} });
  };
}

async function open(item: "child-mode" | "children", api = server(), { on = true, role = "owner" as Role } = {}) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply(api(name, items[0]!));
    },
  };
  const frame: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [{ team_id: TEAM_ID, name: "acme", my_role: role === "owner" ? "owner" : "member" }], role: () => role };
  const { host } = render(
    <FeatureFlagsContext value={new Map([["guide.kids_mode", on]])}>
      <TeamScreen client={client as unknown as RouteClient<"R9">} io={io} role="unknown" frame={frame} self={null} params={{ teamId: TEAM_ID }} />
    </FeatureFlagsContext>,
    undefined,
    `/t/${TEAM_ID}?item=${item}`,
  );
  await until(() => {
    expect(host.querySelector('[data-state="rows"]')).not.toBeNull();
    expect(host.querySelector('[data-state="loading"]')).toBeNull();
  });
  const sent = (name: string) => calls.filter((call) => call.name === name).map((call) => call.item);
  return { host, sent, calls };
}

const part = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-part="${name}"]`);
const allowBox = (host: HTMLElement) => host.querySelector<HTMLInputElement>('[data-section="child-mode"] input[type="checkbox"]')!;
const rows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-child]")];
const labelNamed = (root: HTMLElement, text: string) => [...root.querySelectorAll("label")].find((label) => label.textContent === text)!;
const field = (root: HTMLElement, label: string) => root.querySelector<HTMLInputElement | HTMLSelectElement>(`#${CSS.escape(labelNamed(root, label).htmlFor)}`)!;
const fill = (root: HTMLElement, label: string, value: string | number) => {
  const target = field(root, label);
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!.call(target, String(value));
    target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};
const check = (root: HTMLElement, label: string) => click(labelNamed(root, label).querySelector("input")!);
const GUARDIAN = "わたしはこの子の保護者で、nd-factory を使うことに同意します";
const OBTAINED = "保護者の同意を得ています（保護者でないとき）";
// 今の年度で小学 5 年になる生まれ
const fillChild = (form: HTMLElement, nickname: string) => {
  fill(form, "ニックネーム", nickname);
  fill(form, "生まれた年", YEAR - 12);
  fill(form, "生まれた月", 6);
};

beforeEach(() => {
  Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) }, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("チャイルドモードを許す", () => {
  it("On にしようとすると見守る人の約束の 4 つを 1 つのカードに出し、同意を押すまで On にせず、押すと On になる", async () => {
    const { host, sent } = await open("child-mode", server({ childMode: false }));
    expect(part(host, "promise")).toBeNull();
    click(allowBox(host));
    // 文は docs/nd-factory/kids-mode.md の「見守る人の約束」の版 1
    expect([...part(host, "promise")!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "子どもの登録と端末をつなぐことは、自分が行う",
      "子どもの作品と会話を見守り、止まった件に答える",
      "子どもの頼みを読んでから、自分の定額の契約の AI に送る",
      "子どもの個人の情報を入れない。入れたことに気づいたら消す",
    ]);
    expect(allowBox(host).checked).toBe(false);
    expect(sent("team_child_modes.update")).toEqual([]);
    click(buttonNamed(host, "同意して On にする"));
    await until(() => expect(allowBox(host).checked).toBe(true));
    expect(sent("team_child_modes.update")).toEqual([{ team_id: TEAM_ID, version: 1, child_mode: true, promise_version: 1 }]);
    expect(host.querySelector('[data-item="children"]')).not.toBeNull();
  });

  it("子どもがいる間は Off にできず、先に子どもを削除することを伝える", async () => {
    const { host, sent } = await open("child-mode", server({ children: [childOf(1)] }));
    await until(() => expect(part(host, "has-children")?.textContent).toContain("先に子どもを削除してください"));
    expect(allowBox(host).disabled).toBe(true);
    click(allowBox(host));
    expect(sent("team_child_modes.update")).toEqual([]);
  });

  it("一覧を読んだ後に子どもが足されて API が断ったときも、On のまま、先に子どもを削除することを伝える", async () => {
    const { host } = await open("child-mode", server({ refuse: { "team_child_modes.update": "team_has_children" } }));
    click(allowBox(host));
    await until(() => expect(part(host, "child-mode-note")?.textContent).toContain("先に子どもを削除してください"));
    expect(allowBox(host).checked).toBe(true);
  });

  it("子どもがいなければ Off にでき、「子ども」の項目も消える", async () => {
    const { host } = await open("child-mode");
    click(allowBox(host));
    await until(() => expect(allowBox(host).checked).toBe(false));
    expect(host.querySelector('[data-item="children"]')).toBeNull();
  });

  it.each([
    ["トグル guide.kids_mode が Off の環境", { on: false }],
    ["メンバー", { role: "member" as Role }],
  ])("%s には、「チャイルドモード」も「子ども」も出さず、子どもを読まない", async (_who, options) => {
    const { host, sent } = await open("children", server({ children: [childOf(1)] }), options);
    expect(host.querySelector('[data-item="name"]')).not.toBeNull();
    expect(host.querySelector('[data-item="child-mode"], [data-item="children"]')).toBeNull();
    expect(host.textContent).not.toContain("子ども");
    expect(sent("children.list")).toEqual([]);
  });
});

describe("子ども", () => {
  it("足す・直す・削除する・元に戻すが、どれも一覧に出る", async () => {
    const { host, sent } = await open("children");
    const add = part(host, "add-child")!;
    fillChild(add, "はると");
    check(add, GUARDIAN);
    click(buttonNamed(add, "追加"));
    await until(() => expect(rows(host)).toHaveLength(1));
    expect(rows(host)[0]!.textContent).toContain("はると");
    expect(rows(host)[0]!.textContent).toContain("小学 5 年");
    expect(field(part(host, "add-child")!, "ニックネーム").value).toBe("");

    click(buttonNamed(rows(host)[0]!, "変更"));
    const edit = part(host, "edit-child")!;
    fill(edit, "ニックネーム", "そら");
    fill(edit, "段", "g6");
    check(edit, "段を固定する（4 月に上げない）");
    click(buttonNamed(edit, "保存"));
    await until(() => expect(part(host, "edit-child")).toBeNull());
    await until(() => expect(rows(host)[0]!.textContent).toContain("そら"));
    const edited = rows(host)[0]!.querySelector("strong")!.parentElement!.textContent;
    expect(edited).toContain("小学 6 年");
    expect(edited).toContain("段を固定");

    click(buttonNamed(rows(host)[0]!, "削除"));
    await until(() => expect(rows(host)).toHaveLength(0));
    await until(() => expect(part(host, "removed-children")?.textContent).toContain("そら"));
    click(buttonNamed(part(host, "removed-children")!, "元に戻す"));
    await until(() => expect(rows(host)).toHaveLength(1));
    expect(rows(host)[0]!.textContent).toBe(edited);
    expect(part(host, "removed-children")).toBeNull();
    expect(sent("children.restore")).toEqual([{ team_id: TEAM_ID, user_id: childId(1), version: 2 }]);
  });

  it("保護者でないときは、保護者の同意を得たことを選ぶまで足せない", async () => {
    const { host, sent } = await open("children");
    const add = part(host, "add-child")!;
    fillChild(add, "はると");
    expect(buttonNamed(add, "追加")!.disabled).toBe(true);
    click(buttonNamed(add, "追加"));
    expect(sent("children.create")).toEqual([]);
    check(add, OBTAINED);
    click(buttonNamed(add, "追加"));
    await until(() => expect(sent("children.create")).toHaveLength(1));
    const { idempotency_key: _key, ...item } = sent("children.create")[0]!;
    expect(item).toEqual({ team_id: TEAM_ID, nickname: "はると", birth_year: YEAR - 12, birth_month: 6, stage: "g5", stage_fixed: false, is_guardian: false, guardian_consent: true, consent_version: 1 });
  });

  it("入れる欄は、ニックネーム・生まれた年と月・段と固定・保護者の同意だけで、本名を勧めない。段は学年から決まり、1 つ上か下だけを選べる", async () => {
    const { host } = await open("children");
    const add = part(host, "add-child")!;
    fillChild(add, "はると");
    expect([...add.querySelectorAll("label")].map((label) => label.textContent)).toEqual(["ニックネーム", "生まれた年", "生まれた月", "段", "段を固定する（4 月に上げない）", GUARDIAN, OBTAINED]);
    expect(add.querySelectorAll("input, select, textarea")).toHaveLength(7);
    expect(part(add, "nickname-note")!.textContent).toContain("本名でない");
    const stage = field(add, "段") as HTMLSelectElement;
    expect(stage.value).toBe("g5");
    expect([...stage.options].map((option) => option.value)).toEqual(["g4", "g5", "g6"]);
  });

  it("形の合わないニックネームは、欄の下に理由を出して送らない", async () => {
    const { host, sent } = await open("children");
    const add = part(host, "add-child")!;
    fillChild(add, "あ".repeat(13));
    check(add, GUARDIAN);
    click(buttonNamed(add, "追加"));
    expect(add.querySelector(".nd-error")?.textContent).toContain("1〜12 文字");
    expect(sent("children.create")).toEqual([]);
  });

  it.each([
    ["child_nickname_taken", "同じニックネームの子どもがいます"],
    ["child_grade_out_of_range", "対象の学年ではありません"],
    ["child_stage_out_of_range", "1 つ上か下まで"],
  ])("足す・直す操作を API が %s で断ったら、一覧を変えず、入力を残して理由を出す", async (reason, text) => {
    const { host } = await open("children", server({ children: [childOf(1)], refuse: { "children.create": reason, "children.update": reason } }));
    await until(() => expect(rows(host)).toHaveLength(1));
    const before = rows(host)[0]!.textContent;
    const add = part(host, "add-child")!;
    fillChild(add, "そら");
    check(add, GUARDIAN);
    click(buttonNamed(add, "追加"));
    await until(() => expect(part(host, "add-note")?.textContent).toContain(text));
    expect(rows(host).map((row) => row.textContent)).toEqual([before]);
    expect(field(part(host, "add-child")!, "ニックネーム").value).toBe("そら");

    click(buttonNamed(rows(host)[0]!, "変更"));
    fill(part(host, "edit-child")!, "ニックネーム", "うみ");
    click(buttonNamed(part(host, "edit-child")!, "保存"));
    await until(() => expect(part(host, "children-note")?.textContent).toContain(text));
    expect(field(part(host, "edit-child")!, "ニックネーム").value).toBe("うみ");
    click(buttonNamed(part(host, "edit-child")!, "キャンセル"));
    expect(rows(host).map((row) => row.textContent)).toEqual([before]);
  });
});
