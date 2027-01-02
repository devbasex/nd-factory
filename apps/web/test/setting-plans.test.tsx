import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { keptDrafts } from "../src/screens/local/kept-draft.ts";
import { SettingPlans, titleOf } from "../src/screens/local/setting-plans.tsx";
import { choose } from "./support/project-settings-world.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 会話の末尾の、設定の案のカード（docs/nd-factory/mission-setting-plans.md）。GitHub へ移って戻る流れと狭い幅の配置は e2e/setting-plans.spec.ts、AI がコマンドで案を出す側は nd-runtime の setting-plans のテストが見る

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const TEAM = id("team", "a001");
const LAB = id("team", "a002");
const WORK = id("prj", "a102");
const PLAN = id("spl", "f601");
const FRAME = { projectNames: new Map(), projectTeams: new Map(), teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }], role: () => "owner" } as unknown as FrameState;

const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const NAMES = { team: null, project: null, machine: null };
const entry = (change: Row, before: Row = {}, names: Row = {}): Row => ({ change, before, names: { ...NAMES, ...names }, state: "open" });
const INVITE = { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" };
const INVITE_TITLE = "ops@example.com をチーム「acme」に招待（メンバー）";
const inviting = () => entry(INVITE, {}, { team: "acme" });
const archiving = () => entry({ kind: "project_archive", project_id: WORK }, { name: "acme-web" }, { project: "acme-web" });

type Reply = (item: Row) => unknown;
type Options = { secrets?: Reply; seats?: Reply; allowed?: string[]; refused?: { index: number; reason: string }; frame?: FrameState; groups?: Row[]; onDeleted?: () => void };
async function open(changes: Row[], { allowed = [], refused, frame = FRAME, groups = [], onDeleted, secrets = () => list([]), seats = () => list([]) }: Options = {}) {
  let rows = changes;
  const { client, calls } = clientOf({
    "setting_plans.list": () => list([{ plan_id: PLAN, machine_id: MACHINE, session_id: SESSION, direct: false, changes: rows, created_at: "2026-01-02T23:59:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }]),
    "github_installations.list": () => list([{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: allowed, private_repositories: [], readers: null }]),
    "account_groups.list": () => list(groups),
    "secrets.list": secrets,
    "seats.list": seats,
    "setting_plans.apply": (item) => {
      if (refused?.index === item["index"]) return { ok: false, status: 403, reason: refused!.reason };
      rows = rows.map((row, index) => (index === item["index"] ? { ...row, state: "applied" } : row));
      return { ok: true, item: { plan_id: PLAN, index: item["index"] } };
    },
  });
  const { host } = render(<SettingPlans client={client as unknown as RouteClient<"R17">} io={io} frame={frame} machineId={MACHINE} sessionId={SESSION} ready kept={keptDrafts(sessionStorage, "usr_example-a", "talk")} onShown={() => {}} onDeleted={onDeleted} />);
  await settle();
  return { host, applied: () => calls.filter(({ name }) => name === "setting_plans.apply").map(({ item }) => item) };
}
const titles = (host: HTMLElement) => [...host.querySelectorAll('input[type="checkbox"]')].map((box) => (box as HTMLInputElement).labels?.[0]?.textContent);
const uncheck = (host: HTMLElement, title: string) => click([...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((box) => box.labels?.[0]?.textContent === title));
const confirm = async (host: HTMLElement, count: number) => {
  click(buttonNamed(host, `確定する（${count} 件）`));
  await settle();
};

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
});
afterEach(unmountAll);

describe("カードに出す変更", () => {
  it("要るリポジトリの一部しか許されていなければ、足りないものだけを示し、足りている変更は先に確定できる", async () => {
    const project = { kind: "project_create", name: "acme-docs", primary_repository: "acme/docs", sub_repositories: ["acme/site"] };
    const { host, applied } = await open([inviting(), entry(project)], { allowed: ["Acme/Docs"] });
    expect([...host.querySelectorAll('[data-part="plan-github"] li')].map((one) => one.textContent)).toEqual(["acme/site"]);
    await confirm(host, 1);
    expect(applied().map((item) => item["index"])).toEqual([0]);
  });

  it("割り当てと見られる範囲を変える変更（K6）と消すと戻せない変更（K7）のほかは、前に書いた行が残っていても出さず、番号は案の中のまま送る（#2541）", async () => {
    const former = [
      entry({ kind: "team_create", name: "acme-lab" }),
      entry({ kind: "team_rename", team_id: TEAM, name: "acme-lab" }, { name: "acme" }),
      entry({ kind: "project_create", team_change: 0, name: "acme-notes", primary_repository: "acme/notes" }),
      entry({ kind: "account", locale: "en" }, { locale: "ja" }),
      entry({ kind: "ndf_user_setting", key: "run.repairs", value: "3" }, { value: null }),
    ];
    expect((await open(former)).host.querySelector('[data-part="setting-plans"]')).toBeNull();
    const { host, applied } = await open([...former, inviting()]);
    expect(titles(host)).toEqual([INVITE_TITLE]);
    await confirm(host, 1);
    expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: former.length, change: INVITE })]);
  });

  it("セッションの開始の案は、始める所と、始めた後に送る文の全文を読んでから確定する", async () => {
    const change = { kind: "session_create", project_id: WORK, machine_id: MACHINE, repository: "acme/docs", name: "手引き", first_message: "README を読んで、\n手引きを書いてください。" };
    const { host, applied } = await open([entry(change, {}, { project: "acme-web", machine: "acme-pc" })]);
    expect(titles(host)).toEqual(["プロジェクト「acme-web」のセッション「手引き」を PC「acme-pc」で開始（acme/docs）"]);
    expect(host.querySelector('[data-part="first-message"]')?.textContent).toContain(change.first_message);
    expect(applied()).toEqual([]);
    await confirm(host, 1);
    expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: 0, change })]);
  });

  it("PC から転送の案は件数だけを出し、登録先の置き場ごとの「シークレット」のページへ送る。会話からは確定できない", async () => {
    const target = (over: Row): Row => ({ candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [], delivery: "ask", replace: false, note: "", ...over });
    const { host } = await open([entry({ kind: "secret_transfer", machine_id: MACHINE, scan_id: id("scn", "e901"), entries: [target({}), target({ candidate: 1, holder: "team", team_id: TEAM })] })]);
    expect(host.textContent).toContain("PC から転送の案が 2 件あります");
    expect(host.textContent).not.toContain("ACME_API_TOKEN");
    expect(host.querySelectorAll("button")).toHaveLength(0);
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/me?item=secrets", `/t/${TEAM}?item=secrets`]);
  });

  it("対象の呼び名と変える前後の値を出し、戻せないことは戻せない変更にだけ書く", async () => {
    const { host, applied } = await open([
      entry({ kind: "project_transfer", project_id: WORK, to_team_id: LAB }, { name: "acme-web" }, { project: "acme-web", team: "acme-lab" }),
      entry({ kind: "project_transfer_accept", transfer_id: id("trf", "a401"), team_id: TEAM }, { name: "acme-api" }, { project: "acme-api", team: "acme" }),
      archiving(),
      entry({ kind: "shared_document_place", project_id: WORK, github_repo: "acme/shared" }, { github_repo: null }, { project: "acme-web" }),
      entry({ kind: "work_repository_create", team_id: LAB, github_repo: "acme/ndf-home" }, {}, { team: "acme-lab" }),
      entry({ kind: "work_repository_update", project_id: WORK, github_repo: "acme/home-next" }, { github_repo: "acme/ndf-home" }, { project: "ndf-home" }),
      entry({ kind: "work_repository_delete", project_id: WORK }, { github_repo: "acme/ndf-home" }, { project: "ndf-home" }),
    ]);
    const change = (kind: string) => host.querySelector(`[data-change="${kind}"]`)!;
    expect(change("project_transfer").textContent).toMatch(/acme-web.*acme-lab/);
    expect(change("project_transfer_accept").textContent).toMatch(/acme-api.*acme/);
    expect(change("work_repository_create").textContent).toContain("チーム「acme-lab」に、ndf-home として acme/ndf-home を登録");
    expect(change("work_repository_update").textContent).toContain("リポジトリ: acme/ndf-home → acme/home-next");
    expect(change("shared_document_place").textContent).toContain("リポジトリ: なし → acme/shared");
    expect([...host.querySelectorAll('[data-part="lost"]')].map((lost) => lost.closest("[data-change]")!.getAttribute("data-change"))).toEqual(["project_archive", "work_repository_update", "work_repository_delete"]);
    expect(applied()).toEqual([]);
    await confirm(host, 7);
    expect(applied().map((item) => item["index"])).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

describe("移しと永久のアーカイブの案に出す、使えなくなる渡し先（#3888）", () => {
  const SEEN = id("prj", "a104");
  const frame = { ...FRAME, projectNames: new Map([[SEEN, "acme-batch"]]) } as FrameState;
  const secret = (name: string, shared?: Row) => ({ secret_id: id("sec", "f431"), name, kind: "env", delivery: "always", ...(shared === undefined ? {} : { shared }) });
  const transferring = () => entry({ kind: "project_transfer", project_id: WORK, to_team_id: LAB }, { name: "acme-web" }, { project: "acme-web", team: "acme-lab" });
  const CARDS: [string, () => Row][] = [["project_transfer", transferring], ["project_archive", archiving]];
  const partOf = (host: HTMLElement, kind: string, part: string) => [...host.querySelectorAll(`[data-change="${kind}"] [data-part="${part}"]`)].map((one) => one.textContent);

  it.each(CARDS)("%s のカードに、見える渡し先の名前を出し、見えない渡し先は外でも使えなくなることだけを出す", async (kind, change) => {
    const asked: Row[] = [];
    const secrets = (item: Row) => {
      asked.push(item);
      return list([secret("ACME_SEEN", { project_ids: [SEEN], has_unseen: false }), secret("ACME_UNSEEN", { project_ids: [], has_unseen: true }), secret("ACME_OWN")]);
    };
    const { host } = await open([change()], { frame, secrets });
    expect(asked).toEqual([expect.objectContaining({ holder: "project", project_id: WORK })]);
    expect(partOf(host, kind, "lost-shares")).toEqual(["次の渡し先でも使えなくなります: acme-batch", "このプロジェクトの外でも使えなくなります"]);
  });

  it.each(CARDS)("%s のカードは、渡し先を読めなければ、シークレットが無いときと違い、読めなかったことを出す", async (kind, change) => {
    const unread = await open([change()], { frame, secrets: () => ({ ok: false, status: 503, reason: "unavailable" }) });
    expect(partOf(unread.host, kind, "secret-names-unread")).toEqual([expect.stringContaining("読めませんでした")]);
    const none = await open([change()], { frame });
    expect(partOf(none.host, kind, "secret-names-unread")).toEqual([]);
  });
});

describe("今あるプロジェクトにリポジトリを足す案（#3492）", () => {
  const ADD = { kind: "repository_add", project_id: WORK, github_repo: "acme/tools" };
  const adding = () => entry(ADD, {}, { project: "acme-web" });
  const frame = { ...FRAME, projectTeams: new Map([[WORK, TEAM]]) } as FrameState;

  it("足す先のプロジェクトの名前とリポジトリと、読めるようになる人を出し、許してあれば確定できる", async () => {
    const { host, applied } = await open([adding()], { allowed: ["Acme/Tools"], frame });
    expect(titles(host)).toEqual(["プロジェクト「acme-web」にリポジトリ acme/tools を追加"]);
    expect(host.querySelector('[data-change="repository_add"]')!.textContent).toContain("プロジェクト「acme-web」を読める人が、acme/tools も読めるようになります");
    expect(host.querySelector('[data-part="plan-github"]')).toBeNull();
    expect(applied()).toEqual([]);
    await confirm(host, 1);
    expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: 0, change: ADD })]);
  });

  it("GitHub App から見えなければ、足りないリポジトリと接続のボタンを出し、そろうまで確定に含めない", async () => {
    const { host } = await open([adding()], { allowed: ["acme/web"], frame });
    const connection = host.querySelector('[data-part="plan-github"]')!;
    expect([...connection.querySelectorAll("li")].map((one) => one.textContent)).toContain("acme/tools");
    expect(connection.textContent).toContain("チーム「acme」");
    expect(connection.querySelector('[data-part="create-repository"]')).toBeNull();
    expect(connection.querySelectorAll("button").length).toBeGreaterThan(0);
    expect(buttonNamed(host, "確定する（0 件）")!.disabled).toBe(true);
  });
});

