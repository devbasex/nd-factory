// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { ContextExtensionMessages, isExtending } from "../src/screens/local/context-extension.tsx";
import { useSessionFeed } from "../src/screens/local/session-feed.ts";
import { createSystemMessageHistory } from "../src/ui/system-message-history.ts";
import { createSystemMessages, type SystemMessage, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { NOTICE_MS, ToastStack } from "../src/ui/toast-stack.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { io as baseIo } from "./support/screen-io.ts";

// 会話の量の上限の延長のトースト（#2335。docs/nd-factory/context-extension.md の「フロントの動き」）。
// 枠の一覧の読み出しから通し、時計は偽物で進める。API は、下の world が持つ 1 つの待ちに答える

type Row = Record<string, unknown>;
type Wait = NonNullable<ListRow<"session_containers.list">["context_extension"]>;
type Item = { ok: true; item: Row } | { ok: false; status: number; reason: string };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e202";
const AT = "2026-01-02T05:00:00.000Z";
const WAIT_MS = 180_000;
const waitOf = (over: Partial<Wait> = {}): Wait => ({ wait_id: "ab".repeat(32), until: new Date(NOW + WAIT_MS).toISOString(), answer: null, result: null, ...over });

/** 端末が何台でも同じ待ちを読む、作り物の API */
function apiOf(wait?: Wait) {
  const api = { wait, online: true, refuse: null as Item | "network" | null, answers: [] as Row[] };
  const itemsOf = (name: string): Row[] => {
    if (name === "machines.list") return [{ machine_id: MACHINE, name: "acme-pc", state: "online", last_heartbeat_at: AT, paused: false, places: [] }];
    if (name !== "session_containers.list") return [];
    return [{ machine_id: MACHINE, session_id: CONTAINER, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000e301", repository: "acme/web", branch: null, name: "請求の直し", short_id: null, repository_facts: null, consultation: null, state: "running", step: null, problem: null, unsaved: null, continued_run: null, dismissed_runs: [], dismissed_items: [], created_at: AT, updated_at: AT, ...(api.wait === undefined ? {} : { context_extension: api.wait }) }];
  };
  const answer = (item: Row): Item => {
    api.answers.push(item);
    if (api.refuse !== null && api.refuse !== "network") return api.refuse;
    api.wait = { ...api.wait!, answer: item["answer"] as Wait["answer"] };
    return { ok: true, item };
  };
  const client = {
    call: async (name: string, items: Row[]): Promise<ApiReply> => {
      if (name === "session_context_extensions.answer" && api.refuse === "network") return { kind: "network" } as ApiReply;
      const results = items.map((item) => (name === "session_context_extensions.answer" ? answer(item) : { ok: true, items: itemsOf(name), next_cursor: null }));
      return { kind: "response", status: 200, result: { ok: true, results: results as never }, retryAfter: null, date: null, owner: { userId: "usr_example-a", fingerprint: "fp-a" } };
    },
  } as unknown as RouteClient<"R2">;
  return { api, client };
}

function Device({ client, io, isOn, history }: { client: RouteClient<"R2">; io: ScreenIo; isOn: boolean; history?: ReturnType<typeof createSystemMessageHistory> }) {
  // 閉じた印は端末ごとに持つ
  const [store] = useState(() => {
    const kept = new Map<string, string>();
    return createSystemMessages(() => ({ getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) }), history?.record);
  });
  const [flags] = useState(() => new Map([["context_extension", isOn]]));
  const [source] = useState(() => ({ client, io, online: true, teams: [], projects: [] }));
  const feed = useSessionFeed(source);
  return (
    <FeatureFlagsContext value={flags}>
      <SystemMessagesContext value={store}>
        <ContextExtensionMessages feed={feed} client={client} io={io} />
        <ToastStack />
      </SystemMessagesContext>
    </FeatureFlagsContext>
  );
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await act(async () => Promise.resolve());
};
const pass = async (ms: number) => {
  // 1 秒ずつ進め、間の読み出しを終わらせる
  for (let left = ms; left > 0; left -= 1_000) {
    await act(async () => void vi.advanceTimersByTime(Math.min(left, 1_000)));
    await settle();
  }
};
const toastText = (host: HTMLElement) => host.querySelector('[data-part="toasts"]')?.textContent ?? "";
const press = async (host: HTMLElement, name: string) => {
  click(buttonNamed(host, name));
  await settle();
};

async function open({ api, client }: ReturnType<typeof apiOf>, isOn = true, history?: ReturnType<typeof createSystemMessageHistory>) {
  const io = { ...baseIo, device: null, online: () => api.online, clock: { epochMs: () => Date.now() } } as unknown as ScreenIo;
  const { host } = render(<Device client={client} io={io} isOn={isOn} {...(history === undefined ? {} : { history })} />, { now: () => Date.now() });
  await settle();
  return host;
}

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  window.localStorage.clear();
});

