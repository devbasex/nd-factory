import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld, newWorld } from "../e2e/support/local-server.ts";
import { all, button, link, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 多要素認証の変更の帯（docs/nd-factory/mfa.md の「知らせと記録」）

const ADDED = { at: "2027-01-02T01:05:00.000Z", change: { kind: "method_added", method: { kind: "passkey", name: "知らない PC" } } };
const LOCKED = { at: "2027-01-02T00:05:00.000Z", change: { kind: "codes_locked", locked_until: null } };

function worldOf(recent_changes: readonly unknown[], isOn = true): LocalWorld {
  return newWorld({
    replies: {
      "feature_flags.get": { ok: true, item: { flags: [{ name: "mfa", on: isOn }] } },
      "mfa_methods.list": listOf([{ methods: [], recovery_codes_left: 0, confirmed_until: null, recent_changes }]),
    },
  });
}

const BANNER = '[data-part="mfa-banner"]';
const line = (kind: string) => one(`${BANNER} [data-change="${kind}"]`);
const kinds = () => all(`${BANNER} [data-change]`).map((row) => row.getAttribute("data-change"));
const reads = (world: LocalWorld) => world.calls.filter((call) => call.name === "mfa_methods.list").length;

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await openWorld("/", worldOf([ADDED]));
  await until(() => void one(BANNER), 50_000);
  await closeApp();
}, 60_000);
afterEach(closeApp);

describe("多要素認証の変更の帯", () => {
  it("何がいつ起きたかと、設定を開くリンクと、心当たりが無いときにすることを出す", async () => {
    await openWorld("/", worldOf([ADDED, LOCKED]));
    await settle(() => expect(kinds()).toEqual(["method_added", "codes_locked"]));
    expect(textOf(line("method_added"))).toMatch(/2027\/01\/02.*パスキー「知らない PC」が登録されました/);
    expect(textOf(line("codes_locked"))).toContain("パスキーか控えのコードで確認するまで受け付けません");
    expect(link("多要素認証の設定を開く", one(BANNER)).getAttribute("href")).toBe("/me?item=mfa");
    for (const text of ["Google や GitHub のパスワードを変更し", "登録したシークレットを元のサービスで再作成して"]) expect(textOf(one(BANNER))).toContain(text);
  });

  it("閉じるまで出し、閉じた変更だけを消す。開き直しても、閉じた変更は出さない", async () => {
    await openWorld("/", worldOf([ADDED, LOCKED]));
    await settle(() => expect(kinds()).toHaveLength(2));
    await on(() => button("閉じる", line("method_added"))).click();
    await settle(() => expect(kinds()).toEqual(["codes_locked"]));
    // closeApp は端末に残したものも消すので、同じ端末で開き直したのと同じに戻す
    const kept = { ...window.localStorage } as Record<string, string>;
    await closeApp();
    for (const [key, value] of Object.entries(kept)) window.localStorage.setItem(key, value);
    await openWorld("/", worldOf([ADDED, LOCKED]));
    await settle(() => expect(kinds()).toEqual(["codes_locked"]));
  });

  it("開いている間に起きた変更も、フォーカスが戻ると出す", async () => {
    const world = worldOf([]);
    await openWorld("/", world);
    await settle(() => expect(reads(world)).toBeGreaterThan(0));
    expect(all(BANNER)).toEqual([]);
    world.replies["mfa_methods.list"] = worldOf([ADDED]).replies["mfa_methods.list"];
    window.dispatchEvent(new Event("focus"));
    await settle(() => expect(kinds()).toEqual(["method_added"]));
  });

  it("トグル mfa が Off の間は、読みも出しもしない", async () => {
    const world = worldOf([ADDED], false);
    await openWorld("/", world);
    await settle(() => expect(world.calls.some((call) => call.name === "feature_flags.get")).toBe(true));
    await settle(() => expect(all("main").length).toBeGreaterThan(0));
    expect(all(BANNER)).toEqual([]);
    expect(reads(world)).toBe(0);
  });
});
