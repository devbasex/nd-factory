import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushLines, sessionRow } from "../e2e/support/local-server.ts";
import { all, button, link, on, one, textOf } from "./support/app-dom.ts";
import { widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, receive, received, settle } from "./support/whole-app.tsx";

// 最初の 1 件の案内（docs/nd-factory/first-guide.md の「最初の 1 件の案内」）を、フロントの全体を描いて確かめる。
// 段の判定の分かれ道は packages/core の first-guide のテスト、案内の行を作る条件は apps/api の first-guides のテストが見る

type Row = Record<string, unknown>;
const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const MACHINE = String(machineRow()["machine_id"]);
const [SES, OTHER, TEAM, PROJECT] = [id("ses", "e410"), id("ses", "e411"), id("team", "a001"), id("prj", "a101")];
const AT = "2026-01-02T23:00:00.000Z";
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;

// nd ランタイムが既定のブランチから読んだ値
const BARE = { ndf: false, branches: [], github_login: "octocat", approval_elsewhere: false };
const SET_UP = { ...BARE, ndf: true };
const DECIDED = { ...SET_UP, phase: "initial" };
const TASK = { project_id: PROJECT, repository: "acme/web", number: 12, tracker: null, pr: 15, started_at: AT, finished_at: null };
const FRESH = { closed: false, task: null, seen_at: null, created_at: AT };
const issue = (number: number, title: string): Row => ({ project_id: PROJECT, repository: "acme/web", issue: `acme/web#${number}`, number, title, url: `https://github.com/acme/web/issues/${number}`, author: null, milestone: null, rank: null, updated_at: AT });
const pull = (over: Row): Row => ({ change_id: id("nsc", "e601"), repository: "acme/web", changes: [], prepare: true, state: "open", number: 1, conflicts: [], problem: null, text: "", created_at: AT, updated_at: AT, ...over });
const container = (facts: Row | null, over: Row = {}): Row => ({
  machine_id: MACHINE, session_id: SES, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: facts,
  continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: AT, updated_at: AT, ...over,
});
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);

type Given = { guide?: Row | null; facts?: Row | null; said?: boolean; flag?: boolean; reads?: boolean; replies?: Row };
/** 案内の行を API と同じく書き換える世界。flag を渡さなければ、個別に設定していない環境で API が返す値（定義の既定値）にする */
function worldOf({ guide = FRESH, facts = BARE, said = false, flag = FEATURE_FLAGS.first_guide.defaultValue, reads = true, replies = {} }: Given = {}): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", last_chunk_at: new Date().toISOString() }) });
  let held = guide;
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([{ repo_id: id("repo", "a201"), project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: AT, doc_branch: null, doc_paths: ["docs"] }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "local_inputs.list": listOf([]),
    "local_inputs.create": { ok: true, item: { input_id: id("inp", "e901"), state: "pending" } },
    "session_containers.list": listOf([container(facts)]),
    "ndf_setting_changes.get": { ok: true, item: { machine_id: MACHINE, repository_writable: true, user_values: [], user_problems: [], changes: [], pulls: [pull({})] } },
    "first_guides.get": () => ({ ok: true, item: { guide: held, reads_default_branch: reads } }),
    "first_guides.update": (item: Row) => {
      held = "closed" in item ? { ...held, closed: item["closed"] } : { ...held, seen_at: AT };
      return { ok: true, item: { guide: held } };
    },
    "feature_flags.get": { ok: true, item: { flags: [{ name: "first_guide", on: flag }] } },
    ...replies,
  };
  if (said) pushLines(world, [humanLine(1)]);
  return world;
}
const open = async (world: LocalWorld) => {
  await openWorld(TALK, world, { samples: false });
  return world;
};

