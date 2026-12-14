import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import lanesListDoc from "@nd-factory/contracts/generated/dummy/lanes.list.json";
import progressEventsDoc from "@nd-factory/contracts/generated/dummy/progress_events.list.json";
import sprintsGetDoc from "@nd-factory/contracts/generated/dummy/sprints.get.json";
import sprintsListDoc from "@nd-factory/contracts/generated/dummy/sprints.list.json";
import usageRecordsDoc from "@nd-factory/contracts/generated/dummy/usage_records.list.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { ApprovalsScreen } from "../src/screens/approvals.tsx";
import { SprintDetailScreen } from "../src/screens/sprint-detail.tsx";
import { SprintsScreen } from "../src/screens/sprints.tsx";
import { buttonNamed, click, NOW, render, unmountAll, typeInto } from "./support/render.tsx";

// R3 スプリントの一覧と R5 スプリントの詳細（#28 の受け入れ条件 9・11）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Page = { ok: true; items: Row[]; next_cursor: string | null };
const pageOf = (doc: unknown) => (doc as { normal: Page[] }).normal[0]!;
const SPRINTS = pageOf(sprintsListDoc).items;
const SPRINT = (sprintsGetDoc as { normal: { item: Row }[] }).normal[0]!.item;
const LANES = pageOf(lanesListDoc).items;
const EVENTS = pageOf(progressEventsDoc);
const APPROVALS = pageOf(approvalsListDoc).items;
const USAGE = pageOf(usageRecordsDoc).items;
const PROJECT = SPRINT["project_id"] as string;
const SPRINT_ID = SPRINT["sprint_id"] as string;

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});
const UNAVAILABLE: ApiReply = { ...reply([]), status: 503, result: { ok: false, status: 503, reason: "unavailable" } } as ApiReply;

const ioOf = (device: ScreenDevice | null, online = true): ScreenIo => ({
  online: () => online,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const FRAME = {
  counts: null,
  places: [{ to: `/p/${PROJECT}`, name: "acme-web" }],
  sprintsPath: null,
  projectTeams: null,
  teams: null,
  role: () => "unknown" as const,
};

type Handler = (name: string, item: Row) => unknown;

function clientOf(handler: Handler) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      const out = handler(name, items[0]!);
      return out === UNAVAILABLE ? UNAVAILABLE : reply([out]);
    },
  };
  return { client, calls };
}

const list = (items: Row[], next: string | null = null) => ({ ok: true, items, next_cursor: next });

// R5 の操作ごとの既定の結果
const detailHandler =
  (over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "sprints.get":
        return { ok: true, item: SPRINT };
      case "lanes.list":
        return list(LANES);
      case "progress_events.list":
        return EVENTS;
      case "approvals.list":
        return list(APPROVALS);
      case "usage_records.list":
        return list(USAGE);
      default:
        return { ok: true, item: { sprint_id: SPRINT_ID, state: "canceled", version: 2 } };
    }
  };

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

function sprintsScreen(handler: Handler) {
  const { client, calls } = clientOf(handler);
  const view = render(
    <SprintsScreen client={client as RouteClient<"R3">} io={ioOf(null)} role="unknown" frame={FRAME} self={null} params={{ projectId: PROJECT }} />,
  );
  return { ...view, calls };
}

function detailScreen(handler: Handler, device: ScreenDevice | null = null, online = true) {
  const { client, calls } = clientOf(handler);
  const view = render(
    <SprintDetailScreen
      client={client as RouteClient<"R5">}
      io={ioOf(device, online)}
      role="unknown"
      frame={FRAME}
      self={null}
      params={{ projectId: PROJECT, sprintId: SPRINT_ID }}
    />,
  );
  return { ...view, calls };
}

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

// 端末のデータを使える口。送信中の記録を置けるので、確認のダイアログを通さずに送れる
const deviceFor = () =>
  ({
    takeRejection: () => null,
    begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
    apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
    readSnapshot: async () => ({ kind: "none" }),
    pendingOf: async () => null,
    watch: () => () => {},
    records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
    subscribe: () => () => {},
  }) as unknown as ScreenDevice;

const rowsReady = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="rows"]')).not.toBeNull());

