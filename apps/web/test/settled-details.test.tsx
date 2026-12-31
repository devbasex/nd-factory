import { act } from "react";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines } from "../e2e/support/local-server.ts";
import { ANSWER, answeringWorld, DETAILS, FIRST, IDS, MERGE_TITLE, OPEN, twoSessions } from "../e2e/support/waiting-world.ts";
import { DUMMY_SESSION } from "../src/dummy/device.ts";
import { all, button, field, link, on, one, textOf } from "./support/app-dom.ts";
import { at, choose, doublePress, kindTab, openSettings, press, talks, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, isKept, openWorld, receive, received, settle } from "./support/whole-app.tsx";

// 承認待ち・問い合わせの一覧から消えた依頼の詳細を閉じ、題と結果をシステムメッセージに出す（docs/nd-factory/panel-layout-waiting.md の「回答した後」、#3569）を、
// フロントの全体を描いて確かめる。閉じた後に移るタブの細かい選び方は close-detail.test.tsx が見る

type Row = Record<string, unknown>;
type Kind = keyof typeof IDS;
const rowOf = (id: string) => DETAILS.find((item) => item["approval_id"] === id)!;
const TITLES = Object.fromEntries(Object.entries(IDS).map(([kind, id]) => [kind, String(rowOf(id)["title"])])) as Record<Kind, string>;
const itemUrl = (key: string) => `/approvals?${new URLSearchParams({ item: key })}`;
const keyOf = (kind: Kind) => `approval:${IDS[kind]}`;
const tabs = () => all('.nd-panels [data-layout-tab="waiting"]').map((tab) => tab.dataset["layoutPanel"]!.replace("waiting:", ""));
const tab = (key: string) => () => one(`.nd-panels [data-layout-panel="waiting:${key}"]`);
const row = (key: string) => () => one(`.nd-side-approvals [data-row="${key.replace("approval:", "")}"] a`);
const rows = () => all('.nd-side-approvals [data-section="waiting"] [data-row]');
const detail = () => one('[data-part="detail"]');
// トーストは数秒で消える。混んだランナーでも見落とさないよう、出たものを覚えておく
const shown = new Set<string>();
const toastWatch = new MutationObserver(() => all(".nd-toast").forEach((toast) => shown.add(textOf(toast))));
const toasts = () => [...shown];
const toastSays = (...texts: string[]) => settle(() => expect(toasts().some((toast) => texts.every((text) => toast.includes(text)))).toBe(true));
const closes = (key: string) => received(() => expect(tabs()).not.toContain(key));
const reads = (text: string) => settle(() => expect(textOf(detail())).toContain(text));

/** 依頼ごとの様子を後から替えられる世界。待っていない依頼は一覧から消える */
function changing(): { world: LocalWorld; change: (kind: Kind, over: Row) => void } {
  const world = twoSessions();
  const changed: Record<string, Row> = {};
  const all = (world.replies["approvals.list"] as { items: Row[] }).items;
  world.replies["approvals.list"] = () => listOf(all.map((item) => ({ ...item, ...changed[String(item["approval_id"])] })).filter((item) => item["state"] === "waiting").map(({ answer: _answer, delivery: _delivery, ...item }: Row) => item));
  world.replies["approvals.get"] = ({ approval_id }: Row) => ({ ok: true, item: { ...rowOf(String(approval_id)), ...changed[String(approval_id)] } });
  return { world, change: (kind, over) => void (changed[IDS[kind]] = over) };
}
const answeredWith = (over: Row = {}): Row => ({ state: "answered", delivery: "delivered", answer: { ...ANSWER, ...over } });

async function openList(world: LocalWorld, options?: Parameters<typeof openWorld>[2]): Promise<void> {
  await openWorld(FIRST, world, options);
  await talks("発言 1");
  await press(() => one('.nd-header [data-nav="waiting"]'), ["click"]);
  await settle(() => expect(rows().length).toBeGreaterThanOrEqual(OPEN.length));
}
async function openRow(key: string, text: string): Promise<void> {
  await press(row(key));
  await reads(text);
}

