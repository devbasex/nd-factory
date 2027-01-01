import { EventEmitter } from "node:events";
import type { ServiceCookie } from "@nd-factory/contracts/connector-login";
import type * as Playwright from "playwright-core";
import { errors } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { LoginProcedures, ProcedureSteps } from "../../src/modules/connectors/browser/procedures.ts";
import { runProcedure } from "../../src/modules/connectors/browser/run.ts";

// ブラウザーの関数の、手順を実行する部分（docs/nd-factory/connector-connections.md の「ブラウザーの関数」）。Chromium だけを偽にし、ページの出来事から答えが決まることを見る。
// 本物の Chromium がその出来事を出すことは、connector-browser.integration.test.ts が見る

const ORIGIN = "https://hr.example.com";
const LOGIN = "https://login.example.net/authorize";

vi.mock("../../../../packages/contracts/data/connectors.json", () => ({
  default: [
    {
      id: "notion",
      name: { ja: "作り物の勤怠", en: "Fake HR" },
      use: { ja: "勤怠を見る", en: "See attendance" },
      type: "login",
      origin: "https://hr.example.com",
      tools: [
        { name: "list-records", access: "read", label: { ja: "見る", en: "List" }, description: "List my records", input_schema: { type: "object" } },
        { name: "submit", access: "write", label: { ja: "申請する", en: "Submit" }, description: "Submit a request", input_schema: { type: "object" } },
      ],
      flag: "connectors.notion",
    },
  ],
}));

const launch = vi.hoisted(() => vi.fn());
vi.mock("playwright-core", async (importOriginal) => ({ ...(await importOriginal<typeof Playwright>()), chromium: { launch } }));

const cookie = (value: string): ServiceCookie => ({ name: "sid", value, domain: "hr.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" });
const AFTER = [cookie("after")];

type FakeRequest = { url: string; method?: string; navigation?: boolean; from?: object; frame?: object };

/** 偽のブラウザー。見出しは headings にあるものだけが出て、開けるかは goto で決める */
function fakeBrowser() {
  const mainFrame = {};
  const events = new EventEmitter();
  const state = { headings: ["勤怠の一覧"], opened: [] as string[], given: [] as unknown[], isClosed: false, goto: async () => {} };
  const page = Object.assign(events, {
    mainFrame: () => mainFrame,
    goto: async (url: string) => {
      state.opened.push(url);
      await state.goto();
    },
    getByRole: (_role: string, { name }: { name: string }) => ({
      first: () => ({
        waitFor: async () => {
          if (!state.headings.includes(name)) throw new errors.TimeoutError("見出しが出ない");
        },
      }),
    }),
  });
  const context = { setDefaultTimeout: () => {}, addCookies: async (cookies: unknown[]) => void state.given.push(...cookies), newPage: async () => page, cookies: async () => AFTER };
  launch.mockResolvedValue({ newContext: async () => context, close: async () => void (state.isClosed = true) });
  /** ページが要求を出す */
  const request = ({ url, method = "GET", navigation = false, from, frame = mainFrame }: FakeRequest) => {
    const sent = { url: () => url, method: () => method, isNavigationRequest: () => navigation, redirectedFrom: () => from ?? null, frame: () => frame };
    events.emit("request", sent);
    return sent;
  };
  const respond = (to: object, status: number) => events.emit("response", { status: () => status, request: () => to });
  return { state, request, respond };
}

let browser: ReturnType<typeof fakeBrowser>;
beforeEach(() => {
  launch.mockReset();
  browser = fakeBrowser();
});

/** 道具 tool の手順として run を 1 回行う */
const perform = (run: (steps: ProcedureSteps, args: Record<string, unknown>) => Promise<unknown>, tool = "list-records") => {
  const procedures: LoginProcedures = { notion: { [tool]: { result: z.object({ number: z.string() }), run } } };
  return runProcedure({ connector: "notion", tool, arguments: { reason: "通院" }, cookies: [cookie("before")] }, { procedures });
};
const timeout = () => Promise.reject(new errors.TimeoutError("欄が出ない"));
const UNREADABLE = { outcome: "unreadable", cookies: AFTER };

