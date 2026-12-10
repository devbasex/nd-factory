import "fake-indexeddb/auto";
import delegationsListDoc from "@nd-factory/contracts/generated/dummy/delegations.list.json";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "@nd-factory/core/clock";
import { unlinkCurrentOf } from "../src/app/App.tsx";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { IssuedDialog, type LinkFlow, type LinkLogin, MeScreen, type SelfSource, type UnlinkCurrent } from "../src/screens/me.tsx";
import { buttonNamed, click, NOW, render, unmountAll, typeInto } from "./support/render.tsx";
import { installLocks, itemError, ok, signedInPort } from "./support/signout-env.ts";

// R14 自分の設定（#28 の受け入れ条件 16）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Self = Row & { user_id: string; logins: Row[] };
const NORMAL = (usersGetDoc as { normal: { item: Self }[] }).normal[0]!.item;
const EDGE = (usersGetDoc as { edge: { item: Self }[] }).edge[0]!.item;
const DELEGATIONS = (delegationsListDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

// 端末のデータの口の作り物。読んだ値をそのまま出し、写しは利用者の行（self）だけを持つ
const deviceOf = (snapshot: Self | null = null) => ({
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async (kind: string) =>
    kind === "self" && snapshot !== null ? { kind: "value", value: snapshot, receivedAt: NOW, generation: 0 } : { kind: "none" },
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
}) as unknown as ScreenDevice;
const ioOf = (o: { online?: boolean; device?: ScreenDevice | null; snapshot?: Self } = {}): ScreenIo => ({
  online: () => o.online ?? true,
  readTime: async () => null,
  // つながっていないときは、組の準備で置いた利用者の写しを読む
  device: o.device === undefined ? deviceOf(o.online === false ? (o.snapshot ?? NORMAL) : null) : o.device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const FRAME: FrameState = {
  counts: null,
  places: [{ to: `/p/${PROJECT}`, name: "acme-web" }],
  sprintsPath: null,
  projectTeams: new Map([[PROJECT, "team_01935b4e-7c2a-7d10-8f3e-00000000a001"]]),
  teams: null,
  role: () => "unknown",
};

type Handler = (name: string, item: Row) => unknown;

function clientOf(handler: Handler) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply([handler(name, items[0]!)]);
    },
  };
  return { client, calls };
}

