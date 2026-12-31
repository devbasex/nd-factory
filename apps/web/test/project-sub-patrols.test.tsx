import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextPatrols, patrolDraftOf, patrolOfDraft, unknownWords } from "../src/screens/project-sub-patrols-view.ts";
import { buttonNamed, click, NOW, unmountAll } from "./support/render.tsx";
import { dialogButton, handlerOf, list, PROJECT_ID, REPOSITORIES, resetBrowser, type Row, settingsScreen, until } from "./support/project-settings-world.tsx";

// プロジェクトの設定の、サブリポジトリの行の巡回（docs/nd-factory/project-settings.md の「サブの巡回」。#2684）

beforeEach(resetBrowser);
afterEach(unmountAll);

const MAIN = "acme/web";
const SUB = "acme/api";
const REPOS = [
  { ...REPOSITORIES[0]!, github_repo: MAIN, primary: true },
  { ...REPOSITORIES[0]!, repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000b202", github_repo: SUB, primary: false },
];
const NONE = { mode: "none" };
const SAME = { mode: "same_as_main" };
const UNSET = { mode: "unset" };
const inMs = (ms: number) => new Date(NOW + ms).toISOString();
const change = (value: Row, over: Row = {}): Row => ({ change_id: "nsc_a", value, state: "open", number: 42, problem: null, current: null, updated_at: inMs(0), ...over });
const patrols = (row: Row = {}, unavailable: string | null = null) => ({ ok: true, item: { project_id: PROJECT_ID, unavailable, repositories: [{ repository: SUB, value: NONE, change: null, times: [], ...row }] } });

/** reply は、読むたびに呼ぶ。update は、変更の応答 */
function open(reply: () => unknown, { role = "owner", update = () => ({ ok: true, item: { change_id: "nsc_a", state: "pending" } }) }: { role?: "owner" | "member"; update?: (item: Row) => unknown } = {}) {
  return settingsScreen(handlerOf({ "repositories.list": () => list(REPOS), "sub_patrols.get": reply, "sub_patrols.update": update }), { role, at: `/p/${PROJECT_ID}/settings?item=repositories` });
}
const row = (host: HTMLElement) => host.querySelector<HTMLElement>(`[data-patrol="${SUB}"]`)!;
const part = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-part="${name}"]`)?.textContent ?? null;
const ready = (host: HTMLElement) => until(() => expect(part(host, "patrol-value")).not.toBeNull());
const button = (host: HTMLElement, text: string) => [...row(host).querySelectorAll("button")].find((one) => one.textContent === text);
const pick = (host: HTMLElement, value: string) => click(row(host).querySelector(`input[value="${value}"]`));
const kind = (host: HTMLElement, name: string) => click(row(host).querySelector(`[data-kind="${name}"] input[type="checkbox"]`));
function type(host: HTMLElement, key: string, text: string) {
  const field = row(host).querySelector<HTMLInputElement>(`[data-frequency="${key}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("今の値と次の巡回の時期", () => {
  it("巡回するサブの行に、今の値と、いちばん早い次の時期を出す", async () => {
    const times = [
      { kind: "docs", triggers: [{ trigger: "changed_lines", every: 500, at: null, left: 1200 }] },
      { kind: "discover", triggers: [{ trigger: "interval_seconds", every: 86_400, at: inMs(3_600_000), left: null }] },
    ];
    const value = { mode: "chosen", kinds: [{ kind: "discover", frequency: [] }, { kind: "docs", frequency: [] }] };
    const { host } = open(() => patrols({ value, times }));
    await ready(host);
    expect(part(host, "patrol-value")).toBe("課題発見 ・ 文書の巡回");
    expect(part(host, "patrol-next")).toMatch(/^次: 課題発見 \d\d:\d\d$/);
    click(button(host, "巡回を変更"));
    expect(part(host, "patrol-times")).toContain("文書の巡回あと 1,200 行の変更");
  });

  it("メンバーには今の値と巡回の時期だけを出し、変える欄を出さない", async () => {
    const value = { mode: "chosen", kinds: [{ kind: "discover", frequency: [] }] };
    const times = [{ kind: "discover", triggers: [{ trigger: "interval_seconds", every: 86_400, at: inMs(3_600_000), left: null }] }];
    const { host } = open(() => patrols({ value, times }), { role: "member" });
    await ready(host);
    expect(part(host, "patrol-value")).toBe("課題発見");
    expect([...row(host).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["巡回の時期"]);
    click(button(host, "巡回の時期"));
    expect(part(host, "patrol-times")).toContain("課題発見");
    expect(row(host).querySelector("input")).toBeNull();
    expect(button(host, "Pull Request を作成")).toBeUndefined();
  });

  it("NDF の側で値を変えると、開き直したときにその値が出る", async () => {
    let value: Row = NONE;
    const first = open(() => patrols({ value }));
    await ready(first.host);
    expect(part(first.host, "patrol-value")).toBe("巡回しない");
    unmountAll();
    value = SAME;
    const again = open(() => patrols({ value }));
    await ready(again.host);
    expect(part(again.host, "patrol-value")).toBe("メインと同じ");
  });

  it("計画が動いていなければ、次の時期の代わりに、いつ出るかを出す", async () => {
    const { host } = open(() => patrols({ value: SAME, times: null }));
    await ready(host);
    expect(part(host, "patrol-next")).toContain("開発の計画が動くと");
  });

  it("時期の来ているものを先に、量で決まるものを日時の後に並べる", () => {
    const at = (kindOf: string, ms: number) => ({ kind: kindOf, triggers: [{ trigger: "interval_seconds", every: 1, at: inMs(ms), left: null }] });
    const left = (kindOf: string, count: number) => ({ kind: kindOf, triggers: [{ trigger: "changed_lines", every: 1, at: null, left: count }] });
    const found = nextPatrols([left("docs", 5), at("health", 9_000), at("discover", 1_000), left("debt", 0), { kind: "stocktake", triggers: [] }], NOW);
    expect(found.map((one) => [one.kind, one.due])).toEqual([["debt", true], ["discover", false], ["health", false], ["docs", false]]);
  });
});