it("オーナーのチームが 2 つ以上あれば、プロジェクトを割り当てるチームを選ぶまで確定できない。選んだチームと直した名前は、開き直しても残る", async () => {
  const project = { kind: "project_create", name: "acme-shop", primary_repository: "acme/acme-shop" };
  const teams = [{ team_id: TEAM, name: "acme", my_role: "owner" }, { team_id: LAB, name: "acme-lab", my_role: "owner" }];
  const options = { allowed: ["acme/acme-shop"], frame: { ...FRAME, teams } as FrameState };
  const { host, applied } = await open([entry(project)], options);
  expect(buttonNamed(host, "確定する（0 件）")!.disabled).toBe(true);
  choose(host.querySelector("select"), LAB);
  typeInto(host.querySelector('input[type="text"], input:not([type])'), "acme-store");
  expect(applied()).toEqual([]);
  unmountAll();
  const again = await open([entry(project)], options);
  expect([again.host.querySelector("select")!.value, again.host.querySelector<HTMLInputElement>('input[type="text"], input:not([type])')!.value]).toEqual([LAB, "acme-store"]);
  await confirm(again.host, 1);
  expect(again.applied().map((item) => item["change"])).toEqual([{ ...project, name: "acme-store", team_id: LAB }]);
});

it("案に書いてあるチームは使わず、オーナーのチームが 1 人だけのチームのほかに 1 つなら、それを選んで出す", async () => {
  const SOLO = id("team", "a003");
  const project = { kind: "project_create", name: "acme-shop", primary_repository: "acme/acme-shop" };
  const teams = [{ team_id: LAB, name: "acme-lab", my_role: "owner" }, { team_id: SOLO, name: "acme-home", my_role: "owner", solo: true }, { team_id: TEAM, name: "acme", my_role: "member" }];
  const { host, applied } = await open([entry({ ...project, team_id: SOLO })], { allowed: ["acme/acme-shop"], frame: { ...FRAME, teams } as FrameState });
  expect(host.querySelector("select")!.value).toBe(LAB);
  await confirm(host, 1);
  expect(applied().map((item) => item["change"])).toEqual([{ ...project, team_id: LAB }]);
});