const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });
const handlerOf =
  (self: Self = NORMAL, over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "users.get":
        return { ok: true, item: self };
      case "delegations.list":
        return list(DELEGATIONS);
      case "delegations.create":
        return { ok: true, item: { delegation_id: "dlg_01935b4e-7c2a-7d10-8f3e-00000000f010", token: "example-delegation-token-1" } };
      default:
        return { ok: true, item: {} };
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

type Options = {
  handler?: Handler;
  source?: SelfSource;
  linkLogin?: LinkLogin;
  unlinkCurrent?: UnlinkCurrent;
  online?: boolean;
  device?: ScreenDevice | null;
  snapshot?: Self;
};

function meScreen(o: Options = {}) {
  const { client, calls } = clientOf(o.handler ?? handlerOf());
  const view = render(
    <MeScreen
      client={client as RouteClient<"R14">}
      io={ioOf({ online: o.online, device: o.device, snapshot: o.snapshot })}
      role="unknown"
      frame={FRAME}
      self={o.source ?? { kind: "read" }}
      params={{}}
      linkLogin={o.linkLogin}
      unlinkCurrent={o.unlinkCurrent}
    />,
  );
  return { ...view, calls };
}

const loginRow = (host: HTMLElement, idp: string) => host.querySelector<HTMLElement>(`[data-login="${idp}"]`);
const dialog = () => document.querySelector<HTMLElement>("dialog");
const dialogButton = (name: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === name);

function linkOf(flow: LinkFlow | null): LinkLogin & { [K in keyof LinkLogin]: ReturnType<typeof vi.fn> } {
  return {
    start: vi.fn(async () => "redirected" as const),
    resume: vi.fn(async () => flow),
    confirm: vi.fn(async (id: string): Promise<LinkFlow> => ({ id, stage: "linked" })),
    cancel: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("R14 の利用者の表示の出所", () => {
  it("本番の mode（boot）では、起動が users.get で読んだ利用者を出す", async () => {
    const boot: SelfSource = { kind: "boot", self: { kind: "ok", user: { id: "sub-boot", created_at: "2026-01-02T23:30:00.000Z" } } };
    const { host } = meScreen({ source: boot, handler: handlerOf(NORMAL, { "users.get": () => ({ ok: false, status: 503, reason: "unavailable" }) }) });
    await until(() => expect(host.querySelector('[data-part="identity"]')?.textContent).toContain("sub-boot"));
    expect(host.querySelector('[data-part="identity"]')?.textContent).not.toContain(NORMAL.user_id);
  });

  it("ダミーの mode（read）では、users.get の見本の利用者を出す", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(host.querySelector('[data-part="identity"]')?.textContent).toContain(NORMAL.user_id));
    expect(calls.some((c) => c.name === "users.get")).toBe(true);
  });
});

describe("サインインの手段", () => {
  it("最後の 1 つの手段には「外す」を出さない", async () => {
    const { host } = meScreen({ handler: handlerOf(EDGE), unlinkCurrent: vi.fn() });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(host, "google")!, "外す")).toBeUndefined();
  });

  it("2 つあれば、今のログインでない手段の「外す」は確認の後に logins.delete を送る", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(calls.some((c) => c.name === "logins.delete")).toBe(true));
    expect(calls.find((c) => c.name === "logins.delete")!.item).toMatchObject({ idp: "github", bound_auth_time: expect.any(String) });
  });

  it("今のログインの「外す」は、確認の後に入口（unlinkCurrent）を呼び、write.ts を通らない", async () => {
    const unlink = vi.fn<UnlinkCurrent>(async () => ({ kind: "signed_out" }));
    const { host, calls } = meScreen({ unlinkCurrent: unlink });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    click(buttonNamed(loginRow(host, "google")!, "外す"));
    expect(unlink).not.toHaveBeenCalled();
    click(dialogButton("外す"));
    await until(() => expect(unlink).toHaveBeenCalledTimes(1));
    expect(calls.some((c) => c.name === "logins.delete")).toBe(false);
  });

  it("今のログインの「外す」は、入口が無ければ出さず、端末のデータを使えないときとつながっていないときは押せない", async () => {
    const none = meScreen();
    await until(() => expect(loginRow(none.host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(none.host, "google")!, "外す")).toBeUndefined();
    for (const o of [{ device: null }, { online: false }] as const) {
      const view = meScreen({ ...o, unlinkCurrent: vi.fn() });
      await until(() => expect(loginRow(view.host, "google")).not.toBeNull());
      expect(buttonNamed(loginRow(view.host, "google")!, "外す")?.disabled).toBe(true);
    }
  });
});