const views = () => all("[data-guide-step]").map((e) => e.dataset["view"]);
const step = (name: string) => () => one(`[data-guide-step="${name}"]`);
const bar = () => one('[data-part="first-guide-bar"]');
const viewsAre = (...expected: string[]) => settle(() => expect(views()).toEqual(expected));
const press = (find: () => HTMLElement) => on(find).click();
const composer = () => (one(".nd-composer textarea") as HTMLTextAreaElement).value;
const menuItems = async () => {
  await press(() => button(/操作$/, one(".nd-local-head")));
  return all(".nd-menu-panel [data-menu-item]", one(".nd-local-head")).map(textOf);
};
const suggestions = () => all("[data-suggestion]").map((e) => e.dataset["suggestion"]);

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  // 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
  await open(worldOf());
  await until(() => void one("[data-guide-step]"), 50_000);
  await closeApp();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("4 つの段の一覧", () => {
  it("発言の前は開いた形で、済んだ段と次の段を出す。次にすることは 1 つだけで、設定が入るまで後の段は押せない", async () => {
    await open(worldOf());
    await viewsAre("next", "later", "later", "later");
    await settle(() => expect(link("Pull Request #1 を開く", step("setup")()).getAttribute("href")).toBe("https://github.com/acme/web/pull/1"));
    expect(all("button, a", step("approval")())).toEqual([]);
    expect(all("button, a", step("task")())).toEqual([]);
    expect(all('[aria-current="step"]', one('[data-part="first-guide"]'))).toHaveLength(1);
  });

  it("発言の前は、入力欄の高さが変わっても末尾へ送らず、案内を先頭から見せる。閉じた人の会話では、今までどおり末尾へ送る", async () => {
    const resized: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {
      readonly call: (entries: unknown[]) => void;
      constructor(call: (entries: unknown[]) => void) {
        this.call = call;
      }
      observe(element: Element) {
        if (element.querySelector(".nd-composer") !== null) resized.push(() => this.call([]));
      }
      unobserve() {}
      disconnect() {}
    });
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const toEnd = () => scrolled.mock.calls.filter(([to]) => typeof to === "object" && to.block === "end").length;
    const resize = () => settle(() => {
      expect(resized.length).toBeGreaterThan(0);
      for (const call of resized) call();
    });
    await open(worldOf());
    await viewsAre("next", "later", "later", "later");
    scrolled.mockClear();
    await resize();
    expect(toEnd()).toBe(0);
    await closeApp();
    resized.length = 0;
    await open(worldOf({ guide: { ...FRESH, closed: true } }));
    await settle(() => expect(suggestions()).toEqual(["ndfMissing"]));
    scrolled.mockClear();
    await resize();
    expect(toEnd()).toBeGreaterThan(0);
  });

  it("案内の返事が遅れて届いても、現れた案内の先頭まで送る", async () => {
    const shown: unknown[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, to) {
      if (this.getAttribute("data-part") === "first-guide") shown.push(to);
    });
    let arrive = () => {};
    const late = new Promise<void>((resolve) => void (arrive = resolve));
    await open(worldOf({ replies: { "first_guides.get": () => late.then(() => ({ ok: true, item: { guide: FRESH, reads_default_branch: true } })) } }));
    await settle(() => expect(suggestions()).toEqual(["ndfMissing"]));
    expect(shown).toEqual([]);
    arrive();
    await viewsAre("next", "later", "later", "later");
    expect(shown).toEqual([{ block: "start" }]);
  });

  it("発言した後は 1 行に畳み、済んだ数と次の段を出す。開くと同じ 4 つの段が出て、畳める", async () => {
    await open(worldOf({ facts: DECIDED, said: true }));
    await settle(() => expect(textOf(bar())).toContain("2 / 4 完了・次は「小さい 1 件を任せる」"));
    expect(views()).toEqual([]);
    await press(() => button("開く", bar()));
    await viewsAre("done", "done", "next", "later");
    await press(() => button("畳む"));
    await settle(() => expect(textOf(bar())).toContain("2 / 4 完了"));
  });

  it.each([
    ["用意している途中", [pull({ state: "handed", number: null })], "preparing"],
    ["マージした直後", [pull({ state: "merged" })], "applied"],
    ["閉じられた", [pull({ state: "closed" })], "missing"],
    ["用意の記録が無い", [], "missing"],
  ])("設定の Pull Request が%sなら、そう書く", async (_name, pulls, view) => {
    await open(worldOf({ replies: { "ndf_setting_changes.get": { ok: true, item: { machine_id: MACHINE, repository_writable: true, user_values: [], user_problems: [], changes: [], pulls } } } }));
    await settle(() => expect(one('[data-part="setup-pull"]').dataset["pull"]).toBe(view));
    if (view !== "missing") return;
    await press(() => button("NDF をセットアップする", step("setup")()));
    await settle(() => expect(composer()).toContain("NDF をセットアップしてください"));
  });
});