it("権限の無い変更は、理由を出してそこで止まり、残りを送らない", async () => {
  const { host, applied } = await open([inviting(), archiving(), inviting()], { refused: { index: 1, reason: "role_insufficient" } });
  await confirm(host, 3);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("この操作をする役割がありません");
  expect(applied().map((item) => item["index"])).toEqual([0, 1]);
  expect(host.querySelectorAll('[data-state="open"]')).toHaveLength(2);
});

it("名前を直し、外した変更を残して、選んだ変更だけを確定する。確定の前には何も送らない", async () => {
  const project = { kind: "project_create", name: "acme-docs", primary_repository: "acme/docs" };
  const { host, applied } = await open([inviting(), entry(project), archiving()], { allowed: ["acme/docs"] });
  expect(host.textContent).toContain("確定するまで何も変わりません");
  expect(titles(host)).toEqual([INVITE_TITLE, "チーム「acme」に、プロジェクト「acme-docs」を作成（メイン acme/docs）", "プロジェクト「acme-web」を永久にアーカイブ"]);
  typeInto(host.querySelector('input[type="text"], input:not([type])'), "acme-handbook");
  uncheck(host, "プロジェクト「acme-web」を永久にアーカイブ");
  expect(applied()).toEqual([]);
  await confirm(host, 2);
  expect(host.textContent).toContain("設定を変更しました");
  expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: 0, change: INVITE }), expect.objectContaining({ plan_id: PLAN, index: 1, change: { ...project, team_id: TEAM, name: "acme-handbook" } })]);
  expect(host.querySelector('[data-change="project_archive"]')!.getAttribute("data-state")).toBe("open");
});

