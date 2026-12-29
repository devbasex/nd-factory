import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SELF } from "../e2e/support/network.ts";
import { App, type AppDeps } from "../src/app/App.tsx";
import type { BootState } from "../src/app/boot.ts";
import { DEVICE_PARTS } from "../src/app/device.ts";
import type { SignoutPort } from "../src/app/signout.ts";
import { createI18n } from "../src/i18n/context.ts";
import { createTranslator } from "../src/i18n/translate.ts";
import { SIGNOUT_FLAG_KEY } from "../src/offline/signout-flag.ts";
import { CATALOG } from "../src/ui/catalog.ts";
import { closedWhileChecking, installLocks, ok, ORIGIN, sessionEnded, signedInPort } from "./support/signout-env.ts";

// フロントのサインアウトの配線。起動の再開・専用の戻り先・完了の後のサインインのページの告知・ほかのタブの知らせ

const t = createTranslator("ja");

function deps(over: Partial<AppDeps> = {}): AppDeps {
  return {
    i18n: createI18n("ja", "UTC", () => Date.parse("2026-01-03T00:00:00.000Z")),
    connectivity: { online: () => true, subscribe: () => () => {} },
    sender: () => async () => ({ kind: "aborted", reason: "session" }),
    reload: vi.fn(),
    components: CATALOG,
    device: DEVICE_PARTS,
    ...over,
  };
}

const mounted: (() => void)[] = [];
afterEach(() => {
  for (const done of mounted.splice(0)) done();
});
beforeEach(() => installLocks());

// 1 回の頁の読み込み。手順が遷移する（location.assign）か完了するまで待つ
async function load(state: BootState, until: () => boolean, over: Partial<AppDeps> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () => root.render(<App deps={deps(over)} state={state} />));
  for (let i = 0; i < 200 && !until(); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return host;
}

const signingOut = (port: SignoutPort, signin = vi.fn(async () => {})): BootState => ({ kind: "signing_out", port, idps: ["google", "github"], signin });

describe("起動のときの再開と専用の戻り先", () => {
  // 条件 21: 条件 20 の再開（理由を書いた後に存続の確認の途中で閉じた）の後にサインアウトへ移ると、
  // サインインのページの告知に、フラグに書いた最初の理由のコードの文が出る
  it("条件 20 の再開の後にサインアウトへ移ると、完了の後のサインインのページに最初の理由の文が出る", async () => {
    const env = await signedInPort({ "users.get": [sessionEnded()] }, `${ORIGIN}/`);
    await closedWhileChecking(env, "last_login");

    // 再読み込みの後の起動。サインインを出さずに、解除の続き（users.get）からサインアウトへ移り、/logout へ移る
    const first = await load(signingOut(env.port), () => env.navigated.length === 1);
    expect(first.querySelector('[data-state="signing_out"]')).not.toBeNull();
    expect(first.querySelector('[data-state="signin"]')).toBeNull();
    expect(env.calls.map((c) => c.name)).toEqual(["users.get"]);
    expect(new URL(env.navigated[0]!).pathname).toBe("/logout");

    // /logout から専用の戻り先へ戻り、Cognito にブラウザーセッションの有無を問う
    env.location.href = `${ORIGIN}/signed-out`;
    await load(signingOut(env.port), () => env.navigated.length === 2);
    const state = new URL(env.navigated[1]!).searchParams.get("state")!;

    // Cognito がブラウザーセッションの無いことを答えた。サインインのページに告知を出す
    env.location.href = `${ORIGIN}/signed-out?error=login_required&state=${state}`;
    const signin = vi.fn(async () => {});
    const done = await load(signingOut(env.port, signin), () => document.querySelector('[data-part="signout-notice"]') !== null);

    const notices = [...done.querySelectorAll('[data-part="signout-notice"]')].map((n) => n.textContent);
    expect(notices).toEqual([`サインイン方法の連携は解除されていません（${t("errors.reason.last_login")}）。サインインし直して、設定の「アカウント」で確認してください`]);
    expect(done.querySelector('[data-state="signin"]')).not.toBeNull();
    expect(done.textContent).toContain(t("signout.idpHint"));
    expect(localStorage.getItem(SIGNOUT_FLAG_KEY)).toBeNull();
    // 残したサインインの手段を選べる
    const github = [...done.querySelectorAll("button")].find((b) => b.textContent === t("signin.idps.github"))!;
    act(() => github.click());
    expect(signin).toHaveBeenCalledWith("github");
  });

  it("フラグの無い端末で専用の戻り先を開くと、告知なしでサインインのページを出す", async () => {
    const env = await signedInPort({}, `${ORIGIN}/signed-out`);
    const host = await load(signingOut(env.port), () => document.querySelector('[data-state="signin"]') !== null);
    expect(host.querySelector('[data-state="signin"]')).not.toBeNull();
    expect(host.querySelector('[data-part="signout-notice"]')).toBeNull();
    expect(env.calls).toEqual([]);
  });
});