/** つながりを切る。back でつなぎ直す */
async function goOffline(): Promise<{ back: () => Promise<void> }> {
  const online = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
  const tell = (name: string) => act(async () => void window.dispatchEvent(new Event(name)));
  await tell("offline");
  return {
    back: async () => {
      online.mockReturnValue(true);
      await tell("online");
    },
  };
}

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(itemUrl(keyOf("approval")), twoSessions());
  await until(() => void one("main [data-material]"), 50_000);
  await openSettings();
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => {
  widen();
  shown.clear();
  toastWatch.observe(document.body, { subtree: true, childList: true, characterData: true });
});
afterEach(async () => {
  toastWatch.disconnect();
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("この端末で回答したとき", () => {
  const answers: Record<Kind, () => Promise<unknown>> = {
    approval: () => on(() => button("承認", detail())).click(),
    question: async () => {
      await on(() => one('input[type="radio"]', detail())).click();
      await on(() => button("回答する", detail())).click();
    },
    verification: () => on(() => button("期待どおり", detail())).click(),
  };

  it.each(["approval", "question", "verification"] as const)("%s の詳細を、一覧の行が消えるのと同じ描き直しで閉じ、題と結果を出す", async (kind) => {
    await openList(answeringWorld(kind));
    await openRow(keyOf(kind), TITLES[kind]);
    await settle(() => void button(kind === "approval" ? "承認" : kind === "question" ? "回答する" : "期待どおり", detail()));
    // 行が消えて詳細が残った描画が 1 度でもあれば覚える
    let apart = 0;
    const observer = new MutationObserver(() => void (apart += rows().length < OPEN.length && tabs().includes(keyOf(kind)) ? 1 : 0));
    observer.observe(document.body, { subtree: true, childList: true });
    await answers[kind]();
    await settle(() => expect(rows()).toHaveLength(OPEN.length - 1));
    observer.disconnect();
    expect(apart).toBe(0);
    expect(tabs()).toEqual([]);
    await toastSays(TITLES[kind], "この端末から回答しました");
  });

  it("固定して、ほかのペインへ動かしたタブも閉じる", async () => {
    await openList(answeringWorld());
    await openRow(keyOf("approval"), MERGE_TITLE);
    await doublePress(tab(keyOf("approval")));
    await choose(kindTab("waiting"), "move-to-sub");
    await answers.approval();
    await settle(() => expect(tabs()).toEqual([]));
    await talks("発言 1");
  });

  it("ほかの依頼の詳細を前に出さず、同じペインの会話へ URL とフォーカスを移す", async () => {
    await openList(answeringWorld());
    await doublePress(row(keyOf("question")));
    await reads(TITLES.question);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await answers.approval();
    await settle(() => expect(tabs()).toEqual([keyOf("question")]));
    await at(FIRST);
    await settle(() => expect(one('.nd-panels [data-panel-host="chat"]').contains(document.activeElement)).toBe(true));
  });

  // 現状固定（#3816）
  it("同じペインにほかの依頼の詳細しか残らなければ、見えているのが別の依頼だと添える", async () => {
    await openList(answeringWorld());
    await doublePress(row(keyOf("question")));
    await reads(TITLES.question);
    await choose(kindTab("waiting"), "move-to-sub");
    await choose(kindTab("progress"), "move-to-main");
    await openRow(keyOf("approval"), MERGE_TITLE);
    await answers.approval();
    await settle(() => expect(tabs()).toEqual([keyOf("question")]));
    await toastSays(MERGE_TITLE, "この端末から回答しました", "今見えているのは、まだ回答していない別の依頼です");
  });

  it("送信に失敗したら閉じず、一覧にも残す", async () => {
    const world = twoSessions();
    world.replies["approvals.answer"] = { ok: false, status: 409, reason: "version_mismatch" };
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await answers.approval();
    await reads("承認資料が変わりました");
    expect(tabs()).toEqual([keyOf("approval")]);
    expect(rows()).toHaveLength(OPEN.length);
    expect(toasts()).toEqual([]);
  });

  it("つながらない間に回答した承認は、つながって確定した後に閉じる", async () => {
    const world = answeringWorld();
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    // つながらない間も読めるよう、写しが端末に置かれるのを待つ
    for (const kind of ["approval", "approvals-list"]) await isKept(kind);
    const line = await goOffline();
    await answers.approval();
    await reads("オンラインになってから確定");
    expect(tabs()).toEqual([keyOf("approval")]);
    await line.back();
    await settle(() => expect(textOf(detail())).not.toContain("オンラインになってから確定"));
    // 送る列は、作り物のサーバーでなくダミーの mode の見本へ送るので、届いたことを世界にも書く
    world.calls.push({ name: "approvals.answer", item: {} });
    await closes(keyOf("approval"));
    await toastSays(MERGE_TITLE, "この端末から回答しました");
  });

  it("答えを渡せずに待ちへ戻ると、一覧に行が戻り、もう一度開いて答えられる", async () => {
    const { world, change } = changing();
    const version = Number(rowOf(IDS.approval)["version"]);
    let next = version;
    world.replies["approvals.answer"] = () => {
      change("approval", { ...answeredWith(), version: (next += 1) });
      return { ok: true, item: { approval_id: IDS.approval } };
    };
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await answers.approval();
    await settle(() => expect(tabs()).toEqual([]));
    change("approval", { version: (next += 1) });
    await received(() => expect(rows()).toHaveLength(OPEN.length));
    await openRow(keyOf("approval"), MERGE_TITLE);
    expect(tabs()).toEqual([keyOf("approval")]);
    await answers.approval();
    await settle(() => expect(tabs()).toEqual([]));
    await settle(() => expect(rows()).toHaveLength(OPEN.length - 1));
    expect(world.calls.filter(({ name }) => name === "approvals.answer")).toHaveLength(2);
  });
});

describe("ほかの所で済んだとき", () => {
  it.each([
    ["ほかの端末での回答", "question", answeredWith({ word: "reply", option: "足さない" }), "ほかの端末で回答が済みました ・ 選んだ選択肢: 足さない"],
    ["却下", "approval", answeredWith({ word: "request_changes", reason: "作り物の理由" }), "ほかの端末で回答が済みました ・ 却下"],
    ["取り下げ", "verification", { state: "canceled" }, "取り下げられました"],
  ] as const)("%s で一覧から消えた詳細を閉じ、結果を出す", async (_name, kind, over, result) => {
    const { world, change } = changing();
    await openList(world);
    await openRow(keyOf(kind), TITLES[kind]);
    change(kind, over);
    await closes(keyOf(kind));
    await toastSays(TITLES[kind], result);
    expect(toasts().join()).not.toContain("作り物の理由");
  });

  it("後ろのタブにある詳細も閉じ、見ている会話は動かさない", async () => {
    const { world, change } = changing();
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await press(kindTab("chat"));
    await at(FIRST);
    change("approval", answeredWith());
    await closes(keyOf("approval"));
    expect(url()).toBe(FIRST);
    await toastSays(MERGE_TITLE, "ほかの端末で回答が済みました");
  });

  it("システムメッセージの履歴に残り、押すと依頼の詳細を読め、勝手に閉じない", async () => {
    const { world, change } = changing();
    world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "message_history", on: true }] } };
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    change("approval", answeredWith());
    await closes(keyOf("approval"));
    await press(() => one('[data-part="open-messages"]'), ["click"]);
    const kept = () => one(`.nd-history-row[data-message="${keyOf("approval")}"]`);
    await settle(() => expect(textOf(kept())).toContain("ほかの端末で回答が済みました"));
    expect(textOf(kept())).toContain(MERGE_TITLE);
    await press(() => link("依頼を開く", kept()), ["click"]);
    await settle(() => expect(textOf(one("[data-answered]", detail()))).toContain("acme"));
    for (const _ of [1, 2, 3]) await receive();
    expect(tabs()).toEqual([keyOf("approval")]);
  });

  it("一覧に残っていても、開いたときに済んでいた依頼は閉じない", async () => {
    const { world, change } = changing();
    await openList(world);
    const listed = (world.replies["approvals.list"] as () => unknown)();
    const live = world.replies["approvals.list"];
    world.replies["approvals.list"] = listed;
    change("approval", answeredWith());
    await press(row(keyOf("approval")));
    await settle(() => expect(textOf(one("[data-answered]", detail()))).toContain("acme"));
    world.replies["approvals.list"] = live;
    await received(() => expect(rows()).toHaveLength(OPEN.length - 1));
    for (const _ of [1, 2, 3]) await receive();
    expect(tabs()).toEqual([keyOf("approval")]);
    expect(toasts()).toEqual([]);
  });

  it("書きかけの文があれば閉じず、済んだことを出して文を残す", async () => {
    const { world, change } = changing();
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await on(() => button("却下", detail())).click();
    await on(() => field("理由", detail())).fill("書きかけの理由");
    change("approval", answeredWith());
    await received(() => expect(rows()).toHaveLength(OPEN.length - 1));
    await toastSays(MERGE_TITLE, "ほかの端末で回答が済みました", "書きかけの文が残っているので、詳細は閉じていません");
    await received(() => expect(textOf(one('[data-part="kept-text"] .nd-plain', detail()))).toBe("書きかけの理由"));
    expect(tabs()).toEqual([keyOf("approval")]);
  });

  it("ページを読み直した後、まだ見ていないタブに書きかけの文が残っていても閉じない", async () => {
    const { world, change } = changing();
    // 書きかけは持ち主ごとに置く。ダミーの mode では、起動の本人と認証の本人の ID が違うので、そろえる
    const same = { self: { id: DUMMY_SESSION.userId } };
    await openList(world, same);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await on(() => button("却下", detail())).click();
    await on(() => field("理由", detail())).fill("書きかけの理由");
    await press(kindTab("chat"));
    await at(FIRST);
    await openWorld(FIRST, world, same);
    await settle(() => expect(rows()).toHaveLength(OPEN.length));
    change("approval", answeredWith());
    await received(() => expect(rows()).toHaveLength(OPEN.length - 1));
    await toastSays("書きかけの文が残っているので、詳細は閉じていません");
    await press(tab(keyOf("approval")));
    await settle(() => expect(textOf(one('[data-part="kept-text"] .nd-plain', detail()))).toBe("書きかけの理由"));
  });
});

