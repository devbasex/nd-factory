// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { ApprovalBody, type OpenApproval } from "../src/screens/shared/approval-answer.tsx";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { SessionHaltNote } from "../src/screens/shared/session-halt.tsx";
import { type ProjectsSource, WaitingSide } from "../src/screens/waiting-list.tsx";
import { click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 依頼を出したセッションが動いていないことの、一覧の行と詳細の出し方（#3677）

type ApprovalRow = ListRow<"approvals.list">;
type Locale = "ja" | "en";
type Halt = "running" | "stopped" | "paused" | "disconnected" | "unknown";

const LISTED = Object.values((approvalsListDoc as unknown as { byProject: Record<string, { items: ApprovalRow[] }[]> }).byProject)
  .flatMap(([page]) => page!.items)
  .find(({ gate, place, answerable }) => gate === "ask" && place !== null && answerable)!;
const PLACE = { ...LISTED.place!, container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000f001" };
const ROW: ApprovalRow = { ...LISTED, place: PLACE };
const DETAIL = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal[0]!.item;
const PROJECT = { project_id: LISTED.project_id, team_id: "team_a", name: "acme" };
const SEEN_AT = "2026-01-01T08:30:00.000Z";
const MACHINE = { machine_id: PLACE.machine_id, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], last_heartbeat_at: SEEN_AT };
const CONTAINER = { machine_id: PLACE.machine_id, session_id: PLACE.container_id, project_id: LISTED.project_id, repository: PLACE.repository, consultation: null, state: "running", problem: null };

const feedOf = (halt: Halt, over: Partial<SessionFeed> = {}, machine: object = {}): SessionFeed =>
  ({
    ...NO_FEED,
    kind: "ready",
    facts: {},
    projects: [PROJECT],
    machines: [{ ...MACHINE, ...(halt === "disconnected" ? { state: "offline" } : {}), ...machine }],
    containers: halt === "unknown" ? [] : [{ ...CONTAINER, state: halt === "disconnected" ? "running" : halt }],
    ...over,
  }) as unknown as SessionFeed;

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

const wrap = (node: ReactNode, feed: SessionFeed) => <SessionFeedContext value={feed}>{node}</SessionFeedContext>;
const accepted = () => ({ ok: true, item: { session_id: PLACE.container_id, state: "resuming" } });
const backend = (row: ApprovalRow = ROW) =>
  clientOf({
    "approvals.list": () => ({ ok: true, items: [row], next_cursor: null }),
    "notices.list": () => ({ ok: true, items: [], next_cursor: null }),
    "session_secrets.list": () => ({ ok: true, items: [], next_cursor: null }),
    "session_clouds.list": () => ({ ok: true, items: [], next_cursor: null }),
    "session_containers.resume": accepted,
    "session_containers.unpause": accepted,
  });
type Backend = ReturnType<typeof backend>;
const r16 = ({ client }: Backend) => client as unknown as RouteClient<"R16">;

type Drawn = { host: HTMLElement; calls: Backend["calls"] };
async function drawList(feed: SessionFeed, { locale = "ja", row = ROW }: { locale?: Locale; row?: ApprovalRow } = {}): Promise<Drawn> {
  const world = backend(row);
  const projects = (async () => ({ kind: "ok", items: [PROJECT] })) as unknown as ProjectsSource;
  const { host } = render(wrap(<WaitingSide client={r16(world)} io={{ ...io, device: null }} projects={projects} />, feed), createI18n(locale, "UTC", () => NOW));
  await settle();
  return { host: host.querySelector<HTMLElement>(`[data-row="${row.approval_id}"]`)!, calls: world.calls };
}
async function drawDetail(feed: SessionFeed, { locale = "ja", approval = {}, over = {} }: { locale?: Locale; approval?: Partial<Approval>; over?: Partial<ScreenIo> } = {}): Promise<Drawn> {
  const at = { ...io, ...over };
  const world = backend();
  const decision = { submit: () => {}, locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
  const shown = { ...DETAIL, place: PLACE, state: "waiting", can_answer: true, cannot_answer_reason: null, hold: null, ...approval } as unknown as Approval;
  const open = { read: { kind: "rows", failedAt: null }, approval: shown, decision, loadImage: () => Promise.reject(new Error("画像は見ない")), twins: 0 } as unknown as OpenApproval;
  const frame = { projectNames: new Map() } as unknown as FrameState;
  const { host } = render(
    wrap(<ApprovalBody open={open} io={at} frame={frame} session={<SessionHaltNote client={r16(world)} io={at} place={shown.place} returnTo="/approvals" />} />, feed),
    createI18n(locale, "UTC", () => NOW),
  );
  await settle();
  return { host, calls: world.calls };
}
const PLACES = [["一覧", drawList], ["詳細", drawDetail]] as const;
const note = ({ host }: Drawn) => host.querySelector<HTMLElement>("[data-session-halt]");
const resumeButton = ({ host }: Drawn) => host.querySelector<HTMLButtonElement>('[data-control="resume"], [data-control="unpause"]');

// 出典は apps/web/src/i18n/messages/*/screens/approvals.json の session
const TEXTS = {
  ja: { stopped: ["セッションが停止中", "再開すると続きます"], paused: ["セッションが一時停止中", "再開すると続きます"], disconnected: ["PC がつながっていません", "PC がつながると続きます"], resume: "再開" },
  en: { stopped: ["Session stopped", "Continues when you resume"], paused: ["Session paused", "Continues when you resume"], disconnected: ["PC not connected", "Continues when the PC connects"], resume: "Resume" },
} as const;

describe.each(PLACES)("%s に出すセッションの状態", (_where, draw) => {
  it.each([
    ["ja", "stopped"],
    ["ja", "paused"],
    ["en", "stopped"],
    ["en", "paused"],
  ] as const)("%s: %s なら、状態と再開を出す", async (locale, halt) => {
    const drawn = await draw(feedOf(halt), { locale });
    for (const text of TEXTS[locale][halt]) expect(note(drawn)!.textContent).toContain(text);
    expect([resumeButton(drawn)!.textContent, resumeButton(drawn)!.disabled]).toEqual([TEXTS[locale].resume, false]);
  });

  it.each(["ja", "en"] as const)("%s: PC がつながっていなければ、つながると続くことを出し、再開は出さない", async (locale) => {
    const drawn = await draw(feedOf("disconnected"), { locale });
    for (const text of TEXTS[locale].disconnected) expect(note(drawn)!.textContent).toContain(text);
    expect(resumeButton(drawn)).toBeNull();
  });

  it.each(["running", "resuming", "unpausing"])("%s のセッションには、何も足さない", async (state) => {
    expect(note(await draw(feedOf(state as Halt)))).toBeNull();
  });

  it.each([
    ["セッションの行が無い", feedOf("unknown")],
    ["一覧を読み直せない", feedOf("stopped", { failedAt: NOW, facts: null })],
    ["止める指示が失敗した", feedOf("running", { containers: [{ ...CONTAINER, state: "failed", problem: { code: "stop_failed", text: "" } }] as never })],
  ])("%sときは、止まっていると言わず、最後に確かめた時刻を出す", async (_name, feed) => {
    const drawn = await draw(feed);
    expect(note(drawn)!.dataset["sessionHalt"]).toBe("unknown");
    expect(note(drawn)!.querySelector("time")?.getAttribute("datetime")).toBe(SEEN_AT);
    expect(resumeButton(drawn)).toBeNull();
  });

  it("端末の写しを出して今の値を読んでいる間は、何も言わない", async () => {
    expect(note(await draw(feedOf("stopped", { facts: null })))).toBeNull();
  });

  it.each([
    ["PC がつながっていない", { state: "offline" }],
    ["チームでの使用が Off の", { enabled_team_ids: [] }],
  ])("停止中で%s PC では、再開を押せず、理由を添える", async (_name, machine) => {
    const button = resumeButton(await draw(feedOf("stopped", {}, machine)))!;
    expect(button.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute("aria-describedby")!)!.textContent).not.toBe("");
  });

  it.each([
    ["stopped", "session_containers.resume"],
    ["paused", "session_containers.unpause"],
  ] as const)("%s のセッションの再開は、%s を 1 回送る", async (halt, name) => {
    const drawn = await draw(feedOf(halt));
    click(resumeButton(drawn)!);
    await settle();
    expect(drawn.calls.filter((call) => call.name.startsWith("session_containers.")).map(({ name: sent, item }) => [sent, item])).toEqual([[name, expect.objectContaining({ machine_id: PLACE.machine_id, session_id: PLACE.container_id })]]);
  });
});

describe("ほかの決まり", () => {
  it("ほかの人の PC の依頼には、状態も再開も出さない", async () => {
    const drawn = await drawList(feedOf("stopped"), { row: { ...ROW, place: null } });
    expect([note(drawn), resumeButton(drawn)]).toEqual([null, null]);
  });

  it("オフラインでは、止まっていると言わない", async () => {
    const drawn = await drawDetail(feedOf("stopped"), { over: { online: () => false } });
    expect(note(drawn)!.dataset["sessionHalt"]).toBe("unknown");
  });

  it("止まったセッションの依頼があっても、一覧の読み取りは増えない", async () => {
    const namesOf = async (halt: Halt) => {
      const { calls } = await drawList(feedOf(halt));
      unmountAll();
      return calls.map(({ name }) => name);
    };
    const running = await namesOf("running");
    expect(running).toContain("approvals.list");
    for (const halt of ["stopped", "paused", "disconnected", "unknown"] as const) expect(await namesOf(halt)).toEqual(running);
  });
});

describe("止まっている間の回答", () => {
  it.each(["stopped", "paused", "disconnected"] as const)("%s でも、資料と回答の欄を出す", async (halt) => {
    const { host } = await drawDetail(feedOf(halt));
    expect(host.querySelector("[data-material]")).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>("[data-answers] button")!.disabled).toBe(false);
  });

  it.each([
    ["stopped", "再開すると渡します"],
    ["paused", "再開すると渡します"],
    ["disconnected", "つながると渡します"],
    ["running", "実行へ渡しています"],
  ] as const)("%s で答えた後は「%s」と出す", async (halt, text) => {
    const { host } = await drawDetail(feedOf(halt), { approval: { state: "answered", delivery: "pending", can_answer: false } });
    expect(host.textContent).toContain(text);
  });

  it.each([
    ["ja", "自動で再開して渡します"],
    ["en", "resumes automatically"],
  ] as const)("自動で再開する間は、再開を押さなくてよいと分かる文を出す（%s）", async (locale, text) => {
    const answered = { state: "answered", delivery: "pending", can_answer: false } as const;
    for (const over of [{ state: "stopping", resume_wanted: true }, { state: "stopped", resume_wanted: true }, { state: "resuming" }]) {
      const { host } = await drawDetail(feedOf("stopped", { containers: [{ ...CONTAINER, ...over }] as unknown as SessionFeed["containers"] }), { locale, approval: answered });
      expect(host.textContent).toContain(text);
      unmountAll();
    }
  });

  it.each([
    ["ja", "自動で再開できませんでした", "チームがオフです"],
    ["en", "could not be resumed automatically", ""],
  ] as const)("自動の再開が断られたら、理由と「再開」を出す（%s）", async (locale, text, reason) => {
    const refused = [{ ...CONTAINER, state: "stopped", problem: { code: "resume_refused", text: "team_not_enabled" } }] as unknown as SessionFeed["containers"];
    const { host } = await drawDetail(feedOf("stopped", { containers: refused }), { locale, approval: { state: "answered", delivery: "pending", can_answer: false } });
    expect(host.textContent).toContain(text);
    expect(host.textContent).toContain(reason);
    expect(host.querySelector('[data-control="resume"]')).not.toBeNull();
  });

  it("答えが渡った後は、セッションが止まっていても、状態を出さない", async () => {
    expect(note(await drawDetail(feedOf("stopped"), { approval: { state: "answered", delivery: "delivered", can_answer: false } }))).toBeNull();
  });
});