describe("承認の範囲を決める段", () => {
  const START = { facts: { ...SET_UP, phase_recommended: "initial" } };

  it("選ぶ前に、3 つの範囲の承認する所を文で出し、勧める範囲に印を付ける。ここまで会話へ何も送らない", async () => {
    const world = await open(worldOf(START));
    await viewsAre("done", "next", "later", "later");
    const texts = all("[data-phase]", step("approval")()).map(textOf);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toContain("リリースの前に、あなたの承認を求めないことがあります");
    expect(texts[0]).toContain("おすすめ");
    expect(texts[1]).toContain("Issue ごとにあなたが承認します");
    expect(texts[2]).toContain("承認する所は「立ち上げ」と同じです");
    expect(textOf(step("approval")())).toContain("どの範囲でも、新しい機能の要求や設計の承認は求めることがあります");
    expect(sent(world, "local_inputs.create")).toEqual([]);
  });

  it("選んで進めても会話へ頼むだけで「済み」にならず、既定のブランチの値が変わると「済み」になる", async () => {
    const world = await open(worldOf(START));
    await press(() => one('[data-phase="early"]'));
    await viewsAre("done", "next", "later", "later");
    expect(sent(world, "local_inputs.create")).toEqual([]);
    await press(() => button("「立ち上げ」で進める"));
    await settle(() => expect(sent(world, "local_inputs.create")).toHaveLength(1));
    expect(JSON.stringify(sent(world, "local_inputs.create"))).toContain("phase を early");
    expect(world.calls.filter(({ name }) => name.startsWith("ndf_setting") && name !== "ndf_setting_changes.get")).toEqual([]);
    await settle(() => expect(textOf(bar())).toContain("1 / 4 完了・次は「承認の範囲を決める」"));

    world.replies["session_containers.list"] = listOf([container({ ...SET_UP, phase: "early" })]);
    await received(() => expect(textOf(bar())).toContain("2 / 4 完了・次は「小さい 1 件を任せる」"));
    await press(() => button("開く", bar()));
    await settle(() => expect(textOf(step("approval")())).toContain("立ち上げ"));
  });

  it("勧める値が届いていなければ、どれも選ばずに 3 つを並べ、選ぶまで進めるボタンを出さない", async () => {
    await open(worldOf({ facts: SET_UP }));
    await settle(() => expect(all('[data-phase][aria-pressed="false"]')).toHaveLength(3));
    expect(textOf(step("approval")())).not.toContain("おすすめ");
    expect(all("button", step("approval")()).filter((e) => textOf(e).endsWith("で進める"))).toEqual([]);
  });

  it("頼んだ後に AI が挙げた Pull Request がマージされるまで、マージ待ちとそのリンクを出す", async () => {
    const world = worldOf(START);
    const prompt = "このリポジトリの承認の範囲を「初期開発」（.ndf/project.json の phase を initial）にしたいです。NDF の手順で確認の質問を出して、回答したら設定を変更する Pull Request を作ってください。";
    const time = "2026-01-02T00:00:00.000Z";
    pushLines(world, [
      JSON.stringify({ type: "user", uuid: "u-1", timestamp: time, message: { role: "user", content: prompt } }),
      JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: time, message: { id: "m-1", model: "claude", role: "assistant", content: [{ type: "text", text: "https://github.com/acme/web/pull/7 を作りました。" }] } }),
    ]);
    await open(world);
    await press(() => button("開く", bar()));
    await settle(() => expect(link("Pull Request #7 を開く", step("approval")()).getAttribute("href")).toBe("https://github.com/acme/web/pull/7"));
    expect(textOf(step("approval")())).toContain("マージを待っています");
    expect(views()[1]).toBe("next");
  });

  it("「あとで決める」で 1 件を任せる段へ進み、開き直しても覚えている。済みにはしない", async () => {
    const world = await open(worldOf(START));
    await press(() => button("あとで決める"));
    await viewsAre("done", "put_off", "next", "later");
    await open(world);
    await viewsAre("done", "put_off", "next", "later");
    await press(() => button("承認の範囲を決める"));
    await viewsAre("done", "next", "later", "later");
  });
});