describe("スプリントの一覧（R3）", () => {
  const handler: Handler = (name) =>
    name === "projects.get" ? { ok: true, item: { project_id: PROJECT, team_id: "team_x", name: "acme-web", version: 1 } } : list(SPRINTS);

  it("このプロジェクトのスプリントの行に、題・状態のバッジ・時刻を出し、行は詳細へ、「始める」は開始の画面へ移る", async () => {
    const { host, calls } = sprintsScreen(handler);
    await rowsReady(host);
    const rows = [...host.querySelectorAll<HTMLElement>("[data-row]")];
    const own = SPRINTS.filter((s) => s["project_id"] === PROJECT);
    expect(rows.map((r) => r.dataset["row"])).toEqual(own.map((s) => s["sprint_id"]));
    const first = rows[0]!;
    expect(first.textContent).toContain(own[0]!["title"] as string);
    expect(first.querySelector(".nd-badge")?.textContent).toContain("動いている");
    expect(first.querySelector("time")?.getAttribute("datetime")).toBe(own[0]!["started_at"]);
    expect(first.querySelector("a")?.getAttribute("href")).toBe(`/p/${PROJECT}/sprints/${own[0]!["sprint_id"]}`);
    expect(host.querySelector("[data-start]")?.getAttribute("href")).toBe(`/p/${PROJECT}/start`);
    expect(host.querySelector("header")?.textContent).toContain("acme-web");
    expect(calls.find((c) => c.name === "sprints.list")?.item).toEqual({ project_ids: [PROJECT] });
  });

  it("スプリントが 0 件なら、空の状態と「始める」へのリンクを出す", async () => {
    const { host } = sprintsScreen((name) => (name === "projects.get" ? handler(name, {}) : list([])));
    await until(() => expect(host.querySelector('[data-state="empty"]')).not.toBeNull());
    expect(host.querySelector('[data-state="empty"] a')?.getAttribute("href")).toBe(`/p/${PROJECT}/start`);
  });

  it("プロジェクトが見つからなければ、一覧を出さずに「見つからないか、見る権限がありません」を出す", async () => {
    const { host } = sprintsScreen((name) => (name === "projects.get" ? { ok: false, status: 404, reason: "not_found" } : list(SPRINTS)));
    await until(() => expect(host.querySelector('[data-state="notFound"]')).not.toBeNull());
    expect(host.querySelector("[data-row]")).toBeNull();
  });
});