it("消すと戻せない変更は、対象の呼び名と失うものを出し、外した変更は確定しない", async () => {
  const team = { kind: "team_delete", team_id: LAB };
  const machine = { kind: "machine_delete", machine_id: MACHINE, removal_kind: "compromised" };
  const session = { kind: "session_delete", machine_id: MACHINE, session_id: id("ses", "e422") };
  const { host, applied } = await open([
    entry(team, { name: "acme-lab" }, { team: "acme-lab" }),
    entry(machine, { name: "acme-pc" }, { machine: "acme-pc" }),
    entry(session, { unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false } }, { machine: "acme-pc", session: "古い作業" }),
    entry({ ...session, session_id: id("ses", "e423") }, { unsaved: null }, { machine: "acme-pc", session: "別の作業" }),
  ]);
  expect(titles(host)).toEqual(["チーム「acme-lab」を削除", "PC「acme-pc」の登録を解除（盗難・紛失・不正利用の疑い）", "PC「acme-pc」のセッション「古い作業」を削除", "PC「acme-pc」のセッション「別の作業」を削除"]);
  const lost = () => [...host.querySelectorAll('[data-part="lost"]')];
  expect(lost()).toHaveLength(4);
  for (const one of lost()) expect(one.textContent).toContain("元に戻せません");
  const [old, other] = [...host.querySelectorAll('[data-change="session_delete"]')];
  expect(old!.textContent).toContain("保存していない変更 2 件 ・ push していないコミット 1 件");
  expect(other!.textContent).toContain("未保存の変更があれば、削除せずに残します");
  uncheck(host, "PC「acme-pc」のセッション「別の作業」を削除");
  await confirm(host, 3);
  expect(applied().map((item) => item["change"])).toEqual([team, machine, session]);
  expect(lost()).toHaveLength(1);
});