// #4 の受け入れ条件 36（要求仕様書の番号 70）。入口は本番の組み立てと同じ unlinkCurrentOf で、解除の手順は本物を通す
describe("今のログインの外しの結果", () => {
  const current = (NORMAL.logins as { is_current: boolean; idp: string }[]).find((l) => l.is_current)!;
  const selfReply = (deletePending: boolean) =>
    ok({ ...NORMAL, logins: (NORMAL.logins as Row[]).map((l) => ({ ...l, delete_pending: l["is_current"] === true && deletePending })) });

  async function unlinkWith(deletePending: boolean) {
    installLocks();
    const env = await signedInPort({ "logins.delete": [itemError(409, "result_unknown")], "users.get": [selfReply(deletePending)] });
    const ui = { show: vi.fn(), stuck: vi.fn(), completed: vi.fn(), superseded: vi.fn() };
    const unlink = unlinkCurrentOf(env.port, ui, () => {}, { epochMs: () => NOW } as Clock);
    const { host, calls } = meScreen({ unlinkCurrent: unlink });
    await until(() => expect(loginRow(host, current.idp)).not.toBeNull());
    const before = calls.filter((c) => c.name === "users.get").length;
    click(buttonNamed(loginRow(host, current.idp)!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(host.querySelector('[data-part="unlink-kept"]')).not.toBeNull());
    const notes = [...host.querySelectorAll('[data-part="unlink-kept"]')].map((n) => n.textContent);
    return { env, ui, notes, host, reread: calls.filter((c) => c.name === "users.get").length > before };
  }

  it("409 result_unknown を受けると users.get で存続を確かめ、確認できずの案内を出し、一覧を読み直す", async () => {
    const { env, ui, notes, reread } = await unlinkWith(false);
    // 最初の送信だけ result_only なし。続けて logins.delete を送らずに users.get で確かめる
    expect(env.calls.map((c) => c.name)).toEqual(["logins.delete", "users.get"]);
    expect(env.calls[0]!.item).not.toHaveProperty("result_only");
    expect(env.calls[0]!.item).toMatchObject({ idp: current.idp, idempotency_key: expect.any(String) });
    expect(notes).toEqual(["ログインの連携を解除できたかを確認できませんでした。一覧で今のサインインの手段を見てください"]);
    expect(reread).toBe(true);
    // サインインのまま止まり、サインアウトへ移らない
    expect(ui.completed).not.toHaveBeenCalled();
    expect(env.navigated).toEqual([]);
  });

  it("そのログインの delete_pending が真なら、続きから再開する案内も出す", async () => {
    const { notes } = await unlinkWith(true);
    expect(notes).toEqual([
      "ログインの連携を解除できたかを確認できませんでした。一覧で今のサインインの手段を見てください",
      "連携の解除が途中で止まっています。もう一度解除すると、続きから再開します",
    ]);
  });

  it("入口が使えないと返せば、使えない旨を出す", async () => {
    const { host } = meScreen({ unlinkCurrent: async () => ({ kind: "unavailable" }) });
    await until(() => expect(loginRow(host, current.idp)).not.toBeNull());
    click(buttonNamed(loginRow(host, current.idp)!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(host.textContent).toContain("今はこの手段を外せません"));
  });
});

describe("サインインの手段をつなぐ", () => {
  const READY: LinkFlow = { id: "flow-1", stage: "confirm_ready", idp: "github", accountLabel: "ops@example.com" };

  it("戻った後の確認のダイアログに、サーバーが照合したアカウントを出し、「つなぐ」を押したときだけ結ぶ", async () => {
    const link = linkOf(READY);
    const { calls } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()?.textContent).toContain("ops@example.com"));
    expect(link.confirm).not.toHaveBeenCalled();
    click(dialogButton("つなぐ"));
    await until(() => expect(link.confirm).toHaveBeenCalledWith("flow-1"));
    expect(calls.some((c) => c.name === "logins.create" || c.name === "login_links.create")).toBe(false);
  });

  it("「やめる」なら結ばず、流れを取り下げる", async () => {
    const link = linkOf(READY);
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()).not.toBeNull());
    click(dialogButton("やめる"));
    await until(() => expect(link.cancel).toHaveBeenCalledWith("flow-1"));
    expect(link.confirm).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("表示の名前が空なら確定の操作を出さない", async () => {
    meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf({ ...READY, accountLabel: "" }) });
    await until(() => expect(document.body.textContent).toContain("メールアドレス"));
    expect(dialogButton("つなぐ")).toBeUndefined();
  });

  it("「つなぐ」は入口の start を呼び、一般の送信で送らない。入口が無ければ出さず、つながっていなければ押せない", async () => {
    const link = linkOf(null);
    const { host, calls } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(buttonNamed(host, "GitHub をつなぐ")).toBeDefined());
    click(buttonNamed(host, "GitHub をつなぐ"));
    await until(() => expect(link.start).toHaveBeenCalledWith("github"));
    expect(calls.some((c) => c.name === "login_links.create")).toBe(false);

    const none = meScreen({ handler: handlerOf(EDGE) });
    await until(() => expect(loginRow(none.host, "google")).not.toBeNull());
    expect(buttonNamed(none.host, "GitHub をつなぐ")).toBeUndefined();

    const offline = meScreen({ linkLogin: linkOf(null), online: false, snapshot: EDGE });
    await until(() => expect(buttonNamed(offline.host, "GitHub をつなぐ")).toBeDefined());
    expect(buttonNamed(offline.host, "GitHub をつなぐ")?.disabled).toBe(true);
  });

  it.each([
    ["already_linked", "別のアカウント"],
    ["account_unidentifiable", "メールアドレス"],
    ["link_invalid", "始め直して"],
  ] as const)("流れが %s で終わったら案内を出す", async (reason, text) => {
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf({ id: "flow-1", stage: "failed", reason }) });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toContain(text));
  });
});

