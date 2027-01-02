import installationsDoc from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import invitationsDoc from "@nd-factory/contracts/generated/dummy/invitations.list.json";
import projectsDoc from "@nd-factory/contracts/generated/dummy/projects.list.json";
import transfersDoc from "@nd-factory/contracts/generated/dummy/project_transfers.list.json";
import secretsDoc from "@nd-factory/contracts/generated/dummy/secrets.list.json";
import seatsDeleteDoc from "@nd-factory/contracts/generated/dummy/seats.delete.json";
import seatsDoc from "@nd-factory/contracts/generated/dummy/seats.list.json";
import seatsUpdateDoc from "@nd-factory/contracts/generated/dummy/seats.update.json";
import teamDoc from "@nd-factory/contracts/generated/dummy/teams.get.json";
import usersDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Route, Routes, useLocation, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, type AppDeps } from "../src/app/App.tsx";
import type { BootState } from "../src/app/boot.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { DEVICE_PARTS } from "../src/app/device.ts";
import { GITHUB_FLOW_KEY } from "../src/app/github-flow.ts";
import type { FrameState, Role, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { Locale } from "../src/i18n/locales.ts";
import { createTranslator } from "../src/i18n/translate.ts";
import type { ApiReply, ApiSender } from "../src/offline/api-transport.ts";
import type { HeaderTeam } from "../src/screens/settings/attention.ts";
import { teamConnectorsPath } from "../src/routes/route-table.ts";
import { SettingsPlaceContext } from "../src/screens/settings/attention.ts";
import { onStaleReads } from "../src/screens/shared/stale-reads.ts";
import { TeamScreen } from "../src/screens/team.tsx";
import { CATALOG } from "../src/ui/catalog.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";

// R9 チーム（#28 の Task 19）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
// 生成した見本の最初の正常例から、1 件（item）または一覧（items）を取り出す
const normalItem = (doc: unknown): Row => (doc as { normal: { item: Row }[] }).normal[0]!.item;
const normalItems = (doc: unknown): Row[] => (doc as { normal: { items: Row[] }[] }).normal[0]!.items;
const TEAM = normalItem(teamDoc);
const TEAM_ID = TEAM["team_id"] as string;
const SEATS = normalItems(seatsDoc);
// 持ち主が読む席の見本。呼び名の無い席がアカウントの表示を持つ
const OWNER_SEATS = (seatsDoc as unknown as { byRole: { owner: { items: Row[] }[] } }).byRole.owner[0]!.items;
// 見本の席のうち、指定した役割の最初の席
const seatWithRole = (role: string): Row => SEATS.find((s) => s["role"] === role)!;
const INVITATIONS = normalItems(invitationsDoc);
const PROJECTS = normalItems(projectsDoc);
const TRANSFERS = normalItems(transfersDoc);
// ダミーの失敗の見本（生成物）のうち、最後の持ち主の失敗。フロントは、サーバーが返す形のとおりこの失敗を受ける
type Failure = { ok: false; status: number; reason: string };
const failureOf = (doc: unknown, reason: string): Failure => (doc as { failures: Failure[] }).failures.find((f) => f.reason === reason)!;
const LAST_OWNER_DELETE = failureOf(seatsDeleteDoc, "last_owner");
const LAST_OWNER_UPDATE = failureOf(seatsUpdateDoc, "last_owner");
const INVITATION = "inv_01935b4e-7c2a-7d10-8f3e-00000000b201";
const CREATED_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a030";

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

type Pending = { answerTag: string; deadline: string };

// 端末のデータを使える口。press は確定待ちに置き、pendingOf はその対象の件を返す
function deviceOf() {
  const pending = new Map<string, Pending>();
  const listeners = new Set<() => void>();
  const press = vi.fn(async (draft: { targetId: string }) => {
    pending.set(draft.targetId, { answerTag: `tag-${pending.size + 1}`, deadline: "2026-01-03T00:00:00.000Z" });
    for (const l of listeners) l();
    return `tag-${pending.size}`;
  });
  const device = {
    takeRejection: () => null,
    begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
    apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
    readSnapshot: async () => ({ kind: "none" }),
    press,
    withdraw: async () => "removed",
    pendingOf: async (targetId: string) => pending.get(targetId) ?? null,
    watch: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
    subscribe: () => () => {},
  } as unknown as ScreenDevice;
  return { device, press };
}

const net = { online: true };
const ioOf = (screenDevice: ScreenDevice | null): ScreenIo => ({
  online: () => net.online,
  readTime: async () => null,
  device: screenDevice,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const frameOf = (role: Role, teams: FrameState["teams"] = [{ team_id: TEAM_ID, name: "acme", my_role: role }]): FrameState => ({
  projectNames: new Map(),
  projectTeams: new Map(),
  teams,
  // R9 はルートの teamId で役割を決める
  role: () => role,
});

// 枠の一覧（teams.list・projects.list）を読み直させた知らせを受ける。書いた後の読み直しの表から届く
const placeStops: (() => void)[] = [];
afterEach(() => placeStops.splice(0).forEach((stop) => stop()));

type Handler = (name: string, item: Row) => unknown;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

type Replies = Partial<Record<string, (item: Row) => unknown>>;

const COMPANY_UNSET = { team_id: TEAM_ID, company_domains: [], google_cloud_projects: [], aws_accounts: [], version: null };

// 呼ぶたびに新しい応答を作る（呼び出しの間で同じオブジェクトを使い回さない）
const DEFAULT_REPLIES: Replies = {
  "teams.get": () => ({ ok: true, item: TEAM }),
  "seats.list": () => list(SEATS),
  "invitations.list": () => list(INVITATIONS),
  "projects.list": () => list(PROJECTS),
  "project_transfers.list": () => list(TRANSFERS),
  "teams.create": () => ({ ok: true, item: { team_id: CREATED_TEAM } }),
  "invitations.accept": () => ({ ok: true, item: { team_id: TEAM_ID, invitation_id: INVITATION } }),
  "connector_companies.get": () => ({ ok: true, item: COMPANY_UNSET }),
  "users.get": () => ({ ok: true, item: normalItem(usersDoc) }),
  // 同じページの項目（GitHub との接続・監査ログ）が読む分
  "github_installations.list": () => list(normalItems(installationsDoc)),
  "audit_records.list": () => list([]),
};
const FALLBACK_REPLY = () => ({ ok: true, item: {} });

const handlerOf =
  (over: Replies = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    const byDefault = Object.hasOwn(DEFAULT_REPLIES, name) ? DEFAULT_REPLIES[name] : undefined;
    return (byDefault ?? FALLBACK_REPLY)(item);
  };

function Where() {
  const location = useLocation();
  return <output data-path={location.pathname} data-search={location.search} />;
}

function screen(handler: Handler, options: { role?: Role; device?: ScreenDevice | null; at?: string; locale?: Locale; self?: string; teams?: FrameState["teams"]; flags?: ReadonlyMap<string, boolean> } = {}) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      // 応答を待たせる見本（Promise を返す）も受ける
      return reply([await handler(name, items[0]!)]);
    },
  };
  const reloadPlaces = vi.fn();
  placeStops.push(onStaleReads(["teams.list", "projects.list"], reloadPlaces));
  const view = render(
    <FeatureFlagsContext value={options.flags ?? new Map()}>
      <TeamScreen
        client={client as unknown as RouteClient<"R9">}
        io={ioOf(options.device === undefined ? deviceOf().device : options.device)}
        role="unknown"
        frame={frameOf(options.role ?? "owner", options.teams)}
        self={options.self ?? null}
        params={{ teamId: TEAM_ID }}
      />
      <Where />
    </FeatureFlagsContext>,
    createI18n(options.locale ?? "ja", "UTC", () => NOW),
    options.at ?? `/t/${TEAM_ID}`,
  );
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named, reloadPlaces };
}