describe("スプリントの詳細（R5）", () => {
  it("見出しに題・状態・プロジェクト・始めた人・実行の場所・通貨つきの費用を出す", async () => {
    const { host } = detailScreen(detailHandler());
    await rowsReady(host);
    const heading = host.querySelector<HTMLElement>("[data-heading]")!;
    expect(heading.querySelector("h2")?.textContent).toBe(SPRINT["title"]);
    expect(heading.textContent).toContain("動いている");
    expect(heading.textContent).toContain("acme-web");
    expect(heading.textContent).toContain(SPRINT["started_by_name"] as string);
    expect(heading.textContent).toContain("手元のマシン");
    expect(heading.textContent).not.toContain("推論の手段");
    await until(() => expect(heading.textContent).toContain("$3.05"));
  });

  it("人を待つものは、このスプリントの承認の依頼だけを待ち始めた古い順に出す", async () => {
    const { host, calls } = detailScreen(detailHandler());
    await rowsReady(host);
    const own = APPROVALS
      .filter((r) => r["sprint_id"] === SPRINT_ID && r["state"] === "waiting")
      .sort((a, b) => Date.parse(a["waiting_since"] as string) - Date.parse(b["waiting_since"] as string));
    await until(() => expect(host.querySelectorAll('[data-section="waiting"] [data-row]')).toHaveLength(own.length));
    const ids = [...host.querySelectorAll<HTMLElement>('[data-section="waiting"] [data-row]')].map((r) => r.dataset["row"]);
    expect(ids).toEqual(own.map((r) => r["approval_id"]));
    expect(calls.find((c) => c.name === "approvals.list")?.item).toEqual({ state: "waiting", project_ids: [PROJECT], sprint_id: SPRINT_ID });
  });

  it("レーンはリポジトリごとに状態・待つレーン・課題ごとの状態・PR・残った条件・止まった理由を出す", async () => {
    const { host } = detailScreen(detailHandler());
    await rowsReady(host);
    const lanes = [...host.querySelectorAll<HTMLElement>("[data-lane]")];
    expect(lanes).toHaveLength(LANES.length);
    const waiting = LANES.find((l) => (l["after"] as string[]).length > 0)!;
    const shown = host.querySelector<HTMLElement>(`[data-lane="${waiting["lane_id"] as string}"]`)!;
    const awaited = LANES.find((l) => l["lane_id"] === (waiting["after"] as string[])[0])!;
    expect(shown.querySelector("[data-after]")?.textContent).toContain(awaited["repository"] as string);
    const issue = (ref: string) => host.querySelector<HTMLElement>(`[data-issue="${ref}"]`)!;
    expect(issue("acme/web#12").querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/web/pull/14");
    expect(issue("acme/web#12").textContent).toContain("費用の参考 $1.25");
    expect(issue("acme/docs#3").querySelector("[data-unmet]")?.textContent).toContain("実機で確かめる");
    expect(issue("acme/api#9").textContent).toContain("NDF が止まりました");
    expect(issue("acme/api#9").querySelector("[data-stop-text]")?.textContent).toBe("レビューの指摘が残った");
  });

  it("マシンとつながらない・読めない進みは、状態を変えずに添える", async () => {
    const odd = { ...LANES[0]!, offline_since: "2026-01-02T01:00:00.000Z", status_unreadable: true, issues: [{ ...(LANES[0]!["issues"] as Row[])[0]!, unreadable: "paused_by_moon" }] };
    const { host } = detailScreen(detailHandler({ "lanes.list": () => list([odd]) }));
    await rowsReady(host);
    const lane = host.querySelector<HTMLElement>("[data-lane]")!;
    expect(lane.querySelector(".nd-badge")?.textContent).toContain("動いている");
    expect(lane.querySelector("[data-offline] time")?.getAttribute("datetime")).toBe("2026-01-02T01:00:00.000Z");
    expect(lane.textContent).toContain("最後に読めた状態を出しています");
    expect(lane.textContent).toContain("paused_by_moon");
  });

  it("止まったレーンの「続きから流す」は、レーンの版を添えて 1 回送る。持ち主でなければ出さない", async () => {
    const stopped = LANES.find((l) => l["state"] === "stopped")!;
    const { host, calls } = detailScreen(detailHandler({ "lanes.resume": () => ({ ok: true, item: { lane_id: stopped["lane_id"], state: "waiting", version: 2 } }) }), deviceFor());
    await rowsReady(host);
    click(buttonNamed(host, "続きから流す"));
    await until(() => expect(host.textContent).toContain("続きから流します"));
    const sent = calls.filter((c) => c.name === "lanes.resume");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.item).toMatchObject({ project_id: PROJECT, sprint_id: SPRINT_ID, lane_id: stopped["lane_id"], version: stopped["version"] });
    unmountAll();
    const other = detailScreen(detailHandler({ "lanes.list": () => list([{ ...stopped, can_resume: false }]) }));
    await rowsReady(other.host);
    expect(buttonNamed(other.host, "続きから流す")).toBeUndefined();
    expect(other.host.textContent).toContain("マシンの持ち主が、続きから流せます");
  });

  it("進捗の事象は新しい順の 50 件を出し、「古い事象を読む」で続きを末尾に足す", async () => {
    const older = EVENTS.items.slice(0, 3).map((e, i) => ({ ...e, seq: 10 - i, occurred_at: `2026-01-01T0${i}:00:00.000Z` }));
    const { host, calls } = detailScreen(detailHandler({ "progress_events.list": (item) => (item["cursor"] === undefined ? EVENTS : list(older)) }));
    await rowsReady(host);
    expect(host.querySelectorAll("[data-event]")).toHaveLength(50);
    expect(calls.find((c) => c.name === "progress_events.list")?.item).toEqual({ project_ids: [PROJECT], sprint_id: SPRINT_ID, limit: 50 });
    click(buttonNamed(host, "古い事象を読む"));
    await until(() => expect(host.querySelectorAll("[data-event]")).toHaveLength(53));
    expect(calls.filter((c) => c.name === "progress_events.list").at(-1)?.item).toEqual({ project_ids: [PROJECT], sprint_id: SPRINT_ID, limit: 50, cursor: EVENTS.next_cursor });
    const last = [...host.querySelectorAll("[data-event] time")].at(-1)?.getAttribute("datetime");
    expect(last).toBe(older.at(-1)!.occurred_at);
    expect(buttonNamed(host, "古い事象を読む")).toBeUndefined();
  });

  it("「取り消す」は取り消すレーンの数と取り消せないことを確認のダイアログで出し、確定するまで送らない", async () => {
    const { host, calls } = detailScreen(detailHandler());
    await rowsReady(host);
    const cancels = () => calls.filter((c) => c.name === "sprints.cancel");
    click(buttonNamed(host, "取り消す"));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const stopping = LANES.filter((l) => !["finished", "failed", "canceled"].includes(l["state"] as string)).length;
    expect(dialog.textContent).toContain(`${stopping} 本のレーンを取り消します`);
    expect(dialog.textContent).toContain("動いているレーンは、マシンで止まってから取り消しになります");
    expect(dialog.textContent).toContain("元に戻せません");
    expect(cancels()).toHaveLength(0);
    click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "やめる"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(cancels()).toHaveLength(0);
    click(buttonNamed(host, "取り消す"));
    click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "取り消す"));
    await until(() => expect(cancels()).toHaveLength(1));
    expect(cancels()[0]!.item).toMatchObject({ sprint_id: SPRINT_ID, version: SPRINT["version"] });
    expect(cancels()[0]!.item["idempotency_key"]).toEqual(expect.any(String));
    await until(() => expect(host.textContent).toContain("取り消しを受け付けました"));
  });

  it("動いているレーンの取り消しを待つ間は「取り消しています」と示し、もう一度は押せない。つなぐコマンドは動いている課題に出す（#576）", async () => {
    const { host } = detailScreen(detailHandler({ "lanes.list": () => list([{ ...LANES[0]!, canceling: true }]) }));
    await rowsReady(host);
    expect(host.querySelector("[data-canceling]")?.textContent).toBe("取り消しています。マシンで止まるのを待っています");
    expect(buttonNamed(host, "取り消す")?.disabled).toBe(true);
    expect(host.querySelector("[data-attach] code")?.textContent).toBe("tmux -L ndf attach -t acme-web");
  });

  it.each([
    { over: { stop_reason: "login_required", stop_config_dir: "/home/acme/.claude" }, guide: "マシンでログインしてから", selector: "[data-config-dir] code", value: "/home/acme/.claude" },
    { over: { stop_reason: "account_limit", stop_resets_at: "2026-01-02T05:00:00.000Z" }, guide: "枠が戻ってから", selector: "[data-resets-at] time", value: null },
    { over: { stop_reason: "input_wait", attach: "tmux -L acme attach" }, guide: "マシンの端末でつないで答えてください", selector: "[data-attach] code", value: "tmux -L acme attach" },
    { over: { stop_reason: "relaunch_limit" }, guide: "起動し直しの回数の上限に達しました", selector: "[data-stop-text]", value: "NDF の理由の文" },
    // 知らない種類
    { over: { stop_reason: "run_stopped" }, guide: "NDF が止まりました", selector: "[data-stop-text]", value: "NDF の理由の文" },
  ])("止まった理由 $over.stop_reason ごとに、次にすることを案内する（#605）", async ({ over, guide, selector, value }) => {
    const stopped = LANES.find((l) => l["state"] === "stopped")!;
    const issue = { ...(stopped["issues"] as Record<string, unknown>[])[0], stop_text: "NDF の理由の文", ...over };
    const { host } = detailScreen(detailHandler({ "lanes.list": () => list([{ ...stopped, stop_reason: over.stop_reason, issues: [issue] }]) }));
    await rowsReady(host);
    const row = host.querySelector("[data-issue]");
    expect(row?.textContent).toContain(guide);
    const shown = row?.querySelector(selector);
    expect(shown).not.toBeNull();
    if (value !== null) expect(shown?.textContent).toBe(value);
    expect(row?.querySelectorAll("[data-config-dir], [data-resets-at], [data-attach]")).toHaveLength(selector === "[data-stop-text]" ? 0 : 1);
    expect(row?.querySelector("[data-stop-text]")?.textContent).toBe("NDF の理由の文");
  });

  it("もう終わっていた（409 state_mismatch）ら、その旨を出して読み直す", async () => {
    let reads = 0;
    const { host } = detailScreen(
      detailHandler({
        "sprints.cancel": () => ({ ok: false, status: 409, reason: "state_mismatch" }),
        "sprints.get": () => ({ ok: true, item: reads++ === 0 ? SPRINT : { ...SPRINT, state: "finished", version: 2 } }),
      }),
    );
    await rowsReady(host);
    click(buttonNamed(host, "取り消す"));
    click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "取り消す"));
    await until(() => expect(host.textContent).toContain("このスプリントはもう終わっています"));
    await until(() => expect(host.querySelector("[data-heading]")?.textContent).toContain("終わった"));
    expect(buttonNamed(host, "取り消す")).toBeUndefined();
  });

  it("取り消す理由が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = detailScreen(detailHandler());
    await rowsReady(host);
    click(buttonNamed(host, "取り消す"));
    typeInto(host.querySelector('[role="dialog"] textarea'), "x".repeat(10_001));
    click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "取り消す"));
    await until(() => expect(host.querySelector('[role="dialog"]')?.textContent).toContain("理由が長すぎます"));
    expect(calls.filter((c) => c.name === "sprints.cancel")).toHaveLength(0);
  });

  it("つながっていないときの取り消しは確定待ちに置き、バッジと期限と取り下げを出す", async () => {
    let current: { answerTag: string; deadline: string } | null = null;
    const listeners = new Set<() => void>();
    const press = vi.fn(async () => {
      current = { answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" };
      for (const l of listeners) l();
      return "tag-1";
    });
    const value = { "sprints.get": SPRINT, "lanes.list": LANES, "progress_events.list": EVENTS.items };
    const device = {
      takeRejection: () => null,
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
      readSnapshot: async (kind: string) => (kind === "sprint" ? { kind: "value", value, receivedAt: NOW, generation: 0 } : { kind: "none" }),
      press,
      withdraw: async () => "removed",
      pendingOf: async () => current,
      watch: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host, calls } = detailScreen(detailHandler(), device, false);
    await until(() => expect(buttonNamed(host, "取り消す")).toBeDefined());
    expect(host.querySelector("[data-cost-unread]")).not.toBeNull();
    click(buttonNamed(host, "取り消す"));
    click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "取り消す"));
    await until(() => expect(host.textContent).toContain("つながってから確定"));
    expect(press).toHaveBeenCalledWith(expect.objectContaining({ operation: "sprints.cancel", targetId: SPRINT_ID, check: { version: SPRINT["version"] } }));
    expect(host.textContent).toContain("期限");
    expect(buttonNamed(host, "取り下げる")).toBeDefined();
    expect(calls.filter((c) => c.name === "sprints.cancel")).toHaveLength(0);
  });

  it.each([
    ["held", async () => "held"],
    ["失敗", async () => Promise.reject(new Error("作り物の失敗"))],
  ])("取り消しの確定待ちの取り下げの結果が %s なら、確定したか分からないことを出して読み直す", async (_result, withdraw) => {
    const device = {
      takeRejection: () => null,
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
      readSnapshot: async () => ({ kind: "none" }),
      withdraw,
      pendingOf: async () => ({ answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" }),
      watch: () => () => {},
      records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host, calls } = detailScreen(detailHandler(), device);
    await until(() => expect(buttonNamed(host, "取り下げる")).toBeDefined());
    const reads = () => calls.filter((c) => c.name === "sprints.get").length;
    const before = reads();
    click(buttonNamed(host, "取り下げる"));
    await until(() => {
      expect(host.textContent).toContain("送った操作が確定したかは分かりません");
      expect(reads()).toBeGreaterThan(before);
    });
  });

  it("費用の記録を読めなければ、費用の欄だけを「読めませんでした」にする", async () => {
    const { host } = detailScreen(detailHandler({ "usage_records.list": () => UNAVAILABLE }));
    await rowsReady(host);
    await until(() => expect(host.querySelector("[data-cost-unread]")?.textContent).toBe("読めませんでした"));
    expect(host.querySelectorAll("[data-lane]")).toHaveLength(LANES.length);
  });

  it("スプリントが見つからなければ「見つからないか、見る権限がありません」を出す", async () => {
    const { host } = detailScreen(detailHandler({ "sprints.get": () => ({ ok: false, status: 404, reason: "not_found" }) }));
    await until(() => expect(host.querySelector('[data-state="notFound"]')).not.toBeNull());
  });
});