describe("一覧の今の値が分からない間", () => {
  it("消えた依頼の結果を読めなければ閉じず、読めたら閉じる", async () => {
    const { world, change } = changing();
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await press(kindTab("chat"));
    const get = world.replies["approvals.get"];
    world.replies["approvals.get"] = { ok: false, status: 503, reason: "unavailable" };
    change("approval", answeredWith());
    await received(() => expect(rows()).toHaveLength(OPEN.length - 1));
    for (const _ of [1, 2, 3]) await receive();
    expect(tabs()).toEqual([keyOf("approval")]);
    expect(toasts()).toEqual([]);
    world.replies["approvals.get"] = get;
    await press(tab(keyOf("approval")));
    await closes(keyOf("approval"));
  });

  it("一覧を読めなければ閉じない", async () => {
    const { world } = changing();
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    world.replies["approvals.list"] = { ok: false, status: 503, reason: "unavailable" };
    world.replies["local_sessions.list"] = { ok: false, status: 503, reason: "unavailable" };
    for (const _ of [1, 2, 3]) await receive();
    expect(tabs()).toEqual([keyOf("approval")]);
    expect(toasts()).toEqual([]);
  });

  it("オフラインの間は閉じず、つながった後に閉じる", async () => {
    const { world, change } = changing();
    await openList(world);
    await openRow(keyOf("approval"), MERGE_TITLE);
    const line = await goOffline();
    change("approval", answeredWith());
    for (const _ of [1, 2, 3]) await receive();
    expect(tabs()).toEqual([keyOf("approval")]);
    expect(toasts()).toEqual([]);
    await line.back();
    await closes(keyOf("approval"));
  });
});

