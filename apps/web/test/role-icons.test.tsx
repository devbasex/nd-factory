// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it } from "vitest";
import type { FrameState, ListRow, RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { QueuePanelBody } from "../src/screens/local/queue-panel.tsx";
import { ApprovalBody, type OpenApproval } from "../src/screens/shared/approval-answer.tsx";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { type ProjectsSource, WaitingSide } from "../src/screens/waiting-list.tsx";
import { buttonNamed, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 「承認待ち・問い合わせ」と進捗のパネルの役のアイコン（#3179。docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」と
// local-conversation.md の「行の並び」）。アイコンの部品は ui.test.tsx が、重なりと画像は e2e（role-icons.spec.ts）が確かめる

type ApprovalRow = ListRow<"approvals.list">;
const RELAYED = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map(({ item }) => item).find(({ relay }) => relay !== null)!;
const LISTED = Object.values((approvalsListDoc as unknown as { byProject: Record<string, { items: ApprovalRow[] }[]> }).byProject)
  .flatMap(([page]) => page!.items)
  .find(({ gate, place, answerable }) => gate === "ask" && place !== null && answerable)!;
const FRAME: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };
const ROLE_NAMES = [
  ["worker", "ワーカー"],
  ["referee", "レフェリー"],
  ["organizer", "オーガナイザー"],
  ["butler", "バトラー"],
] as const;
// 値の無い前の依頼・欄の無い前の応答・フロントの知らない値
const UNKNOWN = [null, undefined, "someone"] as unknown as (null | undefined)[];

/** 中のアイコンの役・読み上げの名前（隣の文に任せるときは null）・マウスを載せたときの説明 */
const iconsIn = (host: Element) => [...host.querySelectorAll(".nd-role-icon")].map((icon) => [icon.getAttribute("data-ai-role"), icon.getAttribute("aria-hidden") === "true" ? null : icon.getAttribute("aria-label"), icon.getAttribute("title")]);

afterEach(unmountAll);

describe("「承認待ち・問い合わせ」の一覧", () => {
  const rowOf = async (issuer: ApprovalRow["issuer"]) => {
    const { client } = clientOf({ "approvals.list": () => ({ ok: true, items: [{ ...LISTED, issuer }], next_cursor: null }), "notices.list": () => ({ ok: true, items: [], next_cursor: null }) });
    const projects = (async () => ({ kind: "ok", items: [{ project_id: LISTED.project_id, team_id: "team_a", name: "acme" }] })) as unknown as ProjectsSource;
    const { host } = render(<WaitingSide client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} projects={projects} />);
    await settle();
    return host.querySelector(`[data-row="${LISTED.approval_id}"] a`)!;
  };

  it.each(ROLE_NAMES)("行の頭に、依頼を出した役（%s）のアイコンだけを出し、名前の文は出さない。名前はアイコンが読み上げに伝える", async (role, name) => {
    const row = await rowOf(role);
    expect(iconsIn(row)).toEqual([[role, name, name]]);
    expect(row.firstElementChild?.getAttribute("data-ai-role")).toBe(role);
    expect(row.textContent).not.toContain(name);
    expect(row.textContent).toContain(LISTED.title);
  });

  it("役が分からない行は、アイコンを出さず、文とリンクは役のある行と同じ", async () => {
    const known = await rowOf("worker");
    for (const issuer of UNKNOWN) {
      const row = await rowOf(issuer);
      expect(iconsIn(row)).toEqual([]);
      expect([row.textContent, row.getAttribute("href")]).toEqual([known.textContent, known.getAttribute("href")]);
    }
  });
});