describe("スプリントの詳細（R5）の読み出しの状態の出し分け", () => {
  // 写しだけを返す端末のデータ。apply の結果で保留を作る
  const deviceOf = (snapshot: unknown, applied: "shown" | "held" = "shown") =>
    ({
      takeRejection: () => null,
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (applied === "shown" && show(), applied),
      readSnapshot: async (kind: string) =>
        kind === "sprint" && snapshot !== null ? { kind: "value", value: snapshot, receivedAt: NOW, generation: 0 } : { kind: "none" },
      pendingOf: async () => null,
      watch: () => () => {},
      subscribe: () => () => {},
    }) as unknown as ScreenDevice;
  const CACHED = { "sprints.get": SPRINT, "lanes.list": LANES, "progress_events.list": EVENTS.items };

  const stateOf = (host: HTMLElement, state: string) => host.querySelector<HTMLElement>(`[data-state="${state}"]`);
  const expectOnly = (host: HTMLElement, state: string) => {
    expect(host.querySelector("header")).not.toBeNull();
    expect(stateOf(host, state)).not.toBeNull();
    expect(stateOf(host, "rows")).toBeNull();
    expect(host.querySelector("[data-heading]")).toBeNull();
  };

  it("読み終わるまでは読み込み中だけを出す", async () => {
    const { host } = detailScreen(detailHandler());
    expectOnly(host, "loading");
    await rowsReady(host);
    expect(stateOf(host, "loading")).toBeNull();
  });

  it("読めなければ理由 unavailable のエラーを出し、再試行で読み直す", async () => {
    let reads = 0;
    const { host } = detailScreen(detailHandler({ "sprints.get": () => (reads++ === 0 ? UNAVAILABLE : { ok: true, item: SPRINT }) }));
    await until(() => expect(stateOf(host, "error")).not.toBeNull());
    expectOnly(host, "error");
    expect(stateOf(host, "error")?.dataset["reason"]).toBe("unavailable");
    click(stateOf(host, "error")?.querySelector("button"));
    await rowsReady(host);
    expect(stateOf(host, "error")).toBeNull();
  });

  it("見つからなければ、中身を出さずに「/」へのリンクつきの見つからない状態を出す", async () => {
    const { host } = detailScreen(detailHandler({ "sprints.get": () => ({ ok: false, status: 404, reason: "not_found" }) }));
    await until(() => expect(stateOf(host, "notFound")).not.toBeNull());
    expectOnly(host, "notFound");
    expect(stateOf(host, "notFound")?.querySelector("a")?.getAttribute("href")).toBe("/");
  });

  it("保留になったら、見つからない状態を出す", async () => {
    const { host } = detailScreen(detailHandler(), deviceOf(null, "held"));
    await until(() => expect(stateOf(host, "notFound")).not.toBeNull());
    expectOnly(host, "notFound");
  });

  it.each([
    ["端末のデータが無い", null],
    ["写しが無い", deviceOf(null)],
    ["写しにスプリントが無い", deviceOf({ "lanes.list": LANES })],
  ])("つながっていなくて%sなら、「/」へのリンクつきの写し無しの状態を出す", async (_name, device) => {
    const { host, calls } = detailScreen(detailHandler(), device, false);
    await until(() => expect(stateOf(host, "offlineNotCached")).not.toBeNull());
    expectOnly(host, "offlineNotCached");
    expect(stateOf(host, "offlineNotCached")?.querySelector("a")?.getAttribute("href")).toBe("/");
    expect(calls.filter((c) => c.name === "sprints.get")).toHaveLength(0);
  });

  it("つながっていなくても写しがあれば中身を出し、読み直せなかった知らせは出さない", async () => {
    const { host } = detailScreen(detailHandler(), deviceOf(CACHED), false);
    await rowsReady(host);
    expect(host.querySelector("[data-heading] h2")?.textContent).toBe(SPRINT["title"]);
    expect(host.textContent).not.toContain("読み直せませんでした");
  });

  it("読み直しに失敗したら写しの中身を残し、中身の上に読み直せなかった知らせを出す", async () => {
    const { host } = detailScreen(detailHandler({ "sprints.get": () => UNAVAILABLE }), deviceOf(CACHED));
    await until(() => expect(host.textContent).toContain("読み直せませんでした"));
    const notice = [...host.querySelectorAll('[role="status"]')].find((e) => e.textContent?.includes("読み直せませんでした"))!;
    const rows = stateOf(host, "rows")!;
    expect(notice.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stateOf(host, "error")).toBeNull();
  });
});