describe("委任", () => {
  async function issue(host: HTMLElement) {
    await until(() => expect(buttonNamed(host, "委任を発行する")).toBeDefined());
    click(buttonNamed(host, "委任を発行する"));
    const name = dialog()!.querySelector<HTMLInputElement>("input:not([type])");
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(name, "acme-ci");
      name!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const project = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    click(project);
    click(dialogButton("発行する"));
  }

  it("発行のダイアログは token を 1 度だけ出し、閉じた後の画面に出さない", async () => {
    const { host, calls } = meScreen();
    await issue(host);
    await until(() => expect(document.body.textContent).toContain("example-delegation-token-1"));
    expect(calls.find((c) => c.name === "delegations.create")!.item).toMatchObject({ client_name: "acme-ci", project_ids: [PROJECT] });
    click(dialogButton("閉じる"));
    await until(() => expect(document.body.textContent).not.toContain("example-delegation-token-1"));
  });

  it("クライアントの名前が空なら確定せず、その項目の文言を出す", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(buttonNamed(host, "委任を発行する")).toBeDefined());
    click(buttonNamed(host, "委任を発行する"));
    click(dialogButton("発行する"));
    await until(() => expect(dialog()?.textContent).toContain("クライアントの名前を書いてください"));
    expect(calls.some((c) => c.name === "delegations.create")).toBe(false);
  });

  it("送り直しの成功で token が無ければ、token を表示できないことと、取り消してから発行し直す案内を出す", () => {
    const { host } = render(<IssuedDialog issued={{ kind: "lost" }} onClose={() => {}} />);
    expect(document.body.textContent).toContain("発行は済みましたが、token を表示できません");
    expect(document.body.textContent).toContain("取り消してから");
    expect(host.textContent).not.toContain("example-delegation-token");
  });

  it("token を受け取れなかった委任を取り消すまで、発行し直しのボタンを出さない", async () => {
    const lostId = DELEGATIONS[0]!["delegation_id"] as string;
    const handler = handlerOf(NORMAL, { "delegations.create": () => ({ ok: true, item: { delegation_id: lostId, token: null } }) });
    const { host } = meScreen({ handler });
    await issue(host);
    await until(() => expect(document.body.textContent).toContain("token を表示できません"));
    click(dialogButton("閉じる"));
    await until(() => expect(buttonNamed(host, "委任を発行する")).toBeUndefined());
  });

  it("取り消すは確認のダイアログの後に delegations.revoke を送る", async () => {
    const { host, calls } = meScreen();
    const id = DELEGATIONS[0]!["delegation_id"] as string;
    await until(() => expect(host.querySelector(`[data-delegation="${id}"]`)).not.toBeNull());
    click(buttonNamed(host.querySelector(`[data-delegation="${id}"]`)!, "取り消す"));
    expect(calls.some((c) => c.name === "delegations.revoke")).toBe(false);
    click(dialogButton("取り消す"));
    await until(() => expect(calls.find((c) => c.name === "delegations.revoke")?.item).toMatchObject({ delegation_id: id }));
  });

  it("取り消す理由が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = meScreen();
    const id = DELEGATIONS[0]!["delegation_id"] as string;
    await until(() => expect(host.querySelector(`[data-delegation="${id}"]`)).not.toBeNull());
    click(buttonNamed(host.querySelector(`[data-delegation="${id}"]`)!, "取り消す"));
    typeInto(dialog()?.querySelector("input, textarea"), "x".repeat(2_001));
    click(dialogButton("取り消す"));
    await until(() => expect(dialog()?.textContent).toContain("理由が長すぎます"));
    expect(calls.some((c) => c.name === "delegations.revoke")).toBe(false);
  });
});
