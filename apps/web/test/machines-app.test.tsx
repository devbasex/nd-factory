import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { containerRow } from "../e2e/support/element-talk.ts";
import { humanLine, listOf, type LocalWorld, machineRow, machineStop, newWorld, pushBytes, pushGap, pushLines, sessionRow, urlOf } from "../e2e/support/local-server.ts";
import { type Row, threePlaces } from "../e2e/support/three-places.ts";
import { all, button, dialog, field, link, named, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { at, keys, press, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, isKept, openWorld, received, settle } from "./support/whole-app.tsx";

// 手元の会話・マシン別の一覧・所有PC のページ（#399・#616）と、PC を休ませる・切り離す（docs/nd-factory/pc-stop.md）、つながらない PC の診断（docs/nd-factory/pc-diagnosis.md）を、
// フロントの全体を描いて確かめる。部品ごとの分かれ道は me-machines・local-machines・local-session・pc-diagnosis-paste のテスト、
// はみ出し・行の高さは e2e（local-machines・machine-detach・machine-stop・pc-diagnosis の spec）が見る

const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const MACHINE = id("mch", "e201");
const ENVIRONMENT = "/me/machines?item=environment";
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const shows = (find: () => HTMLElement, ...texts: (string | RegExp)[]) => settle(() => texts.forEach((text) => expect(textOf(find())).toMatch(typeof text === "string" ? new RegExp(text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")) : text)));
const part = (name: string) => () => one(`main [data-part="${name}"]`);
const open = (path: string, world: LocalWorld, locale: "ja" | "en" = "ja") => openWorld(path, world, { samples: false, self: { locale } });

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await open(ENVIRONMENT, threePlaces());
  await until(() => void part("local-machines")(), 50_000);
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

describe("手元の会話（#399）", () => {
  const flow = () => one("main .nd-chat-flow");

  it("開いている間に足した分が、50 チャンクを超えても、開き直さずに末尾まで続けて出る", async () => {
    const world = newWorld();
    pushLines(world, [humanLine(1), humanLine(2)]);
    await open(urlOf(), world);
    await shows(flow, "発言 2");
    expect(textOf(one("h1"))).toBe("acme-organizer");
    const before = flow();
    pushLines(world, Array.from({ length: 130 }, (_, i) => humanLine(i + 3)));
    await received(() => expect(textOf(flow())).toContain("発言 132"));
    expect(flow()).toBe(before);
    expect(sent(world, "local_messages.list").some((item) => item["direction"] === "older")).toBe(true);
  });

  it("複数のチャンクに分かれた 1 行は 1 行で出し、欠落範囲は理由ごとの文で出す", async () => {
    const world = newWorld();
    const bytes = new TextEncoder().encode(`${humanLine(7)}\n`);
    for (const [from, to] of [[0, 25], [25, 70], [70, bytes.length]] as const) pushBytes(world, bytes.slice(from, to));
    pushGap(world, "missing");
    pushLines(world, [humanLine(8)]);
    pushGap(world, "paused");
    await open(urlOf(), world);
    await shows(flow, "この間は送るのを止めていました");
    expect(all("article", flow()).map(textOf)).toEqual(["発言 7", "この間の会話は PC に残っていません", "発言 8", "この間は送るのを止めていました"].map((text) => expect.stringContaining(text)));
  });

  it("PC がオフラインのことは、入力欄の上の 1 行が言えばトーストにせず、言わない会話ではトーストで出す（#2224）", async () => {
    const world = newWorld({ machine: machineRow({ state: "offline", last_heartbeat_at: "2026-01-01T12:00:00.000Z", collector_state: "docker_unavailable" }) });
    pushLines(world, [humanLine(1)]);
    await open(urlOf(), world);
    const toasts = () => named('[role="region"], section', "システムメッセージ");
    await shows(toasts, "Docker が止まっています");
    await shows(() => one("main"), "接続が切れています。最後に届いたのは");
    expect(textOf(toasts())).not.toContain("PC に接続できません");
    // 状態を送らない版の会話には、上の 1 行が出ない
    world.machine["collector_state"] = "not_used";
    world.session = sessionRow({ state: null });
    await received(() => expect(textOf(toasts())).toMatch(/PC に接続できません.*止まったとは限りません/));
    expect(textOf(flow())).toContain("発言 1");
  });

  it("登録を解除した後は「見つかりません」を出す", async () => {
    await open(urlOf(), newWorld({ session: null }));
    await shows(() => one('[data-state="notFound"]'), "見つか");
  });
});

describe("セッションの一覧（#616）", () => {
  const listed = (session: string) => () => one(`[data-local-session="${session}"]`);
  const absent = (session: string) => expect(all(`[data-local-session="${session}"]`)).toEqual([]);
  const machine = () => one(".nd-sessions [data-machine]");
  const byMachine = () => press(() => button("PC 別"), ["click"]);

  it("マシン別では、動いているコンテナの行とマシンの知らせを出し、止まった開発コンテナの会話は出さない。行から会話を開く", async () => {
    await open("/", threePlaces());
    await byMachine();
    await shows(() => one("h2", machine()), "起動中 4 / 全体 4");
    named('[role="img"], img', "送信を一時停止中", machine());
    // 同じ名前のセッションは、置き場で見分けられる
    await shows(listed("organizer-1"), "acme-pc › dev-0");
    await shows(listed("organizer-3"), "acme-pc › dev-1");
    absent("organizer-4");
    // フロントから削除できないコンテナの会話は、手を打てないので過去のセッションにも数えない（#1104）
    expect(all('[data-part="past-sessions"]')).toEqual([]);
    await shows(machine, "送信を一時停止中です", "送る量の上限に達しています", "nd ランタイムを更新してください（0.2.0 以上が必要です）");
    await press(() => one("a[href]", listed("run-7")()), ["click"]);
    await settle(() => expect(url()).toMatch(/\/c\/dev-1-a1b2c3\/sessions\/run-7$/));
  });

  it("会話を集められていなければ次にすることを出し（#3172）、ディスクの空きを測れていないことと Node.js へ移れていないことも出す（#1902・#2114）", async () => {
    await open("/", threePlaces({ collector_state: "not_running", storage_unmeasured: true, node_switch_problem: "rolled_back" }));
    await byMachine();
    await shows(machine, "会話を PC から集められていません", "しばらく待って", "nd ランタイムを更新", "Docker が動いているか", "PC のディスクの空きを測れていません");
    one('[data-notice="node"]', machine());
    expect(textOf(document.body)).not.toContain("収集コンテナ");
  });

  it("会話の状況が変わっても、名前は変わらない（#1328）", async () => {
    const at = new Date().toISOString();
    const second = sessionRow({ session_id: "organizer-2", name: "acme-login", state: { kind: "working", at } });
    const world = threePlaces();
    world.session = sessionRow({ name: "acme-search", state: { kind: "working", at } });
    world.others = [second];
    await open("/", world);
    const name = (session: string) => textOf(one(".nd-session-name", listed(session)()));
    await settle(() => expect([name("organizer-1"), name("organizer-2")]).toEqual(["acme-search", "acme-login"]));
    world.others = [{ ...second, state: { kind: "waiting", at: new Date().toISOString() } }];
    await received(() => expect(listed("organizer-2")().dataset["state"]).toBe("idle"));
    expect(name("organizer-2")).toBe("acme-login");
  });

  it.each([
    ["ja", ["nd ランタイムが古いか、セッションの状態を確認できなかったため", "それでも分からないことがあります"]],
    ["en", ["the nd runtime is outdated or could not check the session", "The state may still stay unknown"]],
  ] as const)("状態の届いていないセッションには、古い nd ランタイムと確かめられなかったことの両方を挙げ、更新すれば必ず分かるとは書かない（%s、#2722）", async (locale, texts) => {
    const world = threePlaces();
    world.session = sessionRow({ state: null });
    await open("/", world, locale);
    await shows(() => one('[data-group="unknown"] > p.nd-note'), ...texts);
  });

  it("終わった会話は一覧にも過去のセッションにも出さず、検索で探して開くと読める（#991・#1104）", async () => {
    const at = new Date().toISOString();
    const world = threePlaces();
    world.session = sessionRow({ state: { kind: "ended", at } });
    world.others.push(sessionRow({ session_id: "working-1", name: "acme-working", state: { kind: "working", at } }));
    pushLines(world, [humanLine(1)]);
    await open("/", world);
    await shows(() => one('[data-group="running"]'), "acme-working");
    absent("organizer-1");
    expect(all('[data-part="past-sessions"]')).toEqual([]);
    await open("/sessions", world);
    await shows(() => one("main"), "まだ何もありません");
    expect(all("main [data-local-session]")).toEqual([]);
    // 同じ名前の会話が dev-1 にもあるので、置き場の名前も添えて探す
    await keys("k");
    const box = () => one('[role="combobox"]', dialog());
    await on(box).fill("acme-organizer dev-0");
    await settle(() => expect(textOf(one('[role="option"][aria-selected="true"]', dialog()))).toMatch(/acme-organizer.*dev-0/));
    await keys("Enter", box());
    await settle(() => expect(url()).toMatch(/\/c\/dev-0\/sessions\/organizer-1$/));
    await shows(() => one("main .nd-chat-flow"), "発言 1");
  });

  it("開いたセッションを端末に残し、次にアプリを開くとその会話を出す。スマートフォンの幅では、下端の「セッション」で一覧へ戻る", async () => {
    widen(390);
    const world = threePlaces();
    pushLines(world, [humanLine(1)]);
    await open("/", world);
    await press(() => one("a[href]", listed("organizer-1")()), ["click"]);
    await shows(() => one("main .nd-chat-flow"), "発言 1");
    await isKept("last-conversation");
    await open("/", world);
    await at(urlOf());
    await shows(() => one("main .nd-chat-flow"), "発言 1");
    await press(() => one('[data-nav="list"]'), ["click"]);
    await at("/");
    await settle(() => void listed("organizer-1")());
  });

  it("チームで絞ると、そのチームのリポジトリのセッションだけを出し、開き直しても絞ったままになる", async () => {
    const world = threePlaces();
    const [team, project] = [id("team", "a001"), id("prj", "a011")];
    world.session = sessionRow({ status: { schema: 1, updated_at: new Date().toISOString(), workspace: { repository: "web", branch: "run/7" } } });
    world.replies["projects.list"] = listOf([{ project_id: project, team_id: team, name: "acme-web", shared_document_repository: null }]);
    world.replies["repositories.list"] = listOf([{ repo_id: id("repo", "a101"), project_id: project, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
    await open("/", world);
    const rows = () => all(".nd-sessions [data-local-session]");
    await settle(() => expect(rows()).toHaveLength(4));
    await press(() => one(".nd-teams > button"), ["click"]);
    await press(() => button("acme", one(".nd-teams")), ["click"]);
    await settle(() => expect(rows().map(textOf)).toEqual([expect.stringContaining("run/7")]));
    await shows(() => one(".nd-sessions"), "チームの分からないセッション 3 件は");
    await isKept("selected-team");
    await open("/", world);
    await settle(() => expect(rows()).toHaveLength(1));
    expect(textOf(one(".nd-teams > button"))).toBe("acme");
  });
});

describe("所有PC の動作環境", () => {
  const machines = part("local-machines");
  const node = () => one('[data-notice="node"]', machines());
  const noNode = () => expect(all('[data-part="local-machines"] [data-notice="node"]')).toEqual([]);

  it("要対応の PC は「対応する」から開き、集めている置き場と知らせを出し、更新の手順を開ける", async () => {
    await open("/me/machines", threePlaces({ key_storage: "file", storage_unmeasured: true }));
    await press(() => button("対応する", part("next")()), ["click"]);
    await shows(machines, "キーの保存先: ファイル", "送信を一時停止中です", "送る量の上限に達しています", "0.2.0 以上が必要です", "PC のディスクの空きを測れていません");
    expect(machines().dataset["machine"]).toBe(MACHINE);
    expect(one('[data-item="environment"]', machines()).dataset["itemState"]).toBe("action");
    expect(machines().querySelectorAll("[data-place]")).toHaveLength(3);
    await press(() => button("更新の手順", machines()), ["click"]);
    await shows(dialog, "node nd-runtime.mjs install");
  });

  it("表示を英語にすると、PC の状態と案内に「Sending paused」と出す（#3005）", async () => {
    await open(ENVIRONMENT, threePlaces(), "en");
    await shows(() => one('[data-notice="paused"]', machines()), "Sending paused");
    named('[role="img"], img', "Sending paused");
  });

  it("同梱の Node.js へ移れていない PC には、理由と次にすることを出し、移れたら消える（#2114）", async () => {
    const world = threePlaces({ node_switch_problem: "rolled_back" });
    await open(ENVIRONMENT, world);
    await shows(node, "起動か接続ができなかったため、元に戻しました");
    button("更新の手順", node());
    world.machine["node_switch_problem"] = "fetch_failed";
    await open(ENVIRONMENT, world);
    await shows(node, "PC のネットワークを確認してください");
    expect(all("button", node())).toEqual([]);
    world.machine["node_switch_problem"] = null;
    await open(ENVIRONMENT, world);
    await shows(machines, "送信を一時停止中です");
    noNode();
  });

  it.each([
    ["ja", "このPC では、起動の設定を自分で管理しています。設定の Node.js のパスを、同梱の Node.js に替えてください"],
    ["en", "Change the Node.js path in that configuration to the bundled Node.js"],
  ] as const)("起動の設定を自分で管理している PC には、設定の Node.js を替える先のパスを出し、更新の手順を出さない（%s、#2202）", async (locale, text) => {
    const path = "/Users/acme/Library/Application Support/nd-runtime/node/current/bin/node";
    const world = threePlaces({ node_switch_problem: "service_missing", own_service: { node_path: path } });
    await open(ENVIRONMENT, world, locale);
    await shows(node, text, path);
    expect(all("button", node())).toEqual([]);
    Object.assign(world.machine, { node_switch_problem: null, own_service: { node_path: null } });
    await open(ENVIRONMENT, world, locale);
    await settle(() => void one('[data-notice="paused"]', machines()));
    noNode();
  });

  it("「更新する」を押すと、段階が進み、新しい版になるまでを開き直さずに出す（#700）", async () => {
    const at = new Date().toISOString();
    const update = (available: string | null, state: object | null) => ({ available_version: available, supported: true, auto: true, state });
    const stage = (phase: string) => ({ phase, version: "0.5.0", problem: null, started_at: at, at });
    const world = threePlaces({ paused: false, quota_state: "none", runtime_version: "0.4.0", min_runtime_version: "0.5.0", runtime_update: update("0.5.0", null) });
    world.replies["machine_runtime.update"] = () => {
      world.machine["runtime_update"] = update("0.5.0", stage("verifying"));
      return { ok: true, item: { machine_id: MACHINE, version: "0.5.0" } };
    };
    await open(ENVIRONMENT, world);
    const updating = () => one('[data-part="runtime-update"]', machines());
    await on(() => button("更新する", updating())).click();
    await received(() => expect(textOf(updating())).toContain("0.5.0 の署名と中身を確認しています"));
    one('progress, [role="progressbar"]', updating());
    Object.assign(world.machine, { runtime_version: "0.5.0", runtime_outdated: false, runtime_update: update(null, stage("succeeded")) });
    await received(() => expect(textOf(updating())).toContain("nd ランタイムを 0.5.0 に更新しました"));
    expect(sent(world, "machine_runtime.update")).toEqual([{ machine_id: MACHINE }]);
  });
});

describe("PC を休ませる・戻す（#1924）", () => {
  const SES = id("ses", "e410");
  const stopPart = part("machine-stop");
  const idle = { supported: true, quit_supported: true, reported: null, wanted: null };
  const row = () => named(".nd-sessions [data-local-session]", /acme-talk/);
  const become = (world: LocalWorld, state: string, stop: Row) => {
    world.replies["session_containers.list"] = listOf([containerRow(SES, { state, project_id: id("prj", "a101"), short_id: null, repository: "acme/web", name: "acme-talk", created_at: "2026-01-02T00:00:00.000Z", updated_at: new Date().toISOString() })]);
    world.machine["stop"] = stop;
  };

  it("確認を出さずに休ませ、待てなければ今すぐ止め、休止中の PC を「戻す」で戻す", async () => {
    const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", name: "acme-talk", last_chunk_at: new Date().toISOString() }) });
    become(world, "running", idle);
    // 指示は、PC が受けるまで wanted に残る
    const order = (kind: string) => (item: Row) => {
      world.machine["stop"] = { ...(world.machine["stop"] as Row), wanted: { kind, force: item["force"] === true, at: new Date().toISOString() } };
      return { ok: true, item: { machine_id: MACHINE } };
    };
    Object.assign(world.replies, { "machine_stops.create": order("rest"), "machine_starts.create": order("start") });
    await open(ENVIRONMENT, world);
    await on(() => button("このPC を休ませる", stopPart())).click();
    await shows(stopPart, "休ませる指示を送りました");
    noDialog();
    // PC が止め始め、Git の書き込みを待っている
    become(world, "running", machineStop({ phase: "stopping", sessions: [SES] }, { sessions: [{ session_id: SES, step: "stop", git: "git push", commits: null }], failed: false }));
    await received(() => expect(textOf(one('[data-part="rest-waiting"]', stopPart()))).toMatch(/acme\/web.*git push/));
    await on(() => button("今すぐ止める", stopPart())).click();
    await settle(() => expect(sent(world, "machine_stops.create")).toEqual([false, true].map((force) => expect.objectContaining({ machine_id: MACHINE, force }))));
    noDialog();
    // 止め終えた。左の一覧のセッションの行にも出る
    become(world, "stopped", machineStop({ generation: 41, sessions: [SES] }));
    await received(() => expect(textOf(stopPart())).toMatch(/休止中（.+ から）/u));
    await open("/", world);
    await press(() => one(".nd-sessions-stopped > summary"), ["click"]);
    await shows(row, "休止中");
    await open(ENVIRONMENT, world);
    await on(() => button("戻す", stopPart())).click();
    await shows(stopPart, "戻しています");
    expect(sent(world, "machine_starts.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, generation: 41 })]);
    // PC が戻し終え、印を消した
    become(world, "running", idle);
    await received(() => void button("このPC を休ませる", stopPart()));
    expect(textOf(stopPart())).not.toContain("休止中");
    await open("/", world);
    await settle(() => expect(textOf(row())).not.toContain("休止中"));
  });

  it("終了した後は PC で打つ 1 行で戻すことを読んでから、確認を出さずに nd-factory を終了する", async () => {
    const world = newWorld();
    world.machine["stop"] = idle;
    world.replies["machine_stops.create"] = (item: Row) => {
      world.machine["stop"] = { ...idle, wanted: { kind: item["kind"], force: false, at: new Date().toISOString() } };
      return { ok: true, item: { machine_id: MACHINE } };
    };
    await open(ENVIRONMENT, world);
    const quit = () => one('[data-part="machine-quit"]', stopPart());
    await shows(quit, "ここから戻せません", "node nd-runtime.mjs start");
    await on(() => button("nd-factory を終了する", quit())).click();
    await shows(stopPart, "終了する指示を送りました");
    noDialog();
    expect(sent(world, "machine_stops.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, kind: "quit", force: false })]);
    world.machine["stop"] = machineStop({ kind: "quit" });
    await received(() => expect(textOf(stopPart())).toContain("終了しました"));
    expect(textOf(one("pre", stopPart()))).toBe("node nd-runtime.mjs start");
    expect(all("button", stopPart()).map(textOf)).not.toContain("戻す");
  });
});

describe("PC の切り離し（#2814・#3002）", () => {
  const FLAGS = { ok: true, item: { flags: [{ name: "machine_detach", on: true }] } };
  const DETACH = "01935b4e-7c2a-7d10-8f3e-00000000e401";
  const COUNTED = { changes: 2, commits: 1, stashes: 0, digest: "a".repeat(64) };
  const change = (key: string, path: string, over: Row = {}) => ({ change_id: key.repeat(64), session_id: id("ses", "e410"), repository: "acme/web", kind: "repo", path, choices: ["push", "export", "discard"], unknown: false, ...COUNTED, ...over });
  const connected = part("machine-detach-connected");
  const radios = () => all('input[type="radio"]', connected()) as HTMLInputElement[];
  const next = () => button("切り離しに進む", connected()) as HTMLButtonElement;
  const choose = (path: string, name: string) => on(() => field(new RegExp(`^${name}`), all("fieldset", connected()).find((e) => textOf(one("legend", e)).includes(path)))).click();
  const answers = (world: LocalWorld) => sent(world, "machine_detaches.create").map((item) => item["connected"]);

  /** つながっている PC を開く。PC が進めた結果は、machines.list の detach を差し替えて表す */
  async function openConnected(reported: Row | null) {
    const world = newWorld({ machine: machineRow({ state: "online" }), replies: { "feature_flags.get": FLAGS } });
    const become = (now: Row | null) => {
      world.machine["detach"] = { supported: true, progress: now === null ? null : { detach_id: DETACH, problem: null, at: "2026-01-02T00:00:00.000Z", changes: null, ...now } };
      // 止め終えた後は、休ませた印がある
      if (now !== null && now["phase"] !== "stopping") world.machine["stop"] = machineStop({});
    };
    become(reported);
    await open(ENVIRONMENT, world);
    await settle(() => void connected());
    return { world, become };
  }

  it("オフラインの PC をフロントだけで切り離し、ログインを外す手順と、替えるシークレットの名前を読む", async () => {
    const world = newWorld({ machine: machineRow({ state: "offline" }), replies: { "feature_flags.get": FLAGS } });
    world.replies["machine_detaches.create"] = (item: Row) => {
      world.replies["machines.list"] = listOf([]);
      return { ok: true, item: { machine_id: item["machine_id"], secret_names: ["ACME_API_TOKEN", "NPM_TOKEN"] } };
    };
    await open(ENVIRONMENT, world);
    await on(() => button("このPC を切り離す")).click();
    await on(() => button("このPC を切り離す", dialog())).click();
    const steps = part("machine-detached");
    await shows(steps, "Claude", "GitHub", "Codex", "AWS の CLI", "Google Cloud の CLI");
    const places = all("a[href]", steps()).map((a) => a.getAttribute("href")!);
    for (const site of ["claude.ai", "github.com/settings/sessions", "github.com/settings/applications", "chatgpt.com", "console.aws.amazon.com", "myaccount.google.com"]) expect(places.some((href) => href.startsWith(`https://${site}`)), site).toBe(true);
    expect(all('[data-part="detached-secrets"] li', steps()).map(textOf)).toEqual(["ACME_API_TOKEN", "NPM_TOKEN"]);
    expect(sent(world, "machine_detaches.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, removal_kind: "compromised" })]);
  });

  it("つながっている PC を切り離し、止める・選ぶ・残すの進みを見る", async () => {
    const { world, become } = await openConnected(null);
    world.replies["machine_detaches.create"] = (item: Row) => {
      become({ phase: (item["connected"] as Row)["step"] === "start" ? "stopping" : "answered" });
      return { ok: true, item: { machine_id: MACHINE, secret_names: [] } };
    };
    await on(() => button("このPC を切り離す", connected())).click();
    await shows(connected, "切り離すために止めています");
    noDialog();
    expect(answers(world)).toEqual([{ step: "start" }]);

    become({ phase: "choosing", changes: [change("b", "web"), change("c", "api")] });
    await received(() => expect(textOf(connected())).toContain("変更の残し方を選ぶのを待っています"));
    // どれも選ばれておらず、選ぶまで次へ進めない。まとめて捨てるボタンは無い
    expect(radios().map((radio) => radio.checked)).toEqual(Array(6).fill(false));
    expect(all("button", connected()).map(textOf)).toEqual(["切り離しに進む"]);
    expect(textOf(one("fieldset", connected()))).toContain("未コミットの変更 2・push していないコミット 1・stash 0");
    await choose("web", "push する");
    expect(next().disabled).toBe(true);
    expect(textOf(connected())).toContain("残し方を選んでいない変更が 1 件あります");
    await choose("api", "破棄する");

    // 消す直前の確認は 1 回だけで、確認するまで答えを送らない
    await on(next).click();
    await shows(dialog, "push する 1 件・PC に書き出す 0 件・破棄する 1 件");
    expect(answers(world)).toHaveLength(1);
    await on(() => button("消して切り離す", dialog())).click();
    await shows(connected, "選んだとおりに変更を残しています");
    noDialog();
    expect(answers(world).slice(1)).toEqual([{ step: "answer", detach_id: DETACH, answers: [{ change_id: "b".repeat(64), choice: "push", ...COUNTED }, { change_id: "c".repeat(64), choice: "discard", ...COUNTED }] }]);
  });

  it("PC が登録を解除して一覧から消えると、切り離した結果を出し、閉じられる", async () => {
    const { world } = await openConnected({ phase: "answered" });
    await shows(connected, "選んだとおりに変更を残しています");
    world.replies["machines.list"] = listOf([]);
    const done = part("machine-detach-done");
    await received(() => expect(textOf(done())).toContain("acme-pc を切り離しました"));
    await on(() => button("閉じる", done())).click();
    await settle(() => expect(all('[data-part="machine-detach-done"]')).toEqual([]));
  });

  it("確かめた数が変わっていたら、新しい変更の一覧に戻って選び直す", async () => {
    const { world, become } = await openConnected({ phase: "choosing", changes: [change("b", "web")] });
    world.replies["machine_detaches.create"] = () => {
      become({ phase: "choosing", problem: "changed", at: "2026-01-02T00:01:00.000Z", changes: [change("b", "web", { changes: 3, digest: "d".repeat(64) })] });
      return { ok: false, status: 409, reason: "detach_changes_mismatch" };
    };
    await choose("web", "PC に書き出す");
    await on(next).click();
    await on(() => button("消して切り離す", dialog())).click();
    await shows(connected, "確認した一覧から変わりました", "未コミットの変更 3");
    noDialog();
    expect(radios().some((radio) => radio.checked)).toBe(false);
    expect(next().disabled).toBe(true);
    expect(answers(world)).toHaveLength(1);
  });

  it("変更の一覧を作れなかった・変更を残せなかった結果を出し、やり直せる", async () => {
    const { world, become } = await openConnected({ phase: "failed", problem: "docker_unavailable" });
    world.replies["machine_detaches.create"] = () => {
      become({ phase: "choosing", problem: "save_failed", changes: [change("b", "web")] });
      return { ok: true, item: { machine_id: MACHINE, secret_names: [] } };
    };
    await shows(connected, "変更の一覧を作成できませんでした", "PC で Docker を使えません");
    await on(() => button("もう一度始める", connected())).click();
    await shows(connected, "変更を残せなかったため、何も消していません");
    expect(radios()).toHaveLength(3);
    expect(answers(world)).toEqual([{ step: "start" }]);
  });
});

describe("PC の登録と会話（#1600・#895）", () => {
  const CODE = "example-registration-code-1";
  const registration = (over: Row = {}) => ({ ok: true, item: { machine_id: MACHINE, step: "waiting", name: null, os: null, update: false, attempts_left: 3, containers: null, runtime_outdated: false, expires_at: "2099-01-03T00:10:00.000Z", ...over } });
  const register = part("machine-register");
  const step = (name: string) => () => one(`[data-step="${name}"]`, register());
  function registering(world: LocalWorld): LocalWorld {
    Object.assign(world.replies, {
      "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
      "machine_registrations.create": { ok: true, item: { machine_id: MACHINE, code: CODE, confirm_code: "123456", commands: { macos: `setup --mac --code ${CODE}`, linux: `setup --code ${CODE}` }, expires_at: "2099-01-03T00:10:00.000Z" } },
      "machine_registrations.get": registration(),
    });
    return world;
  }

  it("会話の案内のリンクから登録し、開き直しても続きから進み、会話へ戻ると、つながった知らせが出て、コードは出ない", async () => {
    const SES = id("ses", "e421");
    const talk = `/m/${MACHINE}/c/${SES}/sessions/organizer-1`;
    // リンクの形は nd ランタイムの setting-plans.test.ts（add-pc）が確かめる
    const said = JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:00.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: `次を開いてください。\n\n[PC を登録するページを開く](/me/machines/new?os=wsl&from=${encodeURIComponent(talk)})` }] } });
    const world = registering(newWorld({ session: sessionRow({ container_id: SES, place: { name: SES } }) }));
    pushLines(world, [said]);
    const inputs: Row[] = [];
    world.replies["local_inputs.list"] = () => listOf(inputs);
    await open(talk, world);
    await press(() => link("PC を登録するページを開く"), ["click"]);
    await shows(step("waiting"), CODE);
    expect(button("Windows（WSL2）", step("waiting")()).getAttribute("aria-pressed")).toBe("true");
    expect(sent(world, "machine_registrations.create")).toEqual([expect.objectContaining({ guide: { machine_id: MACHINE, session_id: SES } })]);
    world.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-note", os: "wsl", containers: "ready" });
    await received(() => expect(textOf(step("done")())).toContain("acme-note を登録しました"));
    expect(url()).not.toContain(CODE);
    await open(url(), world);
    await settle(() => void step("done")());
    inputs.push({ input_id: id("inp", "e381"), question_id: null, answers: ["PC「acme-note」が nd-factory につながりました。"], origin: "machine_added", state: "pending", created_at: new Date().toISOString() });
    await press(() => link("会話に戻って続ける", register()), ["click"]);
    await at(talk);
    const shown = () => one(".nd-local-session");
    await shows(shown, "PC「acme-note」が nd-factory につながりました", "nd-factory からの依頼: 「PC を登録」から送った決まった文");
    for (const value of [CODE, "123456"]) expect(textOf(shown())).not.toContain(value);
  });

  it("登録が終わると、その PC の NDF の認証の続けて許可を開ける（#895）", async () => {
    const world = registering(newWorld());
    world.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready" });
    world.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [] } };
    await open("/me/machines/new", world);
    await press(() => link("次へ: NDF の認証を設定", register()), ["click"]);
    await at(`/me?item=auth&machine=${MACHINE}`);
    await settle(() => void part("auth-setup-wizard")());
    expect(sent(world, "machine_registrations.create")).toHaveLength(1);
  });
});

describe("つながらない PC の診断", () => {
  const LOST = id("mch", "e202");
  const [S4, S8] = [id("ses", "e454"), id("ses", "e458")];
  const COMMAND = '"$HOME/Library/Application Support/nd-runtime/bin/nd-runtime" diagnose';
  const OUTPUT = ["--- nd-factory PC の診断 ここから ---", "原因: PC-11 端末キーで署名できません", "直し方: ログインします", "--- nd-factory PC の診断 ここまで ---"].join("\n");
  const PASTED = `taro@taro-macbook ~ % ${COMMAND}\n${OUTPUT}\ntaro@taro-macbook ~ %`;
  const lost = (over: Row = {}) => machineRow({ machine_id: LOST, name: "lost-mac", state: "offline", last_heartbeat_at: "2026-01-02T03:04:05.000Z", key_storage: "secure_enclave", ...over });
  const talkOf = (n: number, container_id: string, last_chunk_at: string) => sessionRow({ container_id, session_id: `organizer-${n}`, place: { name: `dev-${n}` }, last_chunk_at });
  const settingsOf = (machine: unknown) => `/me/machines?machine=${String(machine)}&item=environment`;
  const guide = part("pc-diagnosis");
  const noGuide = () => expect(all('[data-part="pc-diagnosis"]')).toEqual([]);
  const output = () => one("textarea", guide()) as HTMLTextAreaElement;
  const target = () => one("select", guide()) as HTMLSelectElement;
  const send = () => button("渡して原因を聞く", guide()) as HTMLButtonElement;
  const commandIs = (text: string) => settle(() => expect(one("pre", guide()).textContent).toBe(text));
  const inputs = (world: LocalWorld) => sent(world, "local_inputs.create").map((item) => ({ to: item["container_id"], text: (item["answers"] as string[])[0]! }));

  /** つながっている PC で S4 と S8 が動き、別の PC の受信が途絶えている。最後に会話したのは S8 */
  function worldOf(machines: readonly Row[] = [machineRow(), lost()]): LocalWorld {
    const world = newWorld({ session: talkOf(4, S4, "2026-01-02T00:00:00.000Z"), others: [talkOf(8, S8, "2026-01-02T01:00:00.000Z")] });
    world.replies = {
      "feature_flags.get": { ok: true, item: { flags: [{ name: "pc_diagnosis_guide", on: true }] } },
      "machines.list": listOf(machines),
      "session_containers.list": listOf([[4, S4], [8, S8]].map(([n, ses]) => containerRow(String(ses), { name: `作業 ${n}`, short_id: n }))),
      "local_inputs.create": { ok: true, item: { input_id: id("inp", "e303") } },
    };
    return world;
  }

  it("受信が途絶えた PC にだけコマンドの案内を出し、「PC 別」の行のリンクから開ける", async () => {
    const others = [
      machineRow(),
      machineRow({ machine_id: id("mch", "e203"), name: "paused-pc", paused: true }),
      machineRow({ machine_id: id("mch", "e204"), name: "rested-pc", state: "offline", stop: machineStop({}) }),
      machineRow({ machine_id: id("mch", "e205"), name: "quit-pc", state: "offline", stop: machineStop({ kind: "quit" }) }),
    ];
    const world = worldOf([...others, lost()]);
    for (const { machine_id, name } of others) {
      await open(settingsOf(machine_id), world);
      await shows(() => one(".nd-machine-item:has(.nd-machine-dot)"), String(name));
      noGuide();
    }
    await open("/", world);
    await press(() => button("PC 別"), ["click"]);
    const reason = "接続できない理由を調べる";
    await settle(() => void link(reason, one(`section[data-machine="${LOST}"]`)));
    expect(all("a").filter((a) => textOf(a) === reason)).toHaveLength(1);
    await press(() => link(reason), ["click"]);
    await commandIs(COMMAND);
  });

  it("貼り付けた文のうち診断の範囲だけが、選んだセッションに届き、その会話が開く", async () => {
    const world = worldOf();
    await open(settingsOf(LOST), world);
    // 最後に会話したセッションを選んでおく
    await settle(() => expect(target().value).toContain(S8));
    expect(send().disabled).toBe(true);
    await on(output).fill("原因: 端末キーで署名できま");
    await shows(() => one('[role="alert"]', guide()), "出力を読み取れません");
    expect(send().disabled).toBe(true);
    await on(output).fill(PASTED);
    expect(all('[role="alert"]', guide())).toEqual([]);
    const shown = one('[data-part="pc-diagnosis-preview"]', guide()).textContent;
    await on(target).selectOption(target().options[1]!.value);
    await on(send).click();
    await settle(() => expect(url()).toMatch(new RegExp(`/c/${S4}/sessions/organizer-4$`)));
    expect(inputs(world)).toEqual([{ to: S4, text: shown }]);
    expect(shown).toContain(OUTPUT);
    expect(shown).not.toContain("taro");
  });

  it("原因の番号だけでも届く。送れなければ文が残る", async () => {
    const world = worldOf();
    const accepted = world.replies["local_inputs.create"];
    world.replies["local_inputs.create"] = { ok: false, status: 409, reason: "local_machine_read_only" };
    await open(settingsOf(LOST), world);
    await on(output).fill("PC-21");
    await on(send).click();
    await settle(() => void one('[role="alert"]', guide()));
    expect(output().value).toBe("PC-21");
    world.replies["local_inputs.create"] = accepted;
    await on(send).click();
    await settle(() => expect(url()).toMatch(new RegExp(`/c/${S8}/sessions/organizer-8$`)));
    expect(inputs(world).at(-1)).toEqual({ to: S8, text: expect.stringContaining("PC-21 サービスの名前を引けません") });
  });

  it("渡せるセッションが無ければ、出力の直し方で直す手順を出す", async () => {
    const world = worldOf([lost()]);
    world.session = null;
    Object.assign(world.replies, { "local_sessions.list": listOf([]), "session_containers.list": listOf([]) });
    await open(settingsOf(LOST), world);
    await shows(guide, "出力の「直し方」のとおりに直します");
    await commandIs(COMMAND);
    expect(all("textarea", guide())).toEqual([]);
  });

  it("診断の無い版のまま途絶えた PC には、`nd-runtime status` を案内する", async () => {
    await open(settingsOf(LOST), worldOf([machineRow(), lost({ pc_diagnosis: false, runtime_version: "0.41.0" })]));
    await shows(guide, "0.41.0", "nd-runtime status", "名前を消してから");
    expect(textOf(guide())).not.toContain("diagnose");
    expect(all("textarea", guide())).toEqual([]);
  });

  it("OS が分からなければ選ぶとコマンドが出る。PC の Node.js で動く PC には、それで打つ形を出す", async () => {
    await open(settingsOf(LOST), worldOf([machineRow(), lost({ key_storage: "file", node_switch_problem: "fetch_failed" })]));
    await settle(() => void guide());
    expect(all("pre", guide())).toEqual([]);
    await on(() => button("Linux・WSL2", guide())).click();
    await commandIs('node "${XDG_STATE_HOME:-$HOME/.local/state}/nd-runtime/nd-runtime.mjs" diagnose');
  });

  it("フロントもオフラインなら、コマンドは出るが渡せない", async () => {
    await open(settingsOf(LOST), worldOf());
    await on(output).fill(PASTED);
    await settle(() => expect(send().disabled).toBe(false));
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => void window.dispatchEvent(new Event("offline")));
    await shows(guide, "オンラインになると渡せます");
    expect(send().disabled).toBe(true);
    expect((button("コマンドをコピー", guide()) as HTMLButtonElement).disabled).toBe(false);
    expect(output().value).toBe(PASTED);
  });
});