describe("スプリントの詳細（R5）と、端末に残った写しの形", () => {
  const WAITING = APPROVALS.filter((r) => r["sprint_id"] === SPRINT_ID && r["state"] === "waiting");
  const DETAIL = { "sprints.get": SPRINT, "lanes.list": LANES, "progress_events.list": EVENTS.items };
  // 読み直しの結果を置ける端末のデータ。stored は「種類/対象の ID」ごとの写しの値
  const storing = (stored: Map<string, unknown>) =>
    ({
      ...deviceFor(),
      pending: async () => [],
      apply: async (_t: unknown, read: { snapshots: { kind: string; targetId: string; value: unknown }[] }, _p: unknown, show: () => void) => {
        for (const s of read.snapshots) stored.set(`${s.kind}/${s.targetId}`, s.value);
        show();
        return "shown";
      },
      readSnapshot: async (kind: string, targetId: string) => {
        const key = `${kind}/${targetId}`;
        return stored.has(key) ? { kind: "value", value: stored.get(key), receivedAt: NOW, generation: 0 } : { kind: "none" };
      },
    }) as unknown as ScreenDevice;
  const waitingRows = (host: HTMLElement) => host.querySelectorAll('[data-section="waiting"] [data-row]');
  const WAITING_KEY = `approvals-list/sprint:${SPRINT_ID}`;

  it("待ちの写しが #8 より前の組の形（approvals.list と questions.list）で残っていても、使わずに読み直す（#584）", async () => {
    const stored = new Map<string, unknown>([
      [`sprint/${SPRINT_ID}`, DETAIL],
      [WAITING_KEY, { "approvals.list": WAITING, "questions.list": [] }],
    ]);
    const { host } = detailScreen(detailHandler(), storing(stored));
    await rowsReady(host);
    await until(() => expect(waitingRows(host)).toHaveLength(WAITING.length));
    // 写しは今の形に置き換わる
    expect(Array.isArray(stored.get(WAITING_KEY))).toBe(true);
  });

  it("形の違う写しは、つながっていないときも、読み直しに失敗したときも使わない", async () => {
    const old = () =>
      new Map<string, unknown>([
        [`sprint/${SPRINT_ID}`, DETAIL],
        [WAITING_KEY, { "approvals.list": WAITING }],
      ]);
    for (const [handler, online] of [[detailHandler(), false], [detailHandler({ "approvals.list": () => UNAVAILABLE }), true]] as const) {
      const { host } = detailScreen(handler, storing(old()), online);
      await rowsReady(host);
      await until(() => expect(host.querySelector('[data-section="waiting"]')).not.toBeNull());
      expect(waitingRows(host)).toHaveLength(0);
      expect(host.querySelectorAll("[data-lane]")).toHaveLength(LANES.length);
    }
  });

  it("始めた後の詳細を開き直しても、自分が置いた写しから出して落ちない", async () => {
    const stored = new Map<string, unknown>();
    const lanes = LANES.map((l) => ({ ...l, state: "assigned" }));
    const handler = detailHandler({ "lanes.list": () => list(lanes) });
    for (let i = 0; i < 2; i++) {
      const { host } = detailScreen(handler, storing(stored));
      await rowsReady(host);
      await until(() => expect(waitingRows(host)).toHaveLength(WAITING.length));
      expect(host.querySelectorAll("[data-lane]")).toHaveLength(LANES.length);
    }
    expect([...stored.keys()].sort()).toEqual([WAITING_KEY, `sprint/${SPRINT_ID}`].sort());
  });

  it("先に承認待ちの一覧（R16）を開いて写しを置いた後でも、正しく出す", async () => {
    const stored = new Map<string, unknown>();
    const { client } = clientOf((name) =>
      name === "approvals.list" ? list(APPROVALS.filter((r) => r["project_id"] === PROJECT)) : list([]),
    );
    const first = render(
      <ApprovalsScreen
        client={client as RouteClient<"R16">}
        io={ioOf(storing(stored))}
        role="unknown"
        frame={FRAME}
        self={null}
        params={{}}
        projects={async () => ({ kind: "ok", items: [{ project_id: PROJECT, name: "acme-web" }] }) as never}
      />,
    );
    await until(() => expect(first.host.querySelector("[data-row]")).not.toBeNull());
    expect(stored.get(`approvals-list/waiting:${PROJECT}`)).toMatchObject({ "stopped_issues.list": [] });
    const { host } = detailScreen(detailHandler(), storing(stored));
    await rowsReady(host);
    await until(() => expect(waitingRows(host)).toHaveLength(WAITING.length));
  });

  it("1 つの欄を描けなくても、ほかの欄は出し、その欄の「もう一度」で読み直せば戻る", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    let broken = true;
    const { host } = detailScreen(detailHandler({ "lanes.list": () => list(broken ? LANES.map((l) => ({ ...l, issues: undefined })) : LANES) }));
    await rowsReady(host);
    expect(host.querySelector("[data-heading] h2")?.textContent).toBe(SPRINT["title"]);
    expect(host.querySelectorAll("[data-event]").length).toBeGreaterThan(0);
    const failed = host.querySelector('[data-state="error"]');
    expect(failed).not.toBeNull();
    broken = false;
    click(failed?.querySelector("button"));
    await until(() => expect(host.querySelectorAll("[data-lane]")).toHaveLength(LANES.length));
    expect(host.querySelector('[data-state="error"]')).toBeNull();
    quiet.mockRestore();
  });
});