describe("会話の中で待つもの", () => {
  const input = { questions: [{ question: "どちらにしますか", header: "案", multiSelect: false, options: [{ label: "案 A" }, { label: "案 B" }] }] };
  const QUESTION_ID = `${localQuestionDigest(localQuestionsOf(input))}-1767000000000`;
  const SESSION = FIRST.replace(/^\/m\/(.+)\/c\/(.+)\/sessions\/(.+)$/, "$1/$2/$3");

  /** 1 つ目の会話が待つ世界 */
  function waiting(over: Row): LocalWorld {
    const world = twoSessions();
    world.session = { ...world.session, ...over };
    const lines = newWorld();
    pushLines(lines, [humanLine(1), JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:00.000Z", message: { id: "msg-1", role: "assistant", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input }] } })]);
    world.chunksOf["organizer-1"] = lines.chunks;
    return world;
  }
  const rest = { state: { kind: "waiting", at: "2026-01-02T00:00:00.000Z" }, open_questions: [] };
  const questioning = () => waiting({ state: { kind: "asking", at: "2026-01-02T00:00:00.000Z" }, open_questions: [QUESTION_ID] });

  it("質問が一覧から消えたら詳細を閉じ、質問の文と、待ちが終わったことを出す。履歴には質問の文を残さず、会話へのリンクを出す", async () => {
    const world = questioning();
    world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "message_history", on: true }] } };
    await openList(world);
    const key = `question:${SESSION}`;
    await openRow(key, "どちらにしますか");
    world.session = { ...world.session, ...rest };
    await closes(key);
    await toastSays("どちらにしますか", "もう回答や対処を待っていません", "会話を開く");
    await press(() => one('[data-part="open-messages"]'), ["click"]);
    const kept = () => one(`.nd-history-row[data-message="${key}"]`);
    await settle(() => expect(textOf(kept())).toContain("Claude からの質問"));
    expect(textOf(kept())).not.toContain("どちらにしますか");
    expect(link("会話を開く", kept())).toBeTruthy();
  });

  it("質問に書きかけの文があれば閉じない", async () => {
    const world = questioning();
    await openList(world);
    const key = `question:${SESSION}`;
    await openRow(key, "どちらにしますか");
    await on(() => one('.nd-question-card input:not([type="radio"])', detail())).fill("書きかけの文");
    world.session = { ...world.session, ...rest };
    await received(() => expect(rows()).toHaveLength(OPEN.length));
    await toastSays("書きかけの文が残っているので、詳細は閉じていません");
    expect(tabs()).toEqual([key]);
    expect(textOf(one('[data-part="kept-text"] .nd-plain', detail()))).toBe("書きかけの文");
  });

  it.each([
    ["期限が過ぎた", 60_000, "期限が切れました"],
    ["期限の前に消えた", 600_000, "もう回答や対処を待っていません"],
  ])("ブラウザーでの承認が%sら閉じる", async (_name, leftMs, result) => {
    const now = Date.parse("2026-01-02T03:04:05.000Z");
    const approval = { command: "gh auth login", url: "https://github.com/login/device", code: "ACME-0000", expires_at: new Date(now + leftMs).toISOString(), since: new Date(now).toISOString() };
    const world = waiting({ state: { kind: "waiting", at: new Date(now).toISOString(), browser_approval: approval }, open_questions: [] });
    await openList(world);
    const key = `browser:${SESSION}/ACME-0000`;
    await openRow(key, "ACME-0000");
    if (result === "期限が切れました") sessionStorage.setItem("nd.dummy.clockOffsetMs", String(leftMs + 1));
    else world.session = { ...world.session, ...rest };
    await closes(key);
    await toastSays("gh auth login", result);
  });
});