describe("手順の答え", () => {
  it("預かった Cookie と渡す値で手順を行い、決めた項目だけと、手順の後の Cookie を返す", async () => {
    const answer = await perform(async ({ open }, args) => {
      await open("/records", "勤怠の一覧");
      return { number: String(args["reason"]), page: "社外秘のお知らせ" };
    });
    expect(answer).toEqual({ outcome: "done", result: { number: "通院" }, cookies: AFTER });
    expect(browser.state.given).toEqual([cookie("before")]);
    expect(browser.state.opened).toEqual([`${ORIGIN}/records`]);
  });

  it.each<[string, (steps: ProcedureSteps) => Promise<unknown>]>([
    ["決めた見出しが出ない", ({ open }) => open("/records", "申請の作成")],
    ["欄が時間のうちに出ない", timeout],
    ["項目が形に合わない", async () => ({ number: 7 })],
  ])("%s なら「読めない」になり、手順の後の Cookie も返す", async (_label, run) => {
    expect(await perform(run)).toEqual(UNREADABLE);
  });

  it("ページを開けないのは、時間切れでも「読めない」にせず、失敗にする", async () => {
    browser.state.goto = timeout;
    await expect(perform(({ open }) => open("/records", "勤怠の一覧"))).rejects.toThrow("サービスのページを開けない");
  });

  it("手順が失敗しても、ブラウザーを閉じる", async () => {
    await expect(perform(() => Promise.reject(new Error("手順の失敗")))).rejects.toThrow("手順の失敗");
    expect(browser.state.isClosed).toBe(true);
  });

  it("手順の無い道具では、ブラウザーを起こさない", async () => {
    await expect(runProcedure({ connector: "notion", tool: "submit", arguments: {}, cookies: [] }, { procedures: { notion: {} } })).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("サービスの外へ移ろうとしたとき", () => {
  it("ページ全体が移ろうとしたら「再ログイン」になる", async () => {
    const answer = await perform(() => {
      browser.request({ url: LOGIN, navigation: true });
      return timeout();
    });
    expect(answer).toEqual({ outcome: "signed_out" });
  });

  it("画像と枠が外を指すだけなら、「再ログイン」にしない", async () => {
    const answer = await perform(() => {
      browser.request({ url: `${LOGIN}/pixel` });
      browser.request({ url: `${LOGIN}/frame`, navigation: true, frame: {} });
      return timeout();
    });
    expect(answer).toEqual(UNREADABLE);
  });

  /** 書く要求を送った後に、外へ移ろうとする */
  const writeThenLeave = (after: (write: object) => void, hasRedirect = false) => () => {
    const write = browser.request({ url: `${ORIGIN}/requests`, method: "POST", navigation: true });
    after(write);
    browser.request({ url: LOGIN, navigation: true, ...(hasRedirect ? { from: write } : {}) });
    return timeout();
  };

  it("書く道具が書く要求を送った後なら、書けたかもしれないので「読めない」になる", async () => {
    expect(await perform(writeThenLeave((write) => browser.respond(write, 303)), "submit")).toEqual(UNREADABLE);
  });

  it("読む道具なら、書く要求を送った後でも「再ログイン」になる", async () => {
    expect(await perform(writeThenLeave((write) => browser.respond(write, 303)))).toEqual({ outcome: "signed_out" });
  });

  it("書く要求への答えそのものが移動なら、何も書いていないので「再ログイン」になる", async () => {
    expect(await perform(writeThenLeave(() => {}, true), "submit")).toEqual({ outcome: "signed_out" });
  });

  it.each([400, 500])("書く要求が %i で断られていたら、「再ログイン」になる", async (status) => {
    expect(await perform(writeThenLeave((write) => browser.respond(write, status)), "submit")).toEqual({ outcome: "signed_out" });
  });
});
