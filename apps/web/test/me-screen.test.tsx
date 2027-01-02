import "fake-indexeddb/auto";
import secretsListDoc from "@nd-factory/contracts/generated/dummy/secrets.list.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "@nd-factory/core/clock";
import { App, type AppDeps, unlinkCurrentOf } from "../src/app/App.tsx";
import { DEVICE_PARTS } from "../src/app/device.ts";
import type { FeatureFlagValues } from "../src/app/feature-flags.ts";
import type { RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { ApiSender } from "../src/offline/api-transport.ts";
import { Delegations, IssuedDialog, type LinkFlow, type SelfSource, type UnlinkCurrent } from "../src/screens/me.tsx";
import { CATALOG } from "../src/ui/catalog.ts";
import { clientOf, DELEGATIONS, deviceOf, dialog, dialogButton, EDGE, FRAME, handlerOf, ioOf, linkOf, list, loginRow, meScreen, NORMAL, type Options, PROJECT, reply, type Row, type Self, SESSION } from "./support/me-screen.tsx";
import { buttonNamed, click, NOW, render, unmountAll, typeInto, until } from "./support/render.tsx";
import { installLocks, itemError, ok, signedInPort } from "./support/signout-env.ts";

// R14 アカウントの設定（#28 の受け入れ条件 16）。読み出しの値は生成した見本

beforeEach(() => {
  // 時刻帯の選択肢は 400 件を超え、描き直しの大半を占めるので、使うものだけにする
  vi.spyOn(Intl, "supportedValuesOf").mockReturnValue(["America/Los_Angeles", "Asia/Tokyo"]);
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

describe("アカウントの項目の行と、読めないときの表示（現状固定）", () => {
  const rows = (host: HTMLElement) =>
    Object.fromEntries([...host.querySelectorAll<HTMLElement>("[data-item]")].map((item) => [item.dataset["item"], [item.dataset["itemState"], item.querySelector(".nd-settings-name small")?.textContent ?? null]]));
  const stateOf = (host: HTMLElement) => host.querySelector(".nd-settings")!.parentElement!.getAttribute("data-state");
  const failed = () => ({ ok: false, status: 503, reason: "unavailable" });
  const SECRETS = (secretsListDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
  const TEAMS = [
    { team_id: "team_1", name: "acme", my_role: "owner" },
    { team_id: "team_2", name: "acme-lab", my_role: "member" },
  ];
  const lists = (one: Row[]) => ({
    "notification_targets.list": () => list(one),
    "allowed_domains.list": () => list(one),
    "secrets.list": () => list(one),
    "plugins.list": () => list(one),
  });
  const PLUGINS = new Map([["plugins", true]]) as FeatureFlagValues;
  const BOOT: SelfSource = { kind: "boot", self: { kind: "ok", user: { id: "sub-boot", created_at: "2026-01-02T23:30:00.000Z" } } };

  it("何も設定していないユーザーでは、行は未設定になる", async () => {
    const { host } = meScreen({ handler: handlerOf({ ...NORMAL, display_name: "" }, lists([])), teams: [] });
    await until(() => expect(rows(host)["secrets"]?.[0]).toBe("unset"));
    expect(rows(host)).toEqual({
      profile: ["unset", "表示名なし ・ 日本語 ・ Asia/Tokyo"],
      logins: ["done", "Google（ops@example.com） ・ GitHub（ops@example.com）"],
      auth: ["unknown", null],
      notifications: ["unset", "フロントを開いていないときも、承認の依頼などを受け取れます"],
      domains: ["unset", "外部のリンクは、開く前に毎回行き先を確認します"],
      secrets: ["unset", "API キーや接続情報を登録できます"],
      teams: ["unset", "チームの作成が必要です"],
      work: ["unset", "未登録"],
      delete: ["unknown", "アカウントと個人のデータを消します"],
    });
    expect(stateOf(host)).toBe("unset");
  });

  it("設定したユーザーでは、行に今の値を出す", async () => {
    const { host } = meScreen({ handler: handlerOf({ ...NORMAL, work_project_id: PROJECT }, { ...lists([]), "secrets.list": () => list(SECRETS) }), teams: TEAMS });
    await until(() => expect(rows(host)["secrets"]?.[0]).toBe("done"));
    expect(rows(host)).toEqual({
      profile: ["done", "acme ・ 日本語 ・ Asia/Tokyo"],
      logins: ["done", "Google（ops@example.com） ・ GitHub（ops@example.com）"],
      auth: ["unknown", null],
      notifications: ["unset", "フロントを開いていないときも、承認の依頼などを受け取れます"],
      domains: ["unset", "外部のリンクは、開く前に毎回行き先を確認します"],
      secrets: ["done", "2 件登録済み"],
      teams: ["done", "acme ・ acme-lab"],
      work: ["done", "登録済み"],
      delete: ["unknown", "アカウントと個人のデータを消します"],
    });
    expect(stateOf(host)).toBe("rows");
  });

  it.each([
    ["どちらも 0 件の", {}, ["unset", "プラグイン 0 件が有効 ・ シークレット 0 件登録済み"]],
    ["プラグインを読めない", { "plugins.list": failed }, ["unknown", "シークレット 0 件登録済み"]],
    ["シークレットを読めない", { "secrets.list": failed }, ["unknown", "プラグイン 0 件が有効"]],
    ["どちらも読めない", { "plugins.list": failed, "secrets.list": failed }, ["unknown", null]],
  ])("プラグインとシークレットをまとめた行は、%sとき、読めた方の件数だけを出す", async (_name, over, shown) => {
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, { ...lists([]), ...over }), flags: PLUGINS });
    await until(() => expect(calls.some((c) => c.name === "plugins.list")).toBe(true));
    await until(() => expect(rows(host)["secrets"]).toEqual(shown));
  });

  it.each([
    ["起動が読んだ利用者を読み直せないときは", { source: BOOT, handler: handlerOf(NORMAL, { "users.get": failed }) }, ["ユーザー IDsub-boot利用を始めた日時2026/01/02 23:30 UTC", "今は利用できませんもう一度"]],
    ["起動が読んだ利用者を読み直している間は", { source: BOOT, device: Object.assign(deviceOf(), { begin: () => new Promise(() => {}) }) }, ["ユーザー IDsub-boot利用を始めた日時2026/01/02 23:30 UTC", "読み込んでいます"]],
    ["読めないときは", { handler: handlerOf(NORMAL, { "users.get": failed }) }, ["今は利用できませんもう一度"]],
    ["見つからないときは", { handler: handlerOf(NORMAL, { "users.get": () => ({ ok: false, status: 404, reason: "not_found" }) }) }, ["見つからないか、見る権限がありませんセッションの一覧へ移る"]],
    ["つながらず、控えも無いときは", { online: false, device: deviceOf() }, ["オンラインになると表示できますセッションの一覧へ移る"]],
    ["読んでいる間は", { device: Object.assign(deviceOf(), { begin: () => new Promise(() => {}) }) }, ["読み込んでいます"]],
  ])("%s、項目を出さずに知らせだけを出す", async (_name, options: Options, shown) => {
    const { host } = meScreen(options);
    const notice = () => [...host.querySelector(".nd-settings-columns > div > div")!.children].map((one) => one.textContent);
    await until(() => expect(notice()).toEqual(shown));
    expect([rows(host), stateOf(host)]).toEqual([{}, null]);
  });
});

describe("サインイン方法", () => {
  it("最後の 1 つの手段には「外す」を出さない", async () => {
    const { host } = meScreen({ handler: handlerOf(EDGE), unlinkCurrent: vi.fn() });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(host, "google")!, "連携を解除")).toBeUndefined();
  });

  it("2 つあれば、今のログインでない手段の「外す」は確認のダイアログを出さずに logins.delete を送る（#1546）", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "連携を解除"));
    expect(dialog()).toBeNull();
    await until(() => expect(calls.some((c) => c.name === "logins.delete")).toBe(true));
    expect(calls.find((c) => c.name === "logins.delete")!.item).toMatchObject({ idp: "github", bound_auth_time: expect.any(String) });
  });

  // 端末のデータを開けないと io.device が null になる。logins.delete は 2 回送っても結果が増えないので、
  // 照合できない間も聞かずに送る（press-check.ts）
  it("端末のデータを使えないときも、「外す」でダイアログを出さずに logins.delete を送る", async () => {
    const { host, calls } = meScreen({ device: null });
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "連携を解除"));
    await until(() => expect(calls.some((c) => c.name === "logins.delete")).toBe(true));
    expect(calls.find((c) => c.name === "logins.delete")!.item).toMatchObject({ idp: "github", bound_auth_time: expect.any(String) });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("今のログインの「外す」は、サインアウトすることを押す前に行の中に書き、押すと確認なしで入口（unlinkCurrent）を呼び、write.ts を通らない（#1546）", async () => {
    const unlink = vi.fn<UnlinkCurrent>(async () => ({ kind: "signed_out" }));
    const { host, calls } = meScreen({ unlinkCurrent: unlink });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    const button = buttonNamed(loginRow(host, "google")!, "連携を解除")!;
    const note = document.getElementById(button.getAttribute("aria-describedby")!);
    expect(note?.textContent).toBe("今サインインしているサインイン方法の連携を解除すると、この端末からサインアウトします");
    expect(loginRow(host, "google")!.contains(note)).toBe(true);
    click(button);
    expect(dialog()).toBeNull();
    await until(() => expect(unlink).toHaveBeenCalledTimes(1));
    expect(calls.some((c) => c.name === "logins.delete")).toBe(false);
  });

  it("入口が投げたら、操作できなかったと出し、もう一度押せる状態へ戻す（現状固定。#1101）", async () => {
    const { host } = meScreen({ unlinkCurrent: vi.fn<UnlinkCurrent>().mockRejectedValue(new Error("切れた")) });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    click(buttonNamed(loginRow(host, "google")!, "連携を解除"));
    await until(() => expect(host.textContent).toContain("操作できませんでした"));
    expect(buttonNamed(loginRow(host, "google")!, "連携を解除")?.disabled).toBe(false);
  });

  it("今のログインの「外す」は、入口が無ければ出さず、端末のデータを使えないときとつながっていないときは押せない", async () => {
    const none = meScreen();
    await until(() => expect(loginRow(none.host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(none.host, "google")!, "連携を解除")).toBeUndefined();
    for (const o of [{ device: null }, { online: false }] as const) {
      const view = meScreen({ ...o, unlinkCurrent: vi.fn() });
      await until(() => expect(loginRow(view.host, "google")).not.toBeNull());
      expect(buttonNamed(loginRow(view.host, "google")!, "連携を解除")?.disabled).toBe(true);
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
    click(buttonNamed(loginRow(host, current.idp)!, "連携を解除"));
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
    expect(notes).toEqual(["サインイン方法の連携を解除できたか確認できませんでした。一覧で今のサインイン方法を確認してください"]);
    expect(reread).toBe(true);
    // サインインのまま止まり、サインアウトへ移らない
    expect(ui.completed).not.toHaveBeenCalled();
    expect(env.navigated).toEqual([]);
  });

  it("そのログインの delete_pending が真なら、続きから再開する案内も出す", async () => {
    const { notes } = await unlinkWith(true);
    expect(notes).toEqual([
      "サインイン方法の連携を解除できたか確認できませんでした。一覧で今のサインイン方法を確認してください",
      "連携の解除が途中で止まっています。もう一度解除すると、続きから再開します",
    ]);
  });

  it("入口が使えないと返せば、使えない旨を出す", async () => {
    const { host } = meScreen({ unlinkCurrent: async () => ({ kind: "unavailable" }) });
    await until(() => expect(loginRow(host, current.idp)).not.toBeNull());
    click(buttonNamed(loginRow(host, current.idp)!, "連携を解除"));
    await until(() => expect(host.textContent).toContain("今はこの連携を解除できません"));
  });
});

