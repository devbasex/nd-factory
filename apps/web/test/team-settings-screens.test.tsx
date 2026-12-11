import auditDoc from "@nd-factory/contracts/generated/dummy/audit_records.list.json";
import settingsDoc from "@nd-factory/contracts/generated/dummy/execution_settings.get.json";
import machinesDoc from "@nd-factory/contracts/generated/dummy/machines.list.json";
import keysDoc from "@nd-factory/contracts/generated/dummy/model_keys.list.json";
import usageDoc from "@nd-factory/contracts/generated/dummy/usage.get.json";
import recordsDoc from "@nd-factory/contracts/generated/dummy/usage_records.list.json";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, Role, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { AuditScreen } from "../src/screens/audit.tsx";
import { ExecutionScreen } from "../src/screens/execution.tsx";
import { UsageScreen } from "../src/screens/usage.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// R11 実行の場所・R12 使える量と費用・R13 操作の記録（#28 の Task 20。受け入れ条件 18）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Doc = { normal: Row[]; byRole?: { owner: Row[]; member: Row[] } | null };
const item = (doc: unknown) => (doc as { normal: { item: Row }[] }).normal[0]!.item;
const items = (doc: unknown) => (doc as { normal: { items: Row[] }[] }).normal[0]!.items;
const SETTINGS = item(settingsDoc);
const TEAM_ID = SETTINGS["team_id"] as string;
const KEYS = items(keysDoc);
const MACHINES = items(machinesDoc);
const USAGE = item(usageDoc);
const RECORDS = items(recordsDoc);
const roleRecords = (role: "owner" | "member") => ((auditDoc as Doc).byRole![role][0] as { items: Row[] }).items;
const PROJECT = RECORDS[0]!["project_id"] as string;
// 書く欄の秘密の値。結果の形が持たないので、画面のどこにも出ない
const SECRET = "example-model-key-value";

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

// 端末のデータを使える口。押下の記録は作るだけで、確定待ちは持たない（R11〜R13 には確定待ちの操作が無い）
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

const ioOf = (): ScreenIo => ({
  online: () => true,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const frameOf = (role: Role): FrameState => ({
  counts: null,
  places: [{ to: `/p/${PROJECT}`, name: "acme-api" }],
  sprintsPath: null,
  projectTeams: new Map([[PROJECT, TEAM_ID]]),
  teams: [{ team_id: TEAM_ID, name: "acme" }],
  role: () => role,
});

const list = (rows: Row[]) => ({ ok: true, items: rows, next_cursor: null });
type Handler = (name: string, item: Row) => unknown;
const handlerOf =
  (over: Partial<Record<string, (item: Row) => unknown>> = {}, role: "owner" | "member" = "owner"): Handler =>
  (name, it) => {
    const own = over[name];
    if (own !== undefined) return own(it);
    switch (name) {
      case "execution_settings.get":
        return { ok: true, item: SETTINGS };
      case "model_keys.list":
        return list(KEYS);
      case "machines.list":
        return list(MACHINES);
      case "usage.get":
        return { ok: true, item: USAGE };
      case "usage_records.list":
        return list(RECORDS);
      case "audit_records.list":
        return list(roleRecords(role));
      case "model_keys.create":
        return { ok: true, item: { model_key_id: "key_01935b4e-7c2a-7d10-8f3e-00000000e110", team_id: TEAM_ID } };
      default:
        return { ok: true, item: { team_id: TEAM_ID, version: 2 } };
    }
  };

type Screen = (p: { client: never; io: ScreenIo; role: Role; frame: FrameState; self: null; params: Record<string, string> }) => ReactNode;

function screen(Body: Screen, handler: Handler, role: Role = "owner") {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, sent: readonly Row[]) => {
      calls.push({ name, item: sent[0]! });
      return reply([handler(name, sent[0]!)]);
    },
  };
  const view = render(<Body client={client as never} io={ioOf()} role="unknown" frame={frameOf(role)} self={null} params={{ teamId: TEAM_ID }} />);
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named };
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

const ready = (host: HTMLElement) =>
  until(() => {
    expect(host.querySelector('[data-state="rows"], [data-state="unset"]')).not.toBeNull();
    expect(host.querySelector('[data-state="loading"]')).toBeNull();
  });