describe("スプリントの一覧（R3）の本文の出し分けと「始める」のリンク", () => {
  const PROJECT_ITEM = { project_id: PROJECT, team_id: "team_x", name: "acme-web", version: 1 };
  const NOT_FOUND = { ok: false, status: 404, reason: "not_found" };
  const START = `/p/${PROJECT}/start`;
  const handlerOf =
    (sprints: () => unknown = () => list(SPRINTS), project: () => unknown = () => ({ ok: true, item: PROJECT_ITEM })): Handler =>
    (name) =>
      name === "projects.get" ? project() : sprints();

  // 一覧の写しだけを返す端末のデータ。apply の結果は、写しを持つ一覧と写しを持たないプロジェクトで分ける
  const deviceOf = (rows: Row[] | null, listApplied: "shown" | "held" = "shown", projectApplied: "shown" | "held" = "shown") =>
    ({
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, read: { snapshots: unknown[] }, _p: unknown, show: () => void) => {
        const result = read.snapshots.length > 0 ? listApplied : projectApplied;
        if (result === "shown") show();
        return result;
      },
      readSnapshot: async () => (rows === null ? { kind: "none" } : { kind: "value", value: rows, receivedAt: NOW, generation: 0 }),
      subscribe: () => () => {},
    }) as unknown as ScreenDevice;

  function screen(handler: Handler, device: ScreenDevice | null = null, online = true) {
    const { client, calls } = clientOf(handler);
    const view = render(
      <SprintsScreen client={client as RouteClient<"R3">} io={ioOf(device, online)} role="unknown" frame={FRAME} self={null} params={{ projectId: PROJECT }} />,
    );
    return { ...view, calls };
  }

  const stateOf = (host: HTMLElement, state: string) => host.querySelector<HTMLElement>(`[data-state="${state}"]`);
  // 本文は 1 つの状態だけで、見出しの「始める」はどの状態でも出る
  const expectOnly = (host: HTMLElement, state: string) => {
    expect([...host.querySelectorAll<HTMLElement>("[data-state]")].map((e) => e.dataset["state"])).toEqual([state]);
    const start = host.querySelector<HTMLAnchorElement>("header a[data-start]")!;
    expect(start.getAttribute("href")).toBe(START);
    expect(start.className).toBe("nd-link-block");
    expect(start.textContent).toBe("スプリントを始める");
  };
  const shows = async (host: HTMLElement, state: string) => {
    await until(() => expect(stateOf(host, state)).not.toBeNull());
    expectOnly(host, state);
  };

  it("読み終わるまでは読み込み中を出す", async () => {
    const { host } = screen(handlerOf());
    expectOnly(host, "loading");
    await shows(host, "rows");
  });

  it("0 件なら、説明の文と「始める」のリンクを出し、本文のリンクには data-start を付けない", async () => {
    const { host } = screen(handlerOf(() => list([])));
    await shows(host, "empty");
    const empty = stateOf(host, "empty")!;
    expect(empty.tagName).toBe("SECTION");
    expect(empty.className).toBe("nd-empty");
    expect(empty.querySelector("p")?.textContent).toBe("このプロジェクトのスプリントはまだありません");
    const link = empty.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(START);
    expect(link.className).toBe("nd-link-block");
    expect(link.textContent).toBe("スプリントを始める");
    expect(link.hasAttribute("data-start")).toBe(false);
    expect(host.querySelectorAll("[data-start]")).toHaveLength(1);
  });

  it("一覧を読めなければ理由 unavailable のエラーを出し、再試行で読み直す", async () => {
    let reads = 0;
    const { host } = screen(handlerOf(() => (reads++ === 0 ? UNAVAILABLE : list(SPRINTS))));
    await shows(host, "error");
    expect(stateOf(host, "error")?.dataset["reason"]).toBe("unavailable");
    click(stateOf(host, "error")?.querySelector("button"));
    await shows(host, "rows");
  });

  it.each([
    ["一覧が見つからない", handlerOf(() => NOT_FOUND), null],
    ["一覧が保留", handlerOf(), deviceOf(null, "held")],
    ["プロジェクトが保留", handlerOf(), deviceOf(null, "shown", "held")],
    // プロジェクトの 404 は一覧のエラーより先に見る
    ["プロジェクトが見つからず一覧がエラー", handlerOf(() => UNAVAILABLE, () => NOT_FOUND), null],
  ])("%sなら、「/」へのリンクつきの見つからない状態を出す", async (_name, handler, device) => {
    const { host } = screen(handler, device);
    await shows(host, "notFound");
    expect(stateOf(host, "notFound")?.querySelector("a")?.getAttribute("href")).toBe("/");
  });

  it.each([
    ["端末のデータが無い", null],
    ["写しが無い", deviceOf(null)],
  ])("つながっていなくて%sなら、写し無しの状態を出す", async (_name, device) => {
    const { host, calls } = screen(handlerOf(), device, false);
    await shows(host, "offlineNotCached");
    expect(stateOf(host, "offlineNotCached")?.querySelector("a")?.getAttribute("href")).toBe("/");
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["行がある", "rows", SPRINTS],
    ["0 件の", "empty", []],
  ])("つながっていなくて%s写しがあれば中身（%s）を出し、名前は場所の一覧から出す", async (_name, state, rows) => {
    const { host, calls } = screen(handlerOf(), deviceOf(rows as Row[]), false);
    await shows(host, state);
    expect(host.querySelector("header .nd-note")?.textContent).toBe("acme-web");
    expect(calls).toHaveLength(0);
  });

  it("読み直しに失敗したら写しの行を残し、行の上に読み直せなかった知らせを出す", async () => {
    const { host } = screen(handlerOf(() => UNAVAILABLE), deviceOf(SPRINTS));
    await until(() => expect(host.textContent).toContain("読み直せませんでした"));
    expectOnly(host, "rows");
    const notice = [...host.querySelectorAll('[role="status"]')].find((e) => e.textContent?.includes("読み直せませんでした"))!;
    expect(notice.compareDocumentPosition(stateOf(host, "rows")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