describe("サインイン方法を連携する", () => {
  const READY: LinkFlow = { id: "flow-1", stage: "confirm_ready", idp: "github", accountLabel: "ops@example.com" };

  const MOVE: LinkFlow = { ...READY, move: { remaining: [] } };

  it("新しくつなぐなら、戻ったら確認のダイアログを出さずに確定し、一般の送信で送らない（#1546）", async () => {
    const link = linkOf(READY);
    const { calls } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(link.confirm).toHaveBeenCalledWith("flow-1"));
    expect(dialog()).toBeNull();
    expect(link.cancel).not.toHaveBeenCalled();
    expect(calls.some((c) => c.name === "logins.create" || c.name === "login_links.create")).toBe(false);
  });

  it("新しくつないだ結果に、つないだアカウントの名前と「連携を解除」を出し、押すとそのサインイン方法の連携を外す（#1546）", async () => {
    let linked = false;
    const handler = handlerOf(EDGE, {
      "users.get": () => ({ ok: true, item: linked ? NORMAL : EDGE }),
      "logins.delete": () => ((linked = false), { ok: true, item: {} }),
    });
    const link = linkOf(READY);
    link.confirm.mockImplementation(async (id: string) => ((linked = true), { id, stage: "linked" }));
    const { host, calls } = meScreen({ handler, linkLogin: link });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toBe("GitHub の ops@example.com と連携しました。違うアカウントなら「連携を解除」を押してください"));
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    const undo = host.querySelector<HTMLButtonElement>('[data-part="link"] [data-part="link-undo"]')!;
    expect(undo.textContent).toBe("連携を解除");
    click(undo);
    expect(dialog()).toBeNull();
    await until(() => expect(calls.find((c) => c.name === "logins.delete")?.item).toMatchObject({ idp: "github" }));
    await until(() => expect(host.querySelector('[data-part="logins"]')?.textContent).toContain("連携を解除しました"));
  });

  it("別のユーザーから移すときは、統合して元のユーザーを削除することを確認のダイアログに出し、「統合する」を押したときだけ結ぶ", async () => {
    const link = linkOf(MOVE);
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()?.textContent).toContain("あなたのユーザーへ統合"));
    expect(dialog()?.textContent).toContain("ops@example.com");
    expect(link.confirm).not.toHaveBeenCalled();
    click(dialogButton("統合する"));
    await until(() => expect(link.confirm).toHaveBeenCalledWith("flow-1"));
  });

  it("「統合する」を押したら確認のダイアログを閉じ、結果を受けるまで「やめる」を出さない", async () => {
    const link = linkOf(MOVE);
    let finish: (flow: LinkFlow) => void = () => {};
    link.confirm.mockImplementation(() => new Promise<LinkFlow>((resolve) => (finish = resolve)));
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()).not.toBeNull());
    click(dialogButton("統合する"));
    await until(() => expect(dialog()).toBeNull());
    expect(link.cancel).not.toHaveBeenCalled();
    finish({ id: "flow-1", stage: "linked" });
  });

  it("移す確認で「やめる」なら結ばず、流れを取り下げる", async () => {
    const link = linkOf(MOVE);
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()).not.toBeNull());
    click(dialogButton("キャンセル"));
    await until(() => expect(link.cancel).toHaveBeenCalledWith("flow-1"));
    expect(link.confirm).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("移しの元にチームや PC が残っていれば、確定の操作を出さずに残っているものを並べ、流れを取り下げる", async () => {
    const link = linkOf({ ...READY, move: { remaining: ["teams", "machines"] } });
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(host.querySelector('[data-part="link-blocked"]')).not.toBeNull());
    const items = [...host.querySelectorAll('[data-part="link-blocked"] li')].map((li) => li.textContent);
    expect(items).toEqual(["チーム", "PC"]);
    expect(dialogButton("統合する")).toBeUndefined();
    await until(() => expect(link.cancel).toHaveBeenCalledWith("flow-1"));
    expect(link.confirm).not.toHaveBeenCalled();
  });

  it("表示の名前が空なら確定しない", async () => {
    const link = linkOf({ ...READY, accountLabel: "" });
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(document.body.textContent).toContain("メールアドレス"));
    expect(dialogButton("統合する")).toBeUndefined();
    expect(link.confirm).not.toHaveBeenCalled();
  });

  it("「つなぐ」は入口の start を呼び、一般の送信で送らない。入口が無ければ出さず、つながっていなければ押せない", async () => {
    const link = linkOf(null);
    const { host, calls } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(buttonNamed(host, "GitHub と連携する")).toBeDefined());
    click(buttonNamed(host, "GitHub と連携する"));
    await until(() => expect(link.start).toHaveBeenCalledWith("github"));
    expect(calls.some((c) => c.name === "login_links.create")).toBe(false);

    const none = meScreen({ handler: handlerOf(EDGE) });
    await until(() => expect(loginRow(none.host, "google")).not.toBeNull());
    expect(buttonNamed(none.host, "GitHub と連携する")).toBeUndefined();

    const offline = meScreen({ linkLogin: linkOf(null), online: false, snapshot: EDGE });
    await until(() => expect(buttonNamed(offline.host, "GitHub と連携する")).toBeDefined());
    expect(buttonNamed(offline.host, "GitHub と連携する")?.disabled).toBe(true);
  });

  it.each([
    ["already_linked", "別のアカウント"],
    ["account_unidentifiable", "メールアドレス"],
    ["login_not_movable", "統合できません"],
    ["link_invalid", "連携をやり直してください"],
    ["cancelled", "連携をキャンセルしました"],
    ["refused", "連携できませんでした。もう一度連携をやり直してください"],
  ] as const)("流れが %s で終わったら案内を出す", async (reason, text) => {
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf({ id: "flow-1", stage: "failed", reason }) });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toContain(text));
  });
});

