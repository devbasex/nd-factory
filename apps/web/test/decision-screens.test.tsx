import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import questionsGetDoc from "@nd-factory/contracts/generated/dummy/questions.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { ApprovalDetailScreen } from "../src/screens/approval-detail.tsx";
import { QuestionScreen } from "../src/screens/question.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// R6 承認の詳細と R7 問い（#28 の受け入れ条件 12〜15）。読み出しの値は生成した見本で、状態の違いはその項目を上書きして作る

type Row = Record<string, unknown>;
const samplesOf = (doc: unknown) => (doc as { normal: { item: Row }[] }).normal.map((r) => r.item);
const [DESIGN, ISSUE_REQUEST] = samplesOf(approvalsGetDoc) as [Row, Row];
const [CHOICE, TEXT] = samplesOf(questionsGetDoc) as [Row, Row];
const ANSWERED_BY = { answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" };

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
};

function screen(route: "R6" | "R7", { rows, answer, device, online }: Options) {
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
  const common = { io: ioOf(device ?? null, online), role: "unknown" as const, frame: { counts: null, places: null, sprintsPath: null, projectTeams: null, teams: null, role: () => "unknown" as const }, self: null };
  const view = render(
    route === "R6" ? (
      <ApprovalDetailScreen {...common} client={client as RouteClient<"R6">} params={{ projectId: first["project_id"] as string, approvalId: first["approval_id"] as string }} />
    ) : (
      <QuestionScreen {...common} client={client as RouteClient<"R7">} params={{ projectId: first["project_id"] as string, questionId: first["question_id"] as string }} />
    ),
  );
  const answers = () => calls.filter((c) => c.name.endsWith(".answer")).map((c) => c.item);
  const reads = () => calls.filter((c) => c.name.endsWith(".get")).length;
  return { ...view, answers, reads };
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

const answerButtons = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>("[data-answers] button:not([aria-expanded])")].map((b) => b.textContent);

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
});
afterEach(unmountAll);

const ready = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="rows"]')).not.toBeNull());

