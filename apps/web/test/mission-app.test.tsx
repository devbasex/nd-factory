import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld, pushLines, sessionRow } from "../e2e/support/local-server.ts";
import { homeWorld, MACHINE, missionRow, missionTalk, missionWorld, publicationRow, requestRow, requestsWorld, SESSION, SOLO, TALK, talkBegins, THEMES, WORK } from "../e2e/support/mission-world.ts";
import { all, button, dialog, field, link, named, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { at, choose, closeTab, panes, press, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, received, settle } from "./support/whole-app.tsx";

// ミッションのセッションの開始・開始のページ・「シナリオ」・テーマのページ（#1596・#2771）と、GitHub への書き込みの依頼（#1597）と、ndf-home の変更と解除（#2126）を、
// フロントの全体を描いて確かめる。部品ごとの分かれ道は new-session-screens・mission-scenarios・github-requests・work-screens のテスト、
// はみ出し・行の高さ・GitHub との行き来は e2e（mission-pages・github-requests・ndf-home の spec）が見る

type Row = Record<string, unknown>;
const DETAIL = themesGetDoc.normal[0]!.item;
const [FIRST, SECOND] = THEMES.items[0]!.themes;
const NEXT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f3";
const CONTINUE = (theme: { name: string; path: string }) => `テーマ「${theme.name}」（${theme.path}）の続きを考えます。theme.md と同じフォルダの文書を読んでから始めてください`;
const SETUP = { machine_id: MACHINE, container_id: SESSION, question_id: null, answers: ["/nd-factory:setup"], feature: "mission_scenarios" };

const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const shows = (find: () => HTMLElement, text: string) => settle(() => expect(textOf(find())).toContain(text));
const composer = () => one(".nd-composer textarea") as HTMLTextAreaElement;
const composerIs = (text: string) => settle(() => expect(composer().value).toBe(text));
const start = () => one('[data-part="mission-start"]');
const scenarios = () => one('.nd-panel[data-panel="scenarios"]');
const tabs = (id: string) => all(`[data-layout-panel="${id}"]`);
const tab = (id: string) => () => one(`[data-layout-panel="${id}"]`);
const setupRow = () => one('[data-mission-scenario="setup"] > button', scenarios()) as HTMLButtonElement;
/** 見出しの「⋯」から、項目を押す */
async function fromMenu(name: string): Promise<void> {
  await press(() => one(".nd-head-menu .nd-menu-button"), ["click"]);
  await press(() => button(name, one(".nd-head-menu")), ["click"]);
}
async function openTalk(world: LocalWorld, path = TALK): Promise<LocalWorld> {
  await openWorld(path, world, { samples: false });
  await settle(() => void composer());
  return world;
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(TALK, missionWorld(), { samples: false });
  await until(() => void start(), 50_000);
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ミッションのセッションを始める", () => {
  it("「新しいセッション」のミッションモードは、名前と PC だけを送って始め、1 つ目が動いていても、知らせを出さずに 2 つ目を始められる", async () => {
    const SECOND_SESSION = SESSION.replace("e431", "e432");
    const world = homeWorld();
    world.replies["session_containers.list"] = listOf([]);
    world.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map((kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-02T23:59:00.000Z", running_sessions: 0, unused: [], logins: [] } };
    world.replies["consultations.create"] = () => ({ ok: true, item: { session_id: sent(world, "consultations.create").length === 1 ? SESSION : SECOND_SESSION, state: "preparing" } });
    await openWorld("/", world, { samples: false });
    const begin = async (name: string, ...rows: Row[]) => {
      await press(() => button("新しいセッション", one(".nd-sessions")), ["click"]);
      await press(() => button("ミッションモード（リポジトリ外の作業）", dialog()), ["click"]);
      await settle(() => expect((field("PC", dialog()) as HTMLSelectElement).value).toBe(MACHINE));
      expect(all('[data-part="existing-session"], [data-part="repository"]', dialog())).toEqual([]);
      await on(() => field("セッションの名前", dialog())).fill(name);
      world.replies["session_containers.list"] = listOf(rows);
      await on(() => button("開始", dialog())).click();
    };
    const first = missionRow({ state: "preparing", step: "image" });
    await begin("来期の方針", first);
    await at(`/m/${MACHINE}/c/${SESSION}/sessions/${SESSION}`);
    await begin("採用の計画", missionRow(), { ...first, session_id: SECOND_SESSION, name: "採用の計画" });
    await at(`/m/${MACHINE}/c/${SECOND_SESSION}/sessions/${SECOND_SESSION}`);
    const calls = sent(world, "consultations.create");
    expect(calls).toMatchObject([{ project_id: WORK, machine_id: MACHINE, name: "来期の方針" }, { project_id: WORK, machine_id: MACHINE, name: "採用の計画" }]);
    for (const call of calls) expect(Object.keys(call)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(theme_id|web)$/)]));
    expect(sent(world, "session_containers.create")).toEqual([]);
    await settle(() => expect(textOf(one(".nd-sessions"))).toMatch(/来期の方針.*採用の計画|採用の計画.*来期の方針/));
  });

  it.each([
    ["runtime_outdated", "update"],
    ["containers_unavailable", "connect"],
    ["repo_not_in_project", "register"],
  ])("ダイアログから始めた相談を %s で断られたら、理由と次の一手（%s）を出し、書いた名前を残して、押すまで送り直さない（#3656）", async (reason, next) => {
    const world = homeWorld();
    world.replies["session_containers.list"] = listOf([]);
    world.replies["consultations.create"] = { ok: false, status: 409, reason };
    await openWorld("/", world, { samples: false });
    await press(() => button("新しいセッション", one(".nd-sessions")), ["click"]);
    await press(() => button("ミッションモード（リポジトリ外の作業）", dialog()), ["click"]);
    await settle(() => expect((field("PC", dialog()) as HTMLSelectElement).value).toBe(MACHINE));
    await on(() => field("セッションの名前", dialog())).fill("来期の方針");
    await on(() => button("開始", dialog())).click();
    await settle(() => expect(one('[data-part="refusal-next"]', dialog()).dataset["next"]).toBe(next));
    expect((field("セッションの名前", dialog()) as HTMLInputElement).value).toBe("来期の方針");
    expect(sent(world, "consultations.create")).toHaveLength(1);
    await on(() => button("同じ内容でもう一度", dialog())).click();
    await settle(() => expect(sent(world, "consultations.create")).toHaveLength(2));
    expect(sent(world, "consultations.create")[1]).toMatchObject({ project_id: WORK, name: "来期の方針" });
  });

  it("使える PC が無いと、テーマのページは始めるボタンを押せなくし、PC ごとの理由と直すページを出す（#3656）", async () => {
    const world = homeWorld();
    world.machine = { ...world.machine, state: "offline" };
    await openWorld(`/p/${WORK}/themes/${DETAIL.theme_id}`, world, { samples: false });
    await settle(() => expect((one('[data-part="mission-machine"] [data-machine-fix="offline"]') as HTMLAnchorElement).target).toBe("_blank"));
    expect((button("このテーマで続ける", one("main")) as HTMLButtonElement).disabled).toBe(true);
  });

  it("テーマのページの「このテーマで続ける」で始めると、会話ができたときに、続きを頼む文が入力欄に入り、送らない", async () => {
    const world = homeWorld();
    world.replies["consultations.create"] = { ok: true, item: { session_id: SESSION, state: "preparing" } };
    await openWorld(`/p/${WORK}/themes/${DETAIL.theme_id}`, world, { samples: false });
    await shows(() => one('main [data-section="aim"]'), "製品を良くする提案");
    // 文書を読む所だけで、相談・材料・伝える操作は無い
    expect(textOf(one("main"))).not.toMatch(/文書に書く|既存のプロジェクトへ伝える|新しいプロジェクトにする|説明の資料にする|材料を追加|Web/);
    world.replies["session_containers.list"] = listOf([missionRow({ state: "preparing", step: "image", name: DETAIL.name })]);
    await on(() => button("このテーマで続ける", one("main"))).click();
    await at(`/m/${MACHINE}/c/${SESSION}/sessions/${SESSION}`);
    const calls = sent(world, "consultations.create");
    expect(calls).toEqual([expect.objectContaining({ project_id: WORK, machine_id: MACHINE, name: DETAIL.name })]);
    expect([calls[0]!["theme_id"], calls[0]!["web"]]).toEqual([undefined, undefined]);
    talkBegins(world);
    await received(() => expect(url()).toBe(TALK));
    await composerIs(CONTINUE(DETAIL));
    expect(sent(world, "local_inputs.create")).toEqual([]);
  });
});

