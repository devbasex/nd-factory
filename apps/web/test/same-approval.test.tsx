// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import { act, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { Draft, Together } from "../src/offline/outbox.ts";
import { approvalKey, type BellItem, bellItems, countedItems } from "../src/screens/frame/bell-items.ts";
import { WaitingLink } from "../src/screens/frame/waiting-link.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { DecisionStatus, useDecision } from "../src/screens/shared/decision.tsx";
import { ApprovalWaiting } from "../src/screens/waiting-detail.tsx";
import { createDetailMarks, DetailMarksContext } from "../src/screens/shared/detail-marks.ts";
import { type ProjectsSource, WaitingSide } from "../src/screens/waiting-list.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 確かめられない依頼の欄と、同じ承認を待つ依頼を 1 枚にまとめて両方へ答えること（#3610）

type ApprovalRow = ListRow<"approvals.list">;

const LISTED = Object.values((approvalsListDoc as unknown as { byProject: Record<string, { items: ApprovalRow[] }[]> }).byProject)
  .flatMap(([page]) => page!.items)
  .find(({ gate, place, answerable }) => gate === "ask" && place !== null && answerable)!;
const DETAIL = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map(({ item }) => item).find(({ gate }) => gate === "design")!;
const PLACE = LISTED.place!;
const PROJECT = { project_id: LISTED.project_id, team_id: "team_a", name: "acme" };
const DIGEST = DETAIL.material_digest;

const FIRST: ApprovalRow = { ...LISTED, approval_id: "apr_01935b4e-7c2a-7d10-8f3e-00000000f001" as never, gate: "design", title: "設計の承認", version: 3, pr: 12, material_digest: DIGEST, waiting_since: "2026-01-02T01:00:00.000Z" };
const SECOND: ApprovalRow = { ...FIRST, approval_id: "apr_01935b4e-7c2a-7d10-8f3e-00000000f002" as never, version: 5, waiting_since: "2026-01-02T02:00:00.000Z", place: { ...PLACE, container_id: "dev-9-b1c2d3" } };
const UNCONFIRMED: ApprovalRow = { ...FIRST, answerable: false, unconfirmed: [{ reason: "origin_unreadable", count: 2 }] };

// 書きかけの文の印。枠の代わりに持つ
let marks = createDetailMarks();

