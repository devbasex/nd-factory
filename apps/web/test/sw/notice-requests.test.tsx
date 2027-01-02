// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetFrontFailures, frontFailures } from "../../src/offline/front-failures.ts";
import { useNoticeRequests } from "../../src/sw/notice-requests.ts";
import { render, unmountAll } from "../support/render.tsx";

// Service Worker の頼みに、開いているページが応える（#2290）

type Props = Parameters<typeof useNoticeRequests>[0];
const TAG = "apr_y";
let worker: EventTarget & { getRegistration?: () => Promise<unknown>; ready: Promise<unknown> };
const told = vi.fn();

function Page(props: Props) {
  useNoticeRequests(props);
  return null;
}
const pageOf = (over: Partial<Props> = {}): Props => ({ listed: new Set(), reload: vi.fn(), isClosed: async () => false, open: vi.fn(), phoneAsked: vi.fn(), ...over });
const send = async (data: unknown) => {
  const port = { postMessage: vi.fn() };
  await act(async () => void worker.dispatchEvent(Object.assign(new Event("message"), { data, ports: [port] })));
  return port.postMessage;
};

beforeEach(() => {
  told.mockClear();
  window.sessionStorage.clear();
  worker = Object.assign(new EventTarget(), { ready: Promise.resolve({ active: { postMessage: told } }) });
  Object.defineProperty(navigator, "serviceWorker", { value: worker, configurable: true });
});
afterEach(() => {
  unmountAll();
  forgetFrontFailures();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("一覧の読み直しの頼み", () => {
  it("一覧を 1 回読み直し、行が出てから 1 回だけ返事をする", async () => {
    const page = pageOf();
    const { rerender } = render(<Page {...page} />);
    const reply = await send({ type: "notice-listed", tag: TAG });
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    rerender(<Page {...page} listed={new Set(["apr_other"])} />);
    expect(reply).not.toHaveBeenCalled();
    rerender(<Page {...page} listed={new Set([TAG])} />);
    rerender(<Page {...page} listed={new Set([TAG, "apr_other"])} />);
    expect(reply.mock.calls).toEqual([["listed"]]);
  });

  it("行がもう出ていれば、読み直さずにすぐ返事をする", async () => {
    const page = pageOf({ listed: new Set([TAG]) });
    render(<Page {...page} />);
    expect((await send({ type: "notice-listed", tag: TAG })).mock.calls).toEqual([["listed"]]);
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("依頼がもう答えを待っていなければそう返し、もう出ていた通知を閉じる", async () => {
    const close = vi.fn();
    worker.getRegistration = async () => ({ getNotifications: async ({ tag }: { tag: string }) => (tag === TAG ? [{ close }] : []) });
    render(<Page {...pageOf({ isClosed: async () => true })} />);
    expect((await send({ type: "notice-listed", tag: TAG })).mock.calls).toEqual([["closed"]]);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });

  it("依頼を読めなければ返事をせず、上限に任せる", async () => {
    render(<Page {...pageOf({ isClosed: async () => Promise.reject(new Error("offline")) })} />);
    expect(await send({ type: "notice-listed", tag: TAG })).not.toHaveBeenCalled();
  });
});

describe("タブの印（#3678）", () => {
  it("ページを開くたびに知らせ、読み込み直しても同じタブなら同じ値にし、別のタブでは変える", async () => {
    const openPage = async () => {
      render(<Page {...pageOf()} />);
      await act(async () => {});
      unmountAll();
      return told.mock.lastCall![0] as { type: string; tab: string };
    };
    const first = await openPage();
    expect(first).toEqual({ type: "notice-tab", tab: expect.stringMatching(/./) });
    expect(await openPage()).toEqual(first);
    expect(told).toHaveBeenCalledTimes(2);
    window.sessionStorage.clear();
    expect((await openPage()).tab).not.toBe(first.tab);
  });
});

describe("押した通知の頼み", () => {
  it("見えるようになるたびに印を知らせ直し、開けなかった依頼を受け取れるようにする（#4121）", async () => {
    render(<Page {...pageOf()} />);
    await act(async () => {});
    const show = async (state: DocumentVisibilityState) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    };
    await show("hidden");
    expect(told).toHaveBeenCalledTimes(1);
    await show("visible");
    expect(told).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("知らされた段階を、決めた項目と名前の形だけで覚える（#4121）", async () => {
    render(<Page {...pageOf()} />);
    await send({ type: "notice-presses", presses: [{ at: 1, windows: 2, focus: ["NotAllowedError", "目印の 文"], opened: null, url: "/approvals" }] });
    expect(frontFailures().presses).toEqual([{ at: 1, windows: 2, focus: ["NotAllowedError", "unknown"], opened: null }]);
  });

  it("フロントの中の場所だけを開き、ほかのオリジンと知らない頼みは無視する", async () => {
    const page = pageOf();
    render(<Page {...page} />);
    await send({ type: "notice-open", url: `${window.location.origin}/approvals?item=approval%3Aapr_y&notice=ntc_z` });
    await send({ type: "notice-open", url: "https://example.com/approvals" });
    await send("nd-refresh");
    expect(vi.mocked(page.open).mock.calls).toEqual([["/approvals?item=approval%3Aapr_y&notice=ntc_z"]]);
  });
});