// 主の読み出し（チームと席）と、別の組で並べて読む一覧（招待・プロジェクト・受け入れ待ち）がどれも出るまで待つ
const rowsReady = (host: HTMLElement) =>
  until(() => {
    expect(host.querySelector('[data-state="rows"]')).not.toBeNull();
    expect(host.querySelector('[data-state="loading"]')).toBeNull();
  });
const section = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-section="${name}"]`)!;
const dialog = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="dialog"]');
const dialogButton = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === name);
const where = (host: HTMLElement) => host.querySelector("output")!;
const type = (input: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) => {
  if (!input) throw new Error("書く欄が無い");
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const choose = (select: HTMLSelectElement | null | undefined, value: string) => {
  if (!select) throw new Error("選ぶ欄が無い");
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const seatRow = (host: HTMLElement, userId: unknown) => host.querySelector<HTMLElement>(`[data-seat="${String(userId)}"]`)!;
const seatName = (host: HTMLElement, seat: Row) => seatRow(host, seat["user_id"]).querySelector("span")?.textContent;

const READS = ["teams.get", "seats.list", "invitations.list", "projects.list", "project_transfers.list"];
const MANAGE = ["名前を変更", "メンバーを招待", "削除", "メンバーにする", "オーナーにする", "取り下げる", "受け入れる", "プロジェクトを作成"];

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
  net.online = true;
});
afterEach(() => {
  unmountAll();
});

describe("サーバーの側の無い操作（#958）", () => {
  it.each(["owner", "member"] as const)("%s に、利用量と上限の項目を出さず、その操作も呼ばない。?item= で直に開いても出ない", async (role) => {
    const { host, calls } = screen(handlerOf(), { role, at: `/t/${TEAM_ID}?item=usage` });
    await rowsReady(host);
    // チームを消す項目は持ち主にだけ出す
    expect([...host.querySelectorAll("[data-item]")].map((row) => row.getAttribute("data-item"))).toEqual(["name", "members", "github", "projects", "secrets", "audit", ...(role === "owner" ? ["delete"] : [])]);
    const unserved: ReadonlySet<string> = new Set(UNSERVED_OPERATIONS);
    expect(calls.filter((c) => unserved.has(c.name))).toEqual([]);
  });
});

describe("コネクタの項目（#3405）", () => {
  const connectorsRow = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-item="connectors"]');
  const ON = new Map([["connectors", true], ["connectors.notion", true]]);

  it.each([
    ["読めていない", new Map<string, boolean>()],
    ["全体が Off", new Map([["connectors", false], ["connectors.notion", true]])],
  ])("トグル connectors が%s間は、?item= で直に開いても項目を出さず、登録も読まない", async (_label, flags) => {
    const { host, named } = screen(handlerOf(), { flags, at: `/t/${TEAM_ID}?item=connectors` });
    await rowsReady(host);
    expect(connectorsRow(host)).toBeNull();
    expect(host.querySelector('[data-part="team-connectors"]')).toBeNull();
    expect(named("connector_apps.list")).toEqual([]);
  });

  it.each(["owner", "member"] as const)("On なら、%s に使える種類を並べ、このチームの登録を読む", async (role) => {
    const { host, named } = screen(handlerOf({ "connector_apps.list": () => list([]), "connector_limits.list": () => list([{ connector: "notion", limit: null, version: null }]) }), { role, flags: ON, at: `/t/${TEAM_ID}?item=connectors` });
    await rowsReady(host);
    expect(connectorsRow(host)?.textContent).toContain("1 種類を使えます");
    expect(connectorsRow(host)?.querySelector('[data-connector="notion"]')?.textContent).toContain("アプリの登録は不要です");
    expect(named("connector_apps.list")[0]!.item).toMatchObject({ team_id: TEAM_ID });
    // 種類のトグルが On でない種類は出さない
    expect(host.textContent).not.toContain("HubSpot");
  });

  // Google につなぐページの「会社のドメインを登録する」の行き先が teamConnectorsPath であることは、connect-google.test.tsx が見る
  it("「会社のドメインを登録する」から移ったページで、そのまま会社のドメインを登録できる", async () => {
    let company: Row = COMPANY_UNSET;
    const replies: Replies = {
      "connector_apps.list": () => list([{ connector: "google_workspace", updated_at: "2026-01-01T00:00:00.000Z", version: 1 }]),
      "connector_limits.list": () => list([]),
      "connector_companies.get": () => ({ ok: true, item: company }),
      "connector_companies.update": (item) => ({ ok: true, item: (company = { ...item, version: 1 }) }),
    };
    const { host, named } = screen(handlerOf(replies), { role: "owner", flags: new Map([["connectors", true], ["connectors.google_workspace", true]]), at: teamConnectorsPath(TEAM_ID) });
    await until(() => expect(connectorsRow(host)?.textContent).toContain("会社のドメインを登録してください"));
    const card = host.querySelector<HTMLElement>('[data-part="company-domain-needed"]')!;
    typeInto(card.querySelector("input")!, "example.org");
    click(buttonNamed(card, "保存"));
    await until(() => expect(host.querySelector('[data-part="team-company"] dd')?.textContent).toBe("example.org"));
    expect(named("connector_companies.update")[0]!.item).toMatchObject({ team_id: TEAM_ID, company_domains: ["example.org"], version: null });
  });

  it.each([
    ["ja", "外部サービス", ["AI がサービスをツールとして使", "コマンドやスクリプトに渡す値"]],
    ["en", "External services", ["use a service as a tool", "values for commands and scripts"]],
  ] as const)("「外部サービス」の見出しの下にコネクタとシークレットを並べ、両方に違いの 1 文を出す（%s）", async (locale, title, words) => {
    const { host } = screen(handlerOf({ "connector_apps.list": () => list([]), "connector_limits.list": () => list([{ connector: "notion", limit: null, version: null }]) }), { locale, flags: ON, at: `/t/${TEAM_ID}?item=secrets` });
    await rowsReady(host);
    const group = host.querySelector<HTMLElement>('[data-part="item-group"]')!;
    expect(group.querySelector("h2")?.textContent).toBe(title);
    expect([...group.querySelectorAll("[data-item]")].map((item) => item.getAttribute("data-item"))).toEqual(["connectors", "secrets"]);
    const guides = [...group.querySelectorAll('[data-part="guide"]')];
    expect(guides.map((guide) => guide.querySelector("a")?.getAttribute("href"))).toEqual([`/t/${TEAM_ID}?item=secrets`, `/t/${TEAM_ID}?item=connectors`]);
    for (const guide of guides) for (const word of words) expect(guide.textContent).toContain(word);
  });

  it("全体だけが On なら、使える種類が無いことを出す", async () => {
    const { host, named } = screen(handlerOf(), { flags: new Map([["connectors", true]]), at: `/t/${TEAM_ID}?item=connectors` });
    await rowsReady(host);
    expect(connectorsRow(host)?.textContent).toContain("使えるコネクタは、まだありません");
    expect(named("connector_apps.list")).toEqual([]);
  });
});

describe("削除した「チャイルドモード」と「子ども」の項目（#3432）", () => {
  it.each(["child-mode", "children"])("オーナーが ?item=%s で開いても、ほかの項目だけが同じ順に並ぶ", async (item) => {
    const { host } = screen(handlerOf(), { at: `/t/${TEAM_ID}?item=${item}` });
    await rowsReady(host);
    expect([...host.querySelectorAll("[data-item]")].map((row) => row.getAttribute("data-item"))).toEqual(["name", "members", "github", "projects", "secrets", "audit", "delete"]);
    expect(host.textContent).not.toMatch(/チャイルドモード|子ども/);
  });
});

describe("チーム（R9）の招待のリンク", () => {
  const link = `/t/${TEAM_ID}?invitation=${INVITATION}`;

  it("招待のリンクから開くと、チームの中身を読まず、招待を受ける操作だけを出す", async () => {
    const { host, calls } = screen(handlerOf(), { at: link });
    await until(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
    expect(calls.map((c) => c.name).filter((n) => READS.includes(n))).toEqual([]);
    expect(host.querySelector("[data-section]")).toBeNull();
    expect(host.textContent).not.toContain(SEATS[0]!["display_name"] as string);
    for (const name of MANAGE) expect(buttonNamed(host, name)).toBeUndefined();
  });

  it("役割が分からなくても（席がまだ無い）、招待を受ける操作を出す", async () => {
    const { host } = screen(handlerOf(), { at: link, role: "unknown" });
    await until(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
  });

  it("受けて成功したら、枠の一覧を読み直し、invitation を外した R9 へ移る", async () => {
    const { host, named, reloadPlaces } = screen(handlerOf(), { at: link });
    await until(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
    click(buttonNamed(host, "招待を承認"));
    await until(() => expect(where(host).dataset["search"]).toBe(""));
    expect(named("invitations.accept")[0]!.item).toMatchObject({ invitation_id: INVITATION, team_id: TEAM_ID });
    expect(where(host).dataset["path"]).toBe(`/t/${TEAM_ID}`);
    expect(reloadPlaces).toHaveBeenCalled();
    // 一般のレイアウトに移り、チームの中身を読む
    await rowsReady(host);
  });

  it.each([404, 409])("受けるがアイテムの %i を受けると「この招待は使えません」を出し、チームの中身を出さない", async (status) => {
    const { host, calls } = screen(handlerOf({ "invitations.accept": () => ({ ok: false, status, reason: status === 404 ? "not_found" : "state_mismatch" }) }), { at: link });
    await until(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
    click(buttonNamed(host, "招待を承認"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("この招待は使えません"));
    expect(where(host).dataset["search"]).toBe(`?invitation=${INVITATION}`);
    expect(calls.map((c) => c.name).filter((n) => READS.includes(n))).toEqual([]);
  });

  // 招待の状態の理由のコードは、コードごとの文で出し、受けられない理由が分かるようにする（#4 の設計の決定 5、受け入れ条件 81）
  it.each(["invitation_accepted", "invitation_withdrawn", "invitation_expired"] as const)("受けるが 409 %s を受けると、その理由の文を出す", async (reason) => {
    const { host } = screen(handlerOf({ "invitations.accept": () => ({ ok: false, status: 409, reason }) }), { at: link });
    await until(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
    click(buttonNamed(host, "招待を承認"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(createTranslator("ja")(`errors.reason.${reason}`)));
  });

  it("つながっていなければ、招待を受けるを押せない", async () => {
    net.online = false;
    const { host, named } = screen(handlerOf(), { at: link });
    await until(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
    click(buttonNamed(host, "招待を承認"));
    await until(() => expect(host.textContent).toContain("オンラインになると使えます"));
    expect(named("invitations.accept")).toHaveLength(0);
  });
});

describe("チーム（R9）", () => {
  it.each([
    ["owner", " ・ 受け入れ待ち 2 件"],
    ["member", ""],
  ] as const)("プロジェクトは、このチームの件数と、持ち主には受け入れ待ちの数と、一覧へのリンクだけを出し、開かない（%s。#2323）", async (role, waiting) => {
    const { host } = screen(handlerOf(), { role });
    await rowsReady(host);
    const row = host.querySelector<HTMLElement>('[data-item="projects"]')!;
    const own = PROJECTS.filter((p) => p["team_id"] === TEAM_ID);
    expect(own.length).toBeLessThan(PROJECTS.length);
    await until(() => expect(row.querySelector(".nd-settings-name small")?.textContent).toBe(`${own.length} 件${waiting}`));
    expect([...row.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["プロジェクトの一覧を開く", `/projects?team=${TEAM_ID}`]]);
    expect(row.querySelectorAll("button, [data-section], .nd-settings-body")).toHaveLength(0);
  });

  it("名前・席・招待を出す", async () => {
    const { host } = screen(handlerOf());
    await rowsReady(host);
    expect(section(host, "name").querySelector("input")?.value).toBe(TEAM["name"]);
    expect(section(host, "seats").querySelectorAll("[data-seat]")).toHaveLength(SEATS.length);
    expect(section(host, "invitations").querySelectorAll("[data-invitation]")).toHaveLength(INVITATIONS.length);
  });

  // 現状固定（#3369）。TeamBody を分ける前の出力を期待値にした
  describe("項目の並びと今の値", () => {
    // 項目ごとの、状態の印と今の値
    const itemsOf = (host: HTMLElement) =>
      Object.fromEntries([...host.querySelectorAll<HTMLElement>("[data-item]")].map((row) => [row.getAttribute("data-item"), `${row.querySelector(".nd-settings-mark")!.textContent} ${row.querySelector(".nd-settings-name small")?.textContent ?? "-"}`]));
    const none = () => list([]);
    const failed = () => ({ ok: false, status: 503, reason: "unavailable" });
    const SECRETS = normalItems(secretsDoc);
    const asMember = { name: "✓ acme", members: "✓ 3 人", github: "✓ acme", projects: "✓ 1 件", secrets: `✓ ${SECRETS.length} 件登録済み`, audit: " 自分の操作だけを表示します" };
    const asOwner = { ...asMember, members: "✓ 3 人 ・ 招待中 1 人", projects: "✓ 1 件 ・ 受け入れ待ち 2 件", audit: " 承認・招待・設定の変更の記録", delete: " チームとメンバーの登録を消します" };

    it.each([
      ["持ち主", "owner", {}, asOwner],
      ["メンバー", "member", {}, asMember],
      ["役割が分からない人", "unknown", {}, asMember],
      [
        "何も無いチームの持ち主",
        "owner",
        { "invitations.list": none, "projects.list": none, "project_transfers.list": none, "github_installations.list": none, "secrets.list": none },
        { ...asOwner, members: "✓ 3 人", github: "○ プロジェクトの作成に必要です", projects: "○ 0 件", secrets: "○ API キーや接続情報を登録できます" },
      ],
      [
        "並べて読む一覧を読めなかった持ち主",
        "owner",
        { "invitations.list": failed, "projects.list": failed, "project_transfers.list": failed, "github_installations.list": failed, "secrets.list": failed },
        { ...asOwner, members: "✓ 3 人", github: " -", projects: " -", secrets: " -" },
      ],
    ] as const)("%s", async (_name, role, over, expected) => {
      const { host } = screen(handlerOf({ "secrets.list": () => list(SECRETS), ...over }), { role });
      await rowsReady(host);
      await until(() => expect(itemsOf(host)).toEqual(expected));
      expect(Object.keys(itemsOf(host))).toEqual(Object.keys(expected));
    });

    it("1 人だけのチームは、招待の節の代わりに、招待できないことを出す", async () => {
      const { host } = screen(handlerOf({ "teams.get": () => ({ ok: true, item: { ...TEAM, solo: true } }) }));
      await rowsReady(host);
      expect(section(host, "invitations")).toBeNull();
      expect(host.querySelector('[data-item="members"]')!.textContent).toContain("このチームは 1 人だけのチームです");
      expect(section(host, "github").textContent).toContain("「ndf-home」に戻って");
    });
  });

  it("チームを読めなければ項目を出さず、「もう一度」で GitHub との接続のほかの組をどれも読み直す", async () => {
    let failing = true;
    const { host, named } = screen(handlerOf({ "teams.get": () => (failing ? { ok: false, status: 503, reason: "unavailable" } : { ok: true, item: TEAM }) }));
    await until(() => expect(buttonNamed(host, "もう一度")).toBeDefined());
    expect([host.querySelector('[data-state="rows"]'), host.querySelectorAll("[data-item]").length, host.querySelector('[data-part="team-select"]') !== null]).toEqual([null, 0, true]);
    const counts = () => [...READS, "github_installations.list"].map((name) => named(name).length);
    const before = counts();
    failing = false;
    click(buttonNamed(host, "もう一度"));
    await rowsReady(host);
    expect(counts().map((count, n) => count - before[n]!)).toEqual([1, 1, 1, 1, 1, 0]);
  });

  it.each([
    ["見つからなければ", true, { "teams.get": () => ({ ok: false, status: 404, reason: "not_found" }) }, "notFound"],
    ["つながらなければ", false, {}, "offlineNotCached"],
  ] as const)("%s、項目を出さずにその状態を出す", async (_name, online, over, state) => {
    net.online = online;
    const { host } = screen(handlerOf(over));
    await until(() => expect(host.querySelector(`.nd-empty[data-state="${state}"]`)).not.toBeNull());
    expect([host.querySelectorAll("[data-item]").length, host.querySelector('[data-part="team-select"]') !== null]).toEqual([0, true]);
  });

  it("持ち主が見ると、呼び名の無い席と、席を外す確認の文にアカウントの表示を出す", async () => {
    const { host } = screen(handlerOf({ "seats.list": () => list(OWNER_SEATS) }));
    await rowsReady(host);
    const nameless = OWNER_SEATS.find((s) => s["display_name"] === "")!;
    expect(seatName(host, nameless)).toBe("ops@example.com");
    click(buttonNamed(seatRow(host, nameless["user_id"]), "削除"));
    expect(dialog(host)?.textContent).toContain("ops@example.com");
  });

  it("アカウントの表示が応答に無ければ、呼び名の無い席どうしを ID の末尾で見分けられる", async () => {
    const nameless = SEATS.map((s) => ({ ...s, display_name: "" }));
    const { host } = screen(handlerOf({ "seats.list": () => list(nameless) }));
    await rowsReady(host);
    expect(nameless.map((s) => seatName(host, s))).toEqual(["00b001", "00b002", "00b003"].map((id) => `表示名がありません（ID の末尾: ${id}）`));
  });

  it("呼び名のある席は呼び名を出し、自分の席にだけ「あなた」の印を付ける", async () => {
    const self = seatWithRole("owner");
    const { host } = screen(handlerOf(), { self: self["user_id"] as string });
    await rowsReady(host);
    for (const s of SEATS.filter((x) => x["display_name"] !== "")) expect(seatName(host, s)).toBe(s["display_name"]);
    const marked = SEATS.filter((s) => [...seatRow(host, s["user_id"]).querySelectorAll("span")].some((e) => e.textContent === "あなた"));
    expect(marked).toEqual([self]);
  });

  it("招待の一覧が読めなくても、チームと席は出し、招待の節に読めなかったことを出す", async () => {
    const { host } = screen(handlerOf({ "invitations.list": () => ({ ok: false, status: 503, reason: "unavailable" }) }));
    await rowsReady(host);
    expect(section(host, "seats").querySelectorAll("[data-seat]")).toHaveLength(SEATS.length);
    expect(section(host, "invitations").textContent).toContain("読めませんでした");
  });

  it("メンバーには全員の席を出し、管理の操作を出さない", async () => {
    const { host } = screen(handlerOf(), { role: "member" });
    await rowsReady(host);
    expect(section(host, "seats").querySelectorAll("[data-seat]")).toHaveLength(SEATS.length);
    expect(section(host, "name").textContent).toContain(TEAM["name"] as string);
    for (const name of MANAGE) expect(buttonNamed(host, name)).toBeUndefined();
    // 変えられる欄を出さない。監査ログの絞り込みは読むための選択なので除く
    const fields = [...host.querySelectorAll('[data-section] select, [data-section] input, [data-section] textarea')].filter((e) => e.closest('[data-section="filters"]') === null);
    expect(fields).toEqual([]);
    // 変えられるのはオーナーだけだと示す
    expect(host.querySelector('[data-part="owner-only"]')?.textContent).toBe("変更できるのはオーナーだけです。メンバーには、見られる項目だけを表示しています。");
  });

  it("役割が分からない間は、持ち主向けの操作を出さない", async () => {
    const { host } = screen(handlerOf(), { role: "unknown" });
    await rowsReady(host);
    for (const name of MANAGE) expect(buttonNamed(host, name)).toBeUndefined();
  });

  it("持ち主が役割を変えると、席の利用者・版・新しい役割を送る", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    const member = seatWithRole("member");
    click(buttonNamed(seatRow(host, member["user_id"]), "オーナーにする"));
    await until(() => expect(named("seats.update")).toHaveLength(1));
    expect(named("seats.update")[0]!.item).toEqual({ team_id: TEAM_ID, user_id: member["user_id"], version: member["version"], role: "owner" });
    await until(() => expect(host.querySelector('[data-part="note"]')?.textContent).toBe("役割を変更しました"));
  });

  it("外す確認に、その人に渡したことのあるシークレットの名前と、替える案内を出す", async () => {
    const { host, named } = screen(handlerOf({ "given_secrets.list": () => list([{ secret_id: "sec_example", name: "ACME_API_KEY", given_at: "2026-01-02T23:00:00.000Z" }]) }));
    await rowsReady(host);
    const member = seatWithRole("member");
    expect(named("given_secrets.list")).toHaveLength(0);
    click(buttonNamed(seatRow(host, member["user_id"]), "削除"));
    await until(() => expect(dialog(host)?.querySelector('[data-part="secret-names"] li')?.textContent).toBe("ACME_API_KEY"));
    expect(dialog(host)?.textContent).toContain("元のサービスで新しい値に替えてください");
    expect(named("given_secrets.list")[0]!.item).toMatchObject({ team_id: TEAM_ID, user_id: member["user_id"] });
  });

  it("外すは確認のダイアログを通し、理由の欄の値を送る。409 を受けると理由を出す", async () => {
    const { host, named } = screen(handlerOf({ "seats.delete": () => ({ ok: false, status: 409, reason: "state_mismatch" }) }));
    await rowsReady(host);
    const member = seatWithRole("member");
    click(buttonNamed(seatRow(host, member["user_id"]), "削除"));
    expect(dialog(host)?.textContent).toContain("メンバーを削除しますか");
    type(dialog(host)?.querySelector("textarea"), "退職のため");
    click(dialogButton(host, "削除"));
    await until(() => expect(named("seats.delete")).toHaveLength(1));
    expect(named("seats.delete")[0]!.item).toEqual({ team_id: TEAM_ID, user_id: member["user_id"], version: member["version"], reason: "退職のため" });
    await until(() => expect(host.querySelector('[data-part="note"][role="alert"]')).not.toBeNull());
  });

  // 最後の持ち主の失敗（409 last_owner）は、理由と次にすることを 1 つの文で出す。外すでもメンバーにするでも同じ文で、
  // 状態の食い違い（409 state_mismatch）の文にも、表に無い理由の汎用の文にもならない
  describe("最後の持ち主の失敗", () => {
    const LAST_OWNER_NOTE = "チームのオーナーが 0 人になるため、操作できません。先に別の人をオーナーにしてください";
    const noteOf = (host: HTMLElement) => host.querySelector('[data-part="note"][role="alert"]')?.textContent;

    it("見本は、2 操作とも 409 last_owner である", () => {
      expect(LAST_OWNER_DELETE).toEqual({ ok: false, status: 409, reason: "last_owner" });
      expect(LAST_OWNER_UPDATE).toEqual({ ok: false, status: 409, reason: "last_owner" });
    });

    it("外すを確認の後に送ると、専用の文を出す", async () => {
      const { host, named } = screen(handlerOf({ "seats.delete": () => LAST_OWNER_DELETE }));
      await rowsReady(host);
      const owner = seatWithRole("owner");
      click(buttonNamed(seatRow(host, owner["user_id"]), "削除"));
      type(dialog(host)?.querySelector("textarea"), "退職のため");
      click(dialogButton(host, "削除"));
      await until(() => expect(named("seats.delete")).toHaveLength(1));
      await until(() => expect(noteOf(host)).toBe(LAST_OWNER_NOTE));
    });

    it("メンバーにするを押すと、外すと同じ専用の文を出す", async () => {
      const { host, named } = screen(handlerOf({ "seats.update": () => LAST_OWNER_UPDATE }));
      await rowsReady(host);
      const owner = seatWithRole("owner");
      click(buttonNamed(seatRow(host, owner["user_id"]), "メンバーにする"));
      await until(() => expect(named("seats.update")).toHaveLength(1));
      expect(named("seats.update")[0]!.item).toMatchObject({ user_id: owner["user_id"], role: "member" });
      await until(() => expect(noteOf(host)).toBe(LAST_OWNER_NOTE));
    });

    it("文は、理由（持ち主が 0 人になる）と次にすること（先に別の人を持ち主にする）の両方を含み、状態の食い違いの文と汎用の文ではない", async () => {
      const { host } = screen(handlerOf({ "seats.update": () => LAST_OWNER_UPDATE }));
      await rowsReady(host);
      const owner = seatWithRole("owner");
      click(buttonNamed(seatRow(host, owner["user_id"]), "メンバーにする"));
      await until(() => expect(noteOf(host)).toBeDefined());
      expect(noteOf(host)).toContain("オーナーが 0 人になる");
      expect(noteOf(host)).toContain("先に別の人をオーナーにして");
      expect(noteOf(host)).not.toBe("状態が変わりました");
      expect(noteOf(host)).not.toBe("処理できませんでした");
    });
  });

  // 招く欄は項目の中にあり、ダイアログを開かない（#1545）
  const invite = (host: HTMLElement) => section(host, "invitations").querySelector<HTMLElement>('[data-part="invite"]')!;

  it("人を招く欄は項目の中にあり、メールの形でない値は入力欄の文言を出し、送らない。直すと送る", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    expect(buttonNamed(section(host, "invitations"), "メンバーを招待")).toBeUndefined();
    type(invite(host).querySelector("input"), "not-an-email");
    click(buttonNamed(invite(host), "招待してリンクをコピー"));
    expect(invite(host).textContent).toContain("メールアドレスを入力し直してください");
    expect(named("invitations.create")).toHaveLength(0);
    type(invite(host).querySelector("input"), "new@example.com");
    choose(invite(host).querySelector("select"), "owner");
    click(buttonNamed(invite(host), "招待してリンクをコピー"));
    await until(() => expect(named("invitations.create")).toHaveLength(1));
    expect(named("invitations.create")[0]!.item).toMatchObject({ team_id: TEAM_ID, email: "new@example.com", role: "owner" });
    expect(dialog(host)).toBeNull();
  });

  it("待っている招待だけに取り下げるを出し、確かめずにすぐ送る。もう一度招待できることを押す前に書く（#1545）", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    const rows = [...section(host, "invitations").querySelectorAll<HTMLElement>("[data-invitation]")];
    const pending = INVITATIONS.filter((i) => i["state"] === "pending");
    expect(rows.filter((r) => buttonNamed(r, "取り下げる") !== undefined)).toHaveLength(pending.length);
    expect(section(host, "invitations").textContent).toContain("もう一度招待できます");
    click(buttonNamed(rows.find((r) => r.dataset["invitation"] === pending[0]!["invitation_id"])!, "取り下げる"));
    expect(dialog(host)).toBeNull();
    await until(() => expect(named("invitations.delete")).toHaveLength(1));
    expect(named("invitations.delete")[0]!.item).toEqual({ team_id: TEAM_ID, invitation_id: pending[0]!["invitation_id"] });
  });

  describe("招待のリンクを写す", () => {
    const writeText = vi.fn(async (_text: string) => {});
    const NEW_ID = "inv_01935b4e-7c2a-7d10-8f3e-00000000b299";
    const linkOf = (id: unknown) => `${window.location.origin}/t/${TEAM_ID}?invitation=${String(id)}`;
    beforeEach(() => {
      writeText.mockClear();
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    });
    afterEach(() => {
      Reflect.deleteProperty(navigator, "clipboard");
    });

    it("「招待してリンクをコピー」の 1 回で招いてリンクを写し、その招待の行にもリンクが出る。写したリンクを開くと受けられる（#1545）", async () => {
      const rows = [...INVITATIONS];
      const { host } = screen(
        handlerOf({
          "invitations.list": () => list(rows),
          "invitations.create": () => {
            rows.push({ ...INVITATIONS.find((i) => i["state"] === "pending")!, invitation_id: NEW_ID });
            return { ok: true, item: { invitation_id: NEW_ID } };
          },
        }),
      );
      await rowsReady(host);
      type(invite(host).querySelector("input"), "new@example.com");
      click(buttonNamed(invite(host), "招待してリンクをコピー"));
      await until(() => expect(writeText.mock.calls).toEqual([[linkOf(NEW_ID)]]));
      await until(() => expect(host.querySelector('[data-part="note"]')?.textContent).toBe("招待しました。リンクをコピーしたので、相手に送ってください"));
      const row = () => host.querySelector<HTMLElement>(`[data-invitation="${NEW_ID}"]`)!;
      await until(() => expect(row()).not.toBeNull());
      expect(row().querySelector('[data-part="invitation-link"]')?.textContent).toBe(linkOf(NEW_ID));
      click(buttonNamed(row(), "リンクをコピー"));
      await until(() => expect(row().querySelector('[role="status"]')?.textContent).toBe("リンクをコピーしました"));
      expect(writeText.mock.calls).toEqual([[linkOf(NEW_ID)], [linkOf(NEW_ID)]]);

      const copied = new URL(writeText.mock.calls[0]![0]);
      const invited = screen(handlerOf(), { at: `${copied.pathname}${copied.search}`, role: "unknown" });
      await until(() => expect(buttonNamed(invited.host, "招待を承認")).toBeDefined());
      click(buttonNamed(invited.host, "招待を承認"));
      await until(() => expect(invited.named("invitations.accept")[0]?.item).toMatchObject({ invitation_id: NEW_ID, team_id: TEAM_ID }));
    });

    const STATES = ["pending", "accepted", "withdrawn", "expired"];
    it.each([
      ["owner", ["pending"]],
      ["member", []],
      ["unknown", []],
    ] as const)("役割が %s のとき、リンクを出す招待の状態は %j だけ", async (role, linked) => {
      const { host } = screen(handlerOf({ "invitations.list": () => list(STATES.map((state) => ({ ...INVITATIONS[0]!, invitation_id: state, state }))) }), { role });
      await rowsReady(host);
      const rows = [...host.querySelectorAll<HTMLElement>("[data-invitation]")];
      expect(rows).toHaveLength(STATES.length);
      expect(rows.filter((r) => r.querySelector('[data-part="invitation-link"]') !== null).map((r) => r.dataset["invitation"])).toEqual(linked);
      expect(rows.filter((r) => buttonNamed(r, "リンクをコピー") !== undefined).map((r) => r.dataset["invitation"])).toEqual(linked);
    });
  });

  it("つながっていない間は、確定待ちにできない操作を押しても送らない", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    net.online = false;
    const member = seatWithRole("member");
    click(buttonNamed(seatRow(host, member["user_id"]), "オーナーにする"));
    await until(() => expect(host.textContent).toContain("オンラインになると使えます"));
    expect(named("seats.update")).toHaveLength(0);
  });
});

// 設定の「チーム」の一番上のチームの切り替えと、ヘッダーで選んだチームとのそろえ方（#684）。
// ルートの teamId を URL から読み、移った先のチームでページを作り直す
describe("チーム（R9）のチームの切り替え", () => {
  const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
  const ONE = [{ team_id: TEAM_ID, name: "acme", my_role: "owner" }];
  const TWO = [...ONE, { team_id: TEAM_B, name: "acme-lab", my_role: "member" }];

  function Routed({ client, io, frame }: { client: RouteClient<"R9">; io: ScreenIo; frame: FrameState }) {
    const params = useParams();
    return <TeamScreen client={client} io={io} role="unknown" frame={frame} self={null} params={params as { teamId: string }} />;
  }

  function placed(options: { teams?: FrameState["teams"]; selected?: string | null; picked?: HeaderTeam["picked"] } = {}) {
    const client = { call: async (name: string, items: readonly Row[]) => reply([handlerOf()(name, items[0]!)]) } as unknown as RouteClient<"R9">;
    const io = ioOf(deviceOf().device);
    const frame = { ...frameOf("owner"), teams: options.teams ?? TWO };
    const select = vi.fn();
    const draw = (picked: HeaderTeam["picked"], selected: string | null) => (
      <SettingsPlaceContext value={{ attention: [], teamId: null, header: { selected, picked, select } }}>
        <Routes>
          <Route path="/t/:teamId" element={<Routed client={client} io={io} frame={frame} />} />
        </Routes>
        <Where />
      </SettingsPlaceContext>
    );
    const view = render(draw(options.picked ?? null, options.selected === undefined ? TEAM_ID : options.selected), createI18n("ja", "UTC", () => NOW), `/t/${TEAM_ID}?item=members`);
    // ヘッダーで選ぶと、選んでいるチームも替わる
    return { ...view, select, pick: (picked: NonNullable<HeaderTeam["picked"]>) => view.rerender(draw(picked, picked.teamId)) };
  }

  const picker = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="team-select"]');
  const openList = (host: HTMLElement) => click(picker(host)?.querySelector(".nd-menu-button"));
  const chooseTeam = (host: HTMLElement, teamId: string) => {
    openList(host);
    click(picker(host)?.querySelector(`[data-team="${teamId}"]`));
  };
  const at = (host: HTMLElement) => `${where(host).dataset["path"]}${where(host).dataset["search"]}`;

  it("チームが 1 つでも、一番上に名前と自分の役割を出し、一覧の末尾に「チームを作る」を置く。「すべてのチーム」は出さない", async () => {
    const { host } = placed({ teams: ONE });
    await rowsReady(host);
    expect(picker(host)?.querySelector(".nd-menu-button")?.textContent).toBe("acmeオーナー");
    openList(host);
    expect([...picker(host)!.querySelectorAll("[data-team]")].map((b) => b.getAttribute("data-team"))).toEqual([TEAM_ID]);
    expect(buttonNamed(picker(host)!.querySelector(".nd-menu-foot")!, "チームを作成")).toBeDefined();
  });

  it("設定の中でほかのチームを選ぶと、開いている項目を保ってそのチームへ移る", async () => {
    const { host } = placed();
    await rowsReady(host);
    chooseTeam(host, TEAM_B);
    await until(() => expect(at(host)).toBe(`/t/${TEAM_B}?item=members`));
    await rowsReady(host);
    expect(picker(host)?.querySelector(".nd-menu-button")?.textContent).toBe("acme-labメンバー");
  });

  it("ヘッダーでチームを選ぶと、設定もそのチームへ移り、開いている項目を保つ", async () => {
    const { host, pick } = placed();
    await rowsReady(host);
    pick({ teamId: TEAM_B, count: 1 });
    await until(() => expect(at(host)).toBe(`/t/${TEAM_B}?item=members`));
  });

  it("ヘッダーで「すべてのチーム」を選んでも、開いた時点に残っていた選びでも、設定は移らない", async () => {
    const { host, pick } = placed({ picked: { teamId: TEAM_B, count: 1 } });
    await rowsReady(host);
    pick({ teamId: null, count: 2 });
    await rowsReady(host);
    expect(at(host)).toBe(`/t/${TEAM_ID}?item=members`);
  });

  it("設定でチームを替えると、ヘッダーもそのチームにする", async () => {
    const { host, select } = placed({ selected: TEAM_ID });
    await rowsReady(host);
    expect(select).not.toHaveBeenCalled();
    chooseTeam(host, TEAM_B);
    await until(() => expect(select).toHaveBeenCalledWith(TEAM_B));
  });

  it("ヘッダーが「すべてのチーム」のときは、設定でチームを替えてもヘッダーを替えない", async () => {
    const { host, select } = placed({ selected: null });
    await rowsReady(host);
    chooseTeam(host, TEAM_B);
    await until(() => expect(at(host)).toBe(`/t/${TEAM_B}?item=members`));
    await rowsReady(host);
    expect(select).not.toHaveBeenCalled();
  });

  const kept = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="kept"]');
  const visibleName = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-section="name"]')].find((el) => el.closest('[style*="display: none"]') === null)?.querySelector("input");

  it("書きかけの入力があるときに設定で切り替えると、確かめずに移り、「入力に戻る」で元のチームの書きかけへ戻る（#1545）", async () => {
    const { host } = placed();
    await rowsReady(host);
    type(section(host, "name").querySelector("input"), "acme-renamed");
    chooseTeam(host, TEAM_B);
    expect(dialog(host)).toBeNull();
    await until(() => expect(at(host)).toBe(`/t/${TEAM_B}?item=members`));
    await until(() => expect(kept(host)?.textContent).toContain("前のチームの書きかけの入力"));
    click(buttonNamed(kept(host)!, "入力に戻る"));
    await until(() => expect(at(host)).toBe(`/t/${TEAM_ID}?item=members`));
    await until(() => expect(visibleName(host)?.value).toBe("acme-renamed"));
    expect(kept(host)).toBeNull();
  });

  it("書きかけの入力があるときにヘッダーで選ぶと、確かめずに移り、「入力に戻る」を出す（#1545）", async () => {
    const { host, pick } = placed();
    await rowsReady(host);
    type(section(host, "name").querySelector("input"), "acme-renamed");
    pick({ teamId: TEAM_B, count: 1 });
    await until(() => expect(at(host)).toBe(`/t/${TEAM_B}?item=members`));
    expect(dialog(host)).toBeNull();
    await until(() => expect(kept(host)).not.toBeNull());
  });

  it("書きかけの入力が無ければ、確かめずに移り、「入力に戻る」も出さない", async () => {
    const { host } = placed();
    await rowsReady(host);
    chooseTeam(host, TEAM_B);
    expect(dialog(host)).toBeNull();
    await until(() => expect(at(host)).toBe(`/t/${TEAM_B}?item=members`));
    await rowsReady(host);
    expect(kept(host)).toBeNull();
  });

  it("つながらないときは、名前と役割を出したまま「チームを作る」を押せない", async () => {
    net.online = false;
    const { host } = placed({ teams: ONE });
    await until(() => expect(picker(host)).not.toBeNull());
    expect(picker(host)?.querySelector(".nd-menu-button")?.textContent).toBe("acmeオーナー");
    openList(host);
    expect(buttonNamed(picker(host)!.querySelector(".nd-menu-foot")!, "チームを作成")?.disabled).toBe(true);
  });
});

// アプリに組み込んで、API の送信の口の応答から描く。役割は枠が読む teams.list の my_role から決まる（#4 の受け入れ条件 40・81）
describe("アプリに組み込んだチーム（R9）", () => {
  const USER = normalItem(usersDoc);
  const mounted: (() => void)[] = [];
  afterEach(() => {
    for (const unmount of mounted.splice(0)) unmount();
    window.history.replaceState(null, "", "/");
  });

  async function app(path: string, role: "owner" | "member", over: Replies = {}) {
    window.history.replaceState(null, "", path);
    const handler = handlerOf({ "teams.list": () => list([{ team_id: TEAM_ID, name: "acme", my_role: role }]), ...over });
    const calls: string[] = [];
    const send: ApiSender = async (call) => {
      calls.push(call.name);
      return reply([handler(call.name, call.items[0] as Row)]);
    };
    const deps: AppDeps = {
      i18n: createI18n("ja", "UTC", () => NOW),
      connectivity: { online: () => true, subscribe: () => () => {} },
      sender: () => send,
      reload: vi.fn(),
      components: CATALOG,
      device: DEVICE_PARTS,
    };
    const state: BootState = {
      kind: "ready",
      self: { kind: "ok", user: { id: USER["user_id"] as string, created_at: USER["created_at"] as string, locale: "ja", time_zone: "UTC" } },
      idps: ["google"],
      relogin: async () => {},
      api: { baseUrl: "https://api.example.com", session: async () => SESSION as never, opened: SESSION, refresh: async () => false },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mounted.push(() => (act(() => root.unmount()), host.remove()));
    await act(async () => root.render(<App deps={deps} state={state} />));
    return { host, calls };
  }

  // ページは遅れて読み込むので、描き終わるまで待つ
  const shown = (check: () => void) => vi.waitFor(async () => {
    await act(async () => {});
    check();
  }, { timeout: 2000, interval: 1 });

  const FROM_API: Replies = {
    "teams.get": () => ({ ok: true, item: { ...TEAM, name: "acme-from-api" } }),
    "seats.list": () => list([{ ...seatWithRole("owner"), display_name: "api-owner" }, { ...seatWithRole("member"), display_name: "api-member" }]),
    "invitations.list": () => list([{ ...INVITATIONS[0]!, email: "from-api@example.com" }]),
  };

  it.each([
    ["ほかのページから開いた接続は、終わるとそのページへ戻る", "&back=%2Fsetup", "/setup"],
    ["チームの設定から始めた接続は、その項目に残る", "", `/t/${TEAM_ID}`],
    ["アプリの外の戻り先は使わない", "&back=%2F%2Fexample.com", `/t/${TEAM_ID}`],
  ])("%s（#2568）", async (_label, back, landed) => {
    const STATE = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    sessionStorage.setItem(GITHUB_FLOW_KEY, JSON.stringify({ teamId: TEAM_ID, state: STATE, returned: { code: "acme-code" } }));
    const repositories = [{ repository_id: 2001, name: "acme/web", linked: false, elsewhere: false, uses: [] }];
    const { calls } = await app(`/t/${TEAM_ID}?item=github${back}`, "owner", {
      ...FROM_API,
      "github_installations.verify": () => ({ ok: true, item: { state: STATE, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "selected", repositories }] } }),
      "github_installations.link": () => ({ ok: true, item: { team_id: TEAM_ID, installation_id: 1001 } }),
    });
    await shown(() => expect(calls).toContain("github_installations.link"));
    await shown(() => expect(window.location.pathname).toBe(landed));
    sessionStorage.clear();
  });

  it("セットアップ（R18）の GitHub との接続を、R9 へ移らずにその場で始め、端末のデータを使えなくてもダイアログを出さない。戻る先は R18（#687・#688・#1542）", async () => {
    const STATE = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    const started = { state: STATE, install_url: "https://github.com/apps/acme-nd-factory/installations/new", authorize_url: "https://github.com/login/oauth/authorize" };
    const { host, calls } = await app("/setup", "owner", {
      "github_installations.list": () => list([]),
      "github_installations.start": () => ({ ok: true, item: started }),
    });
    const install = () => host.querySelector('[data-setup-step="github"]')?.querySelector<HTMLButtonElement>("button") ?? undefined;
    await shown(() => expect(install()?.textContent).toBe("GitHub App インストール"));
    // 同じページの「PC を登録」に、通信を監視するツールをオフにする案内も出る
    expect(host.querySelector('[data-setup-step="machine"]')?.textContent).toMatch(/Netskope.*最初のセッションが始まるまでオフ/);
    click(install()!);
    // 端末の記録を持たない構成でも、2 回送っても結果が増えない操作は聞かずに送る
    await shown(() => expect(JSON.parse(sessionStorage.getItem(GITHUB_FLOW_KEY) ?? "{}")).toEqual({ teamId: TEAM_ID, state: STATE, back: "/setup" }));
    expect(window.location.pathname).toBe("/setup");
    expect(calls.filter((c) => c === "github_installations.start")).toHaveLength(1);
    // PC の登録のステップは、開くと登録のコードを作るので、端末のデータを使えないと送ってよいかを聞く（R20 と同じ）。GitHub の側は聞かない
    expect(host.querySelector('[data-setup-step="github"] [role="dialog"]')).toBeNull();
    sessionStorage.clear();
  });

  it("招待のリンクから開くと、招待を受けるだけを出し、チームの中身を読まない", async () => {
    const { host, calls } = await app(`/t/${TEAM_ID}?invitation=${INVITATION}`, "member");
    await shown(() => expect(buttonNamed(host, "招待を承認")).toBeDefined());
    expect(host.querySelector("[data-section]")).toBeNull();
    for (const action of MANAGE) expect(buttonNamed(host, action)).toBeUndefined();
    expect(calls.filter((c) => ["teams.get", "seats.list", "invitations.list"].includes(c))).toEqual([]);
  });

});

describe("チームを消す（#131）", () => {
  const section = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-section="delete-team"]');
  const noProjects: Replies = { "projects.list": () => list([]) };

  it("プロジェクトが残る間は押せず、先にアーカイブか移管するよう、残るプロジェクトの名前と一緒に出す", async () => {
    const { host, named } = screen(handlerOf());
    await until(() => expect(section(host)?.querySelector('[data-part="delete-blocked"]')).not.toBeNull());
    // このチームに割り当てたプロジェクトだけを挙げる
    const names = PROJECTS.filter((p) => p["team_id"] === TEAM_ID).map((p) => String(p["name"])).join(" ・ ");
    expect(names).not.toBe("");
    expect(section(host)!.querySelector('[data-part="delete-blocked"]')!.textContent).toContain(names);
    expect(buttonNamed(section(host)!, "チームを消す")!.disabled).toBe(true);
    expect(named("teams.delete")).toEqual([]);
  });

  // 文の出典は、データの保持の設計（#3332）の「1 年を前提にした決まりの扱い」
  it.each([
    { locale: "ja", kept: "監査ログはすぐには消えず、保存期間が過ぎると消えます。" },
    { locale: "en", kept: "The audit log is not deleted right away. It is deleted after its retention period ends." },
  ] as const)("監査ログは保存期間が過ぎると消えると出す（$locale）", async ({ locale, kept }) => {
    const { host } = screen(handlerOf(noProjects), { locale });
    await until(() => expect(section(host)).not.toBeNull());
    expect([...section(host)!.querySelectorAll("p")].map((p) => p.textContent)).toContain(kept);
  });

  it("消すもの（メンバー・招待・GitHub との接続）の一覧を出し、確認のダイアログにも同じ一覧を出す。確認の後に読んだ版で teams.delete を送り、アカウントの設定へ移る", async () => {
    const { host, named } = screen(handlerOf({ ...noProjects, "teams.delete": () => ({ ok: true, item: { team_id: TEAM_ID } }) }));
    await until(() => expect(buttonNamed(section(host) ?? host, "チームを消す")?.disabled).toBe(false));
    const list = section(host)!.querySelector('[data-part="delete-list"]')!.textContent;
    expect(list).toContain(`メンバーの登録（${SEATS.length} 人）`);
    expect(list).toContain(`招待（${INVITATIONS.length} 件）`);
    click(buttonNamed(section(host)!, "チームを消す")!);
    expect(dialog(host)!.textContent).toContain("元に戻せません");
    expect(dialog(host)!.querySelector('[data-part="delete-list"]')!.textContent).toBe(list);
    expect(named("teams.delete")).toEqual([]);
    click(dialogButton(host, "チームを消す")!);
    await until(() => expect(named("teams.delete")).toHaveLength(1));
    expect(named("teams.delete")[0]!.item).toEqual({ team_id: TEAM_ID, version: TEAM["version"] });
    await until(() => expect(host.querySelector("output")!.getAttribute("data-path")).toBe("/me"));
  });

  it("断られたら理由の文を出し、移らない", async () => {
    const { host } = screen(handlerOf({ ...noProjects, "teams.delete": () => ({ ok: false, status: 409, reason: "team_has_projects" }) }));
    await until(() => expect(buttonNamed(section(host) ?? host, "チームを消す")?.disabled).toBe(false));
    click(buttonNamed(section(host)!, "チームを消す")!);
    click(dialogButton(host, "チームを消す")!);
    await until(() => expect(host.textContent).toContain("チームにプロジェクトが残っています"));
    expect(host.querySelector("output")!.getAttribute("data-path")).toBe(`/t/${TEAM_ID}`);
  });
});