describe("ミッションのセッションの会話", () => {
  it("開始のページに前回の続き・ほかのテーマ・新しく考えはじめるを出し、押すと入力欄に入れるだけで送らない", async () => {
    const world = await openTalk(missionWorld());
    await shows(() => one('[data-part="continue"]', start()), FIRST!.name);
    expect(textOf(start())).toContain(FIRST!.next);
    link("すべてのテーマ", start());
    // 開発の作業の案内と、ヘッダーのモードの切り替えと、急ぎの帯は無い
    expect(all('[data-part="start"], .nd-header [data-nav^="mode-"], [data-section="moving"], [data-part="urgent-band"]')).toEqual([]);
    await press(() => button("続きを考える", start()), ["click"]);
    await composerIs(CONTINUE(FIRST!));
    await press(() => button(SECOND!.name, one('[data-part="other-themes"]', start())), ["click"]);
    await composerIs(CONTINUE(SECOND!));
    await press(() => button("この会話で考えはじめる", start()), ["click"]);
    await composerIs("新しいテーマを考えはじめます。まず、ねらいを一緒に決めてください");
    expect(sent(world, "local_inputs.create")).toEqual([]);
  });

  it("ndf-home が公開に変わっても、見出しに 1 行だけ知らせ、文を送れて、再開もできる", async () => {
    const world = missionWorld();
    world.replies["themes.list"] = listOf([{ ...THEMES.items[0]!, repository: "acme/ndf-home", private: false }]);
    world.replies["session_containers.resume"] = { ok: true, item: { session_id: SESSION, state: "resuming" } };
    await openTalk(world);
    const notices = () => all('[data-part="exposed"]').map((e) => [e.parentElement!.classList.contains("nd-local-head"), textOf(e)]);
    const once = () => settle(() => expect(notices()).toEqual([[true, expect.stringContaining("acme/ndf-home は、今は GitHub で非公開（private）ではありません")]]));
    await once();
    noDialog();
    await on(composer).fill("続けて");
    await press(() => button("送る", one(".nd-composer")), ["click"]);
    await settle(() => expect(sent(world, "local_inputs.create")).toMatchObject([{ answers: ["続けて"] }]));
    world.replies["session_containers.list"] = listOf([missionRow({ state: "stopped" })]);
    await openWorld(TALK, world, { samples: false });
    await once();
    await on(() => button("再開", one(".nd-local-head"))).click();
    await settle(() => expect(sent(world, "session_containers.resume")).toHaveLength(1));
  });
});

