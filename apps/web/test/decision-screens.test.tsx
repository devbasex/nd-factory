import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { ApprovalDetailScreen } from "../src/screens/approval-detail.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { useLocation } from "react-router";
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";

// R6 承認の詳細（#28 の受け入れ条件 12〜15 と #8）。読み出しの値は生成した見本で、状態の違いはその項目を上書きして作る

type Row = Record<string, unknown>;
const samplesOf = (doc: unknown) => (doc as { normal: { item: Row }[] }).normal.map((r) => r.item);
const [DESIGN, ISSUE_REQUEST, MERGE, RELEASE, , RELEASE_PULL] = samplesOf(approvalsGetDoc) as [Row, Row, Row, Row, Row, Row];
const materialOf = (row: Row, over: Row): Row => ({ ...(row["material"] as Row), ...over });
const ANSWERED_BY = { option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" };

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

const ioOf = (device: ScreenDevice | null, online = true): ScreenIo => ({
  online: () => online,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

type Options = {
  // 読み出しが順に返す行。尽きたら最後の行を返し続ける
  rows: Row[];
  // 答えの書き込みの結果。省けば成功
  answer?: (item: Row) => unknown;
  device?: ScreenDevice;
  online?: boolean;
  // ルーターの最初の場所
  at?: string;
  // 枠の一覧にある会話
  sessions?: SessionFeed["rows"];
  flags?: ReadonlyMap<string, boolean>;
};

// 今の場所。会話の横のパネルへ移ったことを確かめる
function Place() {
  const { pathname, search } = useLocation();
  return <i data-place={`${pathname}${search}`} />;
}

function screen({ rows, answer, device, online, at, sessions = [], flags = new Map() }: Options) {
  const calls: { name: string; item: Row }[] = [];
  let read = 0;
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      if (name.endsWith(".get")) return reply([{ ok: true, item: rows[Math.min(read++, rows.length - 1)] }]);
      return reply([answer?.(items[0]!) ?? { ok: true, item: { state: "answered", version: 2 } }]);
    },
  } as unknown;
  const first = rows[0]!;
  const common = { io: ioOf(device ?? null, online), role: "unknown" as const, frame: { projectNames: new Map(), projectTeams: null, teams: null, role: () => "unknown" as const }, self: null };
  const view = render(
    <SessionFeedContext value={{ ...NO_FEED, kind: "ready", rows: sessions }}>
      <Place />
      <FeatureFlagsContext value={flags}>
        <ApprovalDetailScreen {...common} client={client as RouteClient<"R6">} params={{ projectId: first["project_id"] as string, approvalId: first["approval_id"] as string }} />
      </FeatureFlagsContext>
    </SessionFeedContext>,
    {},
    at,
  );
  const marked = () => calls.filter((c) => c.name === "notices.mark_read").map((c) => c.item);
  const answers = () => calls.filter((c) => c.name.endsWith(".answer")).map((c) => c.item);
  const reads = () => calls.filter((c) => c.name.endsWith(".get")).length;
  return { ...view, answers, marked, reads };
}

const answerButtons = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>("[data-answers] button:not([aria-expanded])")].map((b) => b.textContent);

const radioOf = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLInputElement>('[data-answers] input[type="radio"], [data-relay-answer] input[type="radio"]')].find((radio) => radio.closest("label")?.textContent?.includes(label));

function type(element: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// 同じ操作と対象の、結果を確かめられていない件が残っている端末の作り物。新しいキー（anew）の登録だけが通る
function leftoverDevice(operation: string, field: string, row: Row) {
  const left = {
    id: "local-1",
    operation,
    userId: SESSION.userId,
    target: JSON.stringify([[field, row[field]]]),
    projectId: row["project_id"],
    item: { [field]: row[field], idempotency_key: "key-old" },
    input: {},
    idempotencyKey: "key-old",
    resend: "with_body",
    phase: "stopped",
    sentAt: null,
    sentPerf: null,
    lastReply: null,
  };
  const removed: Row[] = [];
  const records = {
    claim: async (_write: Row, anew: boolean) => (anew ? { kind: "created" } : { kind: "existing", write: left }),
    update: async () => {},
    remove: async (write: Row) => void removed.push(write),
  };
  return { device: { ...pendingDevice(null).device, records } as unknown as ScreenDevice, removed };
}

// 「新しく送る」を押して出る確認のダイアログ
function openAnew(host: HTMLElement): HTMLElement {
  click(buttonNamed(host, "新しく送る"));
  return host.querySelector<HTMLElement>('[role="dialog"]')!;
}
const confirmAnew = (dialog: HTMLElement) => click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "新しく送る"));
const shownIn = (dialog: HTMLElement) => [...dialog.querySelectorAll("dd")].map((d) => d.textContent);

// 確定待ちを持つ端末の作り物
function pendingDevice(entry: { answerTag: string; deadline: string } | null) {
  let current = entry;
  const listeners = new Set<() => void>();
  const press = vi.fn(async () => {
    current = { answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" };
    for (const l of listeners) l();
    return "tag-1";
  });
  const withdraw = vi.fn(async () => {
    current = null;
    for (const l of listeners) l();
    return "removed" as const;
  });
  let rejection: string | null = null;
  // 確定待ちを後で送り、サーバーが拒んだ
  const reject = (reason: string) =>
    act(() => {
      current = null;
      rejection = reason;
      for (const l of listeners) l();
    });
  const device = {
    takeRejection: () => {
      const found = rejection;
      rejection = null;
      return found;
    },
    begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
    apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
    deny: async () => "held",
    readSnapshot: async () => ({ kind: "none" }),
    press,
    withdraw,
    pendingOf: async () => current,
    watch: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
    subscribe: () => () => {},
  } as unknown as ScreenDevice;
  return { device, press, withdraw, reject };
}

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterEach(unmountAll);

const ready = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="rows"]')).not.toBeNull());