describe("小さい 1 件を任せる段", () => {
  const picks = (item: Row) => listOf(item["assignee"] === "octocat" ? [issue(12, "ボタンの文言")] : [issue(9, "README の誤り"), issue(7, "並び順"), issue(5, "4 件目")]);

  it("担当の Issue を先に 3 件まで並べ、選ぶと 1 件だけを進める文が入力欄に入る。順番の案は勧めず、送らない", async () => {
    const world = await open(worldOf({ facts: DECIDED, replies: { "issue_candidates.list": picks } }));
    await settle(() => expect(all("[data-issue]").map((e) => e.dataset["issue"])).toEqual(["12", "9", "7"]));
    expect(textOf(step("task")())).toContain("1 件だけ選んで進めます");
    expect(textOf(one("main"))).not.toContain("順番の案");
    await press(() => one('[data-issue="12"]'));
    await settle(() => expect(composer()).toBe("NDF で Issue #12 だけを進めてください。ほかの Issue は計画に入れないでください。"));
    expect(sent(world, "local_inputs.create")).toEqual([]);
  });

  it("開いている Issue が無ければ、直したいことを書く欄を出す", async () => {
    await open(worldOf({ facts: DECIDED }));
    await settle(() => expect(all('[data-part="own-task"] input')).toHaveLength(1));
    expect(textOf(step("task")())).toContain("開いている Issue がありません");
  });

  it("任せた 1 件が進んでいれば、その様子と進捗への道を出す。キューに無ければ、進んでいるとも言わない", async () => {
    const run = { repo: "web", github: "acme/web", issue: 12, title: "ボタンの文言", result: "running", step: null, reason: null, pr: null, usd: 0, started_at: AT, updated_at: AT, steps: null };
    const row = { machine_id: MACHINE, session_id: SES, received_at: AT, queue: { state: null, reason: null, concurrency: 1, running: 1, items: [], runs: [run] } };
    const world = worldOf({ guide: { ...FRESH, task: { ...TASK, pr: null } }, facts: DECIDED, replies: { "session_queues.list": listOf([row]) } });
    await open(world);
    await viewsAre("done", "done", "running", "later");
    expect(link("進捗を見る", step("task")()).getAttribute("href")).toContain("issue=12");

    world.replies["session_queues.list"] = listOf([]);
    await closeApp();
    await open(world);
    await viewsAre("done", "done", "unknown", "later");
  });

  it("別のリポジトリの 1 件を任せた人の会話には出さない", async () => {
    const world = await open(worldOf({ guide: { ...FRESH, task: { ...TASK, repository: "acme/api" } }, facts: DECIDED }));
    await settle(() => expect(sent(world, "first_guides.get")).not.toEqual([]));
    await settle(() => expect(suggestions()).not.toEqual([]));
    expect(all('[data-part^="first-guide"]')).toEqual([]);
  });
});

describe("結果を見る段", () => {
  it("実行の記録が無くても Pull Request を開け、見ると 4 つとも済んで、次の 1 件と順番の案を出す", async () => {
    const world = await open(worldOf({ guide: { ...FRESH, task: { ...TASK, finished_at: AT } }, facts: DECIDED }));
    await viewsAre("done", "done", "done", "next");
    const result = () => link("結果を見る", step("result")());
    expect(result().getAttribute("href")).toBe("https://github.com/acme/web/pull/15");
    await press(result);
    await settle(() => expect(textOf(one('[data-part="first-guide"]'))).toContain("最初の 1 件が終わりました"));
    expect(sent(world, "first_guides.update")).toEqual([{ seen: true }]);
    await press(() => button("順番の案を頼む"));
    await settle(() => expect(composer()).toContain("順番の案"));
    await press(() => button("閉じる", one('[data-part="first-guide"]')));
    await settle(() => expect(all('[data-part^="first-guide"]')).toEqual([]));
    expect((await menuItems()).join()).not.toContain("最初の 1 件の案内を開く");
  });
});

describe("閉じる・開き直す", () => {
  it("閉じると「⋯」から開き直せ、別の端末で開いても、済んだ段と次の段は変わらない", async () => {
    const world = await open(worldOf({ facts: SET_UP }));
    await viewsAre("done", "next", "later", "later");
    await press(() => button("閉じる", one('[data-part="first-guide"]')));
    await settle(() => expect(all('[data-part^="first-guide"]')).toEqual([]));
    // 別の端末
    await closeApp();
    localStorage.clear();
    await open(world);
    await settle(() => expect(suggestions()).not.toEqual([]));
    expect(all('[data-part^="first-guide"]')).toEqual([]);
    expect(await menuItems()).toContain("最初の 1 件の案内を開く（1 / 4 完了）");
    await press(() => button("最初の 1 件の案内を開く（1 / 4 完了）"));
    await viewsAre("done", "next", "later", "later");
    expect(sent(world, "first_guides.update")).toEqual([{ closed: true }, { closed: false }]);
  });
});

