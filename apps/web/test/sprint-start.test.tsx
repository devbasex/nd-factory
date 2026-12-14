import candidatesDoc from "@nd-factory/contracts/generated/dummy/issue_candidates.list.json";
import machinesDoc from "@nd-factory/contracts/generated/dummy/machines.list.json";
import usageDoc from "@nd-factory/contracts/generated/dummy/usage.get.json";
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { groupCandidates, lanesOf, makesCycle, SprintStartScreen } from "../src/screens/sprint-start.tsx";
import { buttonNamed, click, NOW, render, unmountAll, typeInto } from "./support/render.tsx";

// R4 スプリントを始める（#28 の受け入れ条件 10）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
const CANDIDATES = (candidatesDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
const USAGE = (usageDoc as { normal: { item: Row }[] }).normal[0]!.item;
const CAPPED = (usageDoc as { edge: { item: Row }[] }).edge.find((r) => r.item["start_blocked"] !== null)!.item;
// つながっている・つながっていない・止めた、の 3 台
const MACHINES = (machinesDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECT = CANDIDATES[0]!["project_id"] as string;
const CREATED = "spr_01935b4e-7c2a-7d10-8f3e-00000000d101";

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

// 端末のデータを使える口。送信中の記録を置けるので、照合できない間の印のダイアログを通さずに始められる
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

const ioOf = (screenDevice: ScreenDevice | null, online = true): ScreenIo => ({
  online: () => online,
  readTime: async () => null,
  device: screenDevice,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const TEAM = USAGE["team_id"] as string;
// 枠の projects.list の行の対応。このプロジェクトはチーム TEAM に割り当ててある
const FRAME = {
  counts: null,
  places: [{ to: `/p/${PROJECT}`, name: "acme-web" }],
  sprintsPath: null,
  projectTeams: new Map([[PROJECT, TEAM]]) as ReadonlyMap<string, string> | null,
  teams: null,
  role: () => "unknown" as const,
};

type Handler = (name: string, item: Row) => unknown;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

const handlerOf =
  (over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "issue_candidates.list":
        return list(CANDIDATES);
      case "usage.get":
        return { ok: true, item: USAGE };
      case "machines.list":
        return list(MACHINES);
      default:
        return { ok: true, item: { sprint_id: CREATED, project_id: PROJECT } };
    }
  };

function Where() {
  const location = useLocation();
  return <output data-path={location.pathname} data-started={String((location.state as { started?: unknown } | null)?.started === true)} />;
}

function startScreen(handler: Handler, screenDevice: ScreenDevice | null = device, online = true, frame = FRAME) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply([handler(name, items[0]!)]);
    },
  };
  const view = render(
    <>
      <SprintStartScreen client={client as RouteClient<"R4">} io={ioOf(screenDevice, online)} role="unknown" frame={frame} self={null} params={{ projectId: PROJECT }} />
      <Where />
    </>,
  );
  const starts = () => calls.filter((c) => c.name === "sprints.create");
  return { ...view, calls, starts };
}

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      check();
      return;
    } catch {
      // まだ終わっていない
    }
  }
  check();
}

const rowsReady = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="rows"]')).not.toBeNull());
const checkboxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('[data-section="candidates"] input[type="checkbox"]')];
const pick = (host: HTMLElement, n: number) => {
  for (const box of checkboxes(host).slice(0, n)) click(box);
};
const inputLabeled = (host: HTMLElement, label: string) => {
  const found = [...host.querySelectorAll("label")].find((l) => l.textContent === label);
  return host.querySelector<HTMLInputElement>(`[id="${found?.htmlFor}"]`);
};
const choose = (select: HTMLElement | null, value: string) =>
  act(() => {
    (select as HTMLSelectElement).value = value;
    select?.dispatchEvent(new Event("change", { bubbles: true }));
  });