describe("要求の承認の資料（#2559）", () => {
  const [FIRST, AGAIN] = samplesOf(approvalsGetDoc).filter((row) => row["gate"] === "requirement") as [Row, Row];
  const RELAY = samplesOf(approvalsGetDoc).find((row) => row["relay"] !== null)!["relay"] as Row;
  const shown = async (row: Row) => {
    const { host } = screen({ rows: [row] });
    await ready(host);
    return host;
  };
  const part = (host: HTMLElement, name: string) => host.querySelector(`[data-requirement="${name}"]`);
  const parts = (host: HTMLElement) => [...host.querySelectorAll("[data-requirement]")].map((e) => e.getAttribute("data-requirement"));

  it("何のために作るか・受け入れ条件・変えないこと・「決めること」（推す案と理由）を、その場に出す", async () => {
    const host = await shown(FIRST);
    expect(parts(host)).toEqual(["purpose", "criteria", "unchanged", "decisions"]);
    expect(part(host, "purpose")?.textContent).toContain("目当ての月の請求を探すのに時間がかかっている");
    expect([...part(host, "criteria")!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["月を選ぶと、その月の請求だけが並ぶ", "選んだ月が URL に残り、開き直しても同じ一覧が出る"]);
    expect(part(host, "unchanged")?.textContent).toContain("請求の並び順");
    for (const text of ["月をどう選ぶか", "一覧の上に月の選択欄を置く", "操作が 1 回で済み"]) expect(part(host, "decisions")?.textContent).toContain(text);
  });

  it("取り直しは、前に承認した受け入れ条件から、変えた・足した・消した条件を見分けて出す", async () => {
    const host = await shown(AGAIN);
    const lines = [...part(host, "changes")!.querySelectorAll("[data-change]")].map((li) => [li.getAttribute("data-change"), li.querySelector(".nd-badge-text")?.textContent, li.lastElementChild?.textContent]);
    expect(lines).toEqual([
      ["changed", "変更した条件", "変更前1 回に 100 件まで書き出せる変更後1 回に 1,000 件まで書き出せる"],
      ["added", "追加した条件", "書き出した人と時刻が操作の記録に残る"],
      ["removed", "削除した条件", "書き出しの終わりをメールで知らせる"],
    ]);
  });

  it("取り次ぎの資料があっても、受け入れ条件を折り畳みに入れない", async () => {
    const host = await shown({ ...FIRST, relay: RELAY });
    expect(part(host, "criteria")).not.toBeNull();
    expect(part(host, "criteria")?.closest("details")).toBeNull();
  });

  it("項目を持たない資料は、ある項目だけを出し、無い項目の節も「対応していません」も出さない", async () => {
    const { purpose: _p, unchanged: _u, decisions: _d, ...rest } = FIRST["material"] as Row;
    const some = await shown({ ...FIRST, material: { ...rest, rollback: { state: "known", steps: "設定を戻す", minutes: 5, data_change: false } } });
    expect(parts(some)).toEqual(["criteria"]);
    expect(some.textContent).toContain("設定を戻す");
    expect(some.querySelector("[data-told='unsupported']")).toBeNull();
    const { acceptance_criteria: _a, ...none } = rest;
    // 今の受け入れ条件が届かなければ、前の条件だけでは比べない
    for (const material of [none, { ...none, approved_criteria: ["絞れる"] }, null]) {
      const host = await shown({ ...FIRST, material });
      expect(parts(host)).toEqual([]);
      expect(host.querySelector("[data-told='unsupported']")).toBeNull();
      expect(answerButtons(host)).toEqual(["承認", "却下"]);
    }
  });
});

describe("承認の詳細（R6）", () => {
  it("承認資料のハッシュ値を人が読む所に出さず（#1488）、「承認」は確認のダイアログなしの 1 手で確定する", async () => {
    const { host, answers } = screen({ rows: [DESIGN] });
    await ready(host);
    const material = host.querySelector<HTMLElement>("[data-material]")!;
    expect(host.textContent).not.toContain((DESIGN["material_digest"] as string).slice(0, 8));
    expect(material.querySelector("script")).toBeNull();
    click(buttonNamed(host, "承認"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({
      answer: "approved",
      approval_id: DESIGN["approval_id"],
      version: DESIGN["version"],
      material_digest: DESIGN["material_digest"],
    });
  });

  it("「変更要求」は理由の欄を開き、理由が空なら文言を出して確定しない", async () => {
    const { host, answers } = screen({ rows: [DESIGN] });
    await ready(host);
    expect(host.querySelector("textarea")).toBeNull();
    click(buttonNamed(host, "変更要求"));
    click(buttonNamed(host, "変更要求を確定する"));
    await until(() => expect(host.textContent).toContain("直す所を入力してください"));
    expect(answers()).toHaveLength(0);
    type(host.querySelector("textarea")!, "作り物の指摘");
    click(buttonNamed(host, "変更要求を確定する"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "request_changes", reason: "作り物の指摘" });
  });

  it("書きかけの答えは、ほかのページへ移って戻っても残り、資料が変わった依頼と、答えが決まった依頼には出さない（#2290）", async () => {
    const reopen = async (row: Row) => {
      unmountAll();
      const { host } = screen({ rows: [row] });
      await until(() => expect(host.textContent).toContain(String(row["title"])));
      return host.querySelector("textarea")?.value;
    };
    const { host } = screen({ rows: [DESIGN] });
    await ready(host);
    click(buttonNamed(host, "変更要求"));
    type(host.querySelector("textarea")!, "書きかけの指摘");
    expect(await reopen(DESIGN)).toBe("書きかけの指摘");
    expect(await reopen({ ...DESIGN, material_digest: "f".repeat(64) })).toBeUndefined();
    await reopen({ ...DESIGN, state: "answered", answer: { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" } });
    expect(await reopen(DESIGN)).toBeUndefined();
  });

  it.each([
    ["agent", true, "開発者モードの AI の操作"],
    ["connected", true, "開発者モードの接続中"],
    [null, true, null],
    ["agent", false, null],
  ])("答えに付いた開発者モードの印（%s）を、フィーチャートグル local_browser が On のときだけ出す（%s）", async (developer_mode, on, text) => {
    const row = { ...DESIGN, state: "answered", answer: { ...ANSWERED_BY, word: "approved", reason: null, developer_mode } };
    const { host } = screen({ rows: [row], flags: new Map([["local_browser", on]]) });
    await until(() => expect(host.querySelector("[data-answered]")).not.toBeNull());
    const answered = host.querySelector("[data-answered]")!.textContent!;
    expect(answered).toContain("acme");
    if (text === null) expect(answered).not.toContain("開発者モード");
    else expect(answered).toContain(text);
  });

  it("答えは「承認」と「変更要求」だけ。Issue を外すのは、キューのページで行う", async () => {
    const { host } = screen({ rows: [DESIGN] });
    await ready(host);
    expect(answerButtons(host)).toEqual(["承認", "変更要求"]);
  });

  it("設計の承認は、その Pull Request の版の文書を開くリンクを出す。Pull Request の無い承認と、マージの承認には出さない", async () => {
    const pr = MERGE["pull_request"];
    const linkOf = async (row: Row) => {
      const { host } = screen({ rows: [row] });
      await ready(host);
      const link = [...host.querySelectorAll("a")].find((a) => a.textContent === "この Pull Request の文書を読む");
      unmountAll();
      return link?.getAttribute("href");
    };
    expect(await linkOf({ ...DESIGN, pull_request: pr })).toBe(`/p/${DESIGN["project_id"]}/docs?repo=acme%2Fapi&ref=pr%3A36`);
    expect(await linkOf(DESIGN)).toBeUndefined();
    expect(await linkOf(MERGE)).toBeUndefined();
  });

  it("設計の承認は、文書の差分とレビューの指摘を、別の見出しに出す。Pull Request が無ければ、値の無い欄を出さない（#1488）", async () => {
    const { host } = screen({ rows: [DESIGN] });
    await ready(host);
    expect([...host.querySelectorAll("dt")].find((d) => d.textContent === "Pull Request")).toBeUndefined();
    expect([...host.querySelectorAll('[data-outline="documents"] a')].map((a) => a.getAttribute("href"))).toEqual(["https://github.com/acme/web/issues/12"]);
    click(buttonNamed(host, "差分"));
    expect(host.querySelector("[data-diff]")?.textContent?.trimEnd()).toBe(((DESIGN["material"] as Row)["diff"] as string).trimEnd());
    click(buttonNamed(host, "確認結果"));
    expect(host.querySelector("[data-review]")?.textContent).toContain("戻り先の決まりを引く節が古い");
    expect(host.querySelector("[data-review]")?.textContent).toContain("docs/design.md:12");
  });

  it("古い NDF が出す設計の承認は、設計の要約とタブを出し、要求の承認の節を混ぜず、承認できる（#2559）", async () => {
    const { host, answers } = screen({ rows: [DESIGN] });
    await ready(host);
    expect([...host.querySelectorAll(".nd-tabs button")].map((b) => b.textContent)).toEqual(["概要", "差分", "確認結果"]);
    expect(host.querySelector("[data-material]")?.textContent).toContain("設計の要約");
    expect(host.querySelector("[data-requirement]")).toBeNull();
    click(buttonNamed(host, "承認"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "approved", approval_id: DESIGN["approval_id"] });
  });

  it("差分の中の文字は、HTML として解釈しない", async () => {
    const diff = '--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n-<b>前</b>\n+<img src=x onerror="alert(1)"><script>alert(1)</script>';
    const { host } = screen({ rows: [{ ...DESIGN, material: materialOf(DESIGN, { diff }) }] });
    await ready(host);
    click(buttonNamed(host, "差分"));
    const shown = host.querySelector("[data-diff]")!;
    expect(shown.textContent?.trimEnd()).toBe(diff);
    expect(shown.querySelector("img, script, b")).toBeNull();
    expect([...shown.querySelectorAll("[data-kind]")].map((line) => line.getAttribute("data-kind"))).toEqual(["plain", "plain", "hunk", "del", "add"]);
  });

  it("資料の項目は、値・「無し」・「取れませんでした」・「この NDF は知らせません」を見分けて出す", async () => {
    const material = materialOf(MERGE, {
      impact: { state: "none", detail: "文書だけの変更" },
      unverified: { state: "unavailable", reason: "回答が途中で切れた", items: [{ what: "速さ", impact: "遅くなる" }] },
    });
    const { rollback: _rollback, ...old } = material;
    const { host } = screen({ rows: [{ ...MERGE, material: old }] });
    await ready(host);
    const told = (name: string) => host.querySelector(`[data-item="${name}"]`);
    expect(told("behavior_change")?.getAttribute("data-told")).toBe("known");
    expect(told("impact")?.textContent).toBe("なし: 文書だけの変更");
    expect(told("unverified")?.textContent).toBe("取得できませんでした: 回答が途中で切れた");
    // 取れなくても、見つかった分は出す
    expect(host.querySelector("[data-material]")?.textContent).toContain("問題が起きたときの影響: 遅くなる");
    expect(told("rollback")?.textContent).toBe("このバージョンの NDF は対応していません");
    expect(host.textContent).not.toContain("問題なし");
  });

  it("会話が残っている承認は、通知の印を添えて会話の横のパネルへ移し、ほかのコンテナの会話へは移さない", async () => {
    const place = MERGE["place"] as { machine_id: string; container_id: string };
    const rows = (container_id: string) => [{ row: { machine_id: place.machine_id, container_id, session_id: "run-7", status: null } }] as unknown as SessionFeed["rows"];
    const at = "/p/x/approvals/y?notice=ntc_1";
    const moved = screen({ rows: [MERGE], at, sessions: rows(place.container_id) });
    const where = (host: HTMLElement) => host.querySelector("[data-place]")?.getAttribute("data-place");
    await until(() => expect(where(moved.host)).toBe(`/m/${place.machine_id}/c/${place.container_id}/sessions/run-7?panel=approval&id=${String(MERGE["approval_id"])}&notice=ntc_1`));
    const stayed = screen({ rows: [MERGE], at, sessions: rows("dev-2-ffffff") });
    await ready(stayed.host);
    expect(where(stayed.host)).toBe(at);
  });

  it("リリースの確認は、利用者への影響・バージョンの理由・含まれる PR を出し、課題を外す答えは出さない", async () => {
    const { host } = screen({ rows: [RELEASE] });
    await ready(host);
    const text = host.querySelector("[data-material]")!.textContent;
    for (const part of ["利用者への影響", "請求の一覧を、月で絞り込める", "バージョンの理由", "機能の追加に当たる", "取得できませんでした: 判断の回答に書かれていなかった"]) expect(text).toContain(part);
    click(buttonNamed(host, "含まれる Pull Request 1"));
    expect(host.querySelector('[data-item="included_pulls"]')?.textContent).toContain("#36");
    expect(answerButtons(host)).toEqual(["承認", "却下"]);
  });

  it.each<[string, { answer: string; reason?: string }]>([["承認", { answer: "approved" }], ["却下", { answer: "request_changes", reason: "#34: 月の並びを新しい順にする" }]])("設計・リリース承認に「%s」で 1 回で答えられる（#3096）", async (answer, sent) => {
    const { host, answers } = screen({ rows: [RELEASE] });
    await ready(host);
    click(buttonNamed(host, answer));
    if (sent.reason !== undefined) {
      expect(answers()).toEqual([]);
      type(host.querySelector("textarea")!, sent.reason);
      click(buttonNamed(host, "却下を確定する"));
    }
    await until(() => expect(answers()).toMatchObject([sent]));
    if (sent.reason === undefined) expect(answers()[0]).not.toHaveProperty("reason");
  });

  it("リリースの PR の承認は、NDF が知らせた項目をすべて出し、知らせない項目だけを「対応していません」にする", async () => {
    const { host } = screen({ rows: [{ ...RELEASE_PULL, material: materialOf(RELEASE_PULL, { on_github: "GitHub でマージする" }) }] });
    await ready(host);
    const { merge } = RELEASE_PULL["material"] as { merge: { pulls: string[]; head: string; into: string; deploys_checked: string[]; risks: string[] } };
    const text = host.querySelector("[data-material]")!.textContent;
    for (const part of ["2.4.0", "GitHub でマージする", "main へ", ...merge.deploys_checked, ...merge.risks]) expect(text).toContain(part);
    expect(host.querySelector('[data-outline="documents"] a[href="https://github.com/acme/api/pull/40"]')).not.toBeNull();
    expect(host.querySelector(`[data-part="merge-line"] a[href="https://github.com/acme/api/commit/${merge.head}"]`)?.textContent).toBe(merge.head.slice(0, 7));
    const unsupported = [...host.querySelectorAll('[data-told="unsupported"]')].map((item) => item.getAttribute("data-item"));
    expect(unsupported).toEqual(["designs", "user_impact", "level_reason", "rollback"]);
    click(buttonNamed(host, "含まれる Pull Request 3"));
    expect(host.querySelector(`[data-tab="pulls"] a[href="${merge.pulls[0]!}"]`)).not.toBeNull();
    expect(host.querySelector('[data-tab="pulls"] [data-told="unsupported"]')).toBeNull();
  });

  it("設計の項目を知らせない前の版の NDF のリリースの承認も、設計の欄のほかは今までどおり読めて答えられ、却下の理由に Issue の直しの書き方を出さない（#3096）", async () => {
    const { designs: _designs, ...material } = RELEASE["material"] as Row;
    const old = { ...RELEASE, material };
    const { host, answers } = screen({ rows: [old] });
    await ready(host);
    expect(host.querySelector('[data-item="designs"]')?.textContent).toBe("このバージョンの NDF は対応していません");
    for (const part of ["このバージョンをリリースしてよいか", "請求の一覧を、月で絞り込める", "機能の追加に当たる"]) expect(host.textContent).toContain(part);
    click(buttonNamed(host, "却下"));
    expect(host.querySelector("[data-answers]")?.textContent).not.toContain("#41");
    click(buttonNamed(host, "承認"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "approved", approval_id: RELEASE["approval_id"] });
  });

  it("リリースの PR の承認は、決めること・推す回答・要点・選ぶとどうなるか・読む資料（その PR のタイトルとリンク）を先に出し、含む PR をタイトルとリンクで出す（#1488）", async () => {
    const { host } = screen({ rows: [RELEASE_PULL] });
    await ready(host);
    const outline = host.querySelector('[data-part="outline"]')!;
    expect([...outline.querySelectorAll("[data-outline]")].map((e) => e.getAttribute("data-outline"))).toEqual(["decide", "recommendation", "points", "options", "documents"]);
    expect(outline.querySelector('[data-outline="decide"]')?.textContent).toContain("リリースの Pull Request を本番へマージしてよいか");
    expect(outline.querySelector('[data-outline="recommendation"]')?.textContent).toContain((RELEASE_PULL["material"] as Row)["recommendation"] as string);
    expect([...outline.querySelectorAll("[data-outline-option]")].map((e) => e.getAttribute("data-outline-option"))).toEqual(["承認", "却下"]);
    const head = outline.querySelector('[data-outline="documents"] a');
    expect([head?.getAttribute("href"), head?.parentElement?.textContent]).toEqual(["https://github.com/acme/api/pull/40", "Pull Request #40（Release: 2.4.0）"]);
    // 推奨と PR のリンクは、元の資料の中で繰り返さない
    expect(host.querySelector('[data-material] [data-part="release-pull"], [data-material] [data-part="recommendation"]')).toBeNull();
    expect(host.querySelector('[data-material] a[href="https://github.com/acme/api/pull/40"]')).toBeNull();
    // 5 つの並びの後に、マージ先と判断に必要な項目が並ぶ
    const order = [...host.querySelectorAll('[data-part="outline"], [data-part="merge-line"], .nd-decide')].map((e) => e.getAttribute("data-part") ?? "decide");
    expect(order).toEqual(["outline", "merge-line", "decide"]);
    click(buttonNamed(host, "含まれる Pull Request 3"));
    const links = [...host.querySelectorAll('[data-tab="pulls"] a')].map((a) => [a.getAttribute("href"), a.textContent]);
    expect(links).toEqual([
      ["https://github.com/acme/api/pull/36", "#36 請求の一覧を月で絞り込めるようにする"],
      ["https://github.com/acme/api/pull/37", "#37 請求の CSV に月の列を足す"],
      // GitHub からタイトルを読めなかった PR は、URL のリンクのまま出す
      ["https://github.com/acme/api/pull/38", "https://github.com/acme/api/pull/38"],
    ]);
  });

  it("同じ文の未検証のリスクは 1 行と件数にまとめ、開けばすべての行を読める", async () => {
    const { host } = screen({ rows: [RELEASE_PULL] });
    await ready(host);
    const { risks } = (RELEASE_PULL["material"] as { merge: { risks: string[] } }).merge;
    const grouped = host.querySelector('[data-risk-count="3"]')!;
    expect(grouped.querySelector("summary")?.textContent).toBe("検証環境のデプロイの記録が無い（3 件）");
    expect([...grouped.querySelectorAll("details li")].map((li) => li.textContent)).toEqual(risks);
  });

  it("推奨を知らせない NDF の資料には、推奨の欄を出さない", async () => {
    const { recommendation: _, ...material } = RELEASE_PULL["material"] as Row;
    const { host } = screen({ rows: [{ ...RELEASE_PULL, material }] });
    await ready(host);
    expect(host.querySelector('[data-outline="recommendation"]')).toBeNull();
  });

  it("リリースの PR の承認は、判断に必要な項目のすぐ下に残りの確認を出し、まとめの Issue の URL をリンクにする", async () => {
    const { host } = screen({ rows: [RELEASE_PULL] });
    await ready(host);
    const section = host.querySelector('.nd-decide + [data-part="confirmations"]');
    expect(section?.textContent).toContain((RELEASE_PULL["material"] as Row)["confirmations"] as string);
    expect(section?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/api/issues/41");
  });

  it("残りの確認を知らせない NDF の資料には、残りの確認の欄を出さない", async () => {
    const { confirmations: _, ...material } = RELEASE_PULL["material"] as Row;
    const { host } = screen({ rows: [{ ...RELEASE_PULL, material }] });
    await ready(host);
    expect(host.querySelector('[data-part="confirmations"]')).toBeNull();
  });

  it("設計・リリース承認とリリースの PR の承認は種類の名前で見分けられ、資料の先頭に承認の種類ごとの固定の文を出さない", async () => {
    const shown = async (row: Row) => {
      const { host } = screen({ rows: [row] });
      await ready(host);
      return host.textContent;
    };
    const version = await shown(RELEASE);
    expect(version).toContain("◆設計・リリース承認");
    const pull = await shown(RELEASE_PULL);
    expect(pull).toContain("リリースの Pull Request のマージの承認");
    expect(pull).not.toContain("◆設計・リリース承認");
    for (const row of [DESIGN, MERGE, RELEASE, RELEASE_PULL]) {
      const text = await shown(row);
      for (const fixed of ["を決めます。", "してよいかを決めます"]) expect(text).not.toContain(fixed);
    }
  });

  it("レビューを省いた設計は理由を出し、「問題なし」とは書かない", async () => {
    const material = materialOf(DESIGN, { design_review: { skipped: "変更が小さい", rounds: null, findings: [] } });
    const { host } = screen({ rows: [{ ...DESIGN, material }] });
    await ready(host);
    click(buttonNamed(host, "確認結果"));
    const review = host.querySelector("[data-review]")!;
    expect(review.textContent).toContain("レビューをスキップしました: 変更が小さい");
    expect(review.textContent).not.toContain("0 件");
    expect(host.textContent).not.toContain("問題なし");
  });

  it("本番へのマージの承認は、含む Pull Request・先頭のコミット・マージ先・検証環境の結果・危険・変更の量と CI を出し、却下すると止まることを出す", async () => {
    const { host, answers } = screen({ rows: [MERGE] });
    await ready(host);
    const merge = (MERGE["material"] as Row)["merge"] as { pulls: string[]; head: string; into: string; deploys_checked: string[]; risks: string[] };
    const link = host.querySelector(`[data-material] a[href="${merge.pulls[0]!}"]`);
    expect(link).not.toBeNull();
    // 含まれる PR は、番号とタイトルのリンクで出す
    expect([...host.querySelectorAll(`[data-material] a[href="${merge.pulls[0]!}"]`)].map((a) => a.textContent)).toContain("#36 請求の一覧を月で絞り込めるようにする");
    // マージ先のブランチの名前と、7 字に縮めた先頭のコミットを 1 行に出す。枠は付けない
    const line = host.querySelector('[data-part="merge-line"]')!;
    expect(line.textContent).toBe(`main へ · ${merge.head.slice(0, 7)}`);
    expect(line.querySelector("a")?.getAttribute("href")).toBe(`https://github.com/acme/api/commit/${merge.head}`);
    expect(line.querySelector("a")?.getAttribute("title")).toBe(merge.head);
    expect(host.querySelector(".nd-decide")).toBeNull();
    const overview = host.querySelector("[data-material]")!.textContent;
    click(buttonNamed(host, "確認結果"));
    const text = overview + host.querySelector("[data-material]")!.textContent;
    for (const value of [...merge.deploys_checked, ...merge.risks]) expect(text).toContain(value);
    expect(text).toContain("変更したファイル 6 個、240 行。 CI は成功しました。");
    click(buttonNamed(host, "却下"));
    expect(host.querySelector("[data-answers]")?.textContent).toContain("却下すると、この Issue はそこで止まります");
    expect(answers()).toHaveLength(0);
  });

  it("GitHub から読めないときは、その旨を出したまま答えられる。知らない項目と途中で切った項目の名前も出す", async () => {
    const row = { ...MERGE, pull_request: { ...(MERGE["pull_request"] as Row), github: null }, material: materialOf(MERGE, { truncated: ["diff"] }) };
    const { host } = screen({ rows: [row] });
    await ready(host);
    click(buttonNamed(host, "確認結果"));
    expect(host.textContent).toContain("変更量と CI の結果は、GitHub から取得できませんでした。");
    expect(host.textContent).toContain("未対応の項目: audience");
    expect(host.textContent).toContain("長いため途中で切った項目: diff");
    expect(buttonNamed(host, "承認")?.disabled).toBe(false);
  });

  it("答えられない人には、資料を出したまま、答えの欄の代わりに答えられる人を出す", async () => {
    const { host } = screen({ rows: [{ ...DESIGN, can_answer: false, cannot_answer_reason: "not_owner" }] });
    await ready(host);
    expect(host.querySelector("[data-material]")).not.toBeNull();
    expect(host.querySelector("[data-answers]")).toBeNull();
    expect(host.querySelector('[data-cannot-answer="not_owner"]')?.textContent).toContain("PC を登録した人だけ");
  });

  it.each([
    ["not_waiting", "この依頼を出した実行は、もう待っていません"],
    ["replaced", "同じ承認を別の実行が出し直しました"],
  ])("依頼を出した実行が待っていなければ、答えの欄の代わりに理由を出し、持ち主かどうかの文にしない（#1181）: %s", async (reason, text) => {
    const { host } = screen({ rows: [{ ...DESIGN, can_answer: false, cannot_answer_reason: reason }] });
    await ready(host);
    expect(host.querySelector("[data-answers]")).toBeNull();
    const note = host.querySelector(`[data-cannot-answer="${reason}"]`)?.textContent ?? "";
    expect(note).toContain(text);
    expect(note).not.toContain("PC を登録した人だけ");
  });

  it("起票の依頼は、送信先・公開範囲・題・本文・ラベルを出し、答えは「起票する」と「起票しない」の 2 つだけ", async () => {
    const { host, answers } = screen({ rows: [ISSUE_REQUEST] });
    await ready(host);
    const request = ISSUE_REQUEST["issue_request"] as { repository: string; title: string; body: string; labels: string[] };
    for (const text of ["送信先", request.repository, "公開範囲", "private", request.title, request.body, ...request.labels]) {
      expect(host.textContent).toContain(text);
    }
    // 承認ゲートの見出し（PR へのリンク）は出さない
    expect(host.textContent).not.toContain("Pull Request");
    expect(answerButtons(host)).toEqual(["起票する", "起票しない"]);
    click(buttonNamed(host, "起票しない"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "rejected" });
    expect(answers()[0]).not.toHaveProperty("reason");
  });

  it("答え済みは、ボタンの代わりに答え・答えた人・時刻を出し、NDF へ渡せていない間はその旨を出す", async () => {
    const answered = { ...DESIGN, state: "answered", delivery: "delivering", answer: { word: "approved", reason: null, ...ANSWERED_BY } };
    const { host } = screen({ rows: [answered] });
    await ready(host);
    expect(host.querySelector("[data-answers]")).toBeNull();
    const result = host.querySelector("[data-answered]")!;
    expect(result.textContent).toContain("承認");
    expect(result.textContent).toContain("acme");
    expect(result.querySelector("time")?.getAttribute("datetime")).toBe(ANSWERED_BY.answered_at);
    expect(host.textContent).toContain("回答は受け付けました。実行へ渡しています");
  });

  it("着手の条件の無い受け入れテストの依頼は、答え済みにも、押したボタンの「済んだ」を出す（#2717）", async () => {
    const asked = samplesOf(approvalsGetDoc).find((row) => row["gate"] === "verify" && row["relay"] === null)!;
    const verify = { ...(asked["material"] as { verify: Row }).verify, acceptance_test_id: "acme-row-1", has_condition: false };
    const { host } = screen({ rows: [{ ...asked, state: "answered", material: materialOf(asked, { verify }), answer: { word: "as_expected", reason: null, ...ANSWERED_BY } }] });
    await ready(host);
    expect(host.querySelector("[data-answered] dd")?.textContent).toBe("済んだ");
  });

  it("答えを NDF へ渡せなければ、理由と端末で打つコマンドを出し、もう一度答えられる（#576）", async () => {
    const { host } = screen({ rows: [{ ...DESIGN, delivery: "failed", delivery_reason: "answer_unavailable", delivery_text: null }] });
    await ready(host);
    const note = host.querySelector('[data-delivery="failed"]')!;
    expect(note.textContent).toContain("フロントからの回答を渡せませんでした");
    expect([...note.querySelectorAll("code")].map((c) => c.textContent)).toEqual([expect.stringMatching(/^ndf run \d+ --approve$/), expect.stringMatching(/^ndf run \d+ --reject /)]);
    expect(host.querySelector("[data-answers]")).not.toBeNull();

    const failed = screen({ rows: [{ ...DESIGN, delivery: "failed", delivery_reason: "launch_failed", delivery_text: "tmux が無い" }] });
    await ready(failed.host);
    expect(failed.host.querySelector('[data-delivery="failed"]')!.textContent).toContain("tmux が無い");
  });

  it("NDF が先頭の違いで答えを断ったら、読んだ後に中身が変わったことと NDF の理由を出し、もう一度答えられる（#1111）", async () => {
    const why = "#7 への回答を記録しない: 回答した先頭 0123456789ab は今の先頭 fedcba987654 と違う";
    const { host } = screen({ rows: [{ ...DESIGN, delivery: "failed", delivery_reason: "approval_changed", delivery_text: why }] });
    await ready(host);
    const note = host.querySelector('[data-delivery="failed"]')!;
    expect(note.textContent).toContain("読んだ後に承認の中身が変わったため");
    expect(note.textContent).toContain(why);
    expect(note.querySelector("code")).toBeNull();
    expect(host.querySelector("[data-answers]")).not.toBeNull();
  });

  it("答えたら、この端末に届いているその依頼の通知だけを閉じる（#1329）", async () => {
    const closed: string[] = [];
    const shown = [DESIGN["approval_id"] as string, "apr_other"].map((tag) => ({ tag, close: () => void closed.push(tag) }));
    const workers = { getRegistration: async () => ({ getNotifications: async ({ tag }: { tag: string }) => shown.filter((n) => n.tag === tag) }) };
    Object.defineProperty(navigator, "serviceWorker", { value: workers, configurable: true });
    const { host } = screen({ rows: [DESIGN, { ...DESIGN, state: "answered", answer: { word: "approved", reason: null, ...ANSWERED_BY } }] });
    await ready(host);
    expect(closed).toEqual([]);
    click(buttonNamed(host, "承認"));
    await until(() => expect(closed).toEqual([DESIGN["approval_id"]]));
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("取り消した依頼は、もう答えを待っていないことと今の状態を出す", async () => {
    const { host } = screen({ rows: [{ ...DESIGN, state: "canceled" }] });
    await ready(host);
    expect(host.querySelector("[data-answers]")).toBeNull();
    expect(host.textContent).toContain("この依頼はもう回答を待っていません");
    expect(host.textContent).toContain("取り消し済み");
  });

  it("409 version_mismatch は「承認資料が変わりました」と新しい資料を出し、もう一度押せる", async () => {
    const changed = { ...DESIGN, version: 2, material_digest: "9e8d7c6b".repeat(8), material: materialOf(DESIGN, { summary: "作り物の新しい資料" }) };
    const { host, answers } = screen({ rows: [DESIGN, changed], answer: () => ({ ok: false, status: 409, reason: "version_mismatch" }) });
    await ready(host);
    click(buttonNamed(host, "承認"));
    await until(() => {
      expect(host.textContent).toContain("承認資料が変わりました");
      expect(host.textContent).toContain("作り物の新しい資料");
      expect(buttonNamed(host, "承認")?.disabled).toBe(false);
    });
    click(buttonNamed(host, "承認"));
    await until(() => expect(answers()).toHaveLength(2));
    expect(answers()[1]).toMatchObject({ version: 2, material_digest: "9e8d7c6b".repeat(8) });
  });

  it("別の入口で答えられていた（409 state_mismatch）ら、もう答えを待っていないことと今の状態を出す", async () => {
    const answered = { ...DESIGN, state: "answered", answer: { word: "rejected", reason: null, ...ANSWERED_BY } };
    const { host } = screen({ rows: [DESIGN, answered], answer: () => ({ ok: false, status: 409, reason: "state_mismatch" }) });
    await ready(host);
    click(buttonNamed(host, "承認"));
    await until(() => {
      expect(host.textContent).toContain("この依頼はもう回答を待っていません");
      expect(host.querySelector("[data-answered]")?.textContent).toContain("承認しない");
    });
  });

  it("結果を確かめられずに残った件があれば、確認のダイアログの後に、直前に押した答えを新しいキーで送る", async () => {
    const { device, removed } = leftoverDevice("approvals.answer", "approval_id", DESIGN);
    const { host, answers } = screen({ rows: [DESIGN], device });
    await ready(host);
    click(buttonNamed(host, "変更要求"));
    type(host.querySelector("textarea")!, "作り物の指摘");
    click(buttonNamed(host, "変更要求を確定する"));
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    expect(buttonNamed(host, "確認し直す")).toBeDefined();
    expect(answers()).toHaveLength(0);
    const dialog = openAnew(host);
    expect(dialog.textContent).toContain("二重になります");
    expect(answers()).toHaveLength(0);
    confirmAnew(dialog);
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "request_changes", reason: "作り物の指摘", version: DESIGN["version"] });
    expect(answers()[0]!["idempotency_key"]).not.toBe("key-old");
    // 残っていた件は消さない
    expect(removed.map((w) => w["id"])).not.toContain("local-1");
  });

  it("確定を押した後に理由を変えても、「新しく送る」の確認には送る内容（押した時点の値）を出す", async () => {
    const { device } = leftoverDevice("approvals.answer", "approval_id", DESIGN);
    const { host, answers } = screen({ rows: [DESIGN], device });
    await ready(host);
    click(buttonNamed(host, "変更要求"));
    type(host.querySelector("textarea")!, "作り物の指摘");
    click(buttonNamed(host, "変更要求を確定する"));
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    type(host.querySelector("textarea")!, "書き直した指摘");
    const dialog = openAnew(host);
    expect(shownIn(dialog)).toEqual(["変更要求", "作り物の指摘"]);
    confirmAnew(dialog);
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "request_changes", reason: "作り物の指摘" });
  });

  it("確定待ちが後の送信で 409 version_mismatch になったら、「承認資料が変わりました」と新しい資料を出す", async () => {
    const changed = { ...DESIGN, version: 2, material_digest: "9e8d7c6b".repeat(8), material: materialOf(DESIGN, { summary: "作り物の新しい資料" }) };
    const { device, reject } = pendingDevice({ answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" });
    const { host } = screen({ rows: [DESIGN, changed], device });
    await until(() => expect(host.textContent).toContain("オンラインになってから確定"));
    reject("version_mismatch");
    await until(() => {
      expect(host.textContent).toContain("承認資料が変わりました");
      expect(host.textContent).toContain("作り物の新しい資料");
      expect(buttonNamed(host, "承認")?.disabled).toBe(false);
    });
  });

  it("送ったことのある確定待ちを取り下げて保留になったら、確定したか分からないことを出して読み直す", async () => {
    const { device } = pendingDevice({ answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" });
    const held = { ...device, withdraw: async () => "held" as const } as ScreenDevice;
    const { host, reads } = screen({ rows: [DESIGN], device: held });
    await until(() => expect(host.textContent).toContain("オンラインになってから確定"));
    const before = reads();
    click(buttonNamed(host, "取り下げる"));
    await until(() => {
      expect(host.textContent).toContain("送った操作が確定したかは分かりません");
      expect(reads()).toBeGreaterThan(before);
    });
  });

  it("確定待ちの取り下げが失敗したら、確定したか分からないことを出して読み直す", async () => {
    const { device } = pendingDevice({ answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" });
    const failing = { ...device, withdraw: async () => Promise.reject(new Error("作り物の失敗")) } as ScreenDevice;
    const { host, reads } = screen({ rows: [DESIGN], device: failing });
    await until(() => expect(host.textContent).toContain("オンラインになってから確定"));
    const before = reads();
    click(buttonNamed(host, "取り下げる"));
    await until(() => {
      expect(host.textContent).toContain("送った操作が確定したかは分かりません");
      expect(reads()).toBeGreaterThan(before);
    });
  });

  it("起票しないときは、任意の理由を添えられる", async () => {
    const { host, answers } = screen({ rows: [ISSUE_REQUEST] });
    await ready(host);
    type(host.querySelector("textarea")!, "作り物の理由");
    click(buttonNamed(host, "起票しない"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "rejected", reason: "作り物の理由" });
  });

  it("つながっていないときは確定待ちに置き、バッジ・期限・取り下げを出して、答えのボタンを出さない", async () => {
    const { device, press, withdraw } = pendingDevice(null);
    // つながっていないフロントは、端末の写しの値を出す
    const cached = { ...device, readSnapshot: async () => ({ kind: "value", value: DESIGN, receivedAt: NOW, generation: 0 }) } as ScreenDevice;
    const offline = screen({ rows: [DESIGN], device: cached, online: false });
    await until(() => expect(buttonNamed(offline.host, "承認")).toBeDefined());
    click(buttonNamed(offline.host, "承認"));
    await until(() => expect(offline.host.textContent).toContain("オンラインになってから確定"));
    expect(press).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "approvals.answer", check: { version: DESIGN["version"], material_digest: DESIGN["material_digest"] } }),
    );
    expect(offline.host.textContent).toContain("期限");
    expect(offline.host.querySelector("[data-answers]")).toBeNull();
    click(buttonNamed(offline.host, "取り下げる"));
    await until(() => expect(buttonNamed(offline.host, "承認")).toBeDefined());
    expect(withdraw).toHaveBeenCalledWith("tag-1");
    expect(offline.answers()).toHaveLength(0);
  });
});

describe("通知から開いた承認の詳細（S5-2）", () => {
  const NOTICE = "ntc_01935b4e-7c2a-7d10-8f3e-00000000f001";

  it("通知の URL で開くと、そのまま確定のボタンを出し、その通知を 1 回だけ既読にする", async () => {
    const { host, marked } = screen({ rows: [DESIGN], at: `/p/x/approvals/y?notice=${NOTICE}` });
    await until(() => expect(marked()).toEqual([{ notice_id: NOTICE }]));
    await until(() => expect(answerButtons(host).length).toBeGreaterThan(0));
    expect(marked()).toHaveLength(1);
  });

  it.each(["/", "/?notice=other"])("%s では既読を送らない", async (at) => {
    const { host, marked } = screen({ rows: [DESIGN], at });
    await until(() => expect(answerButtons(host).length).toBeGreaterThan(0));
    expect(marked()).toEqual([]);
  });
});

describe("質問（ask）の回答の欄（現状固定。#1101）", () => {
  it("選択肢も文も無いまま押すと、選ぶ枠と結んだ文を出して送らない", async () => {
    const asked = samplesOf(approvalsGetDoc).find((row) => row["gate"] === "ask")!;
    const { host, answers } = screen({ rows: [{ ...asked, state: "waiting", answer: null }] });
    await until(() => expect(host.querySelector("[data-answers] fieldset")).not.toBeNull());
    click(host.querySelector('[data-answers] .nd-answer-bar button[data-variant="primary"]'));
    const group = host.querySelector("[data-answers] fieldset")!;
    const error = group.querySelector("span.nd-error")!;
    expect(error.textContent).toBe("選択肢を選ぶか、回答の文を入力してください");
    expect(group.getAttribute("aria-describedby")).toBe(error.id);
    expect(answers()).toEqual([]);
  });

  it("選んだ選択肢と文を分けて送る", async () => {
    const asked = samplesOf(approvalsGetDoc).find((row) => row["gate"] === "ask" && row["relay"] === null)!;
    const { host, answers } = screen({ rows: [{ ...asked, state: "waiting", answer: null }] });
    await until(() => expect(radioOf(host, "足さない")).toBeDefined());
    click(radioOf(host, "足さない"));
    type(host.querySelector("[data-answers] textarea")!, "来週に見直す");
    click(buttonNamed(host, "回答する"));
    await until(() => expect(answers()).toMatchObject([{ answer: "reply", option: "足さない", reason: "来週に見直す" }]));
  });
});

describe("取り次ぎの資料がある質問の回答の欄（#1489）", () => {
  const RELAYED = samplesOf(approvalsGetDoc).find((row) => row["gate"] === "ask" && row["relay"] !== null)!;
  const opened = async (row: Row = RELAYED) => {
    const shown = screen({ rows: [row] });
    await until(() => expect(shown.host.querySelector("[data-relay-answer]")).not.toBeNull());
    return shown;
  };

  it("推奨の印を付け、選ばずには送らない。当たる元の選択肢の名前と人の記述を分けて送る", async () => {
    const { host, answers } = await opened();
    expect(host.querySelector('[data-relay-option="今月だけ足す"]')?.textContent).toContain("推奨");
    // 選ぶとどうなるかは 5 つの並びに出し、回答の欄では繰り返さない（#1488）
    expect(host.querySelector('[data-outline-option="来週まで待つ"]')?.textContent).toContain("#34 の完了が 1 週間遅れる");
    expect(host.querySelector('[data-relay-option="来週まで待つ"]')?.textContent).not.toContain("#34 の完了が 1 週間遅れる");
    click(buttonNamed(host, "回答する"));
    await until(() => expect(host.querySelector("[data-relay-answer]")?.textContent).toContain("選択肢を選んでください"));
    expect(answers()).toEqual([]);
    click(radioOf(host, "来週まで待つ"));
    type(host.querySelector("[data-relay-answer] textarea")!, "来月に見直す");
    click(buttonNamed(host, "回答する"));
    await until(() => expect(answers()).toMatchObject([{ answer: "reply", option: "足さない", reason: "来月に見直す" }]));
  });

  it("記述を空にすると、元の選択肢の名前だけを送る", async () => {
    const { host, answers } = await opened();
    click(radioOf(host, "今月だけ足す"));
    click(buttonNamed(host, "回答する"));
    await until(() => expect(answers()).toMatchObject([{ answer: "reply", option: "足す" }]));
    expect(answers()[0]).not.toHaveProperty("reason");
  });

  it("当たる先の無い前の版の資料でも、名前が元の選択肢と同じなら、その名前を送る", async () => {
    const options = [{ label: "足す", description: "月の費用が増える" }, { label: "足さない", description: "1 週間遅れる" }];
    const { host, answers } = await opened({ ...RELAYED, relay: { ...(RELAYED["relay"] as Row), options, recommendation: { option: "足す", reason: "今週に要る" } } });
    click(radioOf(host, "足さない"));
    click(buttonNamed(host, "回答する"));
    await until(() => expect(answers()).toMatchObject([{ answer: "reply", option: "足さない" }]));
  });
});

describe("承認の区分（#1252）", () => {
  it.each<[string, Row, string, string | null]>([
    ["要求の承認", { gate: "requirement" }, "要求の承認", "要求の承認"],
    ["設計の承認", { gate: "design" }, "設計の承認", "設計の承認"],
    ["本番へのマージの承認", { gate: "merge" }, "本番へのマージの承認", "設計・リリース承認"],
    ["設計・リリース承認", { gate: "release" }, "設計・リリース承認", "設計・リリース承認"],
    ["リリースの PR の承認", { gate: "release_pull" }, "リリースの Pull Request のマージの承認", "設計・リリース承認"],
    ["質問", { gate: "ask" }, "質問", null],
    ["検証依頼", { gate: "verify" }, "検証依頼", null],
  ])("%s は、種類の印と区分を出す。区分に当たらない依頼は、承認と呼ばず区分の行を出さない", async (_name, { gate }, badge, category) => {
    const { host } = screen({ rows: [samplesOf(approvalsGetDoc).find((row) => row["gate"] === gate)!] });
    await ready(host);
    expect(host.querySelector(".nd-badge")?.textContent).toContain(badge);
    expect(host.querySelector("[data-category]")?.textContent ?? null).toBe(category);
    if (category === null) expect(host.textContent).not.toContain("承認の区分");
  });
});

describe("どの依頼にも当てる、読みやすさの決まり（#1488）", () => {
  const count = (text: string, part: string): number => text.split(part).length - 1;
  const waiting = samplesOf(approvalsGetDoc).filter((row) => row["state"] === "waiting" && row["gate"] !== "issue_request");

  it.each(waiting.map((row) => [`${String(row["gate"])}${row["relay"] === null ? "" : "（取り次ぎの資料あり）"}: ${String(row["title"])}`, row] as const))("%s", async (_name, row) => {
    const { host } = screen({ rows: [row] });
    await ready(host);
    // 見えている文だけを見る。閉じた折り畳みの元の資料は、元のまま残す
    for (const folded of host.querySelectorAll('details[data-part="relay-original"]')) folded.remove();
    const text = host.textContent!;
    const decide = host.querySelector('[data-outline="decide"]')!.lastElementChild!.textContent!;
    expect(count(text, decide), "決めることは 1 回だけ").toBe(1);
    for (const absent of ["書かれていません", "ハッシュ値", String(row["material_digest"]).slice(0, 8), "`", "**"]) expect(text).not.toContain(absent);
    for (const pre of host.querySelectorAll(".nd-excerpt pre")) expect(pre.textContent).not.toBe("");
    for (const link of host.querySelectorAll('[data-outline="documents"] li > a[href^="https:"]')) {
      expect(link.getAttribute("href")).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull|blob|commit)\//);
      expect(link.getAttribute("target")).toBe("_blank");
    }
  });

  it("取り次ぎの資料がある質問は、元の資料を閉じた折り畳みに置き、決めること・推す理由・元の選択肢の比較を繰り返さない。回答の選択肢は 1 組だけ", async () => {
    const row = waiting.find((one) => one["gate"] === "ask" && one["relay"] !== null)!;
    const { host } = screen({ rows: [row] });
    await ready(host);
    const original = host.querySelector<HTMLDetailsElement>('details[data-part="relay-original"]')!;
    expect(original.open).toBe(false);
    const relay = row["relay"] as { decide: string; recommendation: { reason: string }; options: unknown[] };
    const { ask } = row["material"] as { ask: { question: string; blocked: string; recommendation: { reason: string } } };
    expect(original.textContent).toContain("e2e の確かめの場所が決まらず");
    for (const repeated of [ask.question, ask.recommendation.reason, relay.decide, relay.recommendation.reason]) expect(original.textContent).not.toContain(repeated);
    expect(original.querySelector('[data-part="ask-compare"]')).toBeNull();
    expect(host.querySelectorAll('input[type="radio"]')).toHaveLength(relay.options.length);
  });
});

it("PR を作らないリリースの承認は、バージョン・コミット・まだ出さない変更を先に出し、多くの含む PR はタブに分け、同じ文のリスクを 1 行にまとめる（#2306）", async () => {
  const base = RELEASE_PULL["material"] as { merge: Row & { head: string } };
  const { head } = base.merge;
  const numbers = Array.from({ length: 98 }, (_, index) => 101 + index);
  const unreleased = "まだ出さない変更は PR 2 件（コミット 3 件）";
  const merge = { ...base.merge, pulls: numbers.map((n) => `https://github.com/acme/api/pull/${n}`), into: "承認すると GitHub Release を作る", risks: numbers.map((n) => `#${n}: 検証環境のデプロイの記録が無い`) };
  const row = { ...RELEASE_PULL, gate: "release", pull_request: null, pull_titles: numbers.map((number) => ({ number, title: `作り物の変更 ${number}` })), material: { ...base, version: "2026.12.24-1225", unreleased, merge } };
  const { host } = screen({ rows: [row] });
  await ready(host);
  const material = host.querySelector("[data-material]")!;
  expect(host.querySelector('[data-outline="recommendation"]')?.textContent).toContain("承認してよい");
  expect(material.querySelector('[data-part="merge-line"]')?.textContent).toBe(`承認すると GitHub Release を作る · ${head.slice(0, 7)}`);
  for (const text of ["2026.12.24-1225", unreleased]) expect(material.querySelector(".nd-decide")?.textContent).toContain(text);
  expect(material.querySelector('a[href*="/pull/"]')).toBeNull();
  expect(material.querySelector('[data-risk-count="98"] summary')?.textContent).toBe("検証環境のデプロイの記録が無い（98 件）");
  click(buttonNamed(host, "含まれる Pull Request 98"));
  expect(material.querySelectorAll('[data-tab="pulls"] li')).toHaveLength(98);
  expect(material.querySelector('[data-tab="pulls"] a')?.textContent).toBe("#101 作り物の変更 101");
});