describe("「シナリオ」のパネル（#2771）", () => {
  it("会話の横に出し、開始のページには重ねない。作りたいものを書いて「始める」で、一緒に会話へ送る", async () => {
    const world = await openTalk(missionWorld());
    await settle(() => void setupRow());
    expect(all("[data-scenario]", scenarios())).toHaveLength(3);
    expect(all("[data-scenario], [data-mission-scenario], textarea", start())).toEqual([]);
    await press(() => one('[data-scenario="browser-game"] > button', scenarios()), ["click"]);
    await on(() => field("作りたいもの（書かなくてもよい）", scenarios())).fill("上から落ちる岩をよけるゲーム");
    expect(sent(world, "local_inputs.create")).toEqual([]);
    await on(() => button("始める", scenarios())).click();
    await settle(() => expect(sent(world, "local_inputs.create")).toEqual([expect.objectContaining({ question_id: null, answers: ["シナリオ「ブラウザのゲーム」（browser-game）で始める\n作りたいもの: 上から落ちる岩をよけるゲーム"], feature: "onboarding" })]));
    expect(composer().value).toBe("");
  });

  it("選んだ文を送れなければ、理由を出し、書きかけの文を消さない", async () => {
    const world = missionWorld();
    world.replies["local_inputs.create"] = { ok: false, status: 409, reason: "question_closed" };
    await openTalk(world);
    await on(composer).fill("書きかけの文");
    await on(setupRow).click();
    await settle(() => void one('[data-part="note"][role="alert"]'));
    expect(composer().value).toBe("書きかけの文");
  });

  it("人の発言が読み込み済みの範囲より前にある長い会話では、開始のページを出さず、「シナリオ」からは、書きかけを残して始められる", async () => {
    const world = missionWorld();
    const answer = (n: number) => JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-01-02T00:00:01.000Z", message: { id: `msg-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text: `応答 ${n}` }] } });
    pushLines(world, [JSON.stringify({ type: "user", uuid: "u-0", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "初めの発言" } }), ...Array.from({ length: 60 }, (_, i) => answer(i + 1))]);
    await openTalk(world);
    await shows(() => one("main .nd-chat-flow"), "応答 60");
    expect(textOf(one("main .nd-chat-flow"))).not.toContain("初めの発言");
    expect(all('[data-part="mission-start"]')).toEqual([]);
    await on(composer).fill("書きかけの文");
    await on(setupRow).click();
    await settle(() => expect(sent(world, "local_inputs.create")).toEqual([expect.objectContaining(SETUP)]));
    expect(composer().value).toBe("書きかけの文");
    expect(tabs("scenarios")).toHaveLength(1);
    // 設定と登録を変える操作は、フロントからは呼ばない
    expect(world.calls.filter(({ name }) => /^(setting_plans\.(apply|revert)|secrets\.(create|update)|users\.update|projects\.(create|update)|teams\.(create|update))$/.test(name))).toEqual([]);
  });

  it("応答中は、行を押せず、理由を出す", async () => {
    const world = missionWorld();
    world.session = missionTalk({ state: { kind: "working", at: new Date().toISOString() } });
    await openTalk(world);
    await shows(() => one('[data-part="scenarios-blocked"]', scenarios()), "応答中のため、始められません");
    expect(setupRow().disabled).toBe(true);
  });

  it("ミッションでないセッションへ移るとタブが消え、戻ると動かした場所に出る。閉じたら、開き直しても「⋯」で開くまで出さない", async () => {
    const OTHER = SESSION.replace("e431", "e432");
    const world = missionWorld();
    world.replies["session_containers.list"] = listOf([missionRow(), missionRow({ session_id: OTHER, name: "開発のセッション", consultation: null })]);
    world.others = [sessionRow({ container_id: OTHER, place: { name: "ndf-home" }, session_id: "claude-2" })];
    const paneOf = () => panes().find((kinds) => kinds.includes("scenarios"));
    await openTalk(world, `${TALK}?panel=queue`);
    // 進捗を選んだまま、同じペインの後ろのタブに出る
    await settle(() => expect(paneOf()).toEqual(["progress", "scenarios"]));
    one('.nd-panel[data-panel="queue"]');
    await choose(tab("scenarios"), "move-to-terminal");
    await settle(() => expect(paneOf()).toEqual(["scenarios"]));
    await press(() => link(/開発のセッション/, one(".nd-sessions")), ["click"]);
    await settle(() => expect([tabs("scenarios").length, tabs("progress").length]).toEqual([0, 1]));
    await press(() => link(/来期の方針/, one(".nd-sessions")), ["click"]);
    await settle(() => expect(paneOf()).toEqual(["scenarios"]));
    await closeTab(tab("scenarios"));
    await settle(() => expect(tabs("scenarios")).toEqual([]));
    await openTalk(world);
    await settle(() => void tab("progress")());
    expect(tabs("scenarios")).toEqual([]);
    await fromMenu("設定を進める");
    await settle(() => void scenarios());
  });

  it("後から実行が動いて開いた進捗は、「シナリオ」の前に出す", async () => {
    const world = missionWorld();
    world.replies["session_queues.list"] = listOf([]);
    await openTalk(world);
    await settle(() => void scenarios());
    const now = new Date().toISOString();
    const run = { repo: "acme", issue: 86, title: null, result: "running", step: "check", reason: null, pr: null, usd: 0.5, started_at: now, updated_at: now, steps: [{ id: "check", label: "検査", state: "running", seconds: null, retries: 0, output: null }] };
    world.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SESSION, received_at: now, queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run] } }]);
    await received(() => void one('.nd-panel[data-panel="queue"]'));
    expect(tabs("scenarios")).toHaveLength(1);
  });

  it("スマートフォンの幅では、「⋯」の「設定を進める」で開き、進捗のタブと行き来でき、選ぶと会話へ戻って送る", async () => {
    widen(360);
    const world = await openTalk(missionWorld());
    await settle(() => void start());
    expect(all('.nd-panel[data-panel="scenarios"]')).toEqual([]);
    await fromMenu("設定を進める");
    await press(() => named('[role="tab"]', "進捗", scenarios()), ["click"]);
    await press(() => named('[role="tab"]', "シナリオ", one(".nd-panel")), ["click"]);
    await on(setupRow).click();
    await settle(() => expect(all('.nd-panel[data-panel="scenarios"]')).toEqual([]));
    await settle(() => expect(sent(world, "local_inputs.create")).toEqual([expect.objectContaining(SETUP)]));
  });

  it("トグルが両方 Off なら、タブも「⋯」の項目も出さない", async () => {
    await openTalk(missionWorld(["local_browser"]), `${TALK}?panel=queue`);
    await settle(() => void tab("progress")());
    await press(() => one(".nd-head-menu .nd-menu-button"), ["click"]);
    await settle(() => void button("ターミナルに接続"));
    expect(textOf(document.body)).not.toMatch(/設定を進める|シナリオ/);
  });
});

