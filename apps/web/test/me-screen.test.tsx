import "fake-indexeddb/auto";
import delegationsListDoc from "@nd-factory/contracts/generated/dummy/delegations.list.json";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "@nd-factory/core/clock";
import { App, type AppDeps, unlinkCurrentOf } from "../src/app/App.tsx";
import { DEVICE_PARTS } from "../src/app/device.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { ApiReply, ApiSender } from "../src/offline/api-transport.ts";
import { IssuedDialog, type LinkFlow, type LinkLogin, type MeProps, MeScreen, type SelfSource, type UnlinkCurrent } from "../src/screens/me.tsx";
import { CATALOG } from "../src/ui/catalog.ts";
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
  idps?: MeProps["idps"];
  onSettings?: MeProps["onSettings"];
  ownStorage?: boolean;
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
      idps={o.idps ?? ["google", "github"]}
      onSettings={o.onSettings}
      ownStorage={o.ownStorage}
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

  // 本番の組み立ては端末のデータを開かない（io.device が null）。冪等キーを持ち版の照合の無い logins.delete は、
  // write.ts が通信の前に confirm-first を返すので、確認のダイアログを通してから新しく送る（ほかの画面と同じ）
  it("端末のデータを使えないときは、確認の後に「新しく送る」の確認を出し、押してから logins.delete を送る", async () => {
    const { host, calls } = meScreen({ device: null });
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(dialogButton("新しく送る")).toBeDefined());
    expect(calls.some((c) => c.name === "logins.delete")).toBe(false);
    expect(host.textContent).not.toContain("操作できませんでした");
    click(dialogButton("新しく送る"));
    await until(() => expect(calls.some((c) => c.name === "logins.delete")).toBe(true));
    expect(calls.find((c) => c.name === "logins.delete")!.item).toMatchObject({ idp: "github", bound_auth_time: expect.any(String) });
  });

  it("端末のデータを使えないときの「新しく送る」の確認で「やめる」を押すと、logins.delete を送らない", async () => {
    const { host, calls } = meScreen({ device: null });
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(dialogButton("新しく送る")).toBeDefined());
    click(dialogButton("やめる"));
    await until(() => expect(dialogButton("新しく送る")).toBeUndefined());
    expect(calls.some((c) => c.name === "logins.delete")).toBe(false);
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

  it("「つなぐ」を押したら確認のダイアログを閉じ、結果を受けるまで「やめる」を出さない", async () => {
    const link = linkOf(READY);
    let finish: (flow: LinkFlow) => void = () => {};
    link.confirm.mockImplementation(() => new Promise<LinkFlow>((resolve) => (finish = resolve)));
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()).not.toBeNull());
    click(dialogButton("つなぐ"));
    await until(() => expect(dialog()).toBeNull());
    expect(link.cancel).not.toHaveBeenCalled();
    finish({ id: "flow-1", stage: "linked" });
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
    ["cancelled", "つなぐのをやめました"],
    ["refused", "つなげませんでした。もう一度つなぐ操作を始めてください"],
  ] as const)("流れが %s で終わったら案内を出す", async (reason, text) => {
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf({ id: "flow-1", stage: "failed", reason }) });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toContain(text));
  });
});

// #4 の受け入れ条件 2。一覧は画面の設定の値の idps だけから出し、結んだ IdP は外す
describe("つなぐ候補", () => {
  it.each([
    [["google", "github"], ["GitHub をつなぐ"]],
    [["google"], []],
    [["github"], ["GitHub をつなぐ"]],
  ] as const)("idps が %j で Google を結んだ利用者には %j を出す", async (idps, expected) => {
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf(null), idps });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    expect([...host.querySelectorAll('[data-part="link"] button')].map((b) => b.textContent)).toEqual(expected);
  });

  it("結果の分からない流れには確かめている旨を出し、「もう一度」で再開する", async () => {
    const link = linkOf({ id: "flow-1", stage: "exchanging" });
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toContain("確かめています"));
    click(buttonNamed(host.querySelector<HTMLElement>('[data-part="link"]')!, "もう一度"));
    await until(() => expect(link.resume).toHaveBeenCalledTimes(2));
  });

  it("入口が端末の保存先を自分で持つ（本番）なら、端末のデータを使えなくても、つなぐと今のログインの「外す」を押せる", async () => {
    const { host } = meScreen({ device: null, ownStorage: true, linkLogin: linkOf(null), unlinkCurrent: vi.fn(), idps: ["google", "github"], handler: handlerOf(EDGE) });
    await until(() => expect(buttonNamed(host, "GitHub をつなぐ")).toBeDefined());
    expect(buttonNamed(host, "GitHub をつなぐ")?.disabled).toBe(false);
    const two = meScreen({ device: null, ownStorage: true, unlinkCurrent: vi.fn() });
    await until(() => expect(loginRow(two.host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(two.host, "google")!, "外す")?.disabled).toBe(false);
  });
});