const startButton = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>("[data-start] button")].find((b) => b.textContent === "始める");
const dialogButton = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === name);

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("課題の候補の並びとレーンの計画", () => {
  const row = (issue: string, rank: number | null, updated: string) => ({ ...CANDIDATES[0]!, repository: issue.split("#")[0]!, issue, rank, updated_at: updated }) as never;

  it("リポジトリごとに見出しを分け、順位があれば順位順、無ければ更新の新しい順に並べる", () => {
    const groups = groupCandidates([
      row("acme/web#3", null, "2026-01-01T00:00:00.000Z"),
      row("acme/ui#1", null, "2026-01-01T00:00:00.000Z"),
      row("acme/web#2", 2, "2026-01-01T00:00:00.000Z"),
      row("acme/web#4", null, "2026-01-02T00:00:00.000Z"),
      row("acme/web#1", 1, "2025-12-01T00:00:00.000Z"),
    ]);
    expect(groups.map((g) => [g.repository, g.rows.map((r) => (r as { issue: string }).issue)])).toEqual([
      ["acme/web", ["acme/web#1", "acme/web#2", "acme/web#4", "acme/web#3"]],
      ["acme/ui", ["acme/ui#1"]],
    ]);
  });

  it("選んだ課題をリポジトリごとのレーンにまとめ、輪になる順を見分ける", () => {
    expect(lanesOf(["acme/web#1", "acme/ui#2", "acme/web#3"])).toEqual(["acme/web", "acme/ui"]);
    expect(makesCycle({ "acme/ui": "acme/web" }, "acme/web", "acme/ui")).toBe(true);
    expect(makesCycle({ "acme/ui": "acme/web" }, "acme/docs", "acme/ui")).toBe(false);
    expect(makesCycle({}, "acme/web", "acme/ui")).toBe(false);
  });
});