it("退会は、サインアウトすることを出し、ほかの変更の後に確定して、退会の後の手順（onDeleted）を呼ぶ", async () => {
  const onDeleted = vi.fn();
  const leave = { kind: "account_delete" };
  const { host, applied } = await open([entry(leave, { display_name: "acme-dev" }), inviting()], { onDeleted });
  expect(titles(host)[0]).toBe("退会してアカウント「acme-dev」を削除");
  expect(host.querySelector('[data-change="account_delete"]')!.textContent).toContain("確定するとサインアウトします");
  await confirm(host, 2);
  expect(applied().map((item) => item["change"])).toEqual([INVITE, leave]);
  expect(onDeleted).toHaveBeenCalledOnce();
});

it("シークレットを移す案は、本人が移す先を選ぶまで確定できず、選んだ変更だけを、選んだ先を添えて送る", async () => {
  const [B, C] = [id("acg", "fa01"), id("acg", "fa02")];
  const moving = (n: number) => entry({ kind: "secret_move", secret_id: id("sec", `f41${n}`) }, { name: `ACME_KEY_${n}`, account_group: B });
  const groups = [{ account_group: "default", name: "取引先 A" }, { account_group: B, name: "取引先 B" }, { account_group: C, name: "取引先 C" }];
  const { host, applied } = await open([moving(1), moving(2)], { groups });
  expect(titles(host)).toEqual([1, 2].map((n) => `シークレット「ACME_KEY_${n}」のアカウントグループを変更`));
  expect(host.textContent).toContain("今のアカウントグループ: 取引先 B");
  const selects = () => [...host.querySelectorAll("select")];
  expect([...selects()[0]!.options].map((option) => option.textContent)).toEqual(["アカウントグループを選択", "取引先 A", "取引先 C", "どのグループでも使う"]);
  expect(buttonNamed(host, "確定する（0 件）")!.disabled).toBe(true);
  choose(selects()[0], C);
  expect(buttonNamed(host, "確定する（1 件）")!.disabled).toBe(false);
  choose(selects()[1], "any");
  expect(applied()).toEqual([]);
  await confirm(host, 2);
  expect(applied().map((item) => item["change"])).toEqual([{ kind: "secret_move", secret_id: id("sec", "f411"), account_group: C }, { kind: "secret_move", secret_id: id("sec", "f412"), account_group: "any" }]);
});