describe("狭い幅", () => {
  it("640 px 未満では、一覧へ戻り、フォーカスを本文に置いて、結果を出す", async () => {
    widen(360);
    await openWorld(itemUrl(keyOf("approval")), answeringWorld());
    await settle(() => void button("承認", detail()));
    await on(() => button("承認", detail())).click();
    await at("/approvals");
    expect(all('[data-part="detail"]')).toEqual([]);
    expect(all(`[data-row="${IDS.approval}"]`)).toEqual([]);
    await settle(() => expect(document.activeElement).toBe(one("main")));
    await toastSays(MERGE_TITLE, "この端末から回答しました ・ 承認");
  });

  it("640 px 未満で、通知の URL から直に開いた詳細で回答しても、一覧へ戻り、結果を出す", async () => {
    widen(360);
    await openWorld(`/p/${rowOf(IDS.approval)["project_id"]}/approvals/${IDS.approval}`, answeringWorld());
    await settle(() => void button("承認", one("main")));
    await on(() => button("承認", one("main"))).click();
    await at("/approvals");
    expect(all(`[data-row="${IDS.approval}"]`)).toEqual([]);
    await toastSays(MERGE_TITLE, "この端末から回答しました ・ 承認");
  });

  it("640 px 以上の狭い幅では、同じペインの、依頼でないタブへ移る", async () => {
    widen(768);
    await openList(answeringWorld());
    await doublePress(row(keyOf("question")));
    await reads(TITLES.question);
    await openRow(keyOf("approval"), MERGE_TITLE);
    await on(() => button("承認", detail())).click();
    await settle(() => expect(tabs()).toEqual([keyOf("question")]));
    await at(FIRST);
    await talks("発言 1");
  });
});
