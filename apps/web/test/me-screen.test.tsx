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
import { SetupMachineDialog } from "../src/screens/me-machine-setup.tsx";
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
const ioOf = (o: { online?: boolean; device?: ScreenDevice | null; snapshot?: Self; readTime?: ScreenIo["readTime"]; isCurrent?: ScreenIo["auth"]["isCurrent"] } = {}): ScreenIo => ({
  online: () => o.online ?? true,
  readTime: o.readTime ?? (async () => null),
  // つながっていないときは、組の準備で置いた利用者の写しを読む
  device: o.device === undefined ? deviceOf(o.online === false ? (o.snapshot ?? NORMAL) : null) : o.device,
  auth: { current: () => SESSION, isCurrent: o.isCurrent ?? (async () => true), refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const FRAME: FrameState = {
  places: [{ to: `/p/${PROJECT}`, name: "acme-web" }],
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
      case "notification_targets.list":
      case "machines.list":
      case "local_sessions.list":
      case "machine_downloads.list":
        return list([]);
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
  webPushPublicKey?: string;
  onSettings?: MeProps["onSettings"];
  ownStorage?: boolean;
  readTime?: ScreenIo["readTime"];
  isCurrent?: ScreenIo["auth"]["isCurrent"];
  locale?: "ja" | "en";
  frame?: MeProps["frame"];
};

function meScreen(o: Options = {}) {
  const { client, calls } = clientOf(o.handler ?? handlerOf());
  const view = render(
    <MeScreen
      client={client as RouteClient<"R14">}
      io={ioOf({ online: o.online, device: o.device, snapshot: o.snapshot, readTime: o.readTime, isCurrent: o.isCurrent })}
      role="unknown"
      frame={o.frame ?? FRAME}
      self={o.source ?? { kind: "read" }}
      params={{}}
      linkLogin={o.linkLogin}
      unlinkCurrent={o.unlinkCurrent}
      idps={o.idps ?? ["google", "github"]}
      webPushPublicKey={o.webPushPublicKey}
      onSettings={o.onSettings}
      ownStorage={o.ownStorage}
    />,
    createI18n(o.locale ?? "ja", "UTC", () => NOW),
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

  // 端末のデータを開けないと io.device が null になる。冪等キーを持ち版の照合の無い logins.delete は、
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

describe("つないだ知らせと外した知らせ", () => {
  const LINKED = "サインインの手段をつなぎました";
  const REMOVED = "サインインの手段を外しました";
  const linkNote = (host: HTMLElement) => host.querySelector('[data-part="link-note"]')?.textContent;
  const logins = (host: HTMLElement) => host.querySelector('[data-part="logins"]')?.textContent;
  // 外すと GitHub が一覧から消え、つなぐと戻る API の作り物
  function withGithub() {
    const state = { linked: true };
    const handler = handlerOf(NORMAL, {
      "users.get": () => ({ ok: true, item: state.linked ? NORMAL : EDGE }),
      "logins.delete": () => {
        state.linked = false;
        return { ok: true, item: {} };
      },
    });
    return { state, handler };
  }
  async function removeGithub(host: HTMLElement): Promise<void> {
    await until(() => expect(buttonNamed(loginRow(host, "github")!, "外す")?.disabled).toBe(false));
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(logins(host)).toContain(REMOVED));
  }

  it("つないだ後に外すと「つなぎました」は消え、外した知らせだけが出る", async () => {
    const { handler } = withGithub();
    const { host } = meScreen({ handler, linkLogin: linkOf({ id: "flow-1", stage: "linked" }) });
    await until(() => expect(linkNote(host)).toBe(LINKED));
    await removeGithub(host);
    expect(logins(host)).not.toContain(LINKED);
  });

  it("外した後につなぐと外した知らせは消え、「つなぎました」だけが出る", async () => {
    const { state, handler } = withGithub();
    // 結果の分からない流れを残しておき、外した後の「もう一度」でつなぐ
    const link = linkOf({ id: "flow-1", stage: "confirming" });
    const { host } = meScreen({ handler, linkLogin: link });
    await until(() => expect(linkNote(host)).toContain("確かめています"));
    await removeGithub(host);
    expect(linkNote(host)).toContain("確かめています");
    link.resume.mockImplementation(async () => {
      state.linked = true;
      return { id: "flow-1", stage: "linked" };
    });
    click(buttonNamed(host.querySelector<HTMLElement>('[data-part="link"]')!, "もう一度"));
    await until(() => expect(linkNote(host)).toBe(LINKED));
    expect(logins(host)).not.toContain(REMOVED);
  });

  it("外した後に「つなぐ」を始めると、外した知らせは消える", async () => {
    const { handler } = withGithub();
    const { host } = meScreen({ handler, linkLogin: linkOf(null) });
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    await removeGithub(host);
    await until(() => expect(buttonNamed(host, "GitHub をつなぐ")?.disabled).toBe(false));
    click(buttonNamed(host, "GitHub をつなぐ"));
    await until(() => expect(logins(host)).not.toContain(REMOVED));
  });

  it("断られた知らせは、外す確認を開いて閉じても残り、次の操作を始めたら消える", async () => {
    const { handler } = withGithub();
    const { host } = meScreen({ handler, linkLogin: linkOf({ id: "flow-1", stage: "failed", reason: "already_linked" }) });
    await until(() => expect(linkNote(host)).toContain("別のアカウント"));
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("やめる"));
    await until(() => expect(dialog()).toBeNull());
    expect(linkNote(host)).toContain("別のアカウント");
    await removeGithub(host);
    expect(linkNote(host)).toBeUndefined();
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
      api: { baseUrl: "https://api.example.com", session: async () => ({ accessToken: "t", ...owner }), opened: owner, refresh: async () => false },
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

  it("送った後、応答の前に別の利用者へ切り替わったら、発行のダイアログも token も出さない", async () => {
    let current = true;
    const handler = handlerOf(NORMAL, {
      "delegations.create": () => {
        current = false;
        return { ok: true, item: { delegation_id: "dlg_01935b4e-7c2a-7d10-8f3e-00000000f010", token: "example-delegation-token-1" } };
      },
    });
    const { host, calls } = meScreen({ handler, isCurrent: async () => current });
    await issue(host);
    await until(() => expect(calls.some((c) => c.name === "delegations.create")).toBe(true));
    // 応答の後の処理が終わると、発行のボタンが押せる状態へ戻る
    await until(() => expect((buttonNamed(host, "委任を発行する") as HTMLButtonElement).disabled).toBe(false));
    expect(document.body.textContent).not.toContain("example-delegation-token-1");
    expect(dialog()).toBeNull();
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

// R14 の「手元のマシン」（#399 の受け入れ条件 1・5・10・13）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const DOWNLOAD = { url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" };
const TOKEN = "example-machine-token-1";
const REG_CODE = "example-registration-code-1";
const registration = (over: Row): Row => ({
  machine_id: MACHINE,
  step: "waiting",
  name: null,
  os: null,
  update: false,
  attempts_left: 3,
  containers: null,
  runtime_outdated: false,
  expires_at: "2026-01-03T00:10:00.000Z",
  ...over,
});

const machineRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  name: "acme-pc",
  state: "online",
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  key_storage: "secure_enclave",
  collector_state: "running",
  suspended_reason: null,
  runtime_version: "0.1.0",
  clock_skew_seconds: 0,
  response_unverified_at: null,
  paused: false,
  runtime_outdated: false,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  places: [{ container_id: "dev-1-a1b2c3", container_name: "dev-1", state: "stopped", last_seen_at: "2026-01-02T22:00:00.000Z", removed_at: null }],
  ...over,
});

const hostSession = (): Row => ({
  machine_id: MACHINE,
  container_id: "host",
  place: { kind: "host", name: null },
  place_state: "online",
  session_id: "organizer-1",
  agent_id: null,
  parent_file_id: null,
  tool_use_id: null,
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: "2026-01-02T23:00:00.000Z",
  status: null,
  status_received_at: null,
  open_questions: [],
});

const machinesHandler = (machines: Row[], over: Partial<Record<string, (item: Row) => unknown>> = {}) =>
  handlerOf(NORMAL, {
    "machines.list": () => list(machines),
    "local_sessions.list": () => list([hostSession()]),
    "machine_downloads.list": () => list([DOWNLOAD]),
    "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: TOKEN, register_command: "node nd-runtime.mjs register --api https://api.example.com" } }),
    "machines.delete": () => ({ ok: true, item: { machine_id: MACHINE } }),
    "machine_registrations.create": () => ({ ok: true, item: { machine_id: MACHINE, code: REG_CODE, confirm_code: "123456", commands: { macos: `macos-setup ${REG_CODE}`, linux: `linux-setup ${REG_CODE}` }, expires_at: "2026-01-03T00:10:00.000Z" } }),
    "machine_registrations.get": () => ({ ok: true, item: registration({}) }),
    ...over,
  });

const machines = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="local-machines"]')!;
const machineItem = (host: HTMLElement) => host.querySelector<HTMLElement>(`[data-machine="${MACHINE}"]`);
const step = () => dialog()?.querySelector("[data-step]")?.getAttribute("data-step");

// 前の手順（init・register・install）の登録を開く。「マシンを登録」はコマンド 1 つの登録を開き、そこから前の手順へ移る
async function openRegister(host: HTMLElement) {
  await until(() => expect(buttonNamed(host, "マシンを登録")?.disabled).toBe(false));
  click(buttonNamed(host, "マシンを登録"));
  await until(() => expect(anyButton("前の手順で登録する")).toBeDefined());
  click(anyButton("前の手順で登録する"));
}

async function issueToken(host: HTMLElement) {
  await openRegister(host);
  await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
  click(buttonNamed(dialog()!, "次へ"));
  const inputs = dialog()!.querySelectorAll("input");
  typeInto(inputs[0], "example-fingerprint");
  typeInto(inputs[1], "acme-pc");
  click(buttonNamed(dialog()!, "登録の token を発行"));
  await until(() => expect(step()).toBe("3"));
}

describe("R14 の手元のマシン", () => {
  it("一覧に、名前・キーの保存先・集めている置き場と最後に受けた時刻・`nd-runtime status` の案内を出す", async () => {
    const { host } = meScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)?.querySelectorAll("[data-place]")).toHaveLength(2));
    const row = machineItem(host)!;
    expect(row.textContent).toContain("acme-pc");
    expect(row.textContent).toContain("Secure Enclave");
    const [hostPlace, container] = row.querySelectorAll("[data-place]");
    expect(hostPlace!.textContent).toContain("ホスト");
    expect(hostPlace!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T23:00:00.000Z");
    expect(container!.textContent).toContain("dev-1");
    expect(container!.textContent).toContain("dev-1-a1b2c3");
    expect(container!.textContent).toContain("停止中");
    expect(container!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T22:00:00.000Z");
    expect(machines(host).textContent).toContain("会話が出ないときは、手元で `nd-runtime status` を打つと");
  });

  it("キーの保存先がファイルなら理由の候補を出し、収集コンテナ・版・止めたマシンの文言を出す", async () => {
    const { host } = meScreen({
      handler: machinesHandler([
        machineRow({ key_storage: "file", collector_state: "not_running", runtime_outdated: true, min_runtime_version: "0.2.0", state: "suspended", suspended_reason: "token_reused" }),
      ]),
    });
    await until(() => expect(machineItem(host)).not.toBeNull());
    const text = machineItem(host)!.textContent!;
    expect(text).toContain("このマシンのキーはファイルに置いています（鍵の保管庫を使えませんでした）");
    expect(text).toContain("Intel の Mac・WSL2・TPM が無い");
    expect(text).toContain("収集コンテナが動いていません");
    expect(text).toContain("nd ランタイムを更新してください（0.2.0 以上が要ります）");
    expect(text).toContain("盗まれた兆候");
    expect(text).toContain("init --new-key");
    // 版の文言から更新の手順（配布物と install）へ進める
    click(buttonNamed(machineItem(host)!, "更新の手順"));
    await until(() => expect(dialog()?.textContent).toContain(DOWNLOAD.sha256));
    expect(dialog()!.textContent).toContain("node nd-runtime.mjs install");
  });

  it("3 つの手順が順に出て、閉じると token が消える", async () => {
    const { host, calls } = meScreen({ handler: machinesHandler([]) });
    await openRegister(host);
    await until(() => expect(dialog()!.textContent).toContain(DOWNLOAD.url));
    expect(step()).toBe("1");
    expect(dialog()!.textContent).toContain(DOWNLOAD.sha256);
    expect(dialog()!.textContent).toContain("sha256sum nd-runtime.mjs");
    expect(dialog()!.textContent).toContain("shasum -a 256 nd-runtime.mjs");
    click(buttonNamed(dialog()!, "次へ"));
    expect(step()).toBe("2");
    expect(dialog()!.textContent).toContain("node nd-runtime.mjs init");
    const inputs = dialog()!.querySelectorAll("input");
    typeInto(inputs[0], "example-fingerprint");
    typeInto(inputs[1], "acme-pc");
    click(buttonNamed(dialog()!, "登録の token を発行"));
    await until(() => expect(step()).toBe("3"));
    expect(calls.find((c) => c.name === "machines.create")!.item).toMatchObject({ fingerprint: "example-fingerprint", name: "acme-pc" });
    expect(dialog()!.querySelector('[data-part="token"]')!.textContent).toBe(TOKEN);
    const text = dialog()!.textContent!;
    for (const part of [
      "node nd-runtime.mjs register --api https://api.example.com",
      "node nd-runtime.mjs install",
      "node nd-runtime.mjs hook-install",
      "ND_RUNTIME_NO_RELAY=1 claude",
      "docker exec --user vscode dev node /tmp/nd-runtime.mjs hook-install",
      "nd-runtime status",
    ]) {
      expect(text).toContain(part);
    }
    // 開発コンテナを使う人向け: 収集コンテナのコマンドと、定義に足す数行と、設置の手順の中身
    expect(text).toContain("docker run -d --name nd-relay-collector --restart unless-stopped");
    expect(text).toContain("source=nd-relay,target=/nd-relay,type=volume");
    expect(text).toContain('ln -sfn "$dir/projects" "$link"');
    // compose では設置の手順が自動で動かないので、コンテナの中で打つコマンドまで出す
    expect(text).toContain("docker compose exec -T dev sh -s < nd-relay-container-setup.sh");
    // 作り直すと消える会話ログの退避と復元を、どちらの定義の場合にも出す
    expect(text).toContain("コンテナの中だけにある会話ログは消えます");
    expect(text).toContain('docker exec --user vscode dev sh -c "$logs" sh save');
    expect(text).toContain('docker exec -i --user vscode dev sh -c "$logs" sh restore');
    expect(text).toContain('docker compose exec -T dev sh -c "$logs" sh restore');
    click(buttonNamed(dialog()!, "閉じる"));
    expect(dialog()).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(TOKEN);
    await openRegister(host);
    await until(() => expect(step()).toBe("1"));
    expect(dialog()!.innerHTML).not.toContain(TOKEN);
  });

  it("許したリポジトリと同時の数・レーンを受けられない理由を出す。許していなければ出さない", async () => {
    const lanes = { repos: [{ repo: "acme/web", concurrency: 2 }, { repo: "acme/api", concurrency: null }], max_lanes: 2, problems: ["tmux_missing"] };
    const { host } = meScreen({ handler: machinesHandler([machineRow({ lanes }), machineRow({ machine_id: "mch_other", lanes: { repos: [], max_lanes: 2, problems: [] } })]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    const text = machineItem(host)!.querySelector('[data-part="lane-repos"]')!.textContent!;
    for (const part of ["acme/web", "同時に進める課題 2 件", "acme/api", "NDF の設定のまま", "同時に受けるレーン 2 本"]) expect(text).toContain(part);
    expect(machineItem(host)!.querySelector('[data-notice="lanes"]')!.textContent).toContain("tmux が見つかりません");
    expect(host.querySelector('[data-machine="mch_other"] [data-part="lane-repos"]')).toBeNull();
  });

  it("止めたキーの登録は断られ、キーを作り直す手順を出す", async () => {
    const { host } = meScreen({ handler: machinesHandler([], { "machines.create": () => ({ ok: false, status: 409, reason: "machine_key_retired" }) }) });
    await openRegister(host);
    await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
    click(buttonNamed(dialog()!, "次へ"));
    const inputs = dialog()!.querySelectorAll("input");
    typeInto(inputs[0], "example-fingerprint");
    typeInto(inputs[1], "acme-pc");
    click(buttonNamed(dialog()!, "登録の token を発行"));
    await until(() => expect(dialog()!.textContent).toContain("node nd-runtime.mjs init --new-key"));
    expect(step()).toBe("2");
  });

  it("配布物の値が無ければ、手順 (1) を出さない", async () => {
    const { host } = meScreen({ handler: machinesHandler([], { "machine_downloads.list": () => list([]) }) });
    await openRegister(host);
    await until(() => expect(dialog()!.textContent).toContain("nd ランタイムのファイルを用意できていません"));
    expect(step()).toBeUndefined();
    expect(buttonNamed(dialog()!, "次へ")).toBeUndefined();
  });

  it("フィンガープリントと名前が空なら送らず、欄の文言を出す", async () => {
    const { host, calls } = meScreen({ handler: machinesHandler([]) });
    await openRegister(host);
    await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
    click(buttonNamed(dialog()!, "次へ"));
    click(buttonNamed(dialog()!, "登録の token を発行"));
    expect(dialog()!.textContent).toContain("フィンガープリントを入れてください");
    expect(dialog()!.textContent).toContain("マシンの名前を入れてください");
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
  });

  it("token を受け取れなければ、登録を解除してやり直す案内を出す", async () => {
    const { host } = meScreen({
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await issueToken(host);
    expect(dialog()!.textContent).toContain("token を受け取れませんでした");
    expect(dialog()!.querySelector('[data-part="token"]')).toBeNull();
  });

  it("使用するチームを、所属するチームごとに変える。オフは、動いているセッションをどうするかを選ぶまで送らない", async () => {
    const [ALPHA, BETA] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "team_01935b4e-7c2a-7d10-8f3e-00000000a002"];
    const frame = { ...FRAME, teams: [{ team_id: ALPHA, name: "acme-alpha" }, { team_id: BETA, name: "acme-beta" }] } as unknown as MeProps["frame"];
    const boxes = (host: HTMLElement) => [...machineItem(host)!.querySelectorAll<HTMLInputElement>('[data-part="machine-teams"] input[type="checkbox"]')];
    // まだ選んでいないマシンは、所属するすべてのチームがオン
    const { host, calls } = meScreen({ frame, handler: machinesHandler([machineRow({ enabled_team_ids: null })]) });
    const sent = () => calls.filter((c) => c.name === "machine_teams.update").map((c) => c.item);
    await until(() => expect(boxes(host).map((b) => b.checked)).toEqual([true, true]));
    const open = () => [...document.querySelectorAll<HTMLDialogElement>("dialog")].find((d) => d.textContent!.includes("使用するチームから外しますか"))!;
    click(boxes(host)[0]!);
    await until(() => expect(open()).toBeDefined());
    click(buttonNamed(open(), "オフにする"));
    await until(() => expect(open().querySelector('[role="alert"]')).not.toBeNull());
    expect(sent()).toEqual([]);
    choose(open().querySelector("select")!, "off_stop");
    click(buttonNamed(open(), "オフにする"));
    await until(() => expect(sent()).toEqual([{ machine_id: MACHINE, team_id: ALPHA, use: "off_stop" }]));
    unmountAll();

    const on = meScreen({ frame, handler: machinesHandler([machineRow({ enabled_team_ids: [BETA] })]) });
    await until(() => expect(boxes(on.host).map((b) => b.checked)).toEqual([false, true]));
    click(boxes(on.host)[0]!);
    await until(() => expect(on.calls.find((c) => c.name === "machine_teams.update")?.item).toEqual({ machine_id: MACHINE, team_id: ALPHA, use: "on" }));
  });

  it("登録解除は、理由の種類を選ばないと送らず、確認の後に machines.delete を送る", async () => {
    const { host, calls } = meScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    click(buttonNamed(machineItem(host)!, "登録を解除"));
    click(dialogButton("登録を解除"));
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toMatch(/^外す理由の種類を選/);
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
    typeSelect(dialog()!.querySelector("select")!, "no_longer_used");
    click(dialogButton("登録を解除"));
    await until(() => expect(calls.some((c) => c.name === "machines.delete")).toBe(true));
    expect(calls.find((c) => c.name === "machines.delete")!.item).toEqual({ machine_id: MACHINE, removal_kind: "no_longer_used", idempotency_key: expect.any(String) });
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
  });

  it("登録を解除すると、そのマシンの会話を端末のキャッシュからも消す（#403）", async () => {
    let rows = [machineRow()];
    const written: { kind: string; targetId: string; value: unknown }[] = [];
    const device = {
      ...deviceOf(),
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, read: { snapshots: typeof written }, _p: unknown, showNow: () => void) => (written.push(...read.snapshots), showNow(), "shown"),
    } as unknown as ScreenDevice;
    const over = { "machines.list": () => list(rows), "machines.delete": () => ((rows = []), { ok: true, item: { machine_id: MACHINE } }) };
    const { host } = meScreen({ device, handler: machinesHandler([], over) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "no_longer_used");
    await until(() => expect(machineItem(host)).toBeNull());
    await until(() => expect(written.filter((w) => w.targetId === `${MACHINE}/host/organizer-1`)).toEqual([
      { kind: "local-sessions", targetId: `${MACHINE}/host/organizer-1`, value: { session: null } },
      { kind: "local-messages", targetId: `${MACHINE}/host/organizer-1`, value: { items: [], older: false } },
    ]));
  });

  it("端末のデータを使えないときは、登録解除も登録も、二重に届くかもしれない確認の後に送る", async () => {
    const { host, calls } = meScreen({ device: null, handler: machinesHandler([machineRow()]) });
    const sent = (name: string) => calls.filter((c) => c.name === name);
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(dialog()?.textContent).toContain("端末のデータを使えず、二重に届かないかを確かめられません"));
    expect(sent("machines.delete")).toHaveLength(0);
    click(dialogButton("新しく送る"));
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
    expect(sent("machines.delete")).toHaveLength(1);
    expect(sent("machines.delete")[0]!.item).toMatchObject({ machine_id: MACHINE, removal_kind: "compromised" });

    await openRegister(host);
    await fillRegister();
    await until(() => expect(anyButton("新しく送る")).toBeDefined());
    expect(sent("machines.create")).toHaveLength(0);
    click(anyButton("新しく送る"));
    await until(() => expect(step()).toBe("3"));
    expect(dialog()!.querySelector('[data-part="token"]')!.textContent).toBe(TOKEN);
  });

  it("結果の分からない登録解除が残っていれば、確かめ直すか、確認の後に今の押下の値を新しいキーで送る", async () => {
    const { host, calls } = meScreen({ device: leftDevice("machines.delete", { machine_id: MACHINE, removal_kind: "no_longer_used" }), handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(buttonNamed(machines(host), "確かめ直す")).toBeDefined());
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
    click(buttonNamed(machines(host), "新しく送る"));
    click(dialogButton("新しく送る"));
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
    const item = calls.find((c) => c.name === "machines.delete")!.item;
    expect(item).toMatchObject({ machine_id: MACHINE, removal_kind: "compromised" });
    expect(item["idempotency_key"]).not.toBe(LEFT_KEY);
  });

  it("結果の分からない登録が残っていれば、確かめ直すと同じキーで送り直し、token を受け取れない案内まで進む", async () => {
    const { host, calls } = meScreen({
      device: leftDevice("machines.create", { fingerprint: "example-fingerprint", name: "acme-pc" }),
      readTime: async () => ({ reply: reply([]), apiNow: NOW, since: { perf: 0, wall: NOW } }),
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await openRegister(host);
    await fillRegister();
    await until(() => expect(anyButton("確かめ直す")).toBeDefined());
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
    click(anyButton("確かめ直す"));
    await until(() => expect(dialog()!.textContent).toContain("token を受け取れませんでした"));
    expect(calls.filter((c) => c.name === "machines.create").map((c) => c.item["idempotency_key"])).toEqual([LEFT_KEY]);
  });
});

const LEFT_KEY = "01935b4e-7c2a-7d10-8f3e-00000000c001";
const anyButton = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((b) => b.textContent === name);

// 前の送信の結果が分からないまま残っている端末。新しく始め直す押下だけ記録を作れる
function leftDevice(operation: string, fields: Row): ScreenDevice {
  const write = {
    id: "left-1",
    operation,
    userId: SESSION.userId,
    target: JSON.stringify(operation === "machines.delete" ? [["machine_id", MACHINE]] : []),
    projectId: null,
    item: { ...fields, idempotency_key: LEFT_KEY },
    input: fields,
    idempotencyKey: LEFT_KEY,
    resend: "with_body",
    phase: "stopped",
    sentAt: NOW,
    sentPerf: 0,
    lastReply: null,
  };
  const records = {
    claim: async (_write: unknown, anew: boolean) => (anew ? { kind: "created" } : { kind: "existing", write }),
    update: async () => {},
    remove: async () => {},
  };
  return { ...deviceOf(), records } as unknown as ScreenDevice;
}

async function pressRemove(host: HTMLElement, kind: string) {
  click(buttonNamed(machineItem(host)!, "登録を解除"));
  typeSelect(dialog()!.querySelector("select")!, kind);
  click(dialogButton("登録を解除"));
}

async function fillRegister() {
  await until(() => expect(anyButton("次へ")).toBeDefined());
  click(anyButton("次へ"));
  const inputs = dialog()!.querySelectorAll("input");
  typeInto(inputs[0], "example-fingerprint");
  typeInto(inputs[1], "acme-pc");
  click(anyButton("登録の token を発行"));
}

function typeSelect(field: HTMLSelectElement, value: string): void {
  act(() => {
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("R14 の通知先（F15）", () => {
  const PUBLIC_KEY = `B${"a".repeat(86)}`;
  const ENDPOINT = "https://fcm.googleapis.com/fcm/send/acme-device";
  const SLACK_URL = ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/");
  const fingerprintOf = async (text: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
  const target = (over: Row = {}): Row => ({ destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f201", kind: "slack", last4: "acme", fingerprint: "a".repeat(64), state: "active", show_details: false, created_at: "2026-01-01T00:00:00.000Z", ...over });
  const targets = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="notification-targets"]')!;
  const sentOf = (calls: { name: string; item: Row }[], name: string) => calls.filter((c) => c.name === name).map((c) => c.item);

  // ブラウザーの購読の作り物。購読は 1 つだけ持つ
  function pushBrowser(permission: NotificationPermission) {
    let current: object | null = null;
    const unsubscribe = vi.fn(async () => ((current = null), true));
    const subscribe = vi.fn(async () => (current = { endpoint: ENDPOINT, getKey: (name: string) => new Uint8Array(name === "auth" ? 16 : 65).buffer, unsubscribe }));
    const registration = { pushManager: { getSubscription: async () => current, subscribe } };
    Object.defineProperty(navigator, "serviceWorker", { value: { ready: Promise.resolve(registration), getRegistration: async () => registration }, configurable: true });
    vi.stubGlobal("PushManager", class {});
    const requestPermission = vi.fn(async () => permission);
    vi.stubGlobal("Notification", { requestPermission });
    return { subscribe, unsubscribe, requestPermission };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("この端末を足すと、押した後にだけ許可を求め、購読の値を送る", async () => {
    const browser = pushBrowser("granted");
    let rows: Row[] = [];
    const own = target({ kind: "web_push", last4: "vice", fingerprint: await fingerprintOf(ENDPOINT) });
    const over = { "notification_targets.list": () => list(rows), "notification_targets.create": () => ((rows = [own]), { ok: true, item: own }), "notification_targets.delete": () => ((rows = []), { ok: true, item: {} }) };
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, over), webPushPublicKey: PUBLIC_KEY });
    await until(() => expect(buttonNamed(targets(host), "この端末を足す")?.disabled).toBe(false));
    expect(browser.requestPermission).not.toHaveBeenCalled();
    click(buttonNamed(targets(host), "この端末を足す"));
    expect(dialog()?.textContent).toContain("自分だけが使う端末");
    click(dialogButton("足す"));
    await until(() => expect(targets(host).textContent).toContain("通知先を足しました"));
    expect(browser.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: PUBLIC_KEY });
    expect(sentOf(calls, "notification_targets.create")).toEqual([{ kind: "web_push", endpoint: ENDPOINT, p256dh: "A".repeat(87), auth: "A".repeat(22), show_details: false, idempotency_key: expect.any(String) }]);
    await until(() => expect(targets(host).querySelector("[data-target]")?.textContent).toContain("この端末"));
    // この端末の通知先を外したら、ブラウザーの購読も外す
    click(buttonNamed(targets(host).querySelector<HTMLElement>("[data-target]")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(browser.unsubscribe).toHaveBeenCalledTimes(1));
  });

  it.each([
    { locale: "ja", add: "この端末を足す", told: "通知が届いたこと自体で、画面を見た人にプロジェクトの動きが伝わることがあります" },
    { locale: "ja", add: "Slack を足す", told: "通知が届いたこと自体で、画面を見た人にプロジェクトの動きが伝わることがあります" },
    { locale: "en", add: "Add this device", told: "the arrival of a notification can itself reveal project activity to anyone who sees the screen" },
    { locale: "en", add: "Add Slack", told: "the arrival of a notification can itself reveal project activity to anyone who sees the screen" },
  ] as const)("足す前の案内に、着信そのもので動きが伝わりうることを出す（$locale・$add）", async ({ locale, add, told }) => {
    pushBrowser("granted");
    const { host } = meScreen({ webPushPublicKey: PUBLIC_KEY, locale });
    await until(() => expect(buttonNamed(targets(host), add)?.disabled).toBe(false));
    click(buttonNamed(targets(host), add));
    expect(dialog()?.textContent).toContain(told);
  });

  it("許可を断られたら、何も送らずに直し方を出す", async () => {
    pushBrowser("denied");
    const { host, calls } = meScreen({ webPushPublicKey: PUBLIC_KEY });
    await until(() => expect(buttonNamed(targets(host), "この端末を足す")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "この端末を足す"));
    click(dialogButton("足す"));
    await until(() => expect(targets(host).textContent).toContain("通知が許可されていません"));
    expect(sentOf(calls, "notification_targets.create")).toEqual([]);
  });

  it("受け取れないブラウザーにはホーム画面に加える手順を出し、公開鍵の無い設置では端末を足す操作を出さない", async () => {
    const ios = meScreen({ webPushPublicKey: PUBLIC_KEY });
    await until(() => expect(targets(ios.host).textContent).toContain("ホーム画面に追加"));
    expect(buttonNamed(targets(ios.host), "この端末を足す")).toBeUndefined();
    pushBrowser("granted");
    const none = meScreen();
    await until(() => expect(buttonNamed(targets(none.host), "Slack を足す")?.disabled).toBe(false));
    expect(buttonNamed(targets(none.host), "この端末を足す")).toBeUndefined();
    expect(targets(none.host).textContent).not.toContain("ホーム画面に追加");
  });

  it("Slack の Webhook の URL を照らしてから送り、試しが届かなければそう出す", async () => {
    const over = { "notification_targets.list": () => list([target({ state: "failed" })]), "notification_targets.test": () => ({ ok: true, item: { destination_id: target()["destination_id"], sent: false, state: "failed" } }) };
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, over) });
    await until(() => expect(buttonNamed(targets(host), "Slack を足す")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "Slack を足す"));
    typeInto(dialog()!.querySelector("input"), "https://example.com/hook");
    click(dialogButton("足す"));
    expect(dialog()?.textContent).toContain("で始まる URL を入れてください");
    expect(sentOf(calls, "notification_targets.create")).toEqual([]);
    typeInto(dialog()!.querySelector("input"), SLACK_URL);
    click(dialogButton("足す"));
    await until(() => expect(sentOf(calls, "notification_targets.create")).toEqual([{ kind: "slack", webhook_url: SLACK_URL, show_details: false, idempotency_key: expect.any(String) }]));
    await until(() => expect(buttonNamed(targets(host), "試す")?.disabled).toBe(false));
    expect(targets(host).textContent).toContain("Slack が宛先を受け付けませんでした");
    click(buttonNamed(targets(host), "試す"));
    await until(() => expect(targets(host).textContent).toContain("試しの通知を送れませんでした"));
  });

  it("試しが届いたか分からなければ、送れなかったと断定せずにそう出し、通知先は送れるままにする", async () => {
    const over = { "notification_targets.list": () => list([target({ state: "active" })]), "notification_targets.test": () => ({ ok: true, item: { destination_id: target()["destination_id"], sent: null, state: "active" } }) };
    const { host } = meScreen({ handler: handlerOf(NORMAL, over) });
    await until(() => expect(buttonNamed(targets(host), "試す")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "試す"));
    await until(() => expect(targets(host).textContent).toContain("試しの通知が届いたか分かりません"));
    expect(targets(host).textContent).not.toContain("送れませんでした");
    expect(targets(host).textContent).not.toContain("試しの通知を送りました");
    expect(targets(host).querySelector("[data-target]")?.textContent).toContain("送れます");
  });
});

describe("R14 のコマンド 1 つの登録（#619）", () => {
  function setupDialog(handler: Handler) {
    const { client, calls } = clientOf(handler);
    const legacy = vi.fn();
    render(<SetupMachineDialog client={client as RouteClient<"R14">} io={ioOf()} onLegacy={legacy} onClose={() => {}} pollMs={5} />);
    return { calls, legacy };
  }
  const setupStep = () => dialog()?.querySelector("[data-step]")?.getAttribute("data-step");

  it("開くと登録コードを作り、OS ごとのコマンドを 1 つ出す。確認コードは見つかるまで出さない", async () => {
    const { calls } = setupDialog(machinesHandler([]));
    await until(() => expect(setupStep()).toBe("waiting"));
    expect(calls.filter((c) => c.name === "machine_registrations.create")).toHaveLength(1);
    expect(dialog()!.textContent).toContain(`linux-setup ${REG_CODE}`);
    expect(dialog()!.textContent).not.toContain("123456");
    click(buttonNamed(dialog()!, "macOS"));
    await until(() => expect(dialog()!.textContent).toContain(`macos-setup ${REG_CODE}`));
    click(buttonNamed(dialog()!, "Windows（WSL2）"));
    await until(() => expect(dialog()!.textContent).toContain("WSL の Ubuntu のターミナル"));
    expect(dialog()!.textContent).toContain(`linux-setup ${REG_CODE}`);
  });

  it("待っている → 見つかった（確認コード）→ 常駐サービス → 動作環境（Docker の直し方）→ 終わり、と自分で進む", async () => {
    let current: Row = registration({});
    const { calls } = setupDialog(machinesHandler([], { "machine_registrations.get": () => ({ ok: true, item: current }) }));
    await until(() => expect(setupStep()).toBe("waiting"));
    current = registration({ step: "found", name: "acme-linux", os: "linux" });
    await until(() => expect(setupStep()).toBe("found"));
    expect(dialog()!.querySelector('[data-part="confirm-code"]')?.textContent).toBe("123456");
    expect(dialog()!.textContent).toContain("acme-linux（Linux）");
    current = registration({ step: "installing", name: "acme-linux", os: "linux" });
    await until(() => expect(setupStep()).toBe("installing"));
    expect(dialog()!.textContent).not.toContain("123456");
    current = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "docker_unavailable" });
    await until(() => expect(setupStep()).toBe("environment"));
    expect(dialog()!.textContent).toContain("Docker");
    expect(dialog()!.textContent).toContain("sudo usermod -aG docker");
    current = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready" });
    await until(() => expect(setupStep()).toBe("done"));
    expect(dialog()!.textContent).toContain("acme-linux を登録しました");
    const reads = calls.filter((c) => c.name === "machine_registrations.get").length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.filter((c) => c.name === "machine_registrations.get").length).toBe(reads);
  });

  it("動作環境の案内は OS ごとに変える（macOS は Docker Desktop、WSL2 は WSL integration）", async () => {
    let current: Row = registration({ step: "ready", name: "acme-mac", os: "macos", containers: "docker_unavailable" });
    setupDialog(machinesHandler([], { "machine_registrations.get": () => ({ ok: true, item: current }) }));
    await until(() => expect(setupStep()).toBe("environment"));
    expect(dialog()!.textContent).toContain("Docker Desktop を入れて起動してください");
    current = registration({ step: "ready", name: "acme-win", os: "wsl", containers: "docker_unavailable" });
    await until(() => expect(dialog()!.textContent).toContain("WSL integration"));
  });

  it("期限切れ・断った・3 回違えたときは、理由を出してコードを作り直せる", async () => {
    let current: Row = registration({ step: "failed", attempts_left: 0 });
    const { calls } = setupDialog(machinesHandler([], { "machine_registrations.get": () => ({ ok: true, item: current }) }));
    await until(() => expect(setupStep()).toBe("failed"));
    expect(dialog()!.textContent).toContain("3 回違えた");
    current = registration({});
    click(buttonNamed(dialog()!, "コードを作り直す"));
    await until(() => expect(calls.filter((c) => c.name === "machine_registrations.create")).toHaveLength(2));
    await until(() => expect(setupStep()).toBe("waiting"));
  });

  it("前の手順（init・register・install）へ移れる", async () => {
    const { legacy } = setupDialog(machinesHandler([]));
    await until(() => expect(setupStep()).toBe("waiting"));
    click(buttonNamed(dialog()!, "前の手順で登録する"));
    expect(legacy).toHaveBeenCalledTimes(1);
  });
});