describe("承認の詳細（R6）", () => {
  it("承認資料の末尾に要約値の先頭 8 文字を出し、「承認する」は確認のダイアログなしの 1 手で確定する", async () => {
    const { host, answers } = screen("R6", { rows: [DESIGN] });
    await ready(host);
    const material = host.querySelector<HTMLElement>("[data-material]")!;
    expect(material.lastElementChild?.textContent).toContain((DESIGN["material_digest"] as string).slice(0, 8));
    expect(material.textContent).not.toContain(DESIGN["material_digest"] as string);
    expect(material.querySelector("script")).toBeNull();
    click(buttonNamed(host, "承認する"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({
      answer: "approved",
      approval_id: DESIGN["approval_id"],
      version: DESIGN["version"],
      material_digest: DESIGN["material_digest"],
    });
    expect(answers()[0]).not.toHaveProperty("drop_issues");
  });

  it("「差し戻す」は理由の欄を開き、理由が空なら文言を出して確定しない", async () => {
    const { host, answers } = screen("R6", { rows: [DESIGN] });
    await ready(host);
    expect(host.querySelector("textarea")).toBeNull();
    click(buttonNamed(host, "差し戻す"));
    click(buttonNamed(host, "差し戻しを確定する"));
    await until(() => expect(host.textContent).toContain("差し戻す理由を書いてください"));
    expect(answers()).toHaveLength(0);
    type(host.querySelector("textarea")!, "作り物の指摘");
    click(buttonNamed(host, "差し戻しを確定する"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "request_changes", reason: "作り物の指摘" });
  });

  it("設計承認ゲートの依頼は外す課題を選べ、選んだ番号を送る。ほかのゲートには欄を出さない", async () => {
    const { host, answers } = screen("R6", { rows: [DESIGN] });
    await ready(host);
    click(host.querySelector('input[type="checkbox"][value="13"]'));
    click(buttonNamed(host, "承認する"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ drop_issues: [13] });
    unmountAll();
    const release = screen("R6", { rows: [{ ...DESIGN, gate: "release" }] });
    await ready(release.host);
    expect(release.host.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it("ほかの答えは routes にあるものだけを、確認のダイアログで理由の欄を出してから確定する", async () => {
    const { host, answers } = screen("R6", { rows: [DESIGN] });
    await ready(host);
    click(buttonNamed(host, "ほかの答え"));
    expect(buttonNamed(host, "やり直す")).toBeUndefined();
    click(buttonNamed(host, "承認しない"));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("レーンは取り消され");
    expect(answers()).toHaveLength(0);
    type(dialog.querySelector("textarea")!, "作り物の理由");
    click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "承認しない"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "rejected", reason: "作り物の理由" });
  });

  it("起票の依頼は、送信先・公開範囲・題・本文・ラベルを出し、答えは「起票する」と「起票しない」の 2 つだけ", async () => {
    const { host, answers } = screen("R6", { rows: [ISSUE_REQUEST] });
    await ready(host);
    const request = ISSUE_REQUEST["issue_request"] as { repository: string; title: string; body: string; labels: string[] };
    for (const text of ["送信先", request.repository, "公開範囲", "private", request.title, request.body, ...request.labels]) {
      expect(host.textContent).toContain(text);
    }
    // 承認ゲートの見出し（PR へのリンク）は出さない
    expect(host.textContent).not.toContain("Pull Request");
    expect(answerButtons(host)).toEqual(["起票する", "起票しない"]);
    expect(buttonNamed(host, "ほかの答え")).toBeUndefined();
    click(buttonNamed(host, "起票しない"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "rejected" });
    expect(answers()[0]).not.toHaveProperty("reason");
  });

  it("答え済みは、ボタンの代わりに答え・答えた人・時刻を出し、NDF へ渡せていない間はその旨を出す", async () => {
    const answered = { ...DESIGN, state: "answered", delivery: "delivering", answer: { word: "approved", reason: null, drop_issues: [], ...ANSWERED_BY } };
    const { host } = screen("R6", { rows: [answered] });
    await ready(host);
    expect(host.querySelector("[data-answers]")).toBeNull();
    const result = host.querySelector("[data-answered]")!;
    expect(result.textContent).toContain("承認する");
    expect(result.textContent).toContain("acme");
    expect(result.querySelector("time")?.getAttribute("datetime")).toBe(ANSWERED_BY.answered_at);
    expect(host.textContent).toContain("答えは受け付けました。実行へ渡しています");
  });

  it("取り消した依頼は、もう答えを待っていないことと今の状態を出す", async () => {
    const { host } = screen("R6", { rows: [{ ...DESIGN, state: "canceled" }] });
    await ready(host);
    expect(host.querySelector("[data-answers]")).toBeNull();
    expect(host.textContent).toContain("この依頼はもう答えを待っていません");
    expect(host.textContent).toContain("取り消した");
  });

  it("409 version_mismatch は「承認資料が変わりました」と新しい資料を出し、もう一度押せる", async () => {
    const changed = { ...DESIGN, version: 2, material_digest: "9e8d7c6b".repeat(8), material: "作り物の新しい資料" };
    const { host, answers } = screen("R6", { rows: [DESIGN, changed], answer: () => ({ ok: false, status: 409, reason: "version_mismatch" }) });
    await ready(host);
    click(buttonNamed(host, "承認する"));
    await until(() => {
      expect(host.textContent).toContain("承認資料が変わりました");
      expect(host.textContent).toContain("作り物の新しい資料");
      expect(buttonNamed(host, "承認する")?.disabled).toBe(false);
    });
    click(buttonNamed(host, "承認する"));
    await until(() => expect(answers()).toHaveLength(2));
    expect(answers()[1]).toMatchObject({ version: 2, material_digest: "9e8d7c6b".repeat(8) });
  });

  it("別の入口で答えられていた（409 state_mismatch）ら、もう答えを待っていないことと今の状態を出す", async () => {
    const answered = { ...DESIGN, state: "answered", answer: { word: "rejected", reason: null, drop_issues: [], ...ANSWERED_BY } };
    const { host } = screen("R6", { rows: [DESIGN, answered], answer: () => ({ ok: false, status: 409, reason: "state_mismatch" }) });
    await ready(host);
    click(buttonNamed(host, "承認する"));
    await until(() => {
      expect(host.textContent).toContain("この依頼はもう答えを待っていません");
      expect(host.querySelector("[data-answered]")?.textContent).toContain("承認しない");
    });
  });

  it("結果を確かめられずに残った件があれば、確認のダイアログの後に、直前に押した答えを新しいキーで送る", async () => {
    const { device, removed } = leftoverDevice("approvals.answer", "approval_id", DESIGN);
    const { host, answers } = screen("R6", { rows: [DESIGN], device });
    await ready(host);
    click(buttonNamed(host, "差し戻す"));
    type(host.querySelector("textarea")!, "作り物の指摘");
    click(buttonNamed(host, "差し戻しを確定する"));
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    expect(buttonNamed(host, "確かめ直す")).toBeDefined();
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

  it("確定を押した後に理由と外す課題を変えても、「新しく送る」の確認には送る内容（押した時点の値）を出す", async () => {
    const { device } = leftoverDevice("approvals.answer", "approval_id", DESIGN);
    const { host, answers } = screen("R6", { rows: [DESIGN], device });
    await ready(host);
    click(buttonNamed(host, "差し戻す"));
    type(host.querySelector("textarea")!, "作り物の指摘");
    click(buttonNamed(host, "差し戻しを確定する"));
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    type(host.querySelector("textarea")!, "書き直した指摘");
    click(host.querySelector('input[type="checkbox"][value="13"]'));
    const dialog = openAnew(host);
    expect(shownIn(dialog)).toEqual(["差し戻す", "作り物の指摘", "なし"]);
    confirmAnew(dialog);
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "request_changes", reason: "作り物の指摘" });
    expect(answers()[0]).not.toHaveProperty("drop_issues");
  });

  it("確定待ちが後の送信で 409 version_mismatch になったら、「承認資料が変わりました」と新しい資料を出す", async () => {
    const changed = { ...DESIGN, version: 2, material_digest: "9e8d7c6b".repeat(8), material: "作り物の新しい資料" };
    const { device, reject } = pendingDevice({ answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" });
    const { host } = screen("R6", { rows: [DESIGN, changed], device });
    await until(() => expect(host.textContent).toContain("つながってから確定"));
    reject("version_mismatch");
    await until(() => {
      expect(host.textContent).toContain("承認資料が変わりました");
      expect(host.textContent).toContain("作り物の新しい資料");
      expect(buttonNamed(host, "承認する")?.disabled).toBe(false);
    });
  });

  it("送ったことのある確定待ちを取り下げて保留になったら、確定したか分からないことを出して読み直す", async () => {
    const { device } = pendingDevice({ answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" });
    const held = { ...device, withdraw: async () => "held" as const } as ScreenDevice;
    const { host, reads } = screen("R6", { rows: [DESIGN], device: held });
    await until(() => expect(host.textContent).toContain("つながってから確定"));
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
    const { host, reads } = screen("R6", { rows: [DESIGN], device: failing });
    await until(() => expect(host.textContent).toContain("つながってから確定"));
    const before = reads();
    click(buttonNamed(host, "取り下げる"));
    await until(() => {
      expect(host.textContent).toContain("送った操作が確定したかは分かりません");
      expect(reads()).toBeGreaterThan(before);
    });
  });

  it("起票しないときは、任意の理由を添えられる", async () => {
    const { host, answers } = screen("R6", { rows: [ISSUE_REQUEST] });
    await ready(host);
    type(host.querySelector("textarea")!, "作り物の理由");
    click(buttonNamed(host, "起票しない"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ answer: "rejected", reason: "作り物の理由" });
  });

  it("つながっていないときは確定待ちに置き、バッジ・期限・取り下げを出して、答えのボタンを出さない", async () => {
    const { device, press, withdraw } = pendingDevice(null);
    // つながっていない画面は、端末の写しの値を出す
    const cached = { ...device, readSnapshot: async () => ({ kind: "value", value: DESIGN, receivedAt: NOW, generation: 0 }) } as ScreenDevice;
    const offline = screen("R6", { rows: [DESIGN], device: cached, online: false });
    await until(() => expect(buttonNamed(offline.host, "承認する")).toBeDefined());
    click(buttonNamed(offline.host, "承認する"));
    await until(() => expect(offline.host.textContent).toContain("つながってから確定"));
    expect(press).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "approvals.answer", check: { version: DESIGN["version"], material_digest: DESIGN["material_digest"] } }),
    );
    expect(offline.host.textContent).toContain("期限");
    expect(offline.host.querySelector("[data-answers]")).toBeNull();
    click(buttonNamed(offline.host, "取り下げる"));
    await until(() => expect(buttonNamed(offline.host, "承認する")).toBeDefined());
    expect(withdraw).toHaveBeenCalledWith("tag-1");
    expect(offline.answers()).toHaveLength(0);
  });
});

describe("問い（R7）", () => {
  const radios = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];

  it("選択肢を説明つきで 1 つずつ出し、推しの案に「推し」を付け、どれも前もって選ばない", async () => {
    const { host } = screen("R7", { rows: [CHOICE] });
    await ready(host);
    const options = CHOICE["options"] as { key: string; label: string; description: string }[];
    expect(radios(host).map((r) => r.value)).toEqual(options.map((o) => o.key));
    expect(radios(host).some((r) => r.checked)).toBe(false);
    const rows = [...host.querySelectorAll("[data-option]")];
    options.forEach((o, i) => {
      expect(rows[i]!.textContent).toContain(o.label);
      expect(rows[i]!.textContent).toContain(o.description);
      expect(rows[i]!.textContent?.includes("推し")).toBe(o.key === CHOICE["recommended"]);
    });
  });

  it("選ばずに答えると「選択肢を選んでください」を出して確定せず、選ぶと確定する", async () => {
    const { host, answers } = screen("R7", { rows: [CHOICE] });
    await ready(host);
    click(buttonNamed(host, "答える"));
    await until(() => expect(host.textContent).toContain("選択肢を選んでください"));
    expect(answers()).toHaveLength(0);
    click(radios(host)[1]!);
    click(buttonNamed(host, "答える"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ mode: "choice", choice_id: radios(host)[1]!.value, question_id: CHOICE["question_id"], version: CHOICE["version"] });
    expect(answers()[0]).not.toHaveProperty("reason");
  });

  it("確定を押した後に選び直しても、「新しく送る」の確認には送る内容（押した時点の値）を出す", async () => {
    const { device } = leftoverDevice("questions.answer", "question_id", CHOICE);
    const { host, answers } = screen("R7", { rows: [CHOICE], device });
    await ready(host);
    const options = CHOICE["options"] as { key: string; label: string }[];
    click(radios(host)[0]!);
    click(buttonNamed(host, "答える"));
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    click(radios(host)[1]!);
    type(host.querySelector("textarea")!, "後から書いた文");
    const dialog = openAnew(host);
    expect(shownIn(dialog)).toEqual([options[0]!.label, "なし"]);
    confirmAnew(dialog);
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ choice_id: options[0]!.key });
    expect(answers()[0]).not.toHaveProperty("reason");
  });

  it("選択肢の無い問いは、空なら「答えを書いてください」を出し、書いた文を答えにする", async () => {
    const { host, answers } = screen("R7", { rows: [TEXT] });
    await ready(host);
    click(buttonNamed(host, "答える"));
    await until(() => expect(host.textContent).toContain("答えを書いてください"));
    expect(answers()).toHaveLength(0);
    type(host.querySelector("textarea")!, "作り物の答え");
    click(buttonNamed(host, "答える"));
    await until(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]).toMatchObject({ mode: "text", text: "作り物の答え" });
  });

  it("答え済みは、答え・答えた人・時刻を出し、取り消した問いは待っていないことを出す", async () => {
    const answered = { ...CHOICE, state: "answered", delivery: "pending", answer: { choice_id: "split", text: null, ...ANSWERED_BY } };
    const { host } = screen("R7", { rows: [answered] });
    await ready(host);
    expect(host.querySelector("[data-answers]")).toBeNull();
    const result = host.querySelector("[data-answered]")!;
    expect(result.textContent).toContain("2 つに分ける");
    expect(result.textContent).toContain("acme");
    expect(result.querySelector("time")).not.toBeNull();
    expect(host.textContent).toContain("答えは受け付けました。実行へ渡しています");
    unmountAll();
    const canceled = screen("R7", { rows: [{ ...CHOICE, state: "canceled" }] });
    await ready(canceled.host);
    expect(canceled.host.textContent).toContain("この依頼はもう答えを待っていません");
  });

  it("409 version_mismatch は「承認資料が変わりました」と読み直した問いを出し、もう一度押せる", async () => {
    const changed = { ...CHOICE, version: 2, body: "作り物の新しい問い" };
    const { host } = screen("R7", { rows: [CHOICE, changed], answer: () => ({ ok: false, status: 409, reason: "version_mismatch" }) });
    await ready(host);
    click(radios(host)[0]!);
    click(buttonNamed(host, "答える"));
    await until(() => {
      expect(host.textContent).toContain("承認資料が変わりました");
      expect(host.textContent).toContain("作り物の新しい問い");
      expect(buttonNamed(host, "答える")?.disabled).toBe(false);
    });
  });

  it("確定待ちがある間は、バッジ・期限・取り下げを出し、答えの欄を出さない", async () => {
    const { device, withdraw } = pendingDevice({ answerTag: "tag-9", deadline: "2026-01-03T00:00:00.000Z" });
    const { host } = screen("R7", { rows: [CHOICE], device });
    await until(() => expect(host.textContent).toContain("つながってから確定"));
    expect(host.textContent).toContain("期限");
    expect(host.querySelector("[data-answers]")).toBeNull();
    click(buttonNamed(host, "取り下げる"));
    await until(() => expect(buttonNamed(host, "答える")).toBeDefined());
    expect(withdraw).toHaveBeenCalledWith("tag-9");
  });
});