describe("アカウントの設定（R14）のサインアウト", () => {
  const readyWith = (signout?: SignoutPort): BootState => ({
    kind: "ready",
    self: { kind: "ok", user: { id: "sub-1", created_at: "2026-01-02T23:30:00.000Z" } },
    idps: ["google"],
    relogin: async () => {},
    api: { baseUrl: "https://api.example.com", session: async () => null, opened: { userId: "u", fingerprint: "f" }, refresh: async () => false },
    ...(signout === undefined ? {} : { signout }),
  });
  const buttonOf = (root: ParentNode, name: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === name);
  beforeEach(() => window.history.pushState({}, "", "/me"));
  afterEach(() => window.history.pushState({}, "", "/"));

  it("確認のダイアログで捨てる数を出し、受けたら利用者のデータを外して段を打ち、/logout へ移る", async () => {
    const env = await signedInPort({ "sessions.delete": [ok({ revoked_at: "2026-01-02T03:04:05.000Z" })] });
    const port = { ...env.port, discardable: async () => ["tag-a", "tag-b"] };
    const host = await load(readyWith(port), () => buttonOf(document, t("signout.action")) !== undefined);
    expect(host.querySelector('[data-part="signout"]')).not.toBeNull();

    act(() => buttonOf(host, t("signout.action"))!.click());
    for (let i = 0; i < 20 && document.querySelector("dialog") === null; i++) await act(async () => {});
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain(t("signout.confirmBody", { count: 2 }));
    expect(env.calls).toEqual([]);

    act(() => buttonOf(dialog, t("signout.action"))!.click());
    for (let i = 0; i < 200 && env.navigated.length === 0; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(env.calls.map((c) => c.name)).toEqual(["sessions.delete"]);
    expect(new URL(env.navigated[0]!).pathname).toBe("/logout");
    expect(host.querySelector('[data-state="signing_out"]')?.textContent).toBe(t("signout.running"));
    expect(host.querySelector('[data-part="signout"]')).toBeNull();
  });

  it("送っていない操作が無ければ、確認のダイアログを出さずにすぐサインアウトを始める（#1546）", async () => {
    const env = await signedInPort({ "sessions.delete": [ok({ revoked_at: "2026-01-02T03:04:05.000Z" })] });
    const port = { ...env.port, discardable: async () => [] };
    const host = await load(readyWith(port), () => buttonOf(document, t("signout.action")) !== undefined);

    act(() => buttonOf(host, t("signout.action"))!.click());
    for (let i = 0; i < 200 && env.navigated.length === 0; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(document.querySelector("dialog")).toBeNull();
    expect(env.calls.map((c) => c.name)).toEqual(["sessions.delete"]);
    expect(new URL(env.navigated[0]!).pathname).toBe("/logout");
  });

  it("退会を確定すると、確認を重ねずにサインアウトの手順へ移る", async () => {
    window.history.pushState({}, "", "/me?item=delete");
    const env = await signedInPort({ "sessions.delete": [ok({ revoked_at: "2026-01-02T03:04:05.000Z" })] });
    const sent: string[] = [];
    const answers: Record<string, unknown> = { "users.get": { ok: true, item: SELF }, "users.delete": { ok: true, item: { user_id: SELF.user_id } } };
    const sender: AppDeps["sender"] = () => async ({ name }) => {
      sent.push(name);
      const result = answers[name] ?? { ok: false, status: 404, reason: "not_found" };
      return { kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: { userId: "u", fingerprint: "f" } };
    };
    const leave = () => buttonOf(document.querySelector('[data-section="delete-account"]') ?? document.createElement("div"), "退会する");
    const ready = readyWith(env.port) as Extract<BootState, { kind: "ready" }>;
    await load({ ...ready, api: { ...ready.api, session: async () => ({ accessToken: "example-token", ...ready.api.opened }) } }, () => leave() !== undefined, { sender });

    act(() => leave()!.click());
    act(() => buttonOf(document.querySelector("dialog")!, "退会する")!.click());
    for (let i = 0; i < 200 && env.navigated.length === 0; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(sent.filter((name) => name === "users.delete")).toHaveLength(1);
    expect(document.querySelector("dialog")).toBeNull();
    expect(new URL(env.navigated[0]!).pathname).toBe("/logout");
  });

  it("つながっていなければ、サインアウトを押せない", async () => {
    const env = await signedInPort({});
    const host = await load(readyWith(env.port), () => buttonOf(document, t("signout.action")) !== undefined, {
      connectivity: { online: () => false, subscribe: () => () => {} },
    });
    expect(buttonOf(host, t("signout.action"))!.disabled).toBe(true);
  });

  it("サインアウトの部品が無ければ（ダミー）、サインアウトを出さない", async () => {
    const host = await load(readyWith(), () => document.querySelector('[data-state="rows"]') !== null);
    expect(buttonOf(host, t("signout.action"))).toBeUndefined();
  });
});

describe("ほかのタブの知らせ", () => {
  it("サインアウトの知らせを受けたタブは、利用者のデータをフロントから外して「この端末はサインアウトしました」だけを出す", async () => {
    let notify = () => {};
    const ready: BootState = {
      kind: "ready",
      self: { kind: "ok", user: { id: "sub-1", created_at: "2026-01-02T23:30:00.000Z" } },
      idps: ["google"],
      relogin: async () => {},
      api: { baseUrl: "https://api.example.com", session: async () => null, opened: { userId: "u", fingerprint: "f" }, refresh: async () => false },
    };
    const host = await load(ready, () => true, { signedOut: { watch: (on) => ((notify = on), () => {}) } });
    expect(host.querySelector('[data-state="signed_out_elsewhere"]')).toBeNull();
    await act(async () => notify());
    expect(host.textContent).toBe(t("signout.ended"));
  });
});