describe("シークレットを別のプロジェクトへ渡す案（#3887）", () => {
  const BATCH = id("prj", "a103");
  const KEY = id("sec", "f421");
  const SHARE = { kind: "secret_share", project_id: WORK, name: "ACME_API_KEY", to_project_id: BATCH };
  const sharing = () => entry(SHARE, { name: "acme-site", to_name: "acme-batch", secret_id: KEY, team_id: TEAM, to_team_id: LAB }, { project: "acme-site", to_project: "acme-batch", team: "Acme 開発" });
  const secrets = () => list([{ secret_id: KEY, name: "ACME_API_KEY", kind: "env", delivery: "always", description: "見本の API を呼ぶ" }]);
  const seats = () => list([{ user_id: id("usr", "b001"), display_name: "acme-dev", role: "owner" }, { user_id: id("usr", "b002"), display_name: "acme-ops", role: "member" }]);
  const unread = () => ({ ok: false, status: 404, reason: "not_found" });

  it("渡すもの・元と渡し先・使える人の全員・渡るとどうなるかを出し、確定したときだけ案のまま送る", async () => {
    const { host, applied } = await open([sharing()], { secrets, seats });
    expect(titles(host)).toEqual(["シークレット「ACME_API_KEY」を、プロジェクト「acme-site」から「acme-batch」へ渡す"]);
    const card = host.querySelector('[data-part="secret-share"]')!;
    for (const part of ["ACME_API_KEY（環境変数・いつも渡す）", "見本の API を呼ぶ", "「acme-site」→「acme-batch」（チーム「Acme 開発」）", "後からこのチームに入る人も使えます"]) expect(card.textContent).toContain(part);
    expect([...card.querySelectorAll('[data-part="share-people"] li')].map((one) => one.textContent)).toEqual(["acme-dev（オーナー）", "acme-ops（メンバー）"]);
    expect([...card.querySelectorAll('[data-part="share-effects"] li')].map((one) => one.textContent)).toEqual([expect.stringMatching(/AI とコードは、値を読めます/), expect.stringMatching(/入れ替えると、渡し先にも効きます/), expect.stringMatching(/取り戻せません/)]);
    expect(applied()).toEqual([]);
    await confirm(host, 1);
    expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: 0, change: SHARE })]);
  });

  it.each(["seats", "secrets"] as const)("%s を読めなければ確定できず、もう一度読んで読めれば確定できる", async (failing) => {
    let fails = true;
    const replies = { secrets, seats };
    const { host, applied } = await open([sharing()], { ...replies, [failing]: () => (fails ? unread() : replies[failing]()) });
    expect(host.querySelector('[data-part="share-people"]')).toBeNull();
    expect(buttonNamed(host, "確定する（0 件）")!.disabled).toBe(true);
    fails = false;
    click(buttonNamed(host, "もう一度読む"));
    await settle();
    expect(host.querySelectorAll('[data-part="share-people"] li')).toHaveLength(2);
    await confirm(host, 1);
    expect(applied()).toHaveLength(1);
  });

  it("案のシークレットが元に無くなっていれば、確定できない", async () => {
    const { host } = await open([sharing()], { seats });
    expect(host.querySelector('[data-part="share-unread"]')).not.toBeNull();
    expect(buttonNamed(host, "確定する（0 件）")!.disabled).toBe(true);
  });

  it.each([["name_taken", "削除してから渡してください"], ["role_insufficient", "両方のチームのオーナーに頼んで"], ["value_required", "値を登録してから"], ["state_mismatch", "出し直しを頼んで"]])("断られたら（%s）、渡していないことが分かる理由と、次にすることを出す", async (reason, next) => {
    const { host } = await open([sharing()], { secrets, seats, refused: { index: 0, reason } });
    await confirm(host, 1);
    expect(host.querySelector('[data-part="setting-plans"]')!.textContent).toContain(next);
    expect(titles(host)).toHaveLength(1);
  });
});