describe("スプリントを始める（R4）", () => {
  it("課題を 1 件も選ばずに「始める」を押すと「課題を 1 つ以上選んでください」を出し、確定しない", async () => {
    const { host, starts } = startScreen(handlerOf());
    await rowsReady(host);
    click(startButton(host));
    await until(() => expect(host.querySelector('[data-field-error="issues"]')?.textContent).toBe("課題を 1 つ以上選んでください"));
    expect(starts()).toHaveLength(0);
  });

  it("21 件選ぶと「1 回に選べるのは 20 件までです」を出し、確定しない。20 件なら始められる", async () => {
    const { host, starts } = startScreen(handlerOf());
    await rowsReady(host);
    pick(host, 21);
    expect(host.querySelector("[data-selected]")?.textContent).toContain("21");
    click(startButton(host));
    await until(() => expect(host.querySelector('[data-field-error="issues"]')?.textContent).toBe("1 回に選べるのは 20 件までです"));
    expect(starts()).toHaveLength(0);
    click(checkboxes(host).find((b) => b.checked));
    click(startButton(host));
    await until(() => expect(starts()).toHaveLength(1));
    expect((starts()[0]!.item["issues"] as string[]).length).toBe(20);
  });

  it("絞り込みが長すぎる間だけ欄に文言を出し、ほかの欄の文言は残す", async () => {
    const { host } = startScreen(handlerOf());
    await rowsReady(host);
    click(startButton(host));
    await until(() => expect(host.querySelector('[data-field-error="issues"]')).not.toBeNull());
    const input = inputLabeled(host, "絞り込み（題と番号）");
    typeInto(input, "x".repeat(101));
    expect(host.textContent).toContain("絞り込む文字が長すぎます");
    expect(host.querySelector('[data-field-error="issues"]')).not.toBeNull();
    typeInto(input, "x");
    expect(host.textContent).not.toContain("絞り込む文字が長すぎます");
    expect(host.querySelector('[data-field-error="issues"]')).not.toBeNull();
  });

  it("確定すると、選んだ課題とプロジェクトと冪等キーを送り、始めたスプリントの R5 へ移って「始めました」を出す", async () => {
    const { host, starts } = startScreen(handlerOf());
    await rowsReady(host);
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe(`/p/${PROJECT}/sprints/${CREATED}`));
    expect(host.querySelector("[data-path]")?.getAttribute("data-started")).toBe("true");
    expect(starts()[0]!.item).toMatchObject({ project_id: PROJECT, machine_id: MACHINES[0]!["machine_id"], issues: [CANDIDATES[0]!["issue"]] });
    expect(starts()[0]!.item["idempotency_key"]).toEqual(expect.any(String));
    expect(starts()[0]!.item["lanes"]).toBeUndefined();
  });

  it("レーンの計画は選んだ課題のリポジトリごとに出し、付けた順を送る。輪になる順は選べない", async () => {
    const { host, starts } = startScreen(handlerOf());
    await rowsReady(host);
    // 見本の先頭の 2 件は別のリポジトリ
    pick(host, 0);
    const web = host.querySelector<HTMLInputElement>('[data-candidate="acme/web#40"] input')!;
    const ui = host.querySelector<HTMLInputElement>('[data-candidate="acme/ui#41"] input')!;
    click(web);
    click(ui);
    const lanes = [...host.querySelectorAll<HTMLElement>('[data-section="lanes"] [data-lane]')];
    expect(lanes.map((l) => l.dataset["lane"])).toEqual(["acme/web", "acme/ui"]);
    const select = lanes[1]!.querySelector("select")!;
    act(() => {
      select.value = "acme/web";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // acme/ui は acme/web の後なので、acme/web を acme/ui の後には置けない
    const webOptions = [...host.querySelectorAll<HTMLOptionElement>('[data-lane="acme/web"] option')].map((o) => o.value);
    expect(webOptions).toEqual([""]);
    click(startButton(host));
    await until(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]!.item["lanes"]).toEqual([{ repository: "acme/ui", after: ["acme/web"] }]);
  });

  it("実行の場所は手元のマシンで、使える量は使った額と上限額を通貨つきで出す", async () => {
    const { host, calls } = startScreen(handlerOf());
    await rowsReady(host);
    const usage = host.querySelector('[data-section="usage"]')!;
    await until(() => expect(usage.textContent).toContain("$123.45"));
    expect(usage.textContent).toContain("手元のマシン");
    expect(usage.textContent).toContain("$500.00");
    expect(usage.querySelector("select, input")).toBeNull();
    // チームの読み出しはチームの ID で指し、サーバーはチームの席で判定する（プロジェクトの ID では指さない）
    expect(calls.find((c) => c.name === "usage.get")?.item).toEqual({ team_id: TEAM });
  });

  it("枠の projects.list にこのプロジェクトが無ければ、チームの読み出しを送らずに読めないと出す", async () => {
    const { host, calls } = startScreen(handlerOf(), device, true, { ...FRAME, projectTeams: new Map() });
    await rowsReady(host);
    const usage = host.querySelector('[data-section="usage"]')!;
    await until(() => expect(usage.textContent).toContain("読めません"));
    expect(calls.some((c) => c.name === "usage.get")).toBe(false);
  });

  it("使える量が上限に当たっていると、判定の理由と R12 へのリンクを出して「始める」を押せなくする", async () => {
    const { host, starts } = startScreen(handlerOf({ "usage.get": () => ({ ok: true, item: CAPPED }) }));
    await rowsReady(host);
    await until(() => expect(host.querySelector("[data-cap]")?.textContent).toContain("今月の上限額に達しています"));
    expect(host.querySelector("[data-cap] a")?.getAttribute("href")).toBe(`/t/${CAPPED["team_id"] as string}?item=usage`);
    pick(host, 1);
    expect(startButton(host)?.disabled).toBe(true);
    click(startButton(host));
    expect(starts()).toHaveLength(0);
  });

  it("候補が 0 件なら「このプロジェクトに開いている課題がありません」と GitHub の課題へのリンクを出す", async () => {
    const { host } = startScreen(handlerOf({ "issue_candidates.list": () => list([]) }));
    await until(() => expect(host.querySelector('[data-state="empty"]')).not.toBeNull());
    expect(host.querySelector('[data-state="empty"]')?.textContent).toContain("このプロジェクトに開いている課題がありません");
    expect(host.querySelector('[data-state="empty"] a')?.getAttribute("href")).toMatch(/^https:\/\/github\.com\//);
  });

  it("409 credential_rotation_in_progress を受けると理由の文言を出し、確定せずに押し直せる", async () => {
    const { host, starts } = startScreen(handlerOf({ "sprints.create": () => ({ ok: false, status: 409, reason: "credential_rotation_in_progress" }) }));
    await rowsReady(host);
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(host.textContent).toContain("資格情報を差し替えている途中です"));
    expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe("/");
    expect(starts()).toHaveLength(1);
    expect(startButton(host)?.disabled).toBe(false);
  });

  it("始められなくなったことと、セッションの一覧へのリンクを上に出し、409 sprints_retired を受けると新しいセッションへ案内する（#632 の段 2）", async () => {
    const { host } = startScreen(handlerOf({ "sprints.create": () => ({ ok: false, status: 409, reason: "sprints_retired" }) }));
    await rowsReady(host);
    expect(host.querySelector("[data-retired]")?.textContent).toContain("スプリントは始められなくなりました");
    expect(host.querySelector("[data-retired] a")?.getAttribute("href")).toBe("/");
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(host.textContent).toContain("一覧の「新しいセッション」から始めてください"));
  });

  it("上限の 403 を受けると理由と R12 へのリンクを出す", async () => {
    const { host } = startScreen(handlerOf({ "sprints.create": () => ({ ok: false, status: 403, reason: "monthly_cap_reached" }) }));
    await rowsReady(host);
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(host.querySelector("[data-cap]")?.textContent).toContain("今月の上限額に達しています"));
    expect(host.querySelector("[data-cap] a")?.getAttribute("href")).toBe(`/t/${USAGE["team_id"] as string}?item=usage`);
  });

  it("結果の分からない開始は「確かめ直す」を主の操作にして「始める」を出さず、「別のスプリントとして始める」だけが新しいキーで送る", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    const { host, starts } = startScreen(handlerOf({ "sprints.create": () => ({ ok: false, status: 409, reason: "in_progress" }) }));
    await rowsReady(host);
    pick(host, 1);
    click(startButton(host));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await until(() => expect(host.querySelector("[data-left]")).not.toBeNull());
    expect(host.textContent).toContain("確定したかを確かめられませんでした");
    expect(startButton(host)).toBeUndefined();
    const recheck = buttonNamed(host, "確かめ直す")!;
    expect(recheck.closest(".nd-button-box")?.querySelector("button")?.dataset["variant"]).toBe("primary");
    expect(host.querySelector("[data-left] a")?.getAttribute("href")).toBe(`/p/${PROJECT}`);
    const firstKey = starts()[0]!.item["idempotency_key"];
    expect(new Set(starts().map((s) => s.item["idempotency_key"]))).toEqual(new Set([firstKey]));

    click(buttonNamed(host, "別のスプリントとして始める"));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("先の開始が済んでいれば、スプリントが 2 つになります");
    const before = starts().length;
    click(dialogButton(host, "やめる"));
    expect(starts()).toHaveLength(before);
    click(buttonNamed(host, "別のスプリントとして始める"));
    click(dialogButton(host, "別のスプリントとして始める"));
    await until(() => expect(starts().length).toBeGreaterThan(before));
    expect(starts().at(-1)!.item["idempotency_key"]).not.toBe(firstKey);
  });

  it("端末のデータを使えないときは、前の結果を確かめられない旨の確認のダイアログを通してから始める", async () => {
    const { host, starts } = startScreen(handlerOf(), null);
    await rowsReady(host);
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(host.querySelector('[role="dialog"]')).not.toBeNull());
    expect(starts()).toHaveLength(0);
    click(dialogButton(host, "新しく送る"));
    await until(() => expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe(`/p/${PROJECT}/sprints/${CREATED}`));
    expect(starts()).toHaveLength(1);
  });

  it("つながっていないときは候補を出さず「つながると読めます」を出す", async () => {
    const { host, calls } = startScreen(handlerOf(), device, false);
    await until(() => expect(host.querySelector('[data-state="offlineNotCached"]')).not.toBeNull());
    expect(host.querySelector('[data-section="candidates"]')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("候補が見つからなければ「見つからないか、見る権限がありません」を出す", async () => {
    const { host } = startScreen(handlerOf({ "issue_candidates.list": () => ({ ok: false, status: 404, reason: "not_found" }) }));
    await until(() => expect(host.querySelector('[data-state="notFound"]')).not.toBeNull());
  });

  it("境目の見本（長い題・順位の無い候補・上限額の無い月）でも項目を描く", async () => {
    const edge = (candidatesDoc as { edge: { items: Row[] }[] }).edge[0]!.items;
    const noCap = (usageDoc as { edge: { item: Row }[] }).edge.find((r) => r.item["cap"] === null)!.item;
    const { host } = startScreen(handlerOf({ "issue_candidates.list": () => list(edge), "usage.get": () => ({ ok: true, item: noCap }) }));
    await rowsReady(host);
    expect(checkboxes(host)).toHaveLength(1);
    await until(() => expect(host.querySelector('[data-section="usage"]')?.textContent).toContain("上限額なし"));
  });

  it("止めたマシンは選べず、題と選んだマシンを送る。流せるマシンが無ければ登録の画面へのリンクを出す", async () => {
    const { host, starts } = startScreen(handlerOf());
    await rowsReady(host);
    await until(() => expect(inputLabeled(host, "レーンを流すマシン")).not.toBeNull());
    const select = inputLabeled(host, "レーンを流すマシン") as unknown as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(MACHINES.slice(0, 2).map((m) => m["machine_id"]));
    choose(select, MACHINES[1]!["machine_id"] as string);
    typeInto(inputLabeled(host, "スプリントの題（任意）"), "段階 1 を進める");
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]!.item).toMatchObject({ machine_id: MACHINES[1]!["machine_id"], title: "段階 1 を進める" });
    unmountAll();

    const none = startScreen(handlerOf({ "machines.list": () => list([MACHINES[2]!]) }));
    await rowsReady(none.host);
    await until(() => expect(none.host.querySelector('[data-section="machine"] a')?.getAttribute("href")).toBe("/me"));
    pick(none.host, 1);
    click(startButton(none.host));
    await until(() => expect(none.host.querySelector('[data-field-error="machine_id"]')?.textContent).toBe("マシンを選んでください"));
    expect(none.starts()).toHaveLength(0);
  });

  it("使用するチームをオフにしたマシンは、理由を添えて選べない", async () => {
    const [off, on] = [{ ...MACHINES[0]!, enabled_team_ids: [] }, { ...MACHINES[1]!, enabled_team_ids: [TEAM] }];
    const { host, starts } = startScreen(handlerOf({ "machines.list": () => list([off, on]) }));
    await rowsReady(host);
    await until(() => expect(inputLabeled(host, "レーンを流すマシン")).not.toBeNull());
    const select = inputLabeled(host, "レーンを流すマシン") as unknown as HTMLSelectElement;
    expect([...select.options].map((o) => [o.value, o.disabled])).toEqual([[MACHINES[0]!["machine_id"], true], [MACHINES[1]!["machine_id"], false]]);
    expect(select.options[0]!.textContent).toContain("使用するチーム");
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]!.item).toMatchObject({ machine_id: MACHINES[1]!["machine_id"] });
  });

  it("リポジトリとマイルストーンで絞り、絞っても選んだ課題は残る", async () => {
    const { host } = startScreen(handlerOf());
    await rowsReady(host);
    pick(host, 1);
    choose(inputLabeled(host, "絞り込み（リポジトリ）"), "acme/ui");
    expect([...host.querySelectorAll<HTMLElement>("[data-repository]")].map((g) => g.dataset["repository"])).toEqual(["acme/ui"]);
    const milestone = CANDIDATES.find((c) => c["repository"] === "acme/ui" && c["milestone"] !== null)!["milestone"];
    choose(inputLabeled(host, "絞り込み（マイルストーン）"), milestone as string);
    expect(checkboxes(host).map((b) => b.value).sort()).toEqual(
      CANDIDATES.filter((c) => c["repository"] === "acme/ui" && c["milestone"] === milestone)
        .map((c) => c["issue"])
        .sort(),
    );
    expect(host.querySelector("[data-selected]")?.getAttribute("data-selected")).toBe("1");
  });

  it("課題を「<リポジトリ>#<番号>」で足すと選んだ状態で出し、足せない理由を分けて出す（#255）", async () => {
    const extra = { ...CANDIDATES[0]!, issue: "acme/web#900", number: 900, title: "古い課題" };
    const answers: Record<string, unknown> = {
      "acme/web#900": list([extra]),
      "acme/elsewhere#1": { ok: false, status: 409, reason: "repo_not_in_project" },
      "acme/docs#1": { ok: false, status: 409, reason: "issues_unreadable" },
      "acme/web#1": { ok: false, status: 409, reason: "issue_not_open" },
    };
    const { host } = startScreen(handlerOf({ "issue_candidates.list": (item) => (item["issue"] === undefined ? list(CANDIDATES) : answers[item["issue"] as string]) }));
    await rowsReady(host);
    const box = () => host.querySelector<HTMLElement>("[data-add-issue]")!;
    const add = (ref: string) => {
      typeInto(box().querySelector("input"), ref);
      click(buttonNamed(host, "課題を足す"));
    };
    add("900");
    await until(() => expect(box().textContent).toContain("acme/web#12 の形で書いてください"));
    for (const [ref, text] of [
      ["acme/elsewhere#1", "このプロジェクトに登録していないリポジトリです"],
      ["acme/docs#1", "GitHub App がこのリポジトリの課題を読めません"],
      ["acme/web#1", "開いている課題が見つかりません"],
    ] as const) {
      add(ref);
      await until(() => expect(box().textContent).toContain(text));
    }
    add("acme/Web#900");
    await until(() => expect(box().textContent).toContain("今は利用できません"));
    add("acme/web#900");
    await until(() => expect(host.querySelector<HTMLInputElement>('[data-candidate="acme/web#900"] input')?.checked).toBe(true));
  });

  it("候補を 1 つも読めなければ、GitHub App の権限を案内する", async () => {
    const { host } = startScreen(handlerOf({ "issue_candidates.list": () => ({ ok: false, status: 409, reason: "issues_unreadable" }) }));
    await until(() => expect(host.querySelector('[data-reason="issues_unreadable"]')?.textContent).toContain("GitHub App がこのリポジトリの課題を読めません"));
  });

  it.each([
    ["not_machine_owner", 403, "/me"],
    ["repo_not_allowed", 409, "/me"],
    ["ndf_unusable", 409, "/me"],
    ["issue_in_progress", 409, `/p/${PROJECT}`],
  ])("始められない理由 %s は、文と次に開く画面を出す", async (reason, status, href) => {
    const { host } = startScreen(handlerOf({ "sprints.create": () => ({ ok: false, status, reason }) }));
    await rowsReady(host);
    pick(host, 1);
    click(startButton(host));
    await until(() => expect(host.querySelector("[data-start] a")?.getAttribute("href")).toBe(href));
    expect(host.querySelector('[data-start] [role="alert"]')?.textContent).not.toBe("処理できませんでした");
  });
});
