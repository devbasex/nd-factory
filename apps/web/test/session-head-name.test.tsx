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
const field = (host: HTMLElement) => host.querySelector<HTMLInputElement>('h1 input[data-part="rename"]');
// 送った結果がフロントに出るまで、少しずつ進める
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
const press = (host: HTMLElement, key: string) => {
  act(() => {
    field(host)!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
};
const closed = (host: HTMLElement) => until(() => expect(nameButton(host)).not.toBeNull());

describe("見出しの名前", () => {
  it("押すと、見出しの中で今の名前を入れた欄になり、欄にフォーカスが移る。ボタンは出さない", () => {
    const { host } = open();
    expect(nameButton(host)?.textContent).toBe("ログインの改善");
    click(nameButton(host));
    expect(nameButton(host)).toBeNull();
    expect(field(host)?.value).toBe("ログインの改善");
    expect(document.activeElement).toBe(field(host));
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it("書き換えて Enter で確定すると、新しい名前を送り、欄を閉じて名前のボタンへフォーカスを戻す", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    typeInto(field(host), "  請求の一覧  ");
    press(host, "Enter");
    await closed(host);
    expect(sent).toEqual([{ machine_id: MACHINE, session_id: SES, name: "請求の一覧" }]);
    expect(host.textContent).toContain("名前を変更しました");
    expect(document.activeElement).toBe(nameButton(host));
  });

  it("書き換えて欄から外れると、Enter と同じに確定する", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    typeInto(field(host), "請求の一覧");
    act(() => field(host)!.blur());
    await closed(host);
    expect(sent).toEqual([{ machine_id: MACHINE, session_id: SES, name: "請求の一覧" }]);
  });

  it("Escape で取り消すと、送らずに元の名前に戻す", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    typeInto(field(host), "書きかけ");
    press(host, "Escape");
    expect(nameButton(host)?.textContent).toBe("ログインの改善");
    click(nameButton(host));
    expect(field(host)?.value).toBe("ログインの改善");
    await until(() => expect(document.activeElement).toBe(field(host)));
    expect(sent).toEqual([]);
  });

  it("書き換えずに確定すると、送らずに閉じる", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    press(host, "Enter");
    await closed(host);
    click(nameButton(host));
    act(() => field(host)!.blur());
    await closed(host);
    expect(sent).toEqual([]);
  });

  it("名前を空にして確定しても送らずに閉じ、元の名前のまま変わらない（#1328）", async () => {
    const { host, sent } = open();
    click(nameButton(host));
    typeInto(field(host), "   ");
    press(host, "Enter");
    await closed(host);
    click(nameButton(host));
    typeInto(field(host), "");
    act(() => field(host)!.blur());
    await closed(host);
    expect(sent).toEqual([]);
    expect(nameButton(host)!.textContent).toBe("ログインの改善");
  });

  it("名前の無いまま空にして確定すると、送らずに閉じる", async () => {
    const { host, sent } = open(containerRow({ name: null }));
    click(nameButton(host));
    typeInto(field(host), "");
    press(host, "Enter");
    await closed(host);
    expect(sent).toEqual([]);
  });
});