describe("GitHub への書き込みの依頼（#1597）", () => {
  const tail = () => one('[data-part="github-requests"]');
  const noTail = () => settle(() => expect(all('[data-part="github-requests"]')).toEqual([]));
  const region = (name: string | RegExp, within?: ParentNode) => () => named("section, [role=region]", name, within);
  const settled = () => one('[data-part="github-settled"]', dialog());
  const UNSENT = "acme/oss-kit へ出す Issue「README の手順が古い」";
  const openSettled = async (item = "GitHub への書き込み") => {
    await fromMenu(item);
    await settle(() => void settled());
  };

  it("書き込み先は、許可すると確認なしで効いて会話の末尾から外れ、「⋯」のダイアログから取り消せる", async () => {
    const world = await openTalk(requestsWorld([requestRow()]));
    const card = region("acme/api に書いてよいですか");
    await shows(card, "既定のブランチへの push とマージはしません");
    await press(() => button("許可する", card()), ["click"]);
    await shows(tail, "「⋯」の「GitHub への書き込み」で取り消せます");
    noDialog();
    await openSettled("GitHub への書き込み（許可 1 件）");
    const granted = () => one('[data-part="github-granted"]', dialog());
    expect(textOf(granted())).toContain("許可済み");
    await press(() => button("許可を取り消す: acme/api", granted()), ["click"]);
    await shows(granted, "許可しているリポジトリはありません");
    await shows(settled, "断りました");
    const ids = { machine_id: MACHINE, session_id: SESSION, request_id: requestRow()["request_id"], read: null };
    expect(sent(world, "github_requests.answer")).toEqual([expect.objectContaining({ ...ids, decision: "allow" }), expect.objectContaining({ ...ids, decision: "deny" })]);
  });

  it("済んだ依頼だけの会話では末尾に何も出さず、「⋯」から、題か番号で見分けて見返せる", async () => {
    const done = { state: "sent", url: "https://github.com/acme/oss-kit/issues/12" };
    await openTalk(requestsWorld([
      publicationRow(done),
      publicationRow({ ...done, request_id: "01935b4e-7c2a-7d10-8f3e-00000000f503", publication: { action: "issue", title: "リンクが切れている", body: "a" } }),
      publicationRow({ ...done, request_id: "01935b4e-7c2a-7d10-8f3e-00000000f504", publication: { action: "comment", number: 7, body: "b" } }),
      requestRow({ state: "denied" }),
    ]));
    await openSettled();
    const rows = () => all("li", settled()).map(textOf);
    for (const name of [UNSENT, "acme/oss-kit へ出す Issue「リンクが切れている」", "acme/oss-kit の #7 へ出すコメント"]) expect(rows().filter((row) => row.includes(name) && row.includes("出しました"))).toHaveLength(1);
    expect(textOf(settled())).toContain("断りました");
    expect(link("GitHub で開く", settled()).getAttribute("href")).toBe(done.url);
    await noTail();
  });

  it.each([["failed", "GitHub が受け付けませんでした"], ["unknown", "出せたかを確認できませんでした"]])("出せなかった行（%s）は「閉じる」まで残り、閉じると別の端末でも出ず、「⋯」から見返せる", async (problem, text) => {
    const world = await openTalk(requestsWorld([publicationRow({ state: "failed", problem })]));
    await shows(region(UNSENT), text);
    await openTalk(world);
    await shows(region(UNSENT), text);
    await press(() => button(`閉じる: ${UNSENT}`), ["click"]);
    await settle(() => expect(textOf(tail())).not.toContain(UNSENT));
    // 端末のデータを何も持たずに開く
    await closeApp();
    await openTalk(world);
    await openSettled();
    expect(textOf(settled())).toContain(text);
    await noTail();
  });

  it("公開のリポジトリへ出す文は、読んだ印を付けるまで出せず、直すと印が外れ、読んだとおりの文だけを送る", async () => {
    const rows = [publicationRow()];
    const world = await openTalk(requestsWorld(rows));
    const card = region("公開のリポジトリ acme/oss-kit へ出す文");
    await shows(card, "だれでも読めます。この文のまま 1 文字も変更せずに出します");
    const publish = () => button("この文で出す", card()) as HTMLButtonElement;
    const read = () => field("人に見せてはいけないことが無いか、読みました", card()) as HTMLInputElement;
    expect([(field("タイトル", card()) as HTMLInputElement).value, publish().disabled]).toEqual(["README の手順が古い", true]);
    await on(read).click();
    expect(publish().disabled).toBe(false);
    const body = "  「使い方」のコマンドが、今の版では動きません。\n\n- 手順 2 です  ";
    await on(() => field("本文", card())).fill(body);
    expect([read().checked, publish().disabled]).toEqual([false, true]);
    expect(sent(world, "github_requests.answer")).toEqual([]);
    await on(read).click();
    await on(publish).click();
    await shows(region(UNSENT, tail()), "送信中");
    expect(sent(world, "github_requests.answer")).toEqual([expect.objectContaining({ request_id: rows[0]!["request_id"], decision: "allow", read: { visibility: "public", publication: { action: "issue", title: "README の手順が古い", body } } })]);
    // PC が出し終えると、GitHub で開くリンクが出る
    Object.assign(rows[0]!, { state: "sent", url: "https://github.com/acme/oss-kit/issues/12" });
    await received(() => expect(textOf(region(UNSENT, tail())())).toContain("出しました"));
    expect(link("GitHub で開く", tail()).getAttribute("href")).toBe("https://github.com/acme/oss-kit/issues/12");
  });

  it("出せたか分からない文は、「出ていた」で片付き、「出ていなかった」でもう一度出せる。閉じた後も「⋯」から答えられる", async () => {
    const unknown = { state: "failed", problem: "unknown" };
    const comment = (n: number, over: Row = {}) => publicationRow({ ...unknown, request_id: `01935b4e-7c2a-7d10-8f3e-00000000f50${n}`, publication: { action: "comment", number: n, body: "b" }, ...over });
    const world = await openTalk(requestsWorld([publicationRow(unknown), comment(7), comment(8, { dismissed: true })]));
    await shows(region(UNSENT, tail()), "出せたか不明");
    expect(textOf(tail())).not.toContain("出せませんでした");
    await press(() => button(/^出ていた/, region(/#7 へ出すコメント/, tail())()), ["click"]);
    await shows(region(/#7 へ出すコメント/, tail()), "出しました");
    expect(all("button", region(/#7 へ出すコメント/, tail())())).toEqual([]);
    await on(() => button(/^出ていなかった/, region(UNSENT, tail())())).click();
    const card = region("公開のリポジトリ acme/oss-kit へ出す文");
    await settle(() => expect((button("この文で出す", card()) as HTMLButtonElement).disabled).toBe(true));
    await openSettled();
    await on(() => button(/^出ていた/, settled())).click();
    await settle(() => expect(sent(world, "github_requests.answer")).toMatchObject([{ decision: "posted", read: null }, { decision: "not_posted", read: null }, { decision: "posted", read: null }]));
  });

  it("ミッションでないセッションでは、依頼も設定の案も読まない", async () => {
    const world = requestsWorld([requestRow()]);
    world.replies["setting_plans.list"] = listOf([]);
    world.replies["session_containers.list"] = listOf([missionRow({ consultation: { ...(missionRow()["consultation"] as Row), mission: false } })]);
    await openTalk(world);
    await settle(() => expect(sent(world, "local_messages.list")).not.toEqual([]));
    expect(sent(world, "github_requests.list")).toEqual([]);
    expect(sent(world, "setting_plans.list")).toEqual([]);
    await noTail();
  });
});

describe("セットアップの「ndf-home を作成」（#1595）", () => {
  it("チームの次にあり、ほかのステップを待たせない。名前を変えて GitHub のページを開くと、外のリンクの確認を出さずに済む", async () => {
    const opened = vi.fn((_url: string) => null);
    vi.stubGlobal("open", opened);
    const world = homeWorld();
    world.replies["users.get"] = { ok: true, item: { ...(world.replies["users.get"] as { item: Row }).item, work_project_id: undefined } };
    Object.assign(world.replies, { "projects.list": listOf([]), "repositories.list": listOf([]), "github_installations.list": listOf([]), "machines.list": listOf([]) });
    await openWorld("/setup", world, { samples: false });
    const step = () => one('[data-setup-step="home"]');
    await settle(() => expect(step().dataset["stepState"]).toBe("open"));
    expect(all("[data-setup-step]").findIndex((e) => e === step())).toBe(1);
    expect(one('[data-setup-step="machine"]').dataset["stepState"]).toBe("open");
    // 前に使っていたものは、設定の「ndf-home」で接続する
    expect(link("別のサーバーで使っていた ndf-home を接続する", step()).getAttribute("href")).toMatch(/\/me\?item=work/);
    expect((field("リポジトリの名前", step()) as HTMLInputElement).value).toBe("ndf-home");
    await on(() => field("リポジトリの名前", step())).fill("ideas");
    await on(() => button("GitHub で作成", step())).click();
    expect(opened.mock.calls.map(([to]) => to)).toEqual(["https://github.com/new?name=ideas&visibility=private&owner=%40me"]);
    await settle(() => expect(step().dataset["stepState"]).toBe("done"));
    noDialog();
  });
});

describe("登録した ndf-home の変更と解除（#2126）", () => {
  const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
  const repository = (n: number, project_id: string, github_repo: string) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-00000000a02${n}`, project_id, github_repo, primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] });
  const home = (github_repo: string) => ({ github_repo, mark: "current", empty: false, private: true });
  const now = () => one('[data-section="work-now"]');
  /** 登録と解除と変更で、本人の指すプロジェクトが変わる世界 */
  async function openRegistered(...homes: string[]): Promise<LocalWorld> {
    const world = homeWorld();
    const user = (world.replies["users.get"] as { item: Row }).item;
    const register = (project_id: string | undefined, name = "") => {
      world.replies["users.get"] = { ok: true, item: { ...user, work_project_id: project_id } };
      if (project_id === undefined) return;
      world.replies["projects.list"] = listOf([{ project_id, team_id: SOLO, name, shared_document_repository: null }]);
      world.replies["themes.list"] = listOf([{ ...THEMES.items[0]!, project_id, repository: `acme/${name}`, themes: [{ ...FIRST!, name: `${name} のテーマ` }] }]);
    };
    register(PROJECT, "notes");
    Object.assign(world.replies, {
      "repositories.list": listOf([repository(1, PROJECT, "acme/notes")]),
      "secrets.list": listOf([]),
      "github_installations.list": listOf([]),
      "ndf_homes.list": listOf(homes.map(home)),
      "work_repositories.delete": () => (register(undefined), { ok: true, item: { project_id: PROJECT } }),
      "work_repositories.create": () => (register(PROJECT, "plans"), { ok: true, item: { project_id: PROJECT, team_id: SOLO } }),
      "work_repositories.update": () => {
        register(NEXT, "ndf-home-2");
        world.replies["repositories.list"] = listOf([repository(2, NEXT, "acme/ndf-home-2")]);
        return { ok: true, item: { project_id: NEXT, new_repo_id: repository(2, NEXT, "")["repo_id"] } };
      },
      "consultations.create": { ok: true, item: { session_id: SESSION, state: "preparing" } },
    });
    await openWorld("/me?item=work", world, { samples: false });
    await settle(() => void now());
    return world;
  }

  it("解除すると登録の前の表示に戻り、別のリポジトリを登録できる", async () => {
    const world = await openRegistered("acme/plans");
    await on(() => button("登録を解除", now())).click();
    await settle(() => void [one('[data-section="work-register"]'), one('[data-part="work-removed"]')]);
    noDialog();
    expect(sent(world, "work_repositories.delete")).toEqual([{ project_id: PROJECT, repo_id: repository(1, PROJECT, "")["repo_id"] }]);
    await on(() => button("接続する")).click();
    await settle(() => void now());
    expect(sent(world, "work_repositories.create")).toEqual([expect.objectContaining({ team_id: SOLO, github_repo: "acme/plans" })]);
  });

  it("別のリポジトリに変更すると、テーマの一覧と次のミッションのセッションが新しいリポジトリを使う", async () => {
    const world = await openRegistered("acme/notes", "acme/ndf-home-2");
    await settle(() => void link("notes のテーマ"));
    await on(() => button("別のリポジトリに変更", now())).click();
    await on(() => button("接続する", now())).click();
    await shows(() => one('[data-part="work-changed"]'), "acme/ndf-home-2");
    await settle(() => void link("ndf-home-2 のテーマ"));
    expect(all("a").map(textOf)).not.toContain("notes のテーマ");
    noDialog();
    await on(() => field("短い名前")).fill("来期の方針");
    await on(() => button("考えはじめる")).click();
    await settle(() => expect(sent(world, "consultations.create").map((item) => item["project_id"])).toEqual([NEXT]));
  });
});