// #4 の受け入れ条件 65（要求仕様書の番号 41）
describe("最後の 1 つのログイン", () => {
  const REASON = "サインインの手段が 0 になるため、最後のログインは外せません";

  it("外せない理由を出し、2 つあれば出さない", async () => {
    const one = meScreen({ handler: handlerOf(EDGE) });
    await until(() => expect(one.host.querySelector('[data-part="logins"]')?.textContent).toContain(REASON));
    const two = meScreen();
    await until(() => expect(loginRow(two.host, "github")).not.toBeNull());
    expect(two.host.textContent).not.toContain(REASON);
  });
});

// #4 の受け入れ条件 31（要求仕様書の番号 65）
describe("連携の解除が途中で止まったログイン", () => {
  const PENDING = "連携の解除が途中で止まっています。もう一度解除すると、続きから再開します";
  const withPending = (...idps: string[]): Self => ({
    ...NORMAL,
    logins: NORMAL.logins.map((l) => ({ ...l, delete_pending: idps.includes(l["idp"] as string) })),
  });

  it("delete_pending が真のログインにだけ再開の案内を出し、「外す」でもう一度 logins.delete を送る", async () => {
    const { host, calls } = meScreen({ handler: handlerOf(withPending("github")) });
    await until(() => expect(loginRow(host, "github")?.textContent).toContain(PENDING));
    expect(loginRow(host, "google")?.textContent).not.toContain(PENDING);
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(calls.find((c) => c.name === "logins.delete")?.item).toMatchObject({ idp: "github" }));
  });

  const OUTCOMES = [
    ["別のログイン", ["google"], "Google の連携の解除が途中で止まっています。先にそのログインをもう一度解除してください"],
    ["解除しようとしたログイン", ["github"], "このログインの連携の解除をほかの操作が進めています。数分待ってから一覧を確かめ、残っていればもう一度解除してください"],
    ["どのログインでもない", [], "ほかの操作で連携の解除が終わりました。一覧で今のサインインの手段を確かめてください"],
  ] as const;

  it.each(OUTCOMES)("409 login_delete_in_progress の後に読み直した一覧で、途中なのが%sなら、その案内を出す", async (_name, after, text) => {
    let sent = false;
    const handler = handlerOf(NORMAL, {
      "users.get": () => ({ ok: true, item: sent ? withPending(...after) : NORMAL }),
      "logins.delete": () => {
        sent = true;
        return { ok: false, status: 409, reason: "login_delete_in_progress" };
      },
    });
    const { host } = meScreen({ handler });
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(host.querySelector('[data-part="unlink-blocked"]')?.textContent).toBe(text));
  });

  it("今のログインの外しが 409 login_delete_in_progress で止まったときも、読み直した一覧で案内を分ける", async () => {
    let sent = false;
    const handler = handlerOf(NORMAL, { "users.get": () => ({ ok: true, item: sent ? withPending("github") : NORMAL }) });
    const { host } = meScreen({
      handler,
      unlinkCurrent: async () => {
        sent = true;
        return { kind: "kept", messages: ["errors.reason.login_delete_in_progress"] };
      },
    });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    click(buttonNamed(loginRow(host, "google")!, "外す"));
    click(dialogButton("外す"));
    await until(() =>
      expect(host.querySelector('[data-part="unlink-blocked"]')?.textContent).toBe(
        "GitHub の連携の解除が途中で止まっています。先にそのログインをもう一度解除してください",
      ),
    );
  });
});