describe("つないだ知らせと外した知らせ", () => {
  const LINKED = "サインイン方法を連携しました";
  const REMOVED = "連携を解除しました";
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
    await until(() => expect(buttonNamed(loginRow(host, "github")!, "連携を解除")?.disabled).toBe(false));
    click(buttonNamed(loginRow(host, "github")!, "連携を解除"));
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
    await until(() => expect(linkNote(host)).toContain("確認しています"));
    await removeGithub(host);
    expect(linkNote(host)).toContain("確認しています");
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
    await until(() => expect(buttonNamed(host, "GitHub と連携する")?.disabled).toBe(false));
    click(buttonNamed(host, "GitHub と連携する"));
    await until(() => expect(logins(host)).not.toContain(REMOVED));
  });

  it("断られた知らせは、次の操作を始めたら消える", async () => {
    const { handler } = withGithub();
    const { host } = meScreen({ handler, linkLogin: linkOf({ id: "flow-1", stage: "failed", reason: "already_linked" }) });
    await until(() => expect(linkNote(host)).toContain("別のアカウント"));
    await removeGithub(host);
    expect(linkNote(host)).toBeUndefined();
  });
});

// #4 の受け入れ条件 2。一覧はフロントの設定の値の idps だけから出し、結んだ IdP は外す
describe("つなぐ候補", () => {
  it.each([
    [["google", "github"], ["GitHub と連携する"]],
    [["google"], []],
  ] as const)("idps が %j で Google を結んだ利用者には %j を出す", async (idps, expected) => {
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf(null), idps });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    expect([...host.querySelectorAll('[data-part="link"] button')].map((b) => b.textContent)).toEqual(expected);
  });

  it("結果の分からない流れには確かめている旨を出し、「もう一度」で再開する", async () => {
    const link = linkOf({ id: "flow-1", stage: "exchanging" });
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toContain("確認しています"));
    click(buttonNamed(host.querySelector<HTMLElement>('[data-part="link"]')!, "もう一度"));
    await until(() => expect(link.resume).toHaveBeenCalledTimes(2));
  });

  it("入口が端末の保存先を自分で持つ（本番）なら、端末のデータを使えなくても、つなぐと今のログインの「外す」を押せる", async () => {
    const { host } = meScreen({ device: null, ownStorage: true, linkLogin: linkOf(null), unlinkCurrent: vi.fn(), idps: ["google", "github"], handler: handlerOf(EDGE) });
    await until(() => expect(buttonNamed(host, "GitHub と連携する")).toBeDefined());
    expect(buttonNamed(host, "GitHub と連携する")?.disabled).toBe(false);
    const two = meScreen({ device: null, ownStorage: true, unlinkCurrent: vi.fn() });
    await until(() => expect(loginRow(two.host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(two.host, "google")!, "連携を解除")?.disabled).toBe(false);
  });
});