describe("自分のプロジェクトの設定を変える種類（#3975）", () => {
  const HOLDERS = { team: "acme", project: "acme-web" };
  const SECRET = { target: { holder: "project", project_id: WORK }, name: "ACME_API_KEY" };
  const REPOSITORY = { project_id: WORK, github_repo: "acme/docs" };
  const ROLE_ARN = "arn:aws:iam::123456789012:role/acme-deploy";
  const SEAT = { team_id: TEAM, user_id: id("usr", "b001") };
  const HELD = { kind: "secret_entry", place: { holder: "project", project_id: WORK }, name: "ACME_SIGNING_KEY", secret_kind: "env", delivery: "ask", held: id("hld", "c001"), held_bytes: 64 };
  const OWN: [Row, string, string][] = [
    [{ kind: "secret_update", ...SECRET, delivery: "always" }, "シークレット「ACME_API_KEY」の用途・渡し方・渡すときを変更", "Change how the secret “ACME_API_KEY” is described or passed"],
    [{ kind: "secret_delete", ...SECRET }, "シークレット「ACME_API_KEY」を削除", "Delete the secret “ACME_API_KEY”"],
    [{ kind: "repository_remove", ...REPOSITORY }, "プロジェクト「acme-web」からリポジトリ acme/docs を削除", "Remove the repository acme/docs from the project “acme-web”"],
    [{ kind: "repository_documents", ...REPOSITORY, doc_branch: null, doc_paths: ["docs"] }, "プロジェクト「acme-web」のリポジトリ acme/docs の、文書の場所を変更", "Change the document location of the repository acme/docs in the project “acme-web”"],
    [{ kind: "seat_update", ...SEAT, role: "owner" }, "チーム「acme」の「acme-dev」の役割をオーナーにする", "Change the role of “acme-dev” in the team “acme” to Owner"],
    [{ kind: "seat_delete", ...SEAT }, "チーム「acme」から「acme-dev」を削除", "Remove “acme-dev” from the team “acme”"],
    [{ kind: "cloud_federation", project_id: WORK, aws: null }, "プロジェクト「acme-web」のクラウドの連携を変更", "Change the cloud connection of the project “acme-web”"],
  ];
  const HELD_TITLE = "シークレット「ACME_SIGNING_KEY」を、預けた値で登録";
  const rowOf = (change: Row) => entry(change, { display_name: "acme-dev" }, HOLDERS);

  it.each([...OWN, [HELD, HELD_TITLE, "Register the secret “ACME_SIGNING_KEY” with the value held on the PC"] as [Row, string, string]])("%j の題は、日本語と英語で出る", (change, ja, en) => {
    const described = rowOf(change) as unknown as Parameters<typeof titleOf>[1];
    expect((["ja", "en"] as const).map((locale) => titleOf(createI18n(locale, "UTC", () => 0).t, described))).toEqual([ja, en]);
  });

  it("どの種類も、選んで確定できる。送るのは案と同じ変更", async () => {
    const { host, applied } = await open(OWN.map(([change]) => rowOf(change)));
    expect(titles(host)).toEqual(OWN.map(([, ja]) => ja));
    await confirm(host, OWN.length);
    expect(applied()[0]).toMatchObject({ index: 0, change: OWN[0]![0] });
  });

  it.each<[Row, Row, string[]]>([
    [{ kind: "secret_update", ...SECRET, delivery: "always", description: null }, { delivery: "ask", description: "前の用途" }, ["渡すとき: 開始時に選んだ回だけ渡す → いつも渡す", "何に使うか: 前の用途 → なし", "登録先: プロジェクト「acme-web」"]],
    [{ kind: "secret_delete", ...SECRET, target: { holder: "team", team_id: TEAM } }, {}, ["元に戻せません", "登録先: チーム「acme」", "ほかのプロジェクトでも使っていれば"]],
    [{ kind: "repository_documents", ...REPOSITORY, doc_branch: null, doc_paths: ["docs", "design"] }, { doc_branch: "main", doc_paths: ["docs"] }, ["読むブランチ: main → 既定のブランチ", "文書のフォルダー: docs → docs design", "GitHub で読めないメンバーも読めます"]],
    [{ kind: "seat_update", ...SEAT, role: "owner" }, { role: "member" }, ["役割: メンバー → オーナー", "ほかのプロジェクトを見られる人も変わります"]],
    [{ kind: "seat_delete", ...SEAT }, { role: "member" }, ["ほかのプロジェクトを見られる人も変わります"]],
    [{ kind: "cloud_federation", project_id: WORK, aws: null }, { aws: { role_arn: ROLE_ARN, delivery: "ask" } }, [`AWS: ${ROLE_ARN}（開始時に選んだ回だけ渡す） → なし`]],
  ])("%j は、確定の前に、前と後の値と、ほかへ及ぶことを読める", async (change, before, texts) => {
    const { host } = await open([entry(change, before, HOLDERS)]);
    for (const text of texts) expect(host.textContent).toContain(text);
  });

  it("渡し先を 1 つに決められない渡しの案は、その理由を出し、確定できない", async () => {
    const share = { kind: "secret_share", project_id: WORK, name: "ACME_API_KEY", to_project_id: id("prj", "b009") };
    const { host } = await open([entry(share, { name: "acme-web", team_id: TEAM, secret_id: id("sec", "b001") }, { project: "acme-web", to_project: "acme-nowhere" })]);
    expect(host.querySelector('[data-part="share-unresolved"]')!.textContent).toContain("確定できません");
    expect(buttonNamed(host, "確定する（0 件）")!.disabled).toBe(true);
  });

  it("預けた値の登録が混ざっていれば、別のカードに出し、ほかの変更だけを、案の中の番号のまま送る", async () => {
    const { host, applied } = await open([rowOf(HELD), inviting()]);
    expect(titles(host)).toEqual([INVITE_TITLE]);
    expect(host.querySelectorAll('[data-part="held-entry"]')).toHaveLength(1);
    await confirm(host, 1);
    expect(applied()).toEqual([expect.objectContaining({ index: 1, change: INVITE })]);
  });
});