const section = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-section="${name}"]`)!;
const dialog = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="dialog"]');
const dialogButton = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === name);
const note = (host: HTMLElement) => host.querySelector('[data-part="note"]')?.textContent;
const inputLabeled = (root: HTMLElement, label: string) => {
  const target = [...root.querySelectorAll("label")].find((l) => l.textContent === label);
  return target === undefined ? null : root.querySelector<HTMLInputElement | HTMLSelectElement>(`#${CSS.escape(target.htmlFor)}`);
};
const type = (input: HTMLInputElement | HTMLSelectElement | null, value: string) => {
  if (!input) throw new Error("書く欄が無い");
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(() => {
  unmountAll();
});

describe("実行の場所（R11）", () => {
  it("既定の設定・キーの一覧・手元のマシンの一覧を出し、止めたマシンには止めた理由を出す", async () => {
    const { host } = screen(ExecutionScreen as Screen, handlerOf());
    await ready(host);
    expect(section(host, "keys").querySelectorAll("[data-key]")).toHaveLength(KEYS.length);
    expect(section(host, "machines").querySelectorAll("[data-machine]")).toHaveLength(MACHINES.length);
    const stopped = MACHINES.find((m) => m["state"] === "suspended")!;
    const row = host.querySelector(`[data-machine="${String(stopped["machine_id"])}"]`)!;
    expect(row.textContent).toContain("止めた");
    expect(row.textContent).toContain("盗まれた兆候");
    const filed = MACHINES.find((m) => m["key_storage"] === "file")!;
    expect(host.querySelector(`[data-machine="${String(filed["machine_id"])}"]`)!.textContent).toContain("TPM が無く");
  });

  it("キーを足すと、書いた値を送り、送った後の画面と入力欄にキーの値を残さない", async () => {
    const { host, named } = screen(ExecutionScreen as Screen, handlerOf());
    await ready(host);
    click(buttonNamed(host, "キーを足す"));
    const keyInput = inputLabeled(dialog(host)!, "キー") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    type(inputLabeled(dialog(host)!, "提供元"), "acme-inference");
    type(keyInput, SECRET);
    click(dialogButton(host, "足す"));
    await until(() => expect([named("model_keys.create").length, note(host)]).toEqual([1, "キーを足しました"]));
    expect(named("model_keys.create")[0]!.item).toMatchObject({ team_id: TEAM_ID, provider: "acme-inference", key: SECRET });
    await until(() => expect(note(host)).toBe("キーを足しました"));
    expect(host.innerHTML).not.toContain(SECRET);
    // 開き直したダイアログの欄も空
    click(buttonNamed(host, "キーを足す"));
    expect((inputLabeled(dialog(host)!, "キー") as HTMLInputElement).value).toBe("");
  });

  it("手元のマシンを外すときは理由の種類を選ばないと送らず、選ぶと送る", async () => {
    const { host, named } = screen(ExecutionScreen as Screen, handlerOf());
    await ready(host);
    const first = MACHINES[0]!;
    click(buttonNamed(host.querySelector<HTMLElement>(`[data-machine="${String(first["machine_id"])}"]`)!, "外す"));
    click(dialogButton(host, "外す"));
    expect(dialog(host)?.querySelector('[role="alert"]')?.textContent).toMatch(/^外す理由の種類を選/);
    expect(named("machines.delete")).toHaveLength(0);
    type(inputLabeled(dialog(host)!, "外す理由の種類"), "compromised");
    click(dialogButton(host, "外す"));
    await until(() => expect(named("machines.delete")).toHaveLength(1));
    expect(named("machines.delete")[0]!.item).toEqual({ machine_id: first["machine_id"], removal_kind: "compromised", idempotency_key: expect.any(String) });
  });

  it("登録のダイアログは、配布物の情報が無い間は最初の段から先へ進まない", async () => {
    const { host, calls } = screen(ExecutionScreen as Screen, handlerOf());
    await ready(host);
    click(buttonNamed(host, "手元のマシンを登録する"));
    expect(dialog(host)?.textContent).toContain("登録へ進めません");
    click(dialogButton(host, "閉じる"));
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
  });

  it("メンバーには読む項目だけを出し、変える・足す・外す・登録するを出さない", async () => {
    const { host } = screen(ExecutionScreen as Screen, handlerOf(), "member");
    await ready(host);
    expect(section(host, "settings").textContent).toContain("サービスの実行環境");
    for (const name of ["変える", "キーを足す", "外す", "手元のマシンを登録する"]) expect(buttonNamed(host, name)).toBeUndefined();
    expect(host.querySelector("[data-section] select, [data-section] input")).toBeNull();
  });

  it("キーも手元のマシンも無ければ、未設定の状態を出す", async () => {
    const { host } = screen(ExecutionScreen as Screen, handlerOf({ "model_keys.list": () => list([]), "machines.list": () => list([]) }));
    await until(() => expect(host.querySelector('[data-state="unset"]')).not.toBeNull());
  });
});

describe("使える量と費用（R12）", () => {
  it("使った額・上限額・費用の記録（スプリントごと）を出す", async () => {
    const { host } = screen(UsageScreen as Screen, handlerOf());
    await ready(host);
    expect(section(host, "usage").textContent).toContain("$123.45");
    expect(host.querySelector('[data-part="cap"]')?.textContent).toContain("$500.00");
    await until(() => expect(section(host, "records").querySelectorAll("[data-sprint]")).toHaveLength(1));
    // 1 つのスプリントの記録の額を足して出す（180 + 125 セント）
    expect(section(host, "records").textContent).toContain("$3.05");
  });

  it("上限額を使った額より小さくすると、確認のダイアログで止め、確定したときだけ保存する", async () => {
    const { host, named } = screen(UsageScreen as Screen, handlerOf());
    await ready(host);
    type(inputLabeled(section(host, "cap"), "月間上限額"), "100");
    click(buttonNamed(host, "上限額を保存する"));
    expect(dialog(host)?.textContent).toContain("今月はこの後スプリントを始められなくなります");
    click(dialogButton(host, "やめる"));
    expect(named("spend_caps.update")).toHaveLength(0);
    click(buttonNamed(host, "上限額を保存する"));
    click(dialogButton(host, "保存する"));
    await until(() => expect(named("spend_caps.update")).toHaveLength(1));
    expect(named("spend_caps.update")[0]!.item).toEqual({ team_id: TEAM_ID, version: USAGE["version"], amount: 10_000 });
  });

  it("使った額以上の上限額は確認なしで保存し、額の形が外れると文言を出して送らない", async () => {
    const { host, named } = screen(UsageScreen as Screen, handlerOf());
    await ready(host);
    type(inputLabeled(section(host, "cap"), "月間上限額"), "1.234");
    click(buttonNamed(host, "上限額を保存する"));
    expect(section(host, "cap").textContent).toContain("0 以上の額を");
    type(inputLabeled(section(host, "cap"), "月間上限額"), "");
    click(buttonNamed(host, "上限額を保存する"));
    expect(section(host, "cap").textContent).toContain("月間上限額を書いてください");
    expect(named("spend_caps.update")).toHaveLength(0);
    type(inputLabeled(section(host, "cap"), "月間上限額"), "123.45");
    click(buttonNamed(host, "上限額を保存する"));
    expect(dialog(host)).toBeNull();
    await until(() => expect(named("spend_caps.update")).toHaveLength(1));
    expect(named("spend_caps.update")[0]!.item["amount"]).toBe(12_345);
  });

  it("メンバーには上限額を変える操作を出さない。上限額が無ければ未設定の状態を出す", async () => {
    const { host } = screen(UsageScreen as Screen, handlerOf({ "usage.get": () => ({ ok: true, item: { ...USAGE, cap: null } }) }), "member");
    await until(() => expect(host.querySelector('[data-state="unset"]')).not.toBeNull());
    expect(buttonNamed(host, "上限額を保存する")).toBeUndefined();
    expect(section(host, "cap")).toBeNull();
    expect(host.querySelector('[data-part="cap"]')?.textContent).toBe("上限なし");
  });
});

describe("操作の記録（R13）", () => {
  it("記録の項目を出し、持ち主には主体の絞り込みを出す。絞り込むと条件を送る", async () => {
    const { host, named } = screen(AuditScreen as Screen, handlerOf());
    await ready(host);
    expect(host.querySelectorAll("[data-record]")).toHaveLength(roleRecords("owner").length);
    expect(host.textContent).toContain("acme-ci");
    const actor = inputLabeled(section(host, "filters"), "主体");
    expect(actor).not.toBeNull();
    type(inputLabeled(section(host, "filters"), "入口"), "mcp");
    await until(() => expect(named("audit_records.list").at(-1)!.item).toMatchObject({ team_id: TEAM_ID, entry: "mcp" }));
  });

  it("メンバーには自分と自分の委任の記録だけが返り、主体の絞り込みを出さず、主体を送らない", async () => {
    const { host, named } = screen(AuditScreen as Screen, handlerOf({}, "member"), "member");
    await ready(host);
    expect(host.querySelectorAll("[data-record]")).toHaveLength(roleRecords("member").length);
    expect(inputLabeled(section(host, "filters"), "主体")).toBeNull();
    expect(named("audit_records.list").every((c) => !("actor" in c.item))).toBe(true);
  });

  it("行の形が持つ項目だけを描き、形の外の値（秘密や個人情報）を出さない", async () => {
    const leaked = { ...roleRecords("owner")[0]!, email: "ops@example.com", secret: SECRET };
    const { host } = screen(AuditScreen as Screen, handlerOf({ "audit_records.list": () => list([leaked]) }));
    await ready(host);
    expect(host.textContent).not.toContain("ops@example.com");
    expect(host.textContent).not.toContain(SECRET);
  });
});