// #4 の受け入れ条件 65（要求仕様書の番号 41）
describe("最後の 1 つのログイン", () => {
  const REASON = "最後のサインイン方法は連携を解除できません";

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
    click(buttonNamed(loginRow(host, "github")!, "連携を解除"));
    await until(() => expect(calls.find((c) => c.name === "logins.delete")?.item).toMatchObject({ idp: "github" }));
  });

  const OUTCOMES = [
    ["別のログイン", ["google"], "Google の連携の解除が途中で止まっています。先にそのサインイン方法の連携をもう一度解除してください"],
    ["解除しようとしたログイン", ["github"], "このサインイン方法の連携は、ほかの操作で解除している途中です。数分待ってから一覧を確認し、残っていればもう一度解除してください"],
    ["どのログインでもない", [], "ほかの操作でサインイン方法の連携が解除されました。一覧で今のサインイン方法を確認してください"],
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
    click(buttonNamed(loginRow(host, "github")!, "連携を解除"));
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
    click(buttonNamed(loginRow(host, "google")!, "連携を解除"));
    await until(() =>
      expect(host.querySelector('[data-part="unlink-blocked"]')?.textContent).toBe(
        "GitHub の連携の解除が途中で止まっています。先にそのサインイン方法の連携をもう一度解除してください",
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
function fillProfile(host: HTMLElement, v: { name: string; locale: string; timeZone: string; conversationLanguage?: string }): void {
  typeInto(profile(host).querySelector("input"), v.name);
  const [locale, conversationLanguage, timeZone] = [...profile(host).querySelectorAll("select")];
  choose(locale!, v.locale);
  if (v.conversationLanguage !== undefined) choose(conversationLanguage!, v.conversationLanguage);
  choose(timeZone!, v.timeZone);
  click(buttonNamed(profile(host), "設定を保存する") ?? buttonNamed(profile(host), "Save settings"));
}

describe("進め方（ビギナーモードと通常モード。#1706、beginner-mode.md の「選び方と切り替え」）", () => {
  const BEGINNER_ON: FeatureFlagValues = new Map([["guide.beginner_mode", true]]);
  const box = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="guide-mode"]');
  const radio = (host: HTMLElement, mode: string) => box(host)?.querySelector<HTMLInputElement>(`input[value="${mode}"]`) ?? null;
  // 版を照らして進め方を持つ、作り物のサーバー
  const serverOf = (guide_mode: string) => {
    const now = { ...NORMAL, guide_mode } as Self & Row;
    return handlerOf(now, {
      "users.get": () => ({ ok: true, item: { ...now } }),
      "users.update": (item) => {
        if (item["version"] !== now["version"]) return { ok: false, status: 409, reason: "version_mismatch" };
        Object.assign(now, item, { version: (now["version"] as number) + 1 });
        return { ok: true, item: { version: now["version"] } };
      },
    });
  };

  it("トグル guide.beginner_mode が Off なら、一般に進め方の欄を出さない", async () => {
    const { host } = meScreen({ device: null, flags: new Map([["guide.beginner_mode", false]]) });
    await until(() => expect(profile(host)).not.toBeNull());
    expect(box(host)).toBeNull();
  });

  it("選ぶとすぐ、ほかの欄の読んだ値と版を添えて guide_mode を送り、確認を出さない。「元に戻す」で前の進め方へ戻る", async () => {
    const { host, calls } = meScreen({ device: null, flags: BEGINNER_ON, handler: serverOf("standard") });
    await until(() => expect(radio(host, "standard")?.checked).toBe(true));
    click(radio(host, "beginner"));
    await until(() => expect(buttonNamed(box(host)!, "元に戻す")).toBeDefined());
    const updates = () => calls.filter((c) => c.name === "users.update").map((c) => c.item);
    const { display_name, locale, conversation_language, time_zone } = NORMAL;
    expect(updates()).toEqual([{ display_name, locale, conversation_language, time_zone, guide_mode: "beginner", version: NORMAL["version"] }]);
    expect(radio(host, "beginner")?.checked).toBe(true);
    expect(dialog()).toBeNull();
    click(buttonNamed(box(host)!, "元に戻す"));
    await until(() => expect(updates()[1]).toMatchObject({ guide_mode: "standard", version: (NORMAL["version"] as number) + 1 }));
    await until(() => expect(radio(host, "standard")?.checked).toBe(true));
  });

  it("保存できている値で出し、トグルが Off になって断られたら、理由を出して前の進め方へ戻す", async () => {
    const handler = handlerOf({ ...NORMAL, guide_mode: "beginner" } as Self, { "users.update": () => ({ ok: false, status: 404, reason: "feature_disabled" }) });
    const { host } = meScreen({ device: null, flags: BEGINNER_ON, handler });
    await until(() => expect(radio(host, "beginner")?.checked).toBe(true));
    click(radio(host, "standard"));
    await until(() => expect(box(host)?.querySelector('[role="alert"]')?.textContent).toContain("今は進め方を選べません"));
    expect(radio(host, "beginner")?.checked).toBe(true);
  });
});

describe("呼び名・言語・時刻帯の変更", () => {
  it("読んだ版を添えて users.update を送り、確定したら言語と時刻帯と対話の言語をフロントへ渡して読み直す", async () => {
    const onSettings = vi.fn();
    const { host, calls } = meScreen({ device: null, onSettings });
    await until(() => expect(profile(host)).not.toBeNull());
    expect(profile(host).querySelector("input")?.value).toBe(NORMAL["display_name"]);
    const before = calls.filter((c) => c.name === "users.get").length;
    fillProfile(host, { name: "acme-ops", locale: "en", timeZone: "America/Los_Angeles" });
    await until(() => expect(onSettings).toHaveBeenCalledWith({ locale: "en", timeZone: "America/Los_Angeles", conversationLanguage: NORMAL["conversation_language"] }));
    expect(calls.find((c) => c.name === "users.update")!.item).toMatchObject({
      display_name: "acme-ops",
      locale: "en",
      time_zone: "America/Los_Angeles",
      version: NORMAL["version"],
    });
    await until(() => expect(calls.filter((c) => c.name === "users.get").length).toBeGreaterThan(before));
  });

  it("対話の言語を、フロントの表示の言語とは別の欄で選び、users.update で送る（#1208）", async () => {
    const { host, calls } = meScreen({ device: null });
    await until(() => expect(profile(host)).not.toBeNull());
    const field = profile(host).querySelectorAll("select")[1]!;
    expect(field.closest(".nd-field")?.textContent).toContain("対話の言語");
    expect(field.value).toBe(NORMAL["conversation_language"]);
    expect([...field.options].find((o) => o.value === "ko")?.textContent).toBe("韓国語");
    fillProfile(host, { name: "acme-ops", locale: "ja", conversationLanguage: "ko", timeZone: "UTC" });
    await until(() => expect(calls.find((c) => c.name === "users.update")?.item).toMatchObject({ locale: "ja", conversation_language: "ko" }));
  });

  it("拒まれたら理由を出し、言語と時刻帯を変えない", async () => {
    const onSettings = vi.fn();
    const handler = handlerOf(NORMAL, { "users.update": () => ({ ok: false, status: 409, reason: "version_mismatch" }) });
    const { host } = meScreen({ device: null, onSettings, handler });
    await until(() => expect(profile(host)).not.toBeNull());
    fillProfile(host, { name: "acme-ops", locale: "en", timeZone: "UTC" });
    await until(() => expect(profile(host).textContent).toContain("別の操作で先に変更されました"));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it("呼び名が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = meScreen({ device: null });
    await until(() => expect(profile(host)).not.toBeNull());
    typeInto(profile(host).querySelector("input"), "x".repeat(33));
    click(buttonNamed(profile(host), "設定を保存する"));
    await until(() => expect(profile(host).textContent).toContain("表示名が長すぎます"));
    expect(calls.some((c) => c.name === "users.update")).toBe(false);
  });
});

// #4 の受け入れ条件 50・65（要求仕様書の番号 26・41）。App が持つ言語と時刻帯が、保存の後に切り替わる
describe("設定の変更がフロント全体に反映される", () => {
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
    expect(heading(view.host)).toBe("設定");
    expect(since(view.host)).toContain("2026/01/02");
    fillProfile(view.host, { name: "acme", locale: "en", timeZone: "America/Los_Angeles" });
    await until(() => expect(heading(view.host)).toBe("Settings"));
    expect(document.documentElement.lang).toBe("en");
    // 2026-01-02T03:04 UTC は、ロサンゼルスでは前の日
    expect(since(view.host)).toContain("01/01/2026");
    view.done();
  });

  it("本番の mode は、起動が読んだ利用者の言語と時刻帯で出す", async () => {
    const view = await draw({}, { id: NORMAL.user_id, created_at: "2026-01-02T03:04:05.000Z", locale: "en", time_zone: "America/Los_Angeles" });
    await until(() => expect(heading(view.host)).toBe("Settings"));
    expect(since(view.host)).toContain("01/01/2026");
    view.done();
  });
});

describe("委任（フロントの名前は Personal Access Token）", () => {
  // サーバーの側（#11）ができるまで設定に出ないので、節を直に描く
  function delegations(o: Pick<Options, "handler" | "device" | "isCurrent" | "locale"> = {}) {
    const { client, calls } = clientOf(o.handler ?? handlerOf());
    const view = render(<Delegations client={client as RouteClient<"R14">} io={ioOf(o)} frame={FRAME} returnTo="/me" />, createI18n(o.locale ?? "ja", "UTC", () => NOW));
    return { ...view, calls };
  }

  it("サーバーの側ができるまで、設定の「アカウント」に節も件数も出さず、操作も呼ばない。?item= で直に開いても出ない（#958）", async () => {
    window.history.replaceState(null, "", "/me?item=delegations");
    const { host, calls } = meScreen();
    await until(() => expect(host.querySelector('[data-item="profile"]')).not.toBeNull());
    expect(host.querySelector('[data-item="delegations"], [data-part="delegations"]')).toBeNull();
    expect(host.textContent).not.toMatch(/委任|Personal Access Token/);
    expect(calls.filter((c) => c.name.startsWith("delegations."))).toEqual([]);
  });

  async function issue(host: HTMLElement) {
    await until(() => expect(buttonNamed(host, "Personal Access Token を発行")).toBeDefined());
    click(buttonNamed(host, "Personal Access Token を発行"));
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

  it("発行のダイアログは token を 1 度だけ出し、閉じた後のフロントに出さない", async () => {
    const { host, calls } = delegations();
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
    const { host, calls } = delegations({ handler, isCurrent: async () => current });
    await issue(host);
    await until(() => expect(calls.some((c) => c.name === "delegations.create")).toBe(true));
    // 応答の後の処理が終わると、発行のボタンが押せる状態へ戻る
    await until(() => expect((buttonNamed(host, "Personal Access Token を発行") as HTMLButtonElement).disabled).toBe(false));
    expect(document.body.textContent).not.toContain("example-delegation-token-1");
    expect(dialog()).toBeNull();
  });

  // 委任の発行は確かめる方法が無いので、照合できない間は何が 2 回起きるかを書いて聞く（#688）
  it("端末のデータを使えないときは、同じ委任が 2 つできることを示して聞き、送るを押すと発行する", async () => {
    const { host, calls } = delegations({ device: null });
    await issue(host);
    await until(() => expect(dialog()?.textContent).toContain("前に押していると、同じ Personal Access Token が 2 つできます"));
    expect(calls.some((c) => c.name === "delegations.create")).toBe(false);
    expect(host.textContent).not.toContain("操作できませんでした");
    click(dialogButton("送る"));
    await until(() => expect(document.body.textContent).toContain("example-delegation-token-1"));
    expect(calls.filter((c) => c.name === "delegations.create")).toHaveLength(1);
  });

  it("セッションを照合できずに投げたら、操作できなかったと出し、もう一度押せる状態へ戻す（現状固定。#1101）", async () => {
    let broken = false;
    const { host } = delegations({
      isCurrent: async () => {
        if (broken) throw new Error("読めない");
        return true;
      },
    });
    await until(() => expect(buttonNamed(host, "Personal Access Token を発行")).toBeDefined());
    broken = true;
    await issue(host);
    await until(() => expect(host.textContent).toContain("操作できませんでした"));
    expect(buttonNamed(host, "Personal Access Token を発行")?.disabled).toBe(false);
  });

  it("プロジェクトを選ばなければ確定せず、選ぶ枠と結んだ文を出す（現状固定。#1101）", async () => {
    const { host, calls } = delegations();
    await until(() => expect(buttonNamed(host, "Personal Access Token を発行")).toBeDefined());
    click(buttonNamed(host, "Personal Access Token を発行"));
    click(dialogButton("発行する"));
    const group = dialog()!.querySelector("fieldset")!;
    const error = group.querySelector("span.nd-error")!;
    expect(error.textContent).not.toBe("");
    expect(group.getAttribute("aria-describedby")).toBe(error.id);
    expect(calls.some((c) => c.name === "delegations.create")).toBe(false);
  });

  it("クライアントの名前が空なら確定せず、その項目の文言を出す", async () => {
    const { host, calls } = delegations();
    await until(() => expect(buttonNamed(host, "Personal Access Token を発行")).toBeDefined());
    click(buttonNamed(host, "Personal Access Token を発行"));
    click(dialogButton("発行する"));
    await until(() => expect(dialog()?.textContent).toContain("クライアント名を入力してください"));
    expect(calls.some((c) => c.name === "delegations.create")).toBe(false);
  });

  it("送り直しの成功で token が無ければ、token を表示できないことと、取り消してから発行し直す案内を出す", () => {
    const { host } = render(<IssuedDialog issued={{ kind: "lost" }} onClose={() => {}} />);
    expect(document.body.textContent).toContain("発行は済みましたが、値を表示できません");
    expect(document.body.textContent).toContain("取り消してから");
    expect(host.textContent).not.toContain("example-delegation-token");
  });

  it("token を受け取れなかった委任を取り消すまで、発行し直しのボタンを出さない", async () => {
    const lostId = DELEGATIONS[0]!["delegation_id"] as string;
    const handler = handlerOf(NORMAL, { "delegations.create": () => ({ ok: true, item: { delegation_id: lostId, token: null } }) });
    const { host } = delegations({ handler });
    await issue(host);
    await until(() => expect(document.body.textContent).toContain("値を表示できません"));
    click(dialogButton("閉じる"));
    await until(() => expect(buttonNamed(host, "Personal Access Token を発行")).toBeUndefined());
  });

  it("取り消すは確認のダイアログの後に delegations.revoke を送る", async () => {
    const { host, calls } = delegations();
    const id = DELEGATIONS[0]!["delegation_id"] as string;
    await until(() => expect(host.querySelector(`[data-delegation="${id}"]`)).not.toBeNull());
    click(buttonNamed(host.querySelector(`[data-delegation="${id}"]`)!, "取り消す"));
    expect(calls.some((c) => c.name === "delegations.revoke")).toBe(false);
    click(dialogButton("取り消す"));
    await until(() => expect(calls.find((c) => c.name === "delegations.revoke")?.item).toMatchObject({ delegation_id: id }));
  });

  it("取り消す理由が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = delegations();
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

describe("R14 の所属チーム（#621）", () => {
  const TEAMS = [
    { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" },
    { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a002", name: "acme-lab", my_role: "member" },
  ];
  const row = (host: HTMLElement, i: number) => host.querySelector<HTMLElement>(`[data-team="${TEAMS[i]!.team_id}"]`)!;
  const leave = async (host: HTMLElement, i: number) => {
    await until(() => expect(row(host, i)).not.toBeNull());
    click(buttonNamed(row(host, i), "抜ける"));
    click(dialogButton("抜ける"));
  };

  it("所属チームを役割と一緒に出し、持ち主には管理、メンバーには表示の行き先を出す", async () => {
    const { host } = meScreen({ teams: TEAMS });
    await until(() => expect(row(host, 0)).not.toBeNull());
    expect(row(host, 0).querySelector("a")!.textContent).toBe("管理");
    expect(row(host, 0).querySelector("a")!.getAttribute("href")).toBe(`/t/${TEAMS[0]!.team_id}`);
    expect(row(host, 1).querySelector("a")!.textContent).toBe("表示");
  });

  it("確認の後に、そのチームから自分で抜ける操作を送る", async () => {
    const { host, calls } = meScreen({ teams: TEAMS });
    await leave(host, 1);
    await until(() => expect(calls.filter((c) => c.name === "seats.leave")).toHaveLength(1));
    expect(calls.find((c) => c.name === "seats.leave")!.item).toEqual({ team_id: TEAMS[1]!.team_id });
    await until(() => expect(host.textContent).toContain("チームから抜けました"));
  });

  it("最後の持ち主は抜けられず、先に別の人を持ち主にするよう出す", async () => {
    const { host } = meScreen({ teams: TEAMS, handler: handlerOf(NORMAL, { "seats.leave": () => ({ ok: false, status: 409, reason: "last_owner" }) }) });
    await leave(host, 0);
    await until(() => expect(host.textContent).toContain("チームのオーナーが 0 人になるため、操作できません"));
  });
});

describe("R14 の退会（#131）", () => {
  const TEAMS = [
    { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" },
    { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a002", name: "acme-lab", my_role: "member" },
  ];
  const section = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-section="delete-account"]');
  const press = async (host: HTMLElement) => {
    await until(() => expect(section(host)).not.toBeNull());
    click(buttonNamed(section(host)!, "退会する"));
  };

  it("消すものの一覧と、オーナーが自分だけになり得るチームを出し、確認のダイアログにも同じ一覧を出す。確認するまで送らない", async () => {
    const { host, calls } = meScreen({ teams: TEAMS });
    await press(host);
    const list = section(host)!.querySelector('[data-part="delete-list"]')!.textContent;
    expect(list).toContain("所属チームのメンバーの登録（acme ・ acme-lab）");
    expect(list).toContain("登録した PC と、PC の会話の記録");
    expect(section(host)!.querySelector('[data-part="owned-teams"]')!.textContent).toContain("acme は、先に別の人をオーナーにするか、チームを消してください");
    expect(dialog()!.textContent).toContain("元に戻せません");
    expect(dialog()!.querySelector('[data-part="delete-list"]')!.textContent).toBe(list);
    expect(calls.filter((c) => c.name === "users.delete")).toEqual([]);
  });

  // 文の出典は、データの保持の設計（#3332）の「1 年を前提にした決まりの扱い」
  it.each([
    { locale: "ja", kept: "チームのプロジェクトは残ります。監査ログはすぐには消えず、保存期間が過ぎると消えます。監査ログからは、あなたの名前とメールアドレスを読めなくなります。" },
    { locale: "en", kept: "Your teams' projects remain. The audit log is not deleted right away. It is deleted after its retention period ends. The audit log can no longer be traced to your name or email address." },
  ] as const)("プロジェクトは残り、監査ログは保存期間が過ぎると消えると出す（$locale）", async ({ locale, kept }) => {
    const { host } = meScreen({ teams: TEAMS, locale });
    await until(() => expect(section(host)).not.toBeNull());
    expect([...section(host)!.querySelectorAll("p")].map((p) => p.textContent)).toContain(kept);
  });

  it("確認の後に、読んだ版で users.delete を送り、確定したら退会の後の手順（onDeleted）を呼ぶ", async () => {
    const onDeleted = vi.fn();
    const { host, calls } = meScreen({ teams: [], onDeleted });
    await press(host);
    click(dialogButton("退会する"));
    await until(() => expect(calls.filter((c) => c.name === "users.delete")).toHaveLength(1));
    expect(calls.find((c) => c.name === "users.delete")!.item).toMatchObject({ version: NORMAL.version });
    await until(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(host.textContent).toContain("退会しました");
  });

  it("オーナーが自分だけのチームがあれば断られ、先に別の人をオーナーにするよう出し、退会の後の手順を呼ばない", async () => {
    const onDeleted = vi.fn();
    const { host } = meScreen({ teams: TEAMS, onDeleted, handler: handlerOf(NORMAL, { "users.delete": () => ({ ok: false, status: 409, reason: "last_owner" }) }) });
    await press(host);
    click(dialogButton("退会する"));
    await until(() => expect(host.textContent).toContain("チームのオーナーが 0 人になるため、操作できません"));
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("つながっていないときは押せない（取り消せない操作を確定待ちに置かない）", async () => {
    const { host } = meScreen({ teams: [], online: false });
    await until(() => expect(section(host)).not.toBeNull());
    const button = buttonNamed(section(host)!, "退会する");
    if (button === undefined) throw new Error("退会するボタンが無い");
    expect(button.disabled || button.getAttribute("aria-disabled") === "true").toBe(true);
  });
});

describe("R14 の通知先（F15）", () => {
  const PUBLIC_KEY = `B${"a".repeat(86)}`;
  const ENDPOINT = "https://fcm.googleapis.com/fcm/send/acme-device";
  const SLACK_URL = ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/");
  const fingerprintOf = async (text: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
  const target = (over: Row = {}): Row => ({ destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f201", kind: "slack", last4: "acme", fingerprint: "a".repeat(64), state: "active", show_details: false, created_at: "2026-01-01T00:00:00.000Z", ...over });
  const targets = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="notification-targets"]')!;
  const sentOf = (calls: { name: string; item: Row }[], name: string) => calls.filter((c) => c.name === name).map((c) => c.item);
  // 一覧の行ごとの、名前と末尾 4 文字
  const nameOf = (host: HTMLElement) => [...targets(host).querySelectorAll("[data-target] > span:first-child")].map((span) => span.textContent);

  // ブラウザーの購読の作り物。購読は 1 つだけ持つ
  function pushBrowser(permission: NotificationPermission, { isSubscribed = false, current: now = "default" as NotificationPermission } = {}) {
    const unsubscribe = vi.fn(async () => ((current = null), true));
    let current: object | null = isSubscribed ? { endpoint: ENDPOINT, unsubscribe } : null;
    const subscribe = vi.fn(async () => (current = { endpoint: ENDPOINT, getKey: (name: string) => new Uint8Array(name === "auth" ? 16 : 65).buffer, unsubscribe }));
    const registration = { pushManager: { getSubscription: async () => current, subscribe } };
    Object.defineProperty(navigator, "serviceWorker", { value: { ready: Promise.resolve(registration), getRegistration: async () => registration }, configurable: true });
    vi.stubGlobal("PushManager", class {});
    const requestPermission = vi.fn(async () => permission);
    vi.stubGlobal("Notification", { permission: now, requestPermission });
    return { subscribe, unsubscribe, requestPermission };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "serviceWorker");
    vi.restoreAllMocks();
  });

  it("この端末を足すと、押した後にだけ許可を求め、購読の値と端末の種類を送る", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)");
    const browser = pushBrowser("granted");
    let rows: Row[] = [];
    const own = target({ kind: "web_push", last4: "vice", fingerprint: await fingerprintOf(ENDPOINT) });
    const over = { "notification_targets.list": () => list(rows), "notification_targets.create": () => ((rows = [own]), { ok: true, item: own }), "notification_targets.delete": () => ((rows = []), { ok: true, item: {} }) };
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, over), webPushPublicKey: PUBLIC_KEY });
    await until(() => expect(buttonNamed(targets(host), "この端末を追加")?.disabled).toBe(false));
    expect(browser.requestPermission).not.toHaveBeenCalled();
    click(buttonNamed(targets(host), "この端末を追加"));
    expect(dialog()?.textContent).toContain("自分だけが使う端末");
    click(dialogButton("追加"));
    await until(() => expect(targets(host).textContent).toContain("通知先を追加しました"));
    expect(browser.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: PUBLIC_KEY });
    expect(sentOf(calls, "notification_targets.create")).toEqual([{ kind: "web_push", endpoint: ENDPOINT, p256dh: "A".repeat(87), auth: "A".repeat(22), device: "phone", environment: { os: "ios", browser: null, app: false }, show_details: false, idempotency_key: expect.any(String) }]);
    await until(() => expect(targets(host).querySelector("[data-target]")?.textContent).toContain("この端末"));
    // この端末の通知先を外したら、ブラウザーの購読も外す
    click(buttonNamed(targets(host).querySelector<HTMLElement>("[data-target]")!, "削除"));
    expect(dialog()).toBeNull();
    await until(() => expect(browser.unsubscribe).toHaveBeenCalledTimes(1));
  });

  it.each([
    { name: "Windows の Chrome", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", app: false },
    { name: "Windows の Edge（アプリ）", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0", app: true },
    { name: "Mac の Safari", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", app: false },
    // ホームに追加したアプリの userAgent は「Safari」を含まない
    { name: "iPhone の Safari（アプリ）", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", app: true },
    { name: "iPad の Safari（アプリ）", ua: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", app: true },
    { name: "Android の Chrome（アプリ）", ua: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36", app: true },
    { name: "Windows", ua: "Mozilla/5.0 (Windows NT 10.0) Acme/1.0", app: false },
  ])("この端末を足すと、入力なしで「$name」の名前が付く（#4301）", async ({ name, ua, app }) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: app && query === "(display-mode: standalone)", addEventListener: () => {}, removeEventListener: () => {} }));
    pushBrowser("granted");
    let rows: Row[] = [];
    // サーバーと同じく、送られた種類と環境を行に写す
    const create = ({ device, environment }: Row) => ((rows = [target({ kind: "web_push", device, environment, name: null })]), { ok: true, item: rows[0] });
    const { host } = meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => list(rows), "notification_targets.create": create }), webPushPublicKey: PUBLIC_KEY });
    await until(() => expect(buttonNamed(targets(host), "この端末を追加")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "この端末を追加"));
    expect(dialog()?.querySelector('input:not([type="checkbox"])')).toBeNull();
    click(dialogButton("追加"));
    await until(() => expect(nameOf(host)).toEqual([`${name} …acme`]));
  });

  it("名前を変えると一覧に出て、空にすると自動の名前に戻る。Slack にも付けられる（#4301）", async () => {
    let row = target({ environment: null, name: null });
    const update = (item: Row) => ((row = { ...row, name: item["name"] }), { ok: true, item: row });
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => list([row]), "notification_targets.update": update }) });
    const rename = async (shown: string, name: string) => {
      const button = () => targets(host).querySelector<HTMLButtonElement>(`button[aria-label="${shown} の名前を変更"]`);
      await until(() => expect(button()?.disabled).toBe(false));
      click(button()!);
      expect(dialog()?.textContent).toContain("空にして保存すると、自動の名前「Slack」に戻ります");
      expect(dialogButton("名前を保存")?.disabled).toBe(true);
      typeInto(dialog()!.querySelector("input"), name);
      click(dialogButton("名前を保存"));
    };
    await rename("Slack …acme", " 仕事の DM ");
    await until(() => expect(nameOf(host)).toEqual(["仕事の DM …acme"]));
    await rename("仕事の DM …acme", " ");
    await until(() => expect(nameOf(host)).toEqual(["Slack …acme"]));
    expect(sentOf(calls, "notification_targets.update").map((item) => item["name"])).toEqual(["仕事の DM", null]);
  });

  it.each([
    { locale: "ja", names: ["スマートフォン（2026/01/01 に登録） …aaaa", "端末の通知（2026/01/01 に登録） …bbbb", "Windows の Chrome …cccc", "Windows の Chrome …dddd"] },
    { locale: "en", names: ["Phone (added 01/01/2026) …aaaa", "Device notification (added 01/01/2026) …bbbb", "Chrome on Windows …cccc", "Chrome on Windows …dddd"] },
  ] as const)("名前の無い行には端末の種類と登録した日を出し、同じ名前の行は末尾 4 文字で見分けられる（$locale。#4301）", async ({ locale, names }) => {
    const environment = { os: "windows", browser: "Chrome", app: false };
    const rows = [
      { last4: "aaaa", device: "phone", environment: null },
      { last4: "bbbb", device: null, environment: null },
      { last4: "cccc", device: "pc", environment },
      { last4: "dddd", device: "pc", environment },
    ].map((over, n) => target({ ...over, kind: "web_push", name: null, destination_id: `dst_01935b4e-7c2a-7d10-8f3e-00000000f20${n}` }));
    const { host } = meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => list(rows) }), locale });
    await until(() => expect(nameOf(host)).toEqual(names));
  });

  it.each([
    { locale: "ja", add: "この端末を追加", told: "通知が届いたこと自体で、画面を見た人にプロジェクトの動きが伝わることがあります" },
    { locale: "ja", add: "Slack を追加", told: "通知が届いたこと自体で、画面を見た人にプロジェクトの動きが伝わることがあります" },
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
    await until(() => expect(buttonNamed(targets(host), "この端末を追加")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "この端末を追加"));
    click(dialogButton("追加"));
    await until(() => expect(targets(host).textContent).toContain("通知が許可されていません"));
    expect(sentOf(calls, "notification_targets.create")).toEqual([]);
  });

  it("受け取れないブラウザーにはホーム画面に加える手順を出し、公開鍵の無い設置では端末を足す操作を出さない", async () => {
    const ios = meScreen({ webPushPublicKey: PUBLIC_KEY });
    await until(() => expect(targets(ios.host).textContent).toContain("ホーム画面に追加"));
    expect(buttonNamed(targets(ios.host), "この端末を追加")).toBeUndefined();
    pushBrowser("granted");
    const none = meScreen();
    await until(() => expect(buttonNamed(targets(none.host), "Slack を追加")?.disabled).toBe(false));
    expect(buttonNamed(targets(none.host), "この端末を追加")).toBeUndefined();
    expect(targets(none.host).textContent).not.toContain("ホーム画面に追加");
  });

  describe("このブラウザーで通知を受け取っていないことの案内（#4244）", () => {
    const NOT_HERE = "このブラウザーでは通知を受け取っていません";
    const ADD = "「この端末を追加」を押してください";
    const ALLOW = "このサイトの通知を許可してください";
    const noticeOf = (host: HTMLElement) => targets(host).querySelector('[data-part="not-receiving-here"]')?.textContent ?? null;
    const other = target({ kind: "web_push", state: "active" });
    const screenOf = (rows: Row[]) => meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => list(rows) }), webPushPublicKey: PUBLIC_KEY });

    it.each([
      { name: "通知の許可を選んでいない", browser: { current: "default" }, next: ADD, not: ALLOW },
      { name: "許可はあるが購読の無い", browser: { current: "granted" }, next: ADD, not: ALLOW },
      { name: "通知を断っている", browser: { current: "denied" }, next: ALLOW, not: ADD },
      { name: "購読が、どの通知先にも無い", browser: { current: "granted", isSubscribed: true }, next: ADD, not: ALLOW },
    ] as const)("$name とき、ほかの端末が「送れます」でも、次にすること 1 つと一緒に出す", async ({ browser, next, not }) => {
      pushBrowser("granted", browser);
      const { host } = screenOf([other]);
      await until(() => expect(noticeOf(host)).toContain(NOT_HERE));
      expect(targets(host).querySelector("[data-target]")?.textContent).toContain("送れます");
      expect(noticeOf(host)).toContain(next);
      expect(noticeOf(host)).not.toContain(not);
    });

    it.each([
      { name: "端末の通知先が残っていれば、削除してから追加し直せることも伝える", rows: [other], current: "default", isTold: true },
      { name: "通知先が無ければ、削除のことは出さない", rows: [], current: "default", isTold: false },
      { name: "Slack の通知先だけなら、削除のことは出さない", rows: [target({ kind: "slack" })], current: "default", isTold: false },
      { name: "通知を断っている間は、許可することだけを出す", rows: [other], current: "denied", isTold: false },
    ] as const)("$name", async ({ rows, current, isTold }) => {
      pushBrowser("granted", { current });
      const { host } = screenOf([...rows]);
      await until(() => expect(noticeOf(host)).toContain(NOT_HERE));
      expect(noticeOf(host)?.includes("古い通知先が下に残っていれば、削除してから追加し直せます")).toBe(isTold);
    });

    it.each(["active", "invalid", "failed"])("このブラウザーの購読が通知先にあれば出さない。止まっていれば、行の直し方に任せる（%s）", async (state) => {
      pushBrowser("granted", { current: "granted", isSubscribed: true });
      const { host } = screenOf([other, target({ destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f2ff", kind: "web_push", state, fingerprint: await fingerprintOf(ENDPOINT) })]);
      await until(() => expect(targets(host).textContent).toMatch(/この端末(詳しい内容|購読が切れています)/));
      expect(noticeOf(host)).toBeNull();
    });

    it("通知先をまだ読めていなければ出さず、読めたら出す", async () => {
      pushBrowser("granted");
      let isReadable = false;
      const { host } = meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => (isReadable ? list([other]) : { ok: false, status: 503, reason: "unavailable" }) }), webPushPublicKey: PUBLIC_KEY });
      await until(() => expect(buttonNamed(targets(host), "もう一度")).toBeDefined());
      expect(noticeOf(host)).toBeNull();
      isReadable = true;
      click(buttonNamed(targets(host), "もう一度"));
      await until(() => expect(noticeOf(host)).toContain(NOT_HERE));
    });
  });

  it("Slack の Webhook の URL を照らしてから送り、試しが届かなければそう出す", async () => {
    const over = { "notification_targets.list": () => list([target({ state: "failed" })]), "notification_targets.test": () => ({ ok: true, item: { destination_id: target()["destination_id"], sent: false, state: "failed" } }) };
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, over) });
    await until(() => expect(buttonNamed(targets(host), "Slack を追加")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "Slack を追加"));
    typeInto(dialog()!.querySelector("input"), "https://example.com/hook");
    click(dialogButton("追加"));
    expect(dialog()?.textContent).toContain("で始まる URL を入力してください");
    expect(sentOf(calls, "notification_targets.create")).toEqual([]);
    typeInto(dialog()!.querySelector("input"), SLACK_URL);
    click(dialogButton("追加"));
    await until(() => expect(sentOf(calls, "notification_targets.create")).toEqual([{ kind: "slack", webhook_url: SLACK_URL, show_details: false, idempotency_key: expect.any(String) }]));
    await until(() => expect(buttonNamed(targets(host), "テスト送信")?.disabled).toBe(false));
    expect(targets(host).textContent).toContain("Slack が宛先を受け付けませんでした");
    click(buttonNamed(targets(host), "テスト送信"));
    await until(() => expect(targets(host).textContent).toContain("テスト通知を送れませんでした"));
  });

  it("試しが届いたか分からなければ、送れなかったと断定せずにそう出し、通知先は送れるままにする", async () => {
    const over = { "notification_targets.list": () => list([target({ state: "active" })]), "notification_targets.test": () => ({ ok: true, item: { destination_id: target()["destination_id"], sent: null, state: "active" } }) };
    const { host } = meScreen({ handler: handlerOf(NORMAL, over) });
    await until(() => expect(buttonNamed(targets(host), "テスト送信")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "テスト送信"));
    await until(() => expect(targets(host).textContent).toContain("テスト通知が届いたか分かりません"));
    expect(targets(host).textContent).not.toContain("送れませんでした");
    expect(targets(host).textContent).not.toContain("テスト通知を送りました");
    expect(targets(host).querySelector("[data-target]")?.textContent).toContain("送れます");
  });

  it("詳しい内容の切り替えは確認なしですぐ送り、だれに読まれうるかとオンの間の分を取り消せないことを、押す前から切り替えの説明に書く（#1546）", async () => {
    const over = { "notification_targets.list": () => list([target()]), "notification_targets.update": () => ({ ok: true, item: target({ show_details: true }) }) };
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, over) });
    await until(() => expect(buttonNamed(targets(host), "詳しい内容を表示する")?.disabled).toBe(false));
    const toggle = buttonNamed(targets(host), "詳しい内容を表示する")!;
    const note = document.getElementById(toggle.getAttribute("aria-describedby")!)?.textContent;
    expect(note).toContain("Slack のプレビューを見た人");
    // 切でも、端末の通知の題には依頼の題が入る（#2288）
    expect(note).toContain("端末の通知のタイトルには、どちらでも、何を決めるかの短い文か依頼のタイトルが入ります");
    expect(note).toContain("表示している間に届いた通知は、表示しないに戻しても取り消せません");
    click(toggle);
    expect(dialog()).toBeNull();
    await until(() => expect(sentOf(calls, "notification_targets.update")).toEqual([expect.objectContaining({ show_details: true })]));
  });

  it("トグルが Off の種類の行にだけ、この環境では止めていることを出し、テスト送信を押せなくする。読めていない間は出さない（#1753）", async () => {
    const rows = [target({ state: "active" }), target({ destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f2ff", kind: "web_push", state: "active" })];
    const options = { handler: handlerOf(NORMAL, { "notification_targets.list": () => list(rows) }) };
    const rowsOf = (host: HTMLElement) => [...targets(host).querySelectorAll<HTMLElement>("[data-target]")];
    const { host } = meScreen({ ...options, flags: new Map([["notice.slack", false], ["notice.web_push", true]]) });
    await until(() => expect(rowsOf(host)).toHaveLength(2));
    expect(rowsOf(host).map((row) => [row.textContent?.includes("この環境では止めています"), row.textContent?.includes("送れます"), buttonNamed(row, "テスト送信")?.disabled])).toEqual([[true, false, true], [false, true, false]]);

    const unread = meScreen(options);
    await until(() => expect(rowsOf(unread.host)).toHaveLength(2));
    expect(targets(unread.host).textContent).not.toContain("この環境では止めています");
  });

  it("まとめて受け取るは、覚えている時刻から直せ、読めない時刻では送らずに直し方を出し、早い順に送る（現状固定。#3385）", async () => {
    let row = target({ digest: false, digest_hours: [9, 17] });
    const update = (item: Row) => ((row = { ...row, digest: item["digest"], digest_hours: item["digest_hours"] ?? row["digest_hours"] }), { ok: true, item: row });
    const { host, calls } = meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => list([row]), "notification_targets.update": update }) });
    await until(() => expect(buttonNamed(targets(host), "まとめて受け取る")?.disabled).toBe(false));
    expect(targets(host).querySelector("[data-target]")?.textContent).toContain("すぐ受け取る");
    const openHours = () => click(buttonNamed(targets(host).querySelector<HTMLElement>("[data-target]")!, "まとめて受け取る"));
    openHours();
    const hours = () => dialog()!.querySelector("input")!;
    expect(hours().value).toBe("9, 17");
    typeInto(hours(), "24");
    click(dialogButton("まとめて受け取る"));
    expect(dialog()?.textContent).toContain("0〜23 の時を");
    // やめて開き直すと、覚えている時刻に戻り、誤りも消える
    click(dialogButton("キャンセル"));
    expect(dialog()).toBeNull();
    openHours();
    expect([hours().value, dialog()?.textContent?.includes("0〜23 の時を")]).toEqual(["9, 17", false]);
    typeInto(hours(), "17、9 13");
    click(dialogButton("まとめて受け取る"));
    expect(dialog()).toBeNull();
    await until(() => expect(targets(host).textContent).toContain("まとめて受け取るようにしました"));
    await until(() => expect(buttonNamed(targets(host), "すぐ受け取る")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "すぐ受け取る"));
    await until(() => expect(targets(host).textContent).toContain("次の通知から、すぐ受け取ります"));
    expect(sentOf(calls, "notification_targets.update")).toEqual([expect.objectContaining({ digest: true, digest_hours: [9, 13, 17] }), expect.not.objectContaining({ digest_hours: expect.anything() })]);
  });

  it("足す途中でやめると、入れた URL・詳しい内容の選択・誤りを残さない（現状固定。#3385）", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(buttonNamed(targets(host), "Slack を追加")?.disabled).toBe(false));
    click(buttonNamed(targets(host), "Slack を追加"));
    const [url, details] = ["input:not([type=checkbox])", "input[type=checkbox]"].map((one) => () => dialog()!.querySelector<HTMLInputElement>(one)!) as [() => HTMLInputElement, () => HTMLInputElement];
    typeInto(url(), "https://example.com/hook");
    click(details());
    expect(details().checked).toBe(true);
    click(dialogButton("追加"));
    click(dialogButton("キャンセル"));
    click(buttonNamed(targets(host), "Slack を追加"));
    expect([url().value, details().checked, dialog()?.textContent?.includes("で始まる URL を入力してください")]).toEqual(["", false, false]);
    expect(sentOf(calls, "notification_targets.create")).toEqual([]);
  });

  it("削除の影響と足し直し方を、押す前から削除の説明に書く（#1546）", async () => {
    const { host } = meScreen({ handler: handlerOf(NORMAL, { "notification_targets.list": () => list([target()]) }) });
    await until(() => expect(buttonNamed(targets(host), "削除")).toBeDefined());
    const remove = buttonNamed(targets(host), "削除")!;
    expect(document.getElementById(remove.getAttribute("aria-describedby")!)?.textContent).toContain("Slack は URL を入力し直すと、また追加できます");
  });
});