describe("読めないとき", () => {
  it("既定のブランチを読めていない段は「分かりません」と出し、済んだとも、次にすることとも出さない", async () => {
    await open(worldOf({ facts: { ndf: true, branches: [] } }));
    await viewsAre("unknown", "unknown", "later", "later");
    expect(textOf(step("setup")())).toContain("分かりません");
    expect(textOf(step("setup")())).not.toContain("完了");
    expect(textOf(one('[data-part="first-guide"] h2'))).toContain("0 / 4 完了");
    expect(all('[aria-current="step"]', one('[data-part="first-guide"]'))).toEqual([]);
  });

  it("PC がオフラインなら、その理由と、接続を確かめる道を出す", async () => {
    const world = worldOf({ facts: null });
    world.machine = machineRow({ state: "offline" });
    await open(world);
    await settle(() => expect(textOf(one('[data-part="first-guide"], [data-part="first-guide-bar"]'))).toContain("分かりません"));
    if (all('[data-part="first-guide-bar"]').length > 0) await press(() => button("開く", bar()));
    await settle(() => expect(textOf(step("setup")())).toContain("PC がオフライン"));
    expect(all('[data-machine-fix="offline"]', step("setup")())).toHaveLength(1);
  });

  it("前の nd ランタイムでは、承認の範囲だけを「分かりません」にして更新を勧め、1 件を任せる段へ進める", async () => {
    await open(worldOf({ facts: { ndf: true, branches: [] }, reads: false }));
    await viewsAre("done", "unknown", "next", "later");
    expect(textOf(step("approval")())).toContain("nd ランタイムを更新すると分かります");
  });
});

describe("開始のページの勧めとの重なり", () => {
  it.each([
    ["NDF をセットアップする", { facts: BARE }, "ndfMissing"],
    ["Issue の開発を始める", { facts: SET_UP, replies: { "issue_candidates.list": (item: Row) => listOf(item["assignee"] === "octocat" ? [issue(12, "a")] : [issue(9, "b")]) } }, "openIssues"],
    ["棚卸し", { facts: SET_UP, replies: { "issue_candidates.list": (item: Row) => listOf(item["assignee"] === "octocat" ? [] : [issue(9, "b")]) } }, "unassigned"],
    ["作りたいものを相談する", { facts: SET_UP }, "noIssues"],
  ] as const)("「%s」は、案内が開いている間は出ず、閉じると出る", async (_title, given, kind) => {
    await open(worldOf(given as Given));
    await settle(() => expect(one('[data-part="start"]').dataset["situation"]).toBe(kind));
    await settle(() => expect(all('[data-part="first-guide"]')).toHaveLength(1));
    expect(suggestions()).toEqual([]);
    await press(() => button("閉じる", one('[data-part="first-guide"]')));
    await settle(() => expect(suggestions()).toContain(kind));
  });

  it.each([
    ["前のセッションの続き", [container(BARE, { continue_from: { session_id: OTHER, name: "organizer-acme" } })], "continued"],
    ["動いているセッションへの案内", [container(BARE), container(BARE, { session_id: OTHER })], "runningElsewhere"],
    ["停止中のセッションへの案内", [container(BARE), container(BARE, { session_id: OTHER, state: "stopped" })], "stopped"],
  ])("%sは、案内が開いていても残る", async (_name, rows, kind) => {
    await open(worldOf({ replies: { "session_containers.list": listOf(rows) } }));
    await settle(() => expect(all('[data-part="first-guide"]')).toHaveLength(1));
    await settle(() => expect(suggestions()).toEqual([kind]));
  });
});

describe("出す人", () => {
  it("案内の記録が無い人の会話には、案内も「⋯」の項目も出ず、読み直しもしない", async () => {
    const world = await open(worldOf({ guide: null }));
    await settle(() => expect(suggestions()).toEqual(["ndfMissing"]));
    await settle(() => expect(sent(world, "first_guides.get")).toHaveLength(1));
    await receive();
    expect(sent(world, "first_guides.get")).toHaveLength(1);
    expect(all('[data-part^="first-guide"]')).toEqual([]);
    expect((await menuItems()).join()).not.toContain("最初の 1 件の案内");
  });

  it("トグルを個別に設定していない環境では、既定が On なので出る", async () => {
    expect(FEATURE_FLAGS.first_guide.defaultValue).toBe(true);
    await open(worldOf());
    await viewsAre("next", "later", "later", "later");
  });

  it("トグルを Off にすると、案内を読まず、出さない", async () => {
    const world = await open(worldOf({ flag: false }));
    await settle(() => expect(suggestions()).toEqual(["ndfMissing"]));
    expect(sent(world, "first_guides.get")).toEqual([]);
    expect(all('[data-part^="first-guide"]')).toEqual([]);
  });
});