describe("延長の問いのトースト", () => {
  it("履歴には問いと結果を ID で残し、依頼の文から付くことのあるセッションの名前を残さない", async () => {
    const world = apiOf(waitOf());
    const history = createSystemMessageHistory({ epochMs: () => Date.now() });
    const host = await open(world, true, history);
    await press(host, "延長する");
    world.api.wait = { ...world.api.wait!, result: "extended" };
    await pass(3_000);
    const targets = [{ machine_id: MACHINE, session_id: CONTAINER }];
    expect(history.snapshot().map(({ record }) => record)).toEqual([
      { lines: [{ key: "systemMessages.extension.extended" }], targets },
      { lines: [{ key: "systemMessages.extension.ask" }], targets },
    ]);
    expect(history.snapshot()[1]!.resolvedAt).not.toBeNull();
    expect(JSON.stringify(history.snapshot())).not.toContain("請求の直し");
  });

  it("待ちが API に届いてから 5 秒以内に、セッションの名前・残り時間・2 つのボタン・会話への入口が出る", async () => {
    const world = apiOf();
    const host = await open(world);
    await pass(6_000);
    expect(toastText(host)).toBe("");
    world.api.wait = waitOf();
    await pass(5_000);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("請求の直し会話の量が上限に近づきました。10 万トークン延長しますか？");
    expect(host.querySelector('[role="timer"]')!.textContent).toContain("残り 2:49");
    expect(buttonNamed(host, "延長する")).toBeDefined();
    expect(buttonNamed(host, "延長しない")).toBeDefined();
    expect(host.querySelector("a")!.getAttribute("href")).toContain(CONTAINER);
    await pass(1_000);
    expect(host.querySelector('[role="timer"]')!.textContent).toContain("残り 2:48");
  });

  it.each([
    ["延長する", "extend", "延長しています…", "extended", "10 万トークン延長しました"],
    ["延長しない", "decline", "再起動の用意をしています…", "declined", "引継ぎと再起動を始めました"],
    ["延長する", "extend", "延長しています…", "late", "もう再起動を始めました。延長していません"],
  ] as const)("「%s」を押すと %s を送り、結果が %s→%s なら「%s」と出て数秒で消え、出直さない", async (name, answer, sending, result, text) => {
    const world = apiOf(waitOf());
    const host = await open(world);
    await press(host, name);
    expect(world.api.answers).toEqual([{ machine_id: MACHINE, session_id: CONTAINER, wait_id: waitOf().wait_id, answer }]);
    expect(toastText(host)).toContain(sending);
    expect(buttonNamed(host, "延長する")!.disabled).toBe(true);
    expect(buttonNamed(host, "延長しない")!.disabled).toBe(true);
    world.api.wait = { ...world.api.wait!, result };
    await pass(2_000);
    expect(toastText(host)).toContain(text);
    expect(host.querySelectorAll("[data-message]")).toHaveLength(1);
    await pass(NOTICE_MS);
    expect(toastText(host)).toBe("");
    await pass(30_000);
    expect(toastText(host)).toBe("");
  });

  it("答えないまま期限が来ると消える。つながっていなくても消える", async () => {
    const world = apiOf(waitOf());
    const host = await open(world);
    world.api.online = false;
    await pass(WAIT_MS - 1_000);
    expect(toastText(host)).toContain("残り 0:01");
    await pass(1_000);
    expect(toastText(host)).toBe("");
    expect(world.api.answers).toEqual([]);
  });

  it.each(["extension_expired", "state_mismatch"])("期限の後に届いた答えが %s で断られると、延長せず「もう再起動を始めました」と出る", async (reason) => {
    const world = apiOf(waitOf());
    const host = await open(world);
    world.api.refuse = { ok: false, status: 409, reason };
    await press(host, "延長する");
    expect(toastText(host)).toContain("もう再起動を始めました。延長していません");
    expect(buttonNamed(host, "延長する")).toBeUndefined();
    await pass(NOTICE_MS);
    expect(toastText(host)).toBe("");
  });

  it("1 つの端末で答えると、ほかの端末のトーストは 5 秒以内に消え、結果は押した端末にだけ出る", async () => {
    const world = apiOf(waitOf());
    const [one, other] = [await open(world), await open(world)];
    expect(toastText(other)).toContain("延長しますか？");
    await press(one, "延長する");
    world.api.wait = { ...world.api.wait!, result: "extended" };
    await pass(5_000);
    expect(toastText(one)).toContain("10 万トークン延長しました");
    expect(toastText(other)).toBe("");
  });

  it("ほかの端末が先に答えていて断られたら、結果を出さずに消える", async () => {
    const world = apiOf(waitOf());
    const host = await open(world);
    world.api.refuse = { ok: false, status: 409, reason: "extension_answered" };
    await press(host, "延長する");
    expect(toastText(host)).toBe("");
  });

  it("送れなかったら知らせ、押し直せる。応答だけが届いていなければ、受けられた答えの結果を出す", async () => {
    const world = apiOf(waitOf());
    const host = await open(world);
    world.api.refuse = "network";
    await press(host, "延長する");
    expect(toastText(host)).toContain("送れませんでした。もう一度押してください");
    expect(buttonNamed(host, "延長する")!.disabled).toBe(false);
    world.api.wait = waitOf({ answer: "extend", result: "extended" });
    await pass(2_000);
    expect(toastText(host)).toContain("10 万トークン延長しました");
  });

  it("閉じるのは答えではなく、送らずに、その端末で出さないだけにする", async () => {
    const world = apiOf(waitOf());
    const host = await open(world);
    click(host.querySelector('[data-part="toast-close"]'));
    await pass(20_000);
    expect(toastText(host)).toBe("");
    expect(world.api.answers).toEqual([]);
  });

  it("トグルがオフの間は出さない", async () => {
    expect(toastText(await open(apiOf(waitOf()), false))).toBe("");
  });

  it("待ちを知らせないセッション（前の版の NDF と、待ちの来ないバトラー・ワーカー・レフェリー）では出さない", async () => {
    const host = await open(apiOf());
    await pass(20_000);
    expect(toastText(host)).toBe("");
  });
});

