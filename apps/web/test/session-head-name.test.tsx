// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeadName } from "../src/screens/local/session-rename.tsx";
import { click, render, typeInto, unmountAll } from "./support/render.tsx";

// 会話（R17）の見出しの名前を、その場で直す（#1197）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
type Row = Record<string, unknown>;

const containerRow = (over: Row = {}): Row => ({ machine_id: MACHINE, session_id: SES, project_id: "prj_a", repository: "acme/web", branch: null, name: "ログインの改善", short_id: 12, state: "stopped", step: null, problem: null, unsaved: null, updated_at: "2026-01-02T00:00:00.000Z", ...over });

const IO = {
  online: () => true,
  readTime: async () => null,
  device: { begin: async () => ({}), pendingOf: async () => null, watch: () => () => {}, records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} }, subscribe: () => () => {} },
  auth: { current: () => ({ userId: "usr_example-a", fingerprint: "fp-a" }), isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => Date.parse("2026-01-03T00:00:00.000Z") },
};

beforeEach(() => {
  Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

function open(container: Row = containerRow()) {
  const sent: Row[] = [];
  const call = async (name: string, items: readonly Row[]) => {
    const done = (result: Row) => ({ kind: "response", status: 200, date: null, result: { ok: true, results: [result] } });
    if (name === "session_containers.rename") {
      sent.push(items[0]!);
      return done({ ok: true, item: { session_id: SES, state: "stopped" } });
    }
    return done({ ok: true, items: [container], next_cursor: null });
  };
  const { host } = render(<HeadName client={{ call } as never} io={IO as never} container={container as never} shown="ログインの改善" label="ログインの改善" returnTo="/" reload={() => {}} />);
  return { host, sent };
}

const nameButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('h1 [data-part="head-name"]');
const field = (host: HTMLElement) => host.querySelector<HTMLInputElement>('[data-part="rename"] input');
// 送った結果が画面に出るまで、少しずつ進める
async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      return check();
    } catch {
      // まだ終わっていない
    }
  }
  check();
}
const submit = async (host: HTMLElement) => {
  act(() => {
    host.querySelector('[data-part="rename"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await until(() => expect(nameButton(host)).not.toBeNull());
};

describe("見出しの名前", () => {
  it("押すと、今の名前を入れた欄になり、欄にフォーカスが移る", () => {
    const { host } = open();
    expect(nameButton(host)?.textContent).toBe("ログインの改善");
    click(nameButton(host));
    expect(nameButton(host)).toBeNull();
    expect(field(host)?.value).toBe("ログインの改善");
    expect(document.activeElement).toBe(field(host));
  });

  it("書き換えて確定すると、新しい名前を送り、欄を閉じて名前のボタンへフォーカスを戻す", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    typeInto(field(host), "  請求の一覧  ");
    await submit(host);
    expect(sent).toEqual([{ machine_id: MACHINE, session_id: SES, name: "請求の一覧" }]);
    expect(host.textContent).toContain("名前を変更しました");
    expect(document.activeElement).toBe(nameButton(host));
  });

  it("Escape で取り消すと、送らずに元の名前に戻す。「取り消す」も同じ", () => {
    const { host, sent } = open();
    click(nameButton(host));
    typeInto(field(host), "書きかけ");
    act(() => {
      field(host)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(nameButton(host)?.textContent).toBe("ログインの改善");
    click(nameButton(host));
    expect(field(host)?.value).toBe("ログインの改善");
    typeInto(field(host), "書きかけ");
    click(host.querySelector('button[data-part="rename-cancel"]'));
    expect(nameButton(host)?.textContent).toBe("ログインの改善");
    expect(sent).toEqual([]);
  });

  it("書き換えずに確定すると、送らずに閉じる。空にしたら確定できない", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    await submit(host);
    expect(sent).toEqual([]);
    click(nameButton(host));
    typeInto(field(host), "   ");
    expect(host.querySelector<HTMLButtonElement>('[data-part="rename"] button[type="submit"]')!.disabled).toBe(true);
  });

  it("人が付けた名前があるときだけ「自動に戻す」を出し、押すと名前を外す", async () => {
    const unnamed = open(containerRow({ name: null }));
    click(nameButton(unnamed.host));
    expect(unnamed.host.querySelector('[data-part="rename-auto"]')).toBeNull();
    unmountAll();
    const { host, sent } = open();
    click(nameButton(host));
    click(host.querySelector('button[data-part="rename-auto"]'));
    await until(() => expect(nameButton(host)).not.toBeNull());
    expect(sent).toEqual([{ machine_id: MACHINE, session_id: SES, name: null }]);
  });
});