describe("変更の見出し（現状固定。#3385）", () => {
  const { t } = createI18n("ja", "UTC", () => 0);
  const HOLDERS = { team: "acme", project: "acme-web", machine: "acme-pc", session: "talk" };
  const NEW_PROJECT = { kind: "project_create", name: "docs", primary_repository: "acme/docs" };
  it.each<[Row, string]>([
    [{ kind: "team_create", name: "lab" }, "チーム「lab」を作成"],
    [{ kind: "team_rename", name: "lab" }, "チーム「acme」の名前を「lab」にする"],
    [{ ...NEW_PROJECT, team_id: TEAM }, "チーム「acme」に、プロジェクト「docs」を作成（メイン acme/docs）"],
    [{ ...NEW_PROJECT, team_id: TEAM, sub_repositories: ["acme/a", "acme/b"] }, "チーム「acme」に、プロジェクト「docs」を作成（メイン acme/docs・サブ acme/a acme/b）"],
    [{ ...NEW_PROJECT, sub_repositories: ["acme/a"] }, "プロジェクト「docs」を作成（リポジトリ acme/docs acme/a）"],
    [{ kind: "project_rename", name: "web-2" }, "プロジェクト「acme-web」の名前を「web-2」にする"],
    [{ kind: "account", locale: "en" }, "アカウントの設定を変更"],
    [{ kind: "project_transfer" }, "プロジェクト「acme-web」をチーム「acme」へ移管（動いているセッションを止める）"],
    [{ kind: "project_transfer_accept" }, "プロジェクト「acme-web」の移管を、チーム「acme」で受け入れる"],
    [{ kind: "project_archive" }, "プロジェクト「acme-web」を永久にアーカイブ"],
    [{ kind: "invitation_create", email: "ops@example.com", role: "member" }, "ops@example.com をチーム「acme」に招待（メンバー）"],
    [{ kind: "shared_document_place", github_repo: "acme/shared" }, "プロジェクト「acme-web」の共有文書の置き場を acme/shared にする"],
    [{ kind: "shared_document_place", github_repo: null }, "プロジェクト「acme-web」の共有文書の置き場の指定を解除"],
    [{ kind: "work_repository_create", github_repo: "acme/home" }, "チーム「acme」に、ndf-home として acme/home を登録"],
    [{ kind: "work_repository_update", github_repo: "acme/home" }, "ndf-home「acme-web」を acme/home に変更"],
    [{ kind: "work_repository_delete" }, "ndf-home「acme-web」の登録を解除"],
    [{ kind: "account_delete" }, "退会してアカウント「acme-dev」を削除"],
    [{ kind: "team_delete" }, "チーム「acme」を削除"],
    [{ kind: "machine_delete", removal_kind: "compromised" }, "PC「acme-pc」の登録を解除（盗難・紛失・不正利用の疑い）"],
    [{ kind: "secret_move" }, "シークレット「ACME_API_TOKEN」のアカウントグループを変更"],
    [{ kind: "session_delete" }, "PC「acme-pc」のセッション「talk」を削除"],
  ])("%j", (change, title) => {
    const before = { display_name: "acme-dev", name: "ACME_API_TOKEN" };
    expect(titleOf(t, entry(change, before, HOLDERS) as unknown as Parameters<typeof titleOf>[1])).toBe(title);
  });

  it("読めない呼び名は、名前を読めないと出す", () => {
    const unread = (change: Row) => titleOf(t, entry(change) as unknown as Parameters<typeof titleOf>[1]);
    expect([{ kind: "project_transfer" }, { kind: "session_delete" }, { kind: "account_delete" }, { kind: "secret_move" }].map(unread)).toEqual([
      "プロジェクト「（名前を読めません）」をチーム「（名前を読めません）」へ移管（動いているセッションを止める）",
      "PC「（名前を読めません）」のセッション「（名前を読めません）」を削除",
      "退会してアカウント「（名前を読めません）」を削除",
      "シークレット「（名前を読めません）」のアカウントグループを変更",
    ]);
  });
});