describe("学ぶ支援で話したことの欄（#3279、beginner-mode.md の「自分の段を見て戻す欄」）", () => {
  const box = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="understandings"]');
  const rowOf = (host: HTMLElement, viewpoint: string) => box(host)?.querySelector<HTMLElement>(`[data-viewpoint="${viewpoint}"]`) ?? null;
  const serverOf = () => {
    const stages: Record<string, unknown> = { completeness: "explained", exceptions: "discussed", non_functional: "not_discussed", resources: "not_discussed", security: "not_discussed" };
    const write = (item: Row) => {
      stages[String(item["viewpoint"])] = item["stage"];
      return { ok: true, item: { viewpoint: item["viewpoint"], stage: item["stage"], changed_at: null, issue: null } };
    };
    return handlerOf(NORMAL, {
      "understandings.list": () => list(Object.entries(stages).map(([viewpoint, stage]) => ({ viewpoint, stage, changed_at: null, issue: null }))),
      "understandings.revert": write,
      "understandings.advance": write,
    });
  };

  it("通常モードの人（トグルが Off の人を含む）には出さず、理解の記録も読まない", async () => {
    const { host, calls } = meScreen({ device: null, handler: serverOf() });
    await until(() => expect(profile(host)).not.toBeNull());
    expect(box(host)).toBeNull();
    expect(calls.filter(({ name }) => name.startsWith("understandings."))).toEqual([]);
  });

  it("5 つの観点の段を本人だけの欄として出し、今より前の段へ確認なしで戻せ、「元に戻す」で前の段に戻る", async () => {
    const { host, calls } = meScreen({ device: null, handler: serverOf(), guideMode: "beginner" });
    await until(() => expect(rowOf(host, "completeness")?.dataset["stage"]).toBe("explained"));
    expect(box(host)!.textContent).toContain("あなたにだけ見えます");
    expect([...box(host)!.querySelectorAll("li")].map((li) => li.querySelectorAll("button").length)).toEqual([2, 1, 0, 0, 0]);

    click(buttonNamed(rowOf(host, "completeness")!, "「まだ話していない」に戻す"));
    await until(() => expect(buttonNamed(rowOf(host, "completeness")!, "元に戻す")).toBeDefined());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(rowOf(host, "completeness")!.dataset["stage"]).toBe("not_discussed");

    click(buttonNamed(rowOf(host, "completeness")!, "元に戻す"));
    await until(() => expect(rowOf(host, "completeness")!.textContent).toContain("前の段に戻しました"));
    expect(rowOf(host, "completeness")!.dataset["stage"]).toBe("explained");
    const writes = calls.filter(({ name }) => /^understandings\.(revert|advance)$/.test(name));
    expect(writes).toEqual([
      { name: "understandings.revert", item: { viewpoint: "completeness", stage: "not_discussed" } },
      { name: "understandings.advance", item: { viewpoint: "completeness", stage: "explained" } },
    ]);
  });
});
