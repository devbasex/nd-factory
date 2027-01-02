// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import type { CarryList } from "../src/screens/local/editor-files-link.ts";
import { NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { ControlButtons, ControlNotices, useSessionControl } from "../src/screens/local/session-control.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { LeftDelete } from "../src/screens/local/session-left.tsx";
import { click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 別の PC で再開する操作と、元の PC に残る分の削除（#2250・#2293・#2388。docs/nd-factory/session-move.md の「フロント」）。
// PC から中継で受け取る一覧は、受け取る関数を差し替えて渡す。中継の本物の道は e2e（session-move.spec.ts）、ページの移動は session-app.test.tsx で確かめる

const { readOmitted } = vi.hoisted(() => ({ readOmitted: vi.fn<() => Promise<CarryList | null>>() }));
vi.mock("../src/screens/local/session-move-omitted.ts", () => ({ readOmitted }));

type Row = Record<string, unknown>;
type ContainerRow = ListRow<"session_containers.list">;

const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const OFFICE = id("mch", "e201");
const HOME = id("mch", "e202");
const SES = id("ses", "e410");
const PROJECT = id("prj", "a101");
const TEAM = id("team", "a001");
const AT_OFFICE = { machine_id: OFFICE, session_id: SES };
const LEFT: CarryList["omitted"] = [
  { path: "web/.env.local", bytes: 812, reason: "ignored" },
  { path: "web/tmp/dump.sql", bytes: 180 * 1024 ** 2, reason: "file_limit" },
];

const machine = (machine_id: string, name: string, over: Row = {}): Row => ({ machine_id, name, state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], session_move: true, handoff: true, ...over });
const office = (over: Row = {}) => machine(OFFICE, "会社の MacBook", over);
const home = (over: Row = {}) => machine(HOME, "家の Mac mini", over);
const container = (over: Row = {}): Row => ({
  ...AT_OFFICE, project_id: PROJECT, repository: "acme/web", branch: null, name: "ログインの改善", short_id: 12, state: "stopped", step: null, problem: null, unsaved: null, consultation: null,
  carry: { expires_at: "2099-01-05T09:42:00.000Z", recipients: [HOME], omitted: 3 }, created_at: "2026-01-02T23:00:00.000Z", updated_at: "2026-01-02T23:59:00.000Z", ...over,
});
const target = (over: Row): Row => container({ machine_id: HOME, carry: undefined, ...over });
const feedOf = (containers: Row[], machines: Row[] = [office(), home()]): SessionFeed =>
  ({ ...NO_FEED, kind: "ready", projectsRead: "read", followsMoves: true, machines, containers, projects: [{ project_id: PROJECT, team_id: TEAM, name: "acme-web" }], repositories: [{ project_id: PROJECT, github_repo: "acme/web", primary: true }] }) as unknown as SessionFeed;

const READY = ["claude", "github"].map((kind) => ({ kind, name: null, state: "ready", usage_percent: null, resets_at: null }));
function world({ handoffs = [], auths = READY }: { handoffs?: Row[]; auths?: Row[] } = {}) {
  const accepted = () => ({ ok: true, item: AT_OFFICE });
  const list = (items: Row[]) => () => ({ ok: true, items, next_cursor: null });
  const { client, calls } = clientOf({
    "ndf_auths.get": () => ({ ok: true, item: { statuses: auths, reported_at: null, logins: [] } }),
    "session_containers.resume": accepted,
    "session_containers.stop": accepted,
    "session_containers.delete": accepted,
    "session_secrets.list": list([]),
    "session_clouds.list": list([]),
    "session_handoffs.list": list(handoffs),
    "repositories.get": () => ({ ok: true, item: { private: true } }),
  });
  return { client: client as unknown as RouteClient<"R17">, calls };
}

function Control({ client, feed }: { client: RouteClient<"R17">; feed: SessionFeed }) {
  const held = feed.containers[0]!;
  const control = useSessionControl({ client, io, container: held, machine: feed.machines.find((m) => m.machine_id === held.machine_id) ?? null, teamId: TEAM, returnTo: "/", reload: () => {}, feed });
  return control === null ? null : (
    <>
      <ControlButtons control={control} only={["resume"]} />
      <ControlNotices control={control} />
    </>
  );
}

/** 先頭の行の会話の、再開の口と知らせを描く */
async function show(feed: SessionFeed, { on = true, ...given }: { on?: boolean } & Parameters<typeof world>[0] = {}) {
  const { client, calls } = world(given);
  const view = (next: SessionFeed) => (
    <FeatureFlagsContext value={new Map([["session_move", on]]) as never}>
      <NewSessionWriterContext value={{ client, io } as never}>
        <SessionFeedContext value={next}>
          <Control client={client} feed={next} />
        </SessionFeedContext>
      </NewSessionWriterContext>
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(view(feed));
  await settle();
  return { ...partsOf(host, calls), become: async (next: SessionFeed) => (rerender(view(next)), await settle()) };
}

const partsOf = (host: HTMLElement, calls: { name: string; item: Row }[]) => {
  const part = (name: string) => host.querySelector<HTMLElement>(`[data-part="${name}"]`);
  return {
    host,
    part,
    textOf: (name: string) => part(name)?.textContent ?? null,
    parts: () => [...host.querySelectorAll('[data-part^="move-"]')].map((el) => el.getAttribute("data-part")),
    control: (name: string) => host.querySelector<HTMLButtonElement>(`[data-control="${name}"]`),
    press: async (element: Element | null | undefined) => (click(element), await settle()),
    dialog: () => host.querySelector<HTMLElement>("dialog"),
    buttonIn: (scope: Element | null, name: string) => [...(scope?.querySelectorAll("button") ?? [])].find((button) => button.textContent === name),
    sent: (op: string) => calls.filter((call) => call.name === op).map((call) => call.item),
  };
};

beforeEach(() => {
  window.localStorage.clear();
  readOmitted.mockReset().mockResolvedValue({ ok: true, omitted: LEFT, left_bytes: 8 * 1024 ** 3 });
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
afterEach(unmountAll);

describe("再開する PC の選択", () => {
  it("元の PC が切れていれば使える別の PC を選んでおき、押すとその PC で再開する", async () => {
    const shown = await show(feedOf([container()], [office({ state: "offline" }), home()]));
    expect([...shown.part("move-pick")!.querySelectorAll("option")].map((o) => [o.selected, o.textContent])).toEqual([[false, "会社の MacBook（元の PC） ・ オフライン"], [true, expect.stringContaining("家の Mac mini")]]);
    await shown.press(shown.control("resume"));
    expect(shown.sent("session_containers.resume")).toEqual([{ ...AT_OFFICE, to_machine_id: HOME }]);
  });

  it.each([
    ["認証が無い", { auths: [] }, home(), "必須の NDF の認証", "auth"],
    ["nd ランタイムが古い", {}, home({ session_move: false }), "nd ランタイムが古く", "environment"],
  ])("使えない PC は理由を添えて選べず、直すページへのリンクを出す（%s）", async (_name, given, other, text, item) => {
    const shown = await show(feedOf([container()], [office(), other]), given);
    const option = shown.part("move-pick")!.querySelector<HTMLOptionElement>(`option[value="${HOME}"]`)!;
    expect([option.disabled, option.textContent]).toEqual([true, expect.stringContaining(text)]);
    expect(shown.part("move-pick")!.querySelector("a")!.getAttribute("href")).toContain(`machine=${HOME}&item=${item}`);
  });

  it.each([
    ["所有PC が 1 台", feedOf([container()], [office()]), true],
    ["フィーチャートグルが Off", feedOf([container()]), false],
  ])("PC を選ばせず、ほかの PC の認証も読まず、「再開」を元の PC へ送る（%s）", async (_name, feed, on) => {
    const shown = await show(feed, { on });
    expect([shown.parts(), shown.sent("ndf_auths.get")]).toEqual([[], []]);
    await shown.press(shown.control("resume"));
    expect(shown.sent("session_containers.resume")).toEqual([AT_OFFICE]);
  });
});

describe("移している途中と失敗", () => {
  it("取りやめは、確かめずに元の PC の停止を送る。会話を起こした後は取りやめさせない", async () => {
    const shown = await show(feedOf([container({ moving_to: HOME }), target({ state: "resuming", step: "container", moved_from: OFFICE })]));
    expect([shown.part("move-stages")!.dataset["stage"], shown.control("resume")]).toEqual(["receive", null]);
    await shown.press(shown.control("move-cancel"));
    expect([shown.dialog(), shown.sent("session_containers.stop")]).toEqual([null, [AT_OFFICE]]);
    await shown.become(feedOf([container({ state: "moved", moved_to: HOME }), target({ state: "resuming", step: "claude", moved_from: OFFICE })]));
    expect([shown.part("move-stages")!.dataset["stage"], shown.control("move-cancel")]).toEqual(["wake", null]);
  });

  it.each([
    [true, "自動で続けます"],
    [false, "「もう一度試す」を押すと、始められます"],
  ])("移す先が空くのを待つ間は、失敗でなく待ちとして 1 か所にだけ出し、もう一度試せる（自動で続く: %s。#4265）", async (resumes, next) => {
    const problem = { code: "storage_reserving", text: "", waiting: { resumes } };
    const shown = await show(feedOf([container({ problem }), target({ state: "moved", moved_to: OFFICE, step: "container", problem })]));
    expect([shown.part("move-failed"), shown.part("control-problem")]).toEqual([null, null]);
    expect(shown.part("move-waiting")!.getAttribute("role")).toBe("status");
    expect(shown.textOf("move-waiting")).toContain("家の Mac mini での再開を待っています");
    expect(shown.textOf("move-waiting")).toContain(next);
    await shown.press(shown.control("move-retry"));
    expect(shown.sent("session_containers.resume")).toEqual([{ ...AT_OFFICE, to_machine_id: HOME }]);
  });

  it("移す先が待っても通らない上限なら、失敗として、今の値・上限・減らし方を出す（#4265）", async () => {
    const problem = { code: "storage_low", text: "", capacity: { now: 95, limit: 90, unit: "GB", reduce: "remove" } };
    const shown = await show(feedOf([container({ problem }), target({ state: "moved", moved_to: OFFICE, step: "container", problem })]));
    expect(shown.textOf("move-failed")).toMatch(/再開できませんでした.*今の値: 95.*上限: 90.*使わないものを削除/u);
  });

  it("失敗の理由を 1 か所にだけ出し、もう一度は同じ PC へ、元の PC でも再開できる", async () => {
    const problem = { code: "carry_invalid", text: "" };
    const shown = await show(feedOf([container({ problem }), target({ state: "moved", moved_to: OFFICE, step: "carry", problem })]));
    expect(shown.textOf("move-failed")).toContain("家の Mac mini で再開できませんでした");
    expect(shown.textOf("move-failed")).toContain("元の PC の作業はそのまま残っています");
    expect(shown.part("control-problem")).toBeNull();
    await shown.press(shown.control("move-retry"));
    await shown.press(shown.control("move-source"));
    expect(shown.sent("session_containers.resume")).toEqual([{ ...AT_OFFICE, to_machine_id: HOME }, AT_OFFICE]);
  });
});

describe("移し終えた元の PC の会話", () => {
  const moved = container({ state: "moved", moved_to: HOME });

  it("移した先の名前と、その会話を開くリンクを出す", async () => {
    const shown = await show(feedOf([moved, target({ state: "running", moved_from: OFFICE })]));
    expect(shown.textOf("move-done")).toContain("家の Mac mini");
    expect(shown.part("move-done")!.querySelector("a")!.getAttribute("href")).toContain(`/m/${HOME}/c/${SES}`);
  });

  it("移した先の行も PC も一覧に無ければ、リンクを出さず、PC の ID を出す", async () => {
    const shown = await show(feedOf([moved], [office()]));
    expect(shown.textOf("move-done")).toContain(HOME);
    expect(shown.part("move-done")!.querySelector("a")).toBeNull();
  });

  it("選び直した PC で再開する", async () => {
    const shown = await show(feedOf([container()]));
    const select = shown.part("move-pick")!.querySelector("select")!;
    await act(async () => {
      select.value = HOME;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await shown.press(shown.control("resume"));
    expect(shown.sent("session_containers.resume")).toEqual([{ ...AT_OFFICE, to_machine_id: HOME }]);
  });
});

describe("元の PC が切れていてコピーも無いとき", () => {
  const handoff = (over: Row = {}): Row => ({ ...AT_OFFICE, short_id: 12, session_name: null, session_state: "stopped", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: "2026-01-02T09:40:00.000Z", received_at: "2026-01-02T09:42:00.000Z", ...over });
  const stranded = feedOf([container({ carry: undefined })], [office({ state: "offline" }), home()]);

  it("文書に目的が無ければ、文書の名前を出す", async () => {
    const shown = await show(stranded, { handoffs: [handoff({ purpose: null })] });
    expect(shown.part("move-handoff")!.querySelector("dd")!.textContent).toContain("organizer-acme");
  });

  it("続くものと続かないものを出す", async () => {
    const shown = await show(stranded, { handoffs: [handoff()] });
    const [kept, lost] = [...shown.part("move-handoff")!.querySelectorAll("dd")].map((dd) => dd.textContent);
    expect(kept).toContain("ログインの改善を続ける");
    expect(lost).toBe("会話の続き・push していない変更・途中の ndf run");
  });

  it("このセッションの文書が届いていなければ案内を出さず、フィーチャートグルが Off の間は一覧も読まない", async () => {
    const other = await show(stranded, { handoffs: [handoff({ session_id: id("ses", "e411") })] });
    expect([other.part("move-handoff"), other.sent("session_handoffs.list").length]).toEqual([null, 1]);
    const off = await show(stranded, { on: false, handoffs: [handoff()] });
    expect([off.parts(), off.sent("session_handoffs.list")]).toEqual([[], []]);
  });
});

describe("再開した後の知らせ", () => {
  const arrived = (carried: Row = {}, machines = [office(), home()]) => feedOf([target({ state: "running", moved_from: OFFICE, carried: { created_at: "2026-01-02T09:42:00.000Z", omitted: 3, receiving: false, ...carried } })], machines);
  const openList = async (shown: Awaited<ReturnType<typeof show>>) => {
    const details = shown.part("move-arrived")!.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await settle();
  };

  it("後の分を受け取っている間はそのことを添え、受け取り終えたら一覧を受け取り直す", async () => {
    readOmitted.mockResolvedValueOnce({ ok: true, omitted: LEFT.slice(0, 1) });
    const shown = await show(arrived({ omitted: 1, receiving: true }));
    expect(shown.textOf("move-receiving")).toBe("前の会話ログを受け取っています");
    expect(readOmitted).not.toHaveBeenCalled();
    await openList(shown);
    expect(shown.host.querySelectorAll("li[data-reason]")).toHaveLength(1);
    await shown.become(arrived({ omitted: 2 }));
    expect([shown.part("move-receiving"), shown.host.querySelectorAll("li[data-reason]").length]).toEqual([null, 2]);
  });

  it("PC につながらない間は、つなぎに行かず、数だけを出す", async () => {
    const shown = await show(arrived({}, [office(), home({ state: "offline" })]));
    await openList(shown);
    expect(shown.host.querySelector("summary")!.textContent).toContain("引き継がなかったもの 3 件");
    expect(shown.textOf("move-omitted-state")).toContain("オフラインか応答しないため");
    expect(readOmitted).not.toHaveBeenCalled();
  });

  it("フィーチャートグルが Off の間は何も出さない", async () => {
    expect((await show(arrived(), { on: false })).parts()).toEqual([]);
  });
});

describe("元の PC に残る分の削除（#2388）", () => {
  const leftRow = (over: Row = {}) => container({ state: "moved", moved_to: HOME, carry: undefined, carry_settled: true, ...over });
  async function showLeft(row: Row, { machines, online = true }: { machines?: Row[]; online?: boolean } = {}) {
    const { client, calls } = world();
    const view = (next: Row) => <LeftDelete client={client} io={{ ...io, online: () => online }} feed={feedOf([next, target({ state: "running", moved_from: OFFICE })], machines)} container={next as unknown as ContainerRow} returnTo="/" />;
    const { host, rerender } = render(view(row));
    await settle();
    return { ...partsOf(host, calls), become: async (next: Row) => (rerender(view(next)), await settle()) };
  }

  it("移した先が受け取り終えるまで押せず、つなぎにも行かない。終えたら大きさを出して押せる", async () => {
    const shown = await showLeft(leftRow({ carry_settled: false }));
    expect([shown.control("move-left-delete")!.disabled, shown.textOf("move-left-note")]).toEqual([true, "家の Mac mini が受け取り終えると削除できます"]);
    expect(readOmitted).not.toHaveBeenCalled();
    await shown.become(leftRow());
    expect([shown.control("move-left-delete")!.disabled, shown.textOf("move-left-note")]).toEqual([false, "8 GB"]);
  });

  it("名前を受け取れない間は確かめのダイアログで削除を押せず、受け取り直せたら、見せた未保存の数を添えて送る", async () => {
    readOmitted.mockResolvedValue(null);
    const unsaved = { changes: 2, commits: 1, stashes: 0, unknown: false };
    const shown = await showLeft(leftRow({ unsaved }));
    await shown.press(shown.control("move-left-delete"));
    const confirm = () => shown.buttonIn(shown.dialog(), "元の PC の分を削除")!;
    expect([confirm().disabled, shown.textOf("move-left-names")]).toEqual([true, expect.stringContaining("表示できるまで削除できません")]);
    readOmitted.mockResolvedValue({ ok: true, omitted: LEFT });
    await shown.press(shown.buttonIn(shown.dialog(), "もう一度"));
    expect(shown.dialog()!.querySelectorAll("li[data-reason]")).toHaveLength(2);
    expect(shown.sent("session_containers.delete")).toEqual([]);
    await shown.press(confirm());
    expect(shown.sent("session_containers.delete")).toEqual([{ ...AT_OFFICE, confirmed: unsaved }]);
  });

  it("開いた直後は受け取っていることだけを出し、「もう一度」を一瞬も出さない", async () => {
    readOmitted.mockResolvedValueOnce(null);
    const shown = await showLeft(leftRow());
    readOmitted.mockReturnValue(new Promise(() => {}));
    click(shown.control("move-left-delete"));
    expect(shown.textOf("move-left-names")).toContain("から受け取っています");
    expect(shown.buttonIn(shown.dialog(), "もう一度")).toBeUndefined();
  });

  // 現状固定（#3369）。LeftDelete を分ける前の出力を期待値にした
  it.each([
    ["この端末がつながらない", { online: false }, "オンラインになると使えます"],
    ["元の PC がオフラインの", { machines: [office({ state: "offline" }), home()] }, "オフライン"],
    ["元の PC が一覧に無い", { machines: [home()] }, "オフライン"],
  ])("%s間は、理由を出して押せず、つなぎにも行かない", async (_name, given, note) => {
    const shown = await showLeft(leftRow(), given);
    expect([shown.control("move-left-delete")!.disabled, shown.textOf("move-left-note")]).toEqual([true, note]);
    expect(readOmitted).not.toHaveBeenCalled();
  });

  it("大きさがまだ無ければそのことを出し、引き継がなかったものも未保存も無ければ、件数だけを見せて数を添えずに送る", async () => {
    readOmitted.mockResolvedValue({ ok: true, omitted: [] });
    const shown = await showLeft(leftRow());
    expect(shown.textOf("move-left-note")).toBe("大きさはまだ計測していません");
    await shown.press(shown.control("move-left-delete"));
    expect([shown.dialog()!.querySelectorAll("li[data-reason]").length, shown.part("confirm-unsaved"), shown.part("move-left-names")]).toEqual([0, null, null]);
    expect(shown.dialog()!.textContent).toContain("引き継がなかったもの 0 件");
    await shown.press(shown.buttonIn(shown.dialog(), "元の PC の分を削除"));
    expect(shown.dialog()).toBeNull();
    expect(shown.sent("session_containers.delete")).toEqual([AT_OFFICE]);
  });

  it("送った後は削除の途中を出し、PC が数え直して違う数で戻ったら、理由と、数が変わったことを出す", async () => {
    const unsaved = { changes: 2, commits: 1, stashes: 0, unknown: false };
    const shown = await showLeft(leftRow({ unsaved }));
    await shown.press(shown.control("move-left-delete"));
    expect(shown.part("confirm-unsaved")).not.toBeNull();
    await shown.press(shown.buttonIn(shown.dialog(), "元の PC の分を削除"));
    await shown.become(leftRow({ unsaved, state: "deleting" }));
    expect([shown.textOf("move-left"), shown.control("move-left-delete")]).toEqual(["会社の MacBook に残っている分を削除しています", null]);
    await shown.become(leftRow({ unsaved: { ...unsaved, changes: 3 }, problem: { code: "unsaved_changed" } }));
    expect(shown.part("move-left-changed")).not.toBeNull();
    expect(shown.host.querySelectorAll('[role="alert"]')).toHaveLength(2);
  });

  it("移した先のセッションを削除すると、元の PC の分が残っていることと、削除できるページを添える", async () => {
    const shown = await show(feedOf([target({ state: "deleting", step: "delete", moved_from: OFFICE }), leftRow()]));
    expect(shown.textOf("move-left-kept")).toContain("元の PC（会社の MacBook）に残っている分は削除していません");
    expect(shown.part("move-left-kept")!.querySelector("a")!.getAttribute("href")).toContain(`machine=${OFFICE}&item=environment`);
  });
});
