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

// 「承認待ち・問い合わせ」と進捗のパネルに、役の絵を出さず、残す文と操作が欠けないこと（#3337）。
// 依頼を出した役（issuer）は出さず、取り次ぎの資料と「〜が対応中」の文だけが役の名前を出す

type ApprovalRow = ListRow<"approvals.list">;
const RELAYED = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map(({ item }) => item).find(({ relay }) => relay !== null)!;
const LISTED = Object.values((approvalsListDoc as unknown as { byProject: Record<string, { items: ApprovalRow[] }[]> }).byProject)
  .flatMap(([page]) => page!.items)
  .find(({ gate, place, answerable }) => gate === "ask" && place !== null && answerable)!;
const FRAME: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };
const ROLES = ["worker", "referee", "organizer", "butler"] as const;
// 値の無い前の依頼・欄の無い前の応答・フロントの知らない値
const UNKNOWN = [null, undefined, "someone"] as unknown as (null | undefined)[];

const NAMES = /オーガナイザー|バトラー|レフェリー|ワーカー/;

afterEach(unmountAll);

describe("「承認待ち・問い合わせ」の一覧", () => {
  const rowOf = async (issuer: ApprovalRow["issuer"]) => {
    const { client } = clientOf({ "approvals.list": () => ({ ok: true, items: [{ ...LISTED, issuer }], next_cursor: null }), "notices.list": () => ({ ok: true, items: [], next_cursor: null }) });
    const projects = (async () => ({ kind: "ok", items: [{ project_id: LISTED.project_id, team_id: "team_a", name: "acme" }] })) as unknown as ProjectsSource;
    const { host } = render(<WaitingSide client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} projects={projects} />);
    await settle();
    return host.querySelector(`[data-row="${LISTED.approval_id}"] a`)!;
  };

  it("どの役の依頼でも、行に役の絵と名前を出さず、文とリンクは役の分からない依頼と同じ", async () => {
    const plain = await rowOf(null);
    expect(plain.textContent).toContain(LISTED.title);
    for (const issuer of [...ROLES, ...UNKNOWN]) {
      const row = await rowOf(issuer);
      // プロジェクトの印（#4038）のほかに絵が無い
      expect([row.querySelector(':scope > :not([data-part="project"]) svg'), row.textContent, row.getAttribute("href")]).toEqual([null, plain.textContent, plain.getAttribute("href")]);
    }
  });
});

describe("「承認待ち・問い合わせ」の詳細", () => {
  const detailOf = (over: Partial<Approval>, locale: "ja" | "en" = "ja") => {
    const decision = { submit: () => {}, locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
    const open = { read: { kind: "rows", failedAt: null }, approval: { ...RELAYED, ...over }, decision } as unknown as OpenApproval;
    const { host } = render(<ApprovalBody open={open} io={io} frame={FRAME} />, createI18n(locale, "UTC", () => NOW));
    return { host, from: host.querySelector('[data-part="relay-from"]') };
  };

  it("依頼を出した役がどれでも、役の絵と名前を出さず、ほかの文と操作は同じ", () => {
    const plain = detailOf({ issuer: null }).host;
    for (const issuer of [...ROLES, ...UNKNOWN]) {
      const { host } = detailOf({ issuer });
      const heading = host.querySelector("section")!;
      expect([heading.querySelector("svg"), NAMES.test(heading.textContent!)]).toEqual([null, false]);
      expect(host.textContent).toBe(plain.textContent);
      expect(buttonNamed(host, "回答する")).toBeDefined();
    }
  });

  it.each([
    ["ja", "organizer", "オーガナイザーが調べて、判断に必要なことをまとめました"],
    ["ja", "butler", "バトラーが調べて、判断に必要なことをまとめました"],
    ["ja", null, "オーガナイザーが調べて、判断に必要なことをまとめました"],
    ["en", "butler", "The butler looked into this and summarized what you need to decide"],
  ] as const)("取り次ぎの資料には、絵を付けず、資料を作った役の名前の文だけを出す（%s・%s）", (locale, by, text) => {
    const { from } = detailOf({ issuer: "worker", relay_by: by }, locale);
    expect([from!.querySelector("svg"), from!.textContent]).toEqual([null, text]);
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
    ["失敗", "レフェリー", queue("stuck"), {}],
    ["失敗", "オーガナイザー", queue("stuck"), askedBy("organizer")],
    ["失敗", "バトラー", queue("stuck"), askedBy("butler")],
    ["判断待ち", "オーガナイザー", queue("asking"), triagedBy("organizer")],
    ["判断待ち", "バトラー", queue("asking"), triagedBy("butler")],
  ] as const)("%s の行には、絵を付けず「%sが対応中」の文から出し、ボタンの名前にも役の名前を 1 度だけ持たせる", (_card, name, shown, props) => {
    const label = labelOf(shown, props as Partial<Parameters<typeof QueuePanelBody>[0]>);
    expect([label.querySelector("svg"), label.textContent?.startsWith(`${name}が対応中`)]).toEqual([null, true]);
    expect(label.getAttribute("aria-label")?.split(name)).toHaveLength(2);
  });
});