describe("「承認待ち・問い合わせ」の詳細", () => {
  const detailOf = (over: Partial<Approval>, locale: "ja" | "en" = "ja") => {
    const decision = { submit: () => {}, locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
    const open = { read: { kind: "rows", failedAt: null }, approval: { ...RELAYED, ...over }, decision } as unknown as OpenApproval;
    const { host } = render(<ApprovalBody open={open} io={io} frame={FRAME} />, createI18n(locale, "UTC", () => NOW));
    return { host, issuer: host.querySelector('[data-part="issuer"]')!, from: host.querySelector('[data-part="relay-from"]') };
  };

  it.each(ROLE_NAMES)("依頼を出した役（%s）のアイコンの隣に役の名前の文を出し、読み上げは文だけにする", (role, name) => {
    const { issuer } = detailOf({ issuer: role });
    expect(iconsIn(issuer)).toEqual([[role, null, name]]);
    expect(issuer.textContent?.split(name)).toHaveLength(2);
    expect(issuer.querySelector(".nd-role-icon")?.nextElementSibling?.textContent).toBe(name);
  });

  it.each([
    ["ja", "organizer", "オーガナイザー", "オーガナイザーが調べて、判断に必要なことをまとめました"],
    ["ja", "butler", "バトラー", "バトラーが調べて、判断に必要なことをまとめました"],
    ["en", "butler", "Butler", "The butler looked into this and summarized what you need to decide"],
  ] as const)("取り次ぎの資料には、資料を作った役のアイコンと名前の文を出す（%s・%s）", (locale, by, name, text) => {
    const { from } = detailOf({ issuer: "worker", relay_by: by }, locale);
    expect([iconsIn(from!), from!.textContent]).toEqual([[[by, null, name]], text]);
  });

  it("出した役も資料を作った役も分からない依頼は、アイコンを出さず、役の名前のほかの文と操作は役のある依頼と同じ", () => {
    const known = detailOf({ issuer: "worker", relay_by: "organizer" });
    for (const value of UNKNOWN) {
      const { host, from } = detailOf({ issuer: value, relay_by: value });
      expect(iconsIn(host)).toEqual([]);
      expect(from?.textContent).toBe(known.from?.textContent);
      expect(host.textContent).toBe(known.host.textContent?.replace("ワーカー", ""));
      expect(buttonNamed(host, "回答する")).toBeDefined();
    }
  });
});

describe("進捗のパネル", () => {
  const reason = "検査が落ちた";
  const at = new Date(NOW - 5 * 60_000).toISOString();
  const queue = (result: string): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items: [{ kind: "issue", repo: "acme-app", name: "#8", github: "acme/acme-app", result, reason, title: "題", position: null, waits: null, since: at }], runs: [] }) as SessionQueue;
  const labelOf = (shown: SessionQueue, props: Partial<Parameters<typeof QueuePanelBody>[0]> = {}) =>
    render(<QueuePanelBody queue={shown} receivedAt={null} halted={false} search="" now={NOW} {...props} />).host.querySelector('[data-entry="acme-app/#8"] .nd-run-label')!;
  const askedBy = (by: "organizer" | "butler") => ({ triage: { triager: by, asked: [{ repo: "acme-app", name: "#8", reason, asks: [{ at, by }] }] } });
  const triagedBy = (by: "organizer" | "butler") => ({ waiting: [{ ...LISTED, issues: ["acme/acme-app#8"], answerable: false, triaged_by: by }] });

  it.each([
    ["失敗", "referee", "レフェリー", queue("stuck"), {}],
    ["失敗", "organizer", "オーガナイザー", queue("stuck"), askedBy("organizer")],
    ["失敗", "butler", "バトラー", queue("stuck"), askedBy("butler")],
    ["判断待ち", "organizer", "オーガナイザー", queue("asking"), triagedBy("organizer")],
    ["判断待ち", "butler", "バトラー", queue("asking"), triagedBy("butler")],
  ] as const)("%s の行の「〜が対応中」の頭に、対応している役（%s）のアイコンを出し、名前はボタンの名前だけが読み上げに伝える", (_card, role, name, shown, props) => {
    const label = labelOf(shown, props as Partial<Parameters<typeof QueuePanelBody>[0]>);
    expect(iconsIn(label)).toEqual([[role, null, name]]);
    expect(label.textContent?.startsWith(`${name}が対応中`)).toBe(true);
    expect(label.getAttribute("aria-label")?.split(name)).toHaveLength(2);
  });

  it("役が対応していない行（計画への追加待ち・順番待ち・答えを待つ行）には、アイコンを出さない", () => {
    const now = new Date(NOW).toISOString();
    const run = { repo: "acme-app", issue: 8, title: "題", result: "stopped", step: "check", reason, pr: null, usd: null, started_at: null, updated_at: now, steps: null, since: now, settled: false };
    const unplanned = labelOf({ ...queue("queued"), items: [], runs: [run] } as unknown as SessionQueue);
    expect([unplanned.textContent?.includes("計画への追加待ち"), iconsIn(unplanned)]).toEqual([true, []]);
    for (const result of ["queued", "asking"]) expect(iconsIn(labelOf(queue(result)))).toEqual([]);
  });
});