describe("ほかの知らせとの順", () => {
  it("期限のある問いは、先に出ていた「対処が要る」より前に並ぶ", () => {
    const store = createSystemMessages();
    const message = (kind: string, over: Partial<SystemMessage> = {}): SystemMessage => ({ scope: "a", kind, mark: kind, style: "action", title: kind, text: kind, record: { lines: [], targets: [] }, ...over });
    store.sync(["a"], [message("collector"), message("ask", { first: true })]);
    const { host } = render(<SystemMessagesContext value={store}><ToastStack /></SystemMessagesContext>);
    expect([...host.querySelectorAll<HTMLElement>("[data-message]")].map((e) => e.dataset["message"])).toEqual(["ask", "collector"]);
  });
});

describe("isExtending（入力欄の上の「会話の量の上限」を出さない間）", () => {
  it.each([
    ["待ちが無い", undefined, false],
    ["答えを待つ間", waitOf(), true],
    ["答えの無いまま期限が過ぎた", waitOf({ until: new Date(NOW).toISOString() }), false],
    ["延長すると答えた", waitOf({ answer: "extend" }), true],
    ["延長した", waitOf({ answer: "extend", result: "extended" }), true],
    ["期限に間に合わなかった", waitOf({ answer: "extend", result: "late" }), false],
    ["延長しないと答えた", waitOf({ answer: "decline" }), false],
  ])("%s", (_name, wait, expected) => {
    expect(isExtending(wait === undefined ? {} : { context_extension: wait }, NOW)).toBe(expected);
  });
});