beforeEach(() => {
  marks = createDetailMarks();
  // jsdom には無いロック。いつも取れるものにする
  const locks = { request: (_name: string, ...rest: unknown[]) => (rest.at(-1) as (lock: object) => Promise<unknown>)({}), query: async () => ({ held: [] }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

const bellOf = (rows: readonly ApprovalRow[]): readonly BellItem[] =>
  bellItems({
    rows: [], containers: [], failures: [], confirmations: [], authRequests: [], now: NOW, approvals: rows, teams: [{ team_id: "team_a" }], projects: [PROJECT],
    machines: [{ machine_id: PLACE.machine_id, name: "acme-pc", dev_container_input: true }] as never,
  })!;

const draw = (node: ReactNode, rows: readonly ApprovalRow[], path?: string) =>
  render(<SessionFeedContext value={{ ...NO_FEED, kind: "ready", bell: bellOf(rows) }}><DetailMarksContext value={marks}>{node}</DetailMarksContext></SessionFeedContext>, undefined, path).host;

async function drawList(rows: readonly ApprovalRow[], path?: string) {
  const { client } = clientOf({ "approvals.list": () => ({ ok: true, items: rows, next_cursor: null }), "notices.list": () => ({ ok: true, items: [], next_cursor: null }) });
  const projects = (async () => ({ kind: "ok", items: [PROJECT] })) as unknown as ProjectsSource;
  const host = draw(<WaitingSide client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} projects={projects} />, rows, path);
  await settle();
  const idsIn = (section: string) => [...host.querySelectorAll(`[data-section="${section}"] [data-row]`)].map((row) => row.getAttribute("data-row"));
  return { host, idsIn };
}

/** 詳細を開く。rows は枠が読んだ一覧で、answers は approvals.answer の答え（無ければ確定） */
async function drawDetail(row: ApprovalRow, rows: readonly ApprovalRow[], over: Partial<Approval> = {}, answers: (item: Record<string, unknown>) => unknown = (item) => ({ ok: true, item: { approval_id: item["approval_id"], state: "answered", version: 9 } })) {
  const { triaged_by: _triaged, ...shared } = row;
  const approval = { ...DETAIL, ...shared, can_answer: true, cannot_answer_reason: null, relay: null, ...over };
  const { client, calls } = clientOf({ "approvals.get": () => ({ ok: true, item: approval }), "approvals.answer": answers });
  const frame = { projectNames: new Map(), projectTeams: null } as unknown as FrameState;
  const host = draw(<ApprovalWaiting client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} frame={frame} approvalId={row.approval_id} projectId={row.project_id} onSettled={() => {}} />, rows);
  await settle();
  const sent = () => calls.filter(({ name }) => name === "approvals.answer").map(({ item }) => item);
  return { host, sent };
}

async function approve(host: HTMLElement) {
  click(buttonNamed(host, "承認"));
  await settle();
}

const countOf = (rows: readonly ApprovalRow[]) => draw(<WaitingLink items={bellOf(rows)} side={null} />, rows).querySelector("[data-count]")?.textContent ?? null;

describe("確かめられない依頼", () => {
  it("承認待ちと分けた欄に、理由と件数と一緒に出す", async () => {
    const { host, idsIn } = await drawList([UNCONFIRMED, SECOND]);
    expect([idsIn("waiting"), idsIn("unconfirmed")]).toEqual([[SECOND.approval_id], [UNCONFIRMED.approval_id]]);
    const reason = host.querySelector('[data-section="unconfirmed"] [data-reason="origin_unreadable"]');
    expect(reason?.textContent).toContain("2 件");
  });

  it("理由が届いていない依頼も、同じ欄に出す", async () => {
    const { host, idsIn } = await drawList([{ ...UNCONFIRMED, unconfirmed: [] }]);
    expect(idsIn("unconfirmed")).toEqual([UNCONFIRMED.approval_id]);
    expect(host.querySelector('[data-row] [data-part="unconfirmed"]')?.textContent).toBe("確認できない理由は届いていません");
  });

  it("確かめられない依頼が無ければ、欄を出さない", async () => {
    expect((await drawList([FIRST])).host.querySelector('[data-section="unconfirmed"]')).toBeNull();
  });

  it.each([null, { result: "held", reason: "repository_unregistered", next: "register" } as const])("承認待ちの数に入れない（hold が %o）", (hold) => {
    expect(countOf([{ ...UNCONFIRMED, hold }])).toBeNull();
  });

  it("開くと中身と理由を読めるが、回答の欄は出さない", async () => {
    const { host } = await drawDetail(UNCONFIRMED, [], { can_answer: false, cannot_answer_reason: "unconfirmed" });
    expect(host.textContent).toContain("サインインは外部の IdP に任せます");
    expect(host.querySelector('[data-cannot-answer="unconfirmed"] [data-reason="origin_unreadable"]')).not.toBeNull();
    expect([host.querySelector("[data-answers]"), buttonNamed(host, "承認")]).toEqual([null, undefined]);
  });
});

describe("承認を取り直す依頼（#3721）", () => {
  const REASON = "main と衝突し、先頭が変わった";
  const REASKED: ApprovalRow = { ...FIRST, reasked: true };
  const merge = { pulls: [], head: null, into: null, deploys_checked: [], risks: [], reask: REASON };

  it("一覧の題の頭に印を付け、同じ承認を待つ依頼は 1 枚のままにする", async () => {
    const { host, idsIn } = await drawList([REASKED, { ...SECOND, reasked: true }]);
    expect(host.querySelector('[data-part="question"]')?.textContent).toBe("【再承認依頼】設計の承認");
    expect(idsIn("waiting")).toEqual([FIRST.approval_id]);
  });

  it("印の無い依頼と、前の版が端末に残した写しの題は変えない", async () => {
    const { host } = await drawList([{ ...FIRST, reasked: false }]);
    expect(host.querySelector('[data-part="question"]')?.textContent).toBe("設計の承認");
    const { host: old } = await drawList([FIRST]);
    expect(old.querySelector('[data-part="question"]')?.textContent).toBe("設計の承認");
  });

  it("詳細では、決めることより先に理由を 1 回だけ出す", async () => {
    const { host } = await drawDetail(REASKED, [REASKED], { material: { ...DETAIL.material!, merge } });
    const first = host.querySelector('[data-part="outline"] section');
    expect(first?.getAttribute("data-part")).toBe("reask");
    expect(first?.textContent).toContain(REASON);
    expect(host.textContent?.split(REASON)).toHaveLength(2);
  });

  it("理由の無い詳細には、理由の節を出さない", async () => {
    const { host } = await drawDetail(FIRST, [FIRST]);
    expect(host.querySelector('[data-part="outline"]')).not.toBeNull();
    expect(host.querySelector('[data-part="reask"]')).toBeNull();
  });
});

describe("同じ承認を待つ依頼", () => {
  it("1 枚にまとめ、1 件と数える", async () => {
    const { host, idsIn } = await drawList([SECOND, FIRST]);
    expect(idsIn("waiting")).toEqual([FIRST.approval_id]);
    expect(host.querySelector('[data-row] [data-part="twins"]')?.textContent).toContain("2 件");
    expect(countOf([SECOND, FIRST])).toBe("1");
  });

  it("まとめた依頼の URL から開いても、まとめた行を選ぶ", async () => {
    const { host } = await drawList([FIRST, SECOND], `/approvals?item=approval:${SECOND.approval_id}`);
    expect(host.querySelector('[aria-current="true"]')?.closest("[data-row]")?.getAttribute("data-row")).toBe(FIRST.approval_id);
  });

  it("1 回の回答を、それぞれの版で両方へ届ける", async () => {
    const { host, sent } = await drawDetail(FIRST, [FIRST, SECOND]);
    expect(host.querySelector('[data-part="twins"]')).not.toBeNull();
    await approve(host);
    expect(sent()).toMatchObject([
      { approval_id: FIRST.approval_id, answer: "approved", version: 3, material_digest: DIGEST },
      { approval_id: SECOND.approval_id, answer: "approved", version: 5, material_digest: DIGEST },
    ]);
    expect(new Set(sent().map((item) => item["idempotency_key"])).size).toBe(2);
  });

  it("もう一方へ届かなければ、残った依頼から回答するよう知らせる", async () => {
    const { host } = await drawDetail(FIRST, [FIRST, SECOND], {}, (item) => (item["approval_id"] === FIRST.approval_id ? { ok: true, item: { approval_id: FIRST.approval_id, state: "answered", version: 4 } } : { ok: false, status: 409, reason: "version_mismatch" }));
    await approve(host);
    expect(host.textContent).toContain("一覧に残っていたら、開いてもう一度回答してください");
  });

  it("もう一方の返事を待つ間も、開いた依頼はこの端末から答えたと覚える", async () => {
    const { host, sent } = await drawDetail(FIRST, [FIRST, SECOND], {}, (item) => (item["approval_id"] === FIRST.approval_id ? { ok: true, item: { approval_id: FIRST.approval_id, state: "answered", version: 4 } } : new Promise(() => {})));
    await approve(host);
    expect(sent()).toHaveLength(2);
    expect(marks.of(approvalKey(FIRST.approval_id)).answers.get(FIRST.approval_id)?.answeredHere).toBe(true);
  });

  it("開いた依頼が回答を受けなければ、もう一方へも届けない", async () => {
    const { host, sent } = await drawDetail(FIRST, [FIRST, SECOND], {}, () => ({ ok: false, status: 409, reason: "version_mismatch" }));
    await approve(host);
    expect(sent().map((item) => item["approval_id"])).toEqual([FIRST.approval_id]);
  });
});

// まとめたカードで、依頼を出したセッションごとの状態と「再開」を出すこと（#3803）
describe("まとめたカードのセッションの状態", () => {
  const idOf = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000f00${n}`;
  const NAMES = ["設計の会話", "実装の会話", "検査の会話"];
  const rowAt = (n: number, over: Partial<ApprovalRow> = {}): ApprovalRow => ({ ...FIRST, approval_id: `apr_01935b4e-7c2a-7d10-8f3e-00000000f00${n}` as never, waiting_since: `2026-01-02T0${n}:00:00.000Z`, place: { ...PLACE, container_id: idOf(n) }, ...over });
  const ROWS = [rowAt(1), rowAt(2), rowAt(3)];
  const OTHER_PC = "mch_01935b4e-7c2a-7d10-8f3e-00000000f009";

  /** states は、セッションごとのコンテナの状態。offlineAt の番目のセッションは、つながっていない別の PC に置く */
  async function drawCard(states: readonly string[], { rows = ROWS, offlineAt = null }: { rows?: readonly ApprovalRow[]; offlineAt?: number | null } = {}) {
    const placed = rows.map((row, i) => (i === offlineAt ? { ...row, place: { ...row.place!, machine_id: OTHER_PC as never } } : row));
    const machine = { machine_id: PLACE.machine_id, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], last_heartbeat_at: "2026-01-01T08:30:00.000Z" };
    const containers = states.map((state, i) => ({ machine_id: i === offlineAt ? OTHER_PC : PLACE.machine_id, session_id: idOf(i + 1), name: NAMES[i], project_id: PROJECT.project_id, repository: PLACE.repository, consultation: null, state, problem: null }));
    const feed = { ...NO_FEED, kind: "ready", facts: {}, bell: bellOf(placed), projects: [PROJECT], machines: [machine, { ...machine, machine_id: OTHER_PC, name: "acme-note", state: "offline" }], containers } as never;
    const sent = () => ({ ok: true, item: {} });
    const { client, calls } = clientOf({
      "approvals.list": () => ({ ok: true, items: placed, next_cursor: null }), "notices.list": () => ({ ok: true, items: [], next_cursor: null }),
      "session_secrets.list": () => ({ ok: true, items: [], next_cursor: null }), "session_clouds.list": () => ({ ok: true, items: [], next_cursor: null }),
      "session_containers.resume": sent, "session_containers.unpause": sent,
    });
    const projects = (async () => ({ kind: "ok", items: [PROJECT] })) as unknown as ProjectsSource;
    const { host } = render(<SessionFeedContext value={feed}><WaitingSide client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} projects={projects} /></SessionFeedContext>);
    await settle();
    const halts = () => [...host.querySelectorAll<HTMLElement>("[data-session-halt]")];
    return {
      host,
      count: () => host.querySelector('[data-part="halted-count"]')?.textContent ?? null,
      halts: () => halts().map((note) => [note.closest("li")!.querySelector('[data-part="session-name"]')?.textContent ?? null, note.dataset["sessionHalt"]]),
      resumeOf: (name: string) => host.querySelector<HTMLButtonElement>(`li[aria-label="${name}"] button`),
      controls: () => calls.filter((call) => call.name.startsWith("session_containers.")).map(({ name, item }) => [name, item["session_id"]]),
    };
  }

  it("動いていないセッションの数と、それぞれの名前と状態を出す。先頭のセッションが動いていても出す", async () => {
    const card = await drawCard(["running", "stopped", "paused"]);
    expect(card.count()).toContain("2 件");
    expect(card.halts()).toEqual([[NAMES[1], "stopped"], [NAMES[2], "paused"]]);
  });

  it("PC がつながっていないセッションも数え、「再開」は出さない", async () => {
    const card = await drawCard(["running", "running", "running"], { offlineAt: 2 });
    expect(card.count()).toContain("1 件");
    expect(card.halts()).toEqual([[NAMES[2], "disconnected"]]);
    expect(card.resumeOf(NAMES[2]!)).toBeNull();
  });

  it.each([
    [1, "session_containers.resume"],
    [2, "session_containers.unpause"],
  ] as const)("%i 番目の「再開」は、そのセッションだけへ %s を送る", async (at, name) => {
    const card = await drawCard(["stopped", "stopped", "paused"]);
    click(card.resumeOf(NAMES[at]!)!);
    await settle();
    expect(card.controls()).toEqual([[name, idOf(at + 1)]]);
  });

  it("PC がつながっていない停止中のセッションだけ、「再開」を押せない", async () => {
    const card = await drawCard(["stopped", "stopped", "running"], { offlineAt: 1 });
    expect([card.resumeOf(NAMES[0]!)!.disabled, card.resumeOf(NAMES[1]!)!.disabled]).toEqual([false, true]);
  });

  it("状態を確かめられないセッションは、並べるが数に入れない", async () => {
    const card = await drawCard(["running", "stopped"]);
    expect(card.count()).toContain("1 件");
    expect(card.halts()).toEqual([[NAMES[1], "stopped"], [idOf(3), "unknown"]]);
  });

  it("どのセッションも動いていれば、何も足さない", async () => {
    const card = await drawCard(["running", "running", "running"]);
    expect([card.count(), card.halts()]).toEqual([null, []]);
    expect(card.host.querySelector("[data-row]")!.children).toHaveLength(1);
  });

  it("同じセッションが 2 件出していれば、まとめない行と同じ出し方で 1 回だけ出す", async () => {
    const card = await drawCard(["stopped"], { rows: [rowAt(1), rowAt(2, { place: ROWS[0]!.place })] });
    expect([card.count(), card.halts()]).toEqual([null, [[null, "stopped"]]]);
  });

  it("止まっているセッションがあっても、1 枚にまとめ、1 件と数える", async () => {
    const { host } = await drawCard(["stopped", "paused", "running"]);
    expect([...host.querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"))).toEqual([ROWS[0]!.approval_id]);
    expect(host.querySelector('[data-part="twins"]')?.textContent).toContain("3 件");
    expect(countOf(ROWS)).toBe("1");
  });
});

// 2 件目の違い。base は 1 件目と 2 件目に共通で当てる値
const APART: [string, Partial<ApprovalRow>, Partial<ApprovalRow>][] = [
  ["持ち主が違う（ほかの人の PC の依頼は、置き場が届かない）", {}, { place: null }],
  ["PR が違う", {}, { pr: 13 }],
  ["PR の番号は同じでも、リポジトリが違う", {}, { place: { ...PLACE, repository: "acme/other" } }],
  ["資料の要約値が違う", {}, { material_digest: "f".repeat(64) }],
  ["承認の区分が違う", {}, { gate: "requirement" }],
  ["PR が無い", { pr: null }, {}],
  ["リリースの承認（本番へのマージ）", { gate: "merge" }, {}],
  ["リリースの承認（リリースの確認）", { gate: "release" }, {}],
  ["リリースの承認（リリースの PR のマージ）", { gate: "release_pull" }, {}],
];

describe.each(APART)("まとめない依頼: %s", (_name, base, over) => {
  const first = { ...FIRST, ...base };
  const second = { ...SECOND, ...base, ...over };

  it("別の行に出す", async () => {
    const { host } = await drawList([first, second]);
    expect([...host.querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"))).toEqual([first.approval_id, second.approval_id]);
  });

  it("1 回の回答は、開いた依頼だけへ届ける", async () => {
    const { host, sent } = await drawDetail(first, [first, second]);
    await approve(host);
    expect(sent().map((item) => item["approval_id"])).toEqual([first.approval_id]);
  });
});

it("リリースの承認は、すべて同じでも 1 件ずつ数える", () => {
  expect(countedItems(bellOf([{ ...FIRST, gate: "merge" }, { ...SECOND, gate: "merge" }]))).toHaveLength(2);
});

describe("つながらない間にまとめて押した回答の取り下げ", () => {
  type Pending = { answerTag: string; deadline: string; together?: Together };
  const TWIN = { ids: { approval_id: SECOND.approval_id }, targetId: SECOND.approval_id, version: 5 };
  const NOT_WITHDRAWN = "取り下げたことを確認できませんでした";

  /** 確定待ちを覚える端末。waiting は対象ごとの確定待ちで、ページを開き直しても残る */
  function deviceOf() {
    const waiting = new Map<string, Pending>();
    const checks = new Set<() => void>();
    const device = {
      ...io.device,
      press: async ({ targetId, together }: Draft) => {
        waiting.set(targetId, { answerTag: `tag-${targetId}`, deadline: "2026-01-02T06:00:00.000Z", ...(together === undefined ? {} : { together }) });
        return `tag-${targetId}`;
      },
      pendingOf: async (id: string) => waiting.get(id) ?? null,
      withdraw: async (tag: string): Promise<"removed" | "held"> => (waiting.delete(tag.replace("tag-", "")), "removed"),
      watch: (check: () => void) => (checks.add(check), () => checks.delete(check)),
    };
    const notify = () => act(async () => checks.forEach((check) => check()));
    return { device, waiting, notify };
  }

  /** 依頼の答えの口を開く。seen は、一覧に見えている同じ承認を待つほかの依頼で、「一覧が変わる」で空になる */
  function open({ device }: ReturnType<typeof deviceOf>, row: ApprovalRow, seen: readonly (typeof TWIN)[]) {
    const offline = { ...io, online: () => false, device } as unknown as ScreenIo;
    const { client } = clientOf({});
    const reload = () => {};
    function Probe() {
      const [twins, setTwins] = useState(seen);
      const decision = useDecision({ client: client as unknown as RouteClient<"R6">, io: offline, op: "approvals.answer", ids: { approval_id: row.approval_id }, targetId: row.approval_id, projectId: row.project_id, returnTo: "/", reload, twins, onConfirmed: () => {} });
      return (
        <>
          <button type="button" onClick={() => decision.submit({ answer: "approved" }, { version: 3, material_digest: DIGEST }, [])}>答える</button>
          <button type="button" onClick={() => setTwins([])}>一覧が変わる</button>
          {decision.pending === null ? null : <button type="button" onClick={decision.withdraw}>取り下げる</button>}
          <DecisionStatus decision={{ ...decision, pending: null }} state="waiting" delivery={null} held={null} online={false} />
        </>
      );
    }
    return render(<Probe />).host;
  }

  const press = async (host: HTMLElement, name: string) => {
    click(buttonNamed(host, name));
    await settle();
  };

  /** 両方を確定待ちに置いてから、一覧が変わったところまで進める */
  async function pressedBoth() {
    const world = deviceOf();
    const host = open(world, FIRST, [TWIN]);
    await press(host, "答える");
    expect([...world.waiting.keys()]).toEqual([FIRST.approval_id, SECOND.approval_id]);
    await world.notify();
    await press(host, "一覧が変わる");
    return { ...world, world, host };
  }

  it("一覧の状態が変わった後でも、押した時点の両方を取り下げる", async () => {
    const { host, waiting } = await pressedBoth();
    await press(host, "取り下げる");
    expect([...waiting.keys()]).toEqual([]);
    expect(host.textContent).not.toContain(NOT_WITHDRAWN);
  });

  it.each([["押した依頼", FIRST], ["まとめた相手", SECOND]])("ページを開き直した後に%sから取り下げても、両方を取り下げる", async (_name, row) => {
    const { world, waiting } = await pressedBoth();
    unmountAll();
    const host = open(world, row, []);
    await settle();
    await press(host, "取り下げる");
    expect([...waiting.keys()]).toEqual([]);
  });

  it.each<[string, (world: ReturnType<typeof deviceOf>) => void]>([
    ["読めない", ({ device }) => void (device.pendingOf = async () => Promise.reject(new Error("読めない")))],
    ["もう無い", ({ waiting }) => void waiting.delete(SECOND.approval_id)],
    ["送り始めていて消せない", ({ device }) => {
      const { withdraw } = device;
      device.withdraw = async (tag) => (tag === `tag-${SECOND.approval_id}` ? "held" : withdraw(tag));
    }],
  ])("相手の確定待ちが%sときは、取り下げが片方だけであることを出す", async (_name, broken) => {
    const { world, host, waiting } = await pressedBoth();
    broken(world);
    await press(host, "取り下げる");
    expect(waiting.has(FIRST.approval_id)).toBe(false);
    expect(host.textContent).toContain(NOT_WITHDRAWN);
  });

  it("まとめずに押した依頼の確定待ちは、同じ承認の依頼が後から並んでも取り下げない", async () => {
    const world = deviceOf();
    await press(open(world, SECOND, []), "答える");
    unmountAll();
    await press(open(world, FIRST, []), "答える");
    unmountAll();
    const host = open(world, FIRST, [TWIN]);
    await settle();
    await press(host, "取り下げる");
    expect([...world.waiting.keys()]).toEqual([SECOND.approval_id]);
  });

  it("相手だけを後から別に押し直していれば、その確定待ちは取り下げない", async () => {
    const { world, waiting } = await pressedBoth();
    unmountAll();
    await press(open(world, SECOND, []), "答える");
    unmountAll();
    const host = open(world, FIRST, []);
    await settle();
    await press(host, "取り下げる");
    expect([...waiting.keys()]).toEqual([SECOND.approval_id]);
  });
});