const profile = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="profile"]')!;
function choose(select: HTMLSelectElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function fillProfile(host: HTMLElement, v: { name: string; locale: string; timeZone: string }): void {
  typeInto(profile(host).querySelector("input"), v.name);
  const [locale, timeZone] = [...profile(host).querySelectorAll("select")];
  choose(locale!, v.locale);
  choose(timeZone!, v.timeZone);
  click(buttonNamed(profile(host), "設定を保存する") ?? buttonNamed(profile(host), "Save settings"));
}

describe("呼び名・言語・時刻帯の変更", () => {
  it("読んだ版を添えて users.update を送り、確定したら言語と時刻帯を画面へ渡して読み直す", async () => {
    const onSettings = vi.fn();
    const { host, calls } = meScreen({ device: null, onSettings });
    await until(() => expect(profile(host)).not.toBeNull());
    expect(profile(host).querySelector("input")?.value).toBe(NORMAL["display_name"]);
    const before = calls.filter((c) => c.name === "users.get").length;
    fillProfile(host, { name: "acme-ops", locale: "en", timeZone: "America/Los_Angeles" });
    await until(() => expect(onSettings).toHaveBeenCalledWith({ locale: "en", timeZone: "America/Los_Angeles" }));
    expect(calls.find((c) => c.name === "users.update")!.item).toMatchObject({
      display_name: "acme-ops",
      locale: "en",
      time_zone: "America/Los_Angeles",
      version: NORMAL["version"],
    });
    await until(() => expect(calls.filter((c) => c.name === "users.get").length).toBeGreaterThan(before));
  });

  it("拒まれたら理由を出し、言語と時刻帯を変えない", async () => {
    const onSettings = vi.fn();
    const handler = handlerOf(NORMAL, { "users.update": () => ({ ok: false, status: 409, reason: "version_mismatch" }) });
    const { host } = meScreen({ device: null, onSettings, handler });
    await until(() => expect(profile(host)).not.toBeNull());
    fillProfile(host, { name: "acme-ops", locale: "en", timeZone: "UTC" });
    await until(() => expect(profile(host).textContent).toContain("ほかで先に変わりました"));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it("呼び名が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = meScreen({ device: null });
    await until(() => expect(profile(host)).not.toBeNull());
    typeInto(profile(host).querySelector("input"), "x".repeat(33));
    click(buttonNamed(profile(host), "設定を保存する"));
    await until(() => expect(profile(host).textContent).toContain("呼び名が長すぎます"));
    expect(calls.some((c) => c.name === "users.update")).toBe(false);
  });
});

// #4 の受け入れ条件 50・65（要求仕様書の番号 26・41）。App が持つ言語と時刻帯が、保存の後に切り替わる
describe("設定の変更が画面全体に反映される", () => {
  const owner = { userId: SESSION.userId, fingerprint: SESSION.fingerprint };
  const sender: ApiSender = async ({ name }) => {
    const handler = handlerOf();
    if (name === "users.get" || name === "users.update" || name === "delegations.list") {
      return reply([handler(name, {})]);
    }
    return { kind: "aborted", reason: "session" };
  };
  const draw = async (over: Partial<AppDeps>, user: { id: string; created_at: string; locale?: "ja" | "en"; time_zone?: string }) => {
    window.history.replaceState(null, "", "/me");
    const deps: AppDeps = {
      i18n: createI18n("ja", "UTC", () => NOW),
      connectivity: { online: () => true, subscribe: () => () => {} },
      sender: () => sender,
      reload: () => {},
      components: CATALOG,
      device: DEVICE_PARTS,
      ...over,
    };
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(host);
    const state = {
      kind: "ready" as const,
      self: { kind: "ok" as const, user },
      idps: ["google" as const],
      relogin: async () => {},
      api: { baseUrl: "https://api.example.com", session: async () => ({ accessToken: "t", ...owner }), opened: owner },
    };
    await act(async () => root.render(<App deps={deps} state={state} />));
    return { host, done: () => (act(() => root.unmount()), host.remove(), window.history.replaceState(null, "", "/")) };
  };
  const heading = (host: HTMLElement) => host.querySelector("h1")?.textContent;
  const since = (host: HTMLElement) => host.querySelector("main dl.nd-detail time")?.textContent;
  const CREATED = NORMAL["created_at"] as string;

  it("言語を変えると文言と html の lang が切り替わり、時刻帯を変えると日時の表示が変わる", async () => {
    const view = await draw({ selfFrom: "read" }, { id: NORMAL.user_id, created_at: CREATED });
    await until(() => expect(profile(view.host)).not.toBeNull());
    expect(heading(view.host)).toBe("自分の設定");
    expect(since(view.host)).toContain("2026/01/02");
    fillProfile(view.host, { name: "acme", locale: "en", timeZone: "America/Los_Angeles" });
    await until(() => expect(heading(view.host)).toBe("My settings"));
    expect(document.documentElement.lang).toBe("en");
    // 2026-01-02T03:04 UTC は、ロサンゼルスでは前の日
    expect(since(view.host)).toContain("01/01/2026");
    view.done();
  });

  it("本番の mode は、起動が読んだ利用者の言語と時刻帯で出す", async () => {
    const view = await draw({}, { id: NORMAL.user_id, created_at: "2026-01-02T03:04:05.000Z", locale: "en", time_zone: "America/Los_Angeles" });
    await until(() => expect(heading(view.host)).toBe("My settings"));
    expect(since(view.host)).toContain("01/01/2026");
    view.done();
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