describe("まだ選んでいないサブ", () => {
  it("「巡回しない」を書く Pull Request が開いていれば、「巡回しない」に「変更中」を添える", async () => {
    const { host } = open(() => patrols({ value: UNSET, change: change(NONE) }));
    await ready(host);
    expect(part(host, "patrol-value")).toBe("巡回しない");
    expect(part(host, "patrol-changing")).toContain("変更中");
    expect(row(host).querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/web/pull/42");
  });

  it("Pull Request がまだ無ければ、まだ選んでいないことを出し、「巡回しない」とは出さない", async () => {
    const { host } = open(() => patrols({ value: UNSET }));
    await ready(host);
    expect(part(host, "patrol-value")).toBe("まだ選んでいません");
    expect(part(host, "patrol-next")).toContain("巡回を止める設定にはなっていません");
    expect(row(host).textContent).not.toContain("巡回しない");
  });
});

describe("選べない理由", () => {
  it.each([
    ["sub_patrols_unsupported", "NDF が古いため、巡回を選べません", "今までどおり", "/sessions"],
    ["session_not_running", "acme/web の動いている自分のセッションが無いため、巡回を選べません", "不明", "/sessions"],
    ["ndf_setting_not_read", "設定がまだ届いていないため、巡回を選べません", "不明", "/me/machines"],
    ["runtime_outdated", "nd ランタイムが古いため、巡回を選べません", "不明", "/me/machines"],
  ])("%s なら理由と次の一手を出し、変える操作を出さない", async (reason, text, value, href) => {
    const { host } = open(() => patrols({ value: null, times: null }, reason));
    await ready(host);
    expect(part(host, "patrol-unavailable")).toContain(text);
    expect(host.querySelector('[data-part="patrol-unavailable"] a')?.getAttribute("href")).toBe(href);
    expect(part(host, "patrol-value")).toBe(value);
    expect(button(host, "巡回を変更")).toBeUndefined();
  });

  it("止まったセッションから最後に届いた値があれば、その値を出す", async () => {
    const { host } = open(() => patrols({ value: SAME, times: null }, "session_not_running"));
    await ready(host);
    expect(part(host, "patrol-value")).toBe("メインと同じ");
    expect(part(host, "patrol-unavailable")).toContain("最後に届いた巡回の値を表示しています");
    expect(button(host, "巡回を変更")).toBeUndefined();
  });
});

describe("読めない・失敗", () => {
  it("読めなければ、読めなかったことと「もう一度」を出し、読めたら値を出す", async () => {
    let broken = true;
    const { host } = open(() => (broken ? { ok: false, status: 503, reason: "unavailable" } : patrols()));
    await until(() => expect(part(host, "patrol-unread")).toContain("巡回の設定を読めませんでした"));
    expect(part(host, "patrol-value")).toBe("不明");
    broken = false;
    click(host.querySelector('[data-part="patrol-unread"] button'));
    await until(() => expect(part(host, "patrol-value")).toBe("巡回しない"));
    expect(part(host, "patrol-unread")).toBeNull();
  });

  it("変更を断られたら、失敗を出し、選んだ値を今の値にせず、欄を残す", async () => {
    const update = () => ({ ok: false, status: 409, reason: "session_not_running" });
    const { host } = open(() => patrols(), { update });
    await ready(host);
    click(button(host, "巡回を変更"));
    pick(host, "same_as_main");
    click(button(host, "Pull Request を作成"));
    await until(() => expect(row(host).querySelector('[data-save-result] [role="alert"]')?.textContent).toContain("保存できませんでした"));
    expect(part(host, "patrol-value")).toBe("巡回しない");
    expect(part(host, "patrol-changing")).toBeNull();
    expect(row(host).querySelector<HTMLInputElement>('input[value="same_as_main"]')?.checked).toBe(true);
  });

  it.each([
    ["runtime_outdated", "nd ランタイムが古い", "update", "/me/machines"],
    ["ndf_setting_not_read", "まだ届いていません", "connect", "/me/machines"],
    ["session_not_running", "セッションが動いていません", "session", "/sessions"],
    ["repo_not_in_project", "登録していないリポジトリ", "register", null],
  ])("%s で断られたら、押した所に理由と次の一手を出し、もう一度押すまで送らず、押すと同じ内容で通る", async (reason, text, next, href) => {
    let refused = true;
    const { host, named } = open(() => patrols(), { update: () => (refused ? { ok: false, status: 409, reason } : { ok: true, item: { change_id: "nsc_a", state: "pending" } }) });
    await ready(host);
    click(button(host, "巡回を変更"));
    pick(host, "same_as_main");
    click(button(host, "Pull Request を作成"));
    const result = () => row(host).querySelector("[data-save-result]");
    await until(() => expect(result()?.querySelector('[role="alert"]')?.textContent).toContain(text));
    expect(result()?.querySelector("[data-next]")?.getAttribute("data-next")).toBe(next);
    const link = result()?.querySelector("a");
    // 登録へ進む一手は、チームのオーナーと分かるまでは、頼む文になる（オーナーへのリンクは refusal-next.test.tsx が見る）
    if (href === null) expect(result()?.querySelector("[data-next]")?.textContent).toContain("オーナー");
    else expect([link?.getAttribute("href"), link?.target]).toEqual([href, "_blank"]);
    expect(row(host).querySelector<HTMLInputElement>('input[value="same_as_main"]')?.checked).toBe(true);
    refused = false;
    expect(named("sub_patrols.update")).toHaveLength(1);
    click(button(host, "同じ内容でもう一度"));
    await until(() => expect(named("sub_patrols.update")).toHaveLength(2));
    const [first, second] = named("sub_patrols.update").map(({ item }) => item);
    expect([second!["value"], second!["expected"]]).toEqual([first!["value"], first!["expected"]]);
    await until(() => expect(result()?.querySelector("[data-next]") ?? null).toBeNull());
  });

  it("GitHub のログインが無くて Pull Request を作れなかったら、認証へ進む一手を出し、同じ値をもう一度送れる", async () => {
    const { host, named } = open(() => patrols({ change: change(SAME, { state: "failed", number: null, problem: "github_login_required" }) }));
    await ready(host);
    expect(row(host).querySelector('[data-next="auth"] a')?.getAttribute("href")).toBe("/me?item=auth");
    expect(named("sub_patrols.update")).toEqual([]);
    click(button(host, "同じ内容でもう一度"));
    await until(() => expect(named("sub_patrols.update")).toHaveLength(1));
    expect(named("sub_patrols.update")[0]!.item).toMatchObject({ value: SAME, expected: NONE });
  });

  it.each([
    [{ state: "failed", number: null, problem: "push_refused" }, "Pull Request を作成できませんでした"],
    [{ state: "expired", number: null }, "期限が切れました"],
    [{ state: "conflict", number: null, current: { mode: "chosen", kinds: [{ kind: "docs", frequency: [] }] } }, "先に変更された値: 文書の巡回"],
  ])("PC が Pull Request にできなければ、失敗したことを出す（%o）", async (over, text) => {
    const { host } = open(() => patrols({ change: change(SAME, over) }));
    await ready(host);
    expect(part(host, "patrol-failed")).toContain(text);
    expect(part(host, "patrol-value")).toBe("巡回しない");
    expect(part(host, "patrol-changing")).toBeNull();
  });

  it("重なって書けなかった変更の後は、先に変更された値を見ていた値として送る", async () => {
    const { host, named } = open(() => patrols({ change: change(NONE, { state: "conflict", number: null, current: SAME }) }));
    await ready(host);
    click(button(host, "巡回を変更"));
    expect(row(host).querySelector<HTMLInputElement>('input[value="same_as_main"]')?.checked).toBe(true);
    pick(host, "none");
    click(button(host, "Pull Request を作成"));
    await until(() => expect(named("sub_patrols.update")).toHaveLength(1));
    expect(named("sub_patrols.update")[0]!.item).toMatchObject({ value: NONE, expected: SAME });
  });
});

describe("選ぶ", () => {
  it("「選ぶ」で種類が 1 つも無ければ、選ぶ必要があることを出し、送らない", async () => {
    const { host, named } = open(() => patrols());
    await ready(host);
    click(button(host, "巡回を変更"));
    pick(host, "chosen");
    click(button(host, "Pull Request を作成"));
    expect(part(host, "patrol-no-kind")).toBe("種類を 1 つ以上選んでください");
    expect(named("sub_patrols.update")).toEqual([]);
    kind(host, "docs");
    expect(part(host, "patrol-no-kind")).toBeNull();
  });

  it("5 つの種類と頻度を送り、Pull Request のマージの前に開き直しても、NDF が読んだ後に開き直しても、同じ種類と頻度を出す", async () => {
    let now: Row = {};
    const server = () => patrols(now);
    const { host, named } = open(server);
    await ready(host);
    click(button(host, "巡回を変更"));
    pick(host, "same_as_main");
    expect(part(host, "patrol-kinds")).toBeNull();
    pick(host, "chosen");
    expect([...row(host).querySelectorAll('[data-part="patrol-kinds"] [role="group"], [data-part="patrol-kinds"] fieldset')].map((el) => el.textContent)).toEqual(["課題発見", "負債の測定とリファクタリング", "健全さの見張り", "棚卸し", "文書の巡回"]);
    const written = { "discover.interval_seconds": "2", "debt.merged_pulls": "10", "debt.days": "7", "debt.audit_days": "30", "health.interval_seconds": "6", "stocktake.interval_seconds": "3", "docs.changed_lines": "" };
    for (const name of ["discover", "debt", "health", "stocktake", "docs"]) kind(host, name);
    for (const [key, text] of Object.entries(written)) type(host, key, text);
    click(button(host, "Pull Request を作成"));
    await until(() => expect(named("sub_patrols.update")).toHaveLength(1));
    const value = named("sub_patrols.update")[0]!.item["value"] as Row;
    const day = 86_400;
    expect(value).toEqual({
      mode: "chosen",
      kinds: [
        { kind: "discover", frequency: [{ trigger: "interval_seconds", every: 2 * day }] },
        { kind: "debt", frequency: [{ trigger: "merged_pulls", every: 10 }, { trigger: "days", every: 7 }, { trigger: "audit_days", every: 30 }] },
        { kind: "health", frequency: [{ trigger: "interval_seconds", every: 6 * 3_600 }] },
        { kind: "stocktake", frequency: [{ trigger: "interval_seconds", every: 3 * day }] },
        { kind: "docs", frequency: [] },
      ],
    });
    for (const [saved, changing] of [[{ change: change(value) }, true], [{ value }, false]] as const) {
      unmountAll();
      now = saved;
      const again = open(server).host;
      await ready(again);
      expect(part(again, "patrol-value")!.includes("棚卸し")).toBe(!changing);
      expect(row(again).querySelector('[data-part="patrol-changing"] a')?.getAttribute("href")).toBe(changing ? `https://github.com/${MAIN}/pull/42` : undefined);
      click(button(again, "巡回を変更"));
      expect(row(again).querySelector<HTMLInputElement>('input[value="chosen"]')!.checked).toBe(true);
      expect(row(again).querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(5);
      expect(Object.fromEntries([...row(again).querySelectorAll<HTMLInputElement>("[data-frequency]")].map((el) => [el.dataset["frequency"], el.value]))).toEqual(written);
    }
  });

  // NOTE: 現状固定（#3712 のリファクタリングの前）。根拠は仕様でなく今の出力
  it("巡回を送ると、その前のリポジトリの保存の結果を消す（現状固定）", async () => {
    const result = (host: HTMLElement) => host.querySelector('[data-save-part="repositories"]');
    const { host } = settingsScreen(
      handlerOf({ "repositories.list": () => list(REPOS), "repositories.remove": () => ({ ok: false, status: 409, reason: "state_mismatch" }), "github_installations.list": () => list([]), "sub_patrols.get": () => patrols(), "sub_patrols.update": () => ({ ok: true, item: { change_id: "nsc_a", state: "pending" } }) }),
      { at: `/p/${PROJECT_ID}/settings?item=repositories` },
    );
    await ready(host);
    const place = host.querySelector<HTMLElement>(`[data-repository="${SUB}"]`)!;
    click(place.querySelector(".nd-menu-button"));
    click(buttonNamed(place, "プロジェクトから削除"));
    await until(() => expect(host.querySelector('[role="dialog"]')).not.toBeNull());
    click(dialogButton(host, "プロジェクトから削除"));
    await until(() => expect(result(host)?.querySelector('[role="alert"]')).not.toBeNull());
    click(button(host, "巡回を変更"));
    pick(host, "same_as_main");
    click(button(host, "Pull Request を作成"));
    await until(() => expect(result(host)).toBeNull());
  });

  it("範囲の外の頻度は、その欄に印を付けて送らない", async () => {
    const { host, named } = open(() => patrols());
    await ready(host);
    click(button(host, "巡回を変更"));
    pick(host, "chosen");
    kind(host, "debt");
    type(host, "debt.merged_pulls", "101");
    type(host, "debt.days", "0");
    click(button(host, "Pull Request を作成"));
    expect([...row(host).querySelectorAll<HTMLElement>('[aria-invalid="true"]')].map((el) => el.dataset["frequency"])).toEqual(["debt.merged_pulls"]);
    expect(named("sub_patrols.update")).toEqual([]);
  });

  it("送った後の「元に戻す」は、前の値を、選んだ値を見ていたものとして送る", async () => {
    let pending: Row | null = null;
    const { host, named } = open(() => patrols({ change: pending }), {
      update: (item) => {
        // 今の値へ戻すと、サーバーは変更中を返さない
        pending = (item["value"] as Row)["mode"] === "none" ? null : change(item["value"] as Row, { state: "pending", number: null });
        return { ok: true, item: { change_id: "nsc_a", state: "pending" } };
      },
    });
    await ready(host);
    click(button(host, "巡回を変更"));
    pick(host, "same_as_main");
    click(button(host, "Pull Request を作成"));
    await until(() => expect(button(host, "元に戻す")).toBeDefined());
    expect(part(host, "patrol-changing")).toContain("変更中: メインと同じ");
    expect(part(host, "patrol-value")).toBe("巡回しない");
    expect(part(host, "patrol-panel")).toBeNull();
    click(button(host, "元に戻す"));
    await until(() => expect(named("sub_patrols.update")).toHaveLength(2));
    expect(named("sub_patrols.update").map(({ item }) => [item["repository"], item["value"], item["expected"]])).toEqual([[SUB, SAME, NONE], [SUB, NONE, SAME]]);
    await until(() => expect(part(host, "patrol-changing")).toBeNull());
  });

  it("まだ選んでいないサブで選んだ後は、書けない値へ戻せないので「元に戻す」を出さない", async () => {
    let pending: Row | null = null;
    const { host, named } = open(() => patrols({ value: UNSET, change: pending }), {
      update: (item) => {
        pending = change(item["value"] as Row);
        return { ok: true, item: { change_id: "nsc_a", state: "pending" } };
      },
    });
    await ready(host);
    click(button(host, "巡回を変更"));
    expect(row(host).querySelector('input[type="radio"]:checked')).toBeNull();
    pick(host, "same_as_main");
    click(button(host, "Pull Request を作成"));
    await until(() => expect(row(host).querySelector('[data-save-result] [role="status"]')).not.toBeNull());
    expect(named("sub_patrols.update")[0]!.item).toMatchObject({ value: SAME, expected: UNSET });
    expect(button(host, "元に戻す")).toBeUndefined();
  });
});

describe("頻度の欄と NDF の値", () => {
  const chosen = (kindOf: "discover" | "health", every: number) => ({ mode: "chosen" as const, kinds: [{ kind: kindOf, frequency: [{ trigger: "interval_seconds", every }] }] });

  it("秒の値を日か時間で見せ、直していない欄は、割り切れなくても元の値のまま送る", () => {
    expect(patrolDraftOf(chosen("discover", 14 * 86_400)).texts).toEqual({ "discover.interval_seconds": "14" });
    expect(patrolDraftOf(chosen("health", 7_200)).texts).toEqual({ "health.interval_seconds": "2" });
    const odd = chosen("discover", 100_000);
    expect(patrolOfDraft({ ...patrolDraftOf(odd), mode: "chosen" }, odd)).toEqual({ value: odd });
  });

  it("空の欄は送らず、NDF の既定に任せる。全角の数字も読む", () => {
    const made = patrolOfDraft({ mode: "chosen", kinds: ["discover", "docs"], texts: { "discover.interval_seconds": "２", "docs.changed_lines": " " } }, { mode: "none" });
    expect(made).toEqual({ value: { mode: "chosen", kinds: [{ kind: "discover", frequency: [{ trigger: "interval_seconds", every: 172_800 }] }, { kind: "docs", frequency: [] }] } });
  });

  it("NDF が足した知らない種類と契機は、保存すると消える語として返す", () => {
    expect(unknownWords({ mode: "chosen", kinds: [{ kind: "health", frequency: [{ trigger: "disk", every: 60 }] }, { kind: "novel", frequency: [] }] })).toEqual(["health.disk", "novel"]);
  });
});

it("サブが無いプロジェクトでは、巡回を読まない", async () => {
  const { host, named } = settingsScreen(handlerOf({ "repositories.list": () => list([REPOS[0]!]) }), { at: `/p/${PROJECT_ID}/settings?item=repositories` });
  await until(() => expect(host.querySelector(`[data-repository="${MAIN}"]`)).not.toBeNull());
  expect(named("sub_patrols.get")).toEqual([]);
});
