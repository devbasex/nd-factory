import invitationsDoc from "@nd-factory/contracts/generated/dummy/invitations.list.json";
import projectsDoc from "@nd-factory/contracts/generated/dummy/projects.list.json";
import transfersDoc from "@nd-factory/contracts/generated/dummy/project_transfers.list.json";
import seatsDeleteDoc from "@nd-factory/contracts/generated/dummy/seats.delete.json";
import seatsDoc from "@nd-factory/contracts/generated/dummy/seats.list.json";
import seatsUpdateDoc from "@nd-factory/contracts/generated/dummy/seats.update.json";
import teamDoc from "@nd-factory/contracts/generated/dummy/teams.get.json";
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, Role, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { TeamScreen } from "../src/screens/team.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// R9 チーム（#28 の Task 19）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
// 生成した見本の最初の正常例から、1 件（item）または一覧（items）を取り出す
const normalItem = (doc: unknown): Row => (doc as { normal: { item: Row }[] }).normal[0]!.item;
const normalItems = (doc: unknown): Row[] => (doc as { normal: { items: Row[] }[] }).normal[0]!.items;
const TEAM = normalItem(teamDoc);
const TEAM_ID = TEAM["team_id"] as string;
const SEATS = normalItems(seatsDoc);
// 見本の席のうち、指定した役割の最初の席
const seatWithRole = (role: string): Row => SEATS.find((s) => s["role"] === role)!;
const INVITATIONS = normalItems(invitationsDoc);
const PROJECTS = normalItems(projectsDoc);
const TRANSFERS = normalItems(transfersDoc);
const WAITING = TRANSFERS.find((t) => t["state"] === "waiting")!;
// ダミーの失敗の見本（生成物）のうち、最後の持ち主の失敗。画面は、サーバーが返す形のとおりこの失敗を受ける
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

const frameOf = (role: Role, reloadPlaces: () => void): FrameState => ({
  counts: null,
  places: [{ to: `/t/${TEAM_ID}`, name: "acme" }],
  sprintsPath: null,
  projectTeams: null,
  teams: [{ team_id: TEAM_ID, name: "acme" }],
  // R9 はルートの teamId で役割を決める
  role: () => role,
  reloadPlaces,
});

type Handler = (name: string, item: Row) => unknown;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

type Replies = Partial<Record<string, (item: Row) => unknown>>;

// 呼ぶたびに新しい応答を作る（呼び出しの間で同じオブジェクトを使い回さない）
const DEFAULT_REPLIES: Replies = {
  "teams.get": () => ({ ok: true, item: TEAM }),
  "seats.list": () => list(SEATS),
  "invitations.list": () => list(INVITATIONS),
  "projects.list": () => list(PROJECTS),
  "project_transfers.list": () => list(TRANSFERS),
  "teams.create": () => ({ ok: true, item: { team_id: CREATED_TEAM } }),
  "invitations.accept": () => ({ ok: true, item: { team_id: TEAM_ID, invitation_id: INVITATION } }),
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

function screen(handler: Handler, options: { role?: Role; device?: ScreenDevice | null; at?: string } = {}) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply([handler(name, items[0]!)]);
    },
  };
  const reloadPlaces = vi.fn();
  const view = render(
    <>
      <TeamScreen
        client={client as unknown as RouteClient<"R9">}
        io={ioOf(options.device === undefined ? deviceOf().device : options.device)}
        role="unknown"
        frame={frameOf(options.role ?? "owner", reloadPlaces)}
        self={null}
        params={{ teamId: TEAM_ID }}
      />
      <Where />
    </>,
    {},
    options.at ?? `/t/${TEAM_ID}`,
  );
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named, reloadPlaces };
}

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      check();
      return;
    } catch {
      // まだ終わっていない
    }
  }
  check();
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

const READS = ["teams.get", "seats.list", "invitations.list", "projects.list", "project_transfers.list"];
const MANAGE = ["名前を変える", "人を招く", "外す", "メンバーにする", "持ち主にする", "取り下げる", "受け入れる", "プロジェクトを作る"];

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
  net.online = true;
});
afterEach(() => {
  unmountAll();
});

describe("チーム（R9）の招待のリンク", () => {
  const link = `/t/${TEAM_ID}?invitation=${INVITATION}`;

  it("招待のリンクから開くと、チームの中身を読まず、招待を受ける操作だけを出す", async () => {
    const { host, calls } = screen(handlerOf(), { at: link });
    await until(() => expect(buttonNamed(host, "招待を受ける")).toBeDefined());
    expect(calls.map((c) => c.name).filter((n) => READS.includes(n))).toEqual([]);
    expect(host.querySelector("[data-section]")).toBeNull();
    expect(host.textContent).not.toContain(SEATS[0]!["display_name"] as string);
    for (const name of MANAGE) expect(buttonNamed(host, name)).toBeUndefined();
  });

  it("役割が分からなくても（席がまだ無い）、招待を受ける操作を出す", async () => {
    const { host } = screen(handlerOf(), { at: link, role: "unknown" });
    await until(() => expect(buttonNamed(host, "招待を受ける")).toBeDefined());
  });

  it("受けて成功したら、枠の一覧を読み直し、invitation を外した R9 へ移る", async () => {
    const { host, named, reloadPlaces } = screen(handlerOf(), { at: link });
    await until(() => expect(buttonNamed(host, "招待を受ける")).toBeDefined());
    click(buttonNamed(host, "招待を受ける"));
    await until(() => expect(where(host).dataset["search"]).toBe(""));
    expect(named("invitations.accept")[0]!.item).toMatchObject({ invitation_id: INVITATION, team_id: TEAM_ID });
    expect(where(host).dataset["path"]).toBe(`/t/${TEAM_ID}`);
    expect(reloadPlaces).toHaveBeenCalled();
    // 一般のレイアウトに移り、チームの中身を読む
    await rowsReady(host);
  });

  it.each([404, 409])("受けるがアイテムの %i を受けると「この招待は使えません」を出し、チームの中身を出さない", async (status) => {
    const { host, calls } = screen(handlerOf({ "invitations.accept": () => ({ ok: false, status, reason: status === 404 ? "not_found" : "state_mismatch" }) }), { at: link });
    await until(() => expect(buttonNamed(host, "招待を受ける")).toBeDefined());
    click(buttonNamed(host, "招待を受ける"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("この招待は使えません"));
    expect(where(host).dataset["search"]).toBe(`?invitation=${INVITATION}`);
    expect(calls.map((c) => c.name).filter((n) => READS.includes(n))).toEqual([]);
  });

  it("つながっていなければ、招待を受けるを押せない", async () => {
    net.online = false;
    const { host, named } = screen(handlerOf(), { at: link });
    await until(() => expect(buttonNamed(host, "招待を受ける")).toBeDefined());
    click(buttonNamed(host, "招待を受ける"));
    await until(() => expect(host.textContent).toContain("つながると使えます"));
    expect(named("invitations.accept")).toHaveLength(0);
  });
});

describe("チーム（R9）", () => {
  it("名前・席・招待・プロジェクト・受け入れ待ちを出す。プロジェクトはこのチームの行だけ", async () => {
    const { host } = screen(handlerOf());
    await rowsReady(host);
    expect(section(host, "name").querySelector("input")?.value).toBe(TEAM["name"]);
    expect(section(host, "seats").querySelectorAll("[data-seat]")).toHaveLength(SEATS.length);
    expect(section(host, "invitations").querySelectorAll("[data-invitation]")).toHaveLength(INVITATIONS.length);
    const own = PROJECTS.filter((p) => p["team_id"] === TEAM_ID);
    expect(section(host, "projects").querySelectorAll("[data-project]")).toHaveLength(own.length);
    expect(section(host, "transfers").querySelectorAll("[data-transfer]")).toHaveLength(TRANSFERS.length);
    // 呼び名の無い席は呼び名が無いことを出す
    const nameless = SEATS.find((s) => s["display_name"] === "")!;
    expect(seatRow(host, nameless["user_id"]).textContent).toContain("呼び名がありません");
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
    expect(host.querySelector('[data-section] select, [data-section] input, [data-section] textarea')).toBeNull();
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
    click(buttonNamed(seatRow(host, member["user_id"]), "持ち主にする"));
    await until(() => expect(named("seats.update")).toHaveLength(1));
    expect(named("seats.update")[0]!.item).toEqual({ team_id: TEAM_ID, user_id: member["user_id"], version: member["version"], role: "owner" });
    await until(() => expect(host.querySelector('[data-part="note"]')?.textContent).toBe("役割を変えました"));
  });

  it("外すは確認のダイアログを通し、理由の欄の値を送る。409 を受けると理由を出す", async () => {
    const { host, named } = screen(handlerOf({ "seats.delete": () => ({ ok: false, status: 409, reason: "state_mismatch" }) }));
    await rowsReady(host);
    const member = seatWithRole("member");
    click(buttonNamed(seatRow(host, member["user_id"]), "外す"));
    expect(dialog(host)?.textContent).toContain("席を外しますか");
    type(dialog(host)?.querySelector("textarea"), "退職のため");
    click(dialogButton(host, "外す"));
    await until(() => expect(named("seats.delete")).toHaveLength(1));
    expect(named("seats.delete")[0]!.item).toEqual({ team_id: TEAM_ID, user_id: member["user_id"], version: member["version"], reason: "退職のため" });
    await until(() => expect(host.querySelector('[data-part="note"][role="alert"]')).not.toBeNull());
  });

  // 最後の持ち主の失敗（409 last_owner）は、理由と次にすることを 1 つの文で出す。外すでもメンバーにするでも同じ文で、
  // 状態の食い違い（409 state_mismatch）の文にも、表に無い理由の汎用の文にもならない
  describe("最後の持ち主の失敗", () => {
    const LAST_OWNER_NOTE = "チームの持ち主が 0 人になるため、操作できません。先に別の人を持ち主にしてください";
    const noteOf = (host: HTMLElement) => host.querySelector('[data-part="note"][role="alert"]')?.textContent;

    it("見本は、2 操作とも 409 last_owner である", () => {
      expect(LAST_OWNER_DELETE).toEqual({ ok: false, status: 409, reason: "last_owner" });
      expect(LAST_OWNER_UPDATE).toEqual({ ok: false, status: 409, reason: "last_owner" });
    });

    it("外すを確認の後に送ると、専用の文を出す", async () => {
      const { host, named } = screen(handlerOf({ "seats.delete": () => LAST_OWNER_DELETE }));
      await rowsReady(host);
      const owner = seatWithRole("owner");
      click(buttonNamed(seatRow(host, owner["user_id"]), "外す"));
      type(dialog(host)?.querySelector("textarea"), "退職のため");
      click(dialogButton(host, "外す"));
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
      expect(noteOf(host)).toContain("持ち主が 0 人になる");
      expect(noteOf(host)).toContain("先に別の人を持ち主にして");
      expect(noteOf(host)).not.toBe("状態が変わりました");
      expect(noteOf(host)).not.toBe("処理できませんでした");
    });
  });

  it("人を招くダイアログで、メールの形でない値は入力欄の文言を出し、送らない。直すと送る", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    click(buttonNamed(section(host, "invitations"), "人を招く"));
    type(dialog(host)?.querySelector("input"), "not-an-email");
    click(dialogButton(host, "招く"));
    expect(dialog(host)?.textContent).toContain("メールアドレスを書き直してください");
    expect(named("invitations.create")).toHaveLength(0);
    type(dialog(host)?.querySelector("input"), "new@example.com");
    choose(dialog(host)?.querySelector("select"), "owner");
    click(dialogButton(host, "招く"));
    await until(() => expect(named("invitations.create")).toHaveLength(1));
    expect(named("invitations.create")[0]!.item).toMatchObject({ team_id: TEAM_ID, email: "new@example.com", role: "owner" });
    expect(dialog(host)).toBeNull();
  });

  it("待っている招待だけに取り下げるを出し、確認の後に送る", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    const rows = [...section(host, "invitations").querySelectorAll<HTMLElement>("[data-invitation]")];
    const pending = INVITATIONS.filter((i) => i["state"] === "pending");
    expect(rows.filter((r) => buttonNamed(r, "取り下げる") !== undefined)).toHaveLength(pending.length);
    click(buttonNamed(rows.find((r) => r.dataset["invitation"] === pending[0]!["invitation_id"])!, "取り下げる"));
    click(dialogButton(host, "取り下げる"));
    await until(() => expect(named("invitations.delete")).toHaveLength(1));
    expect(named("invitations.delete")[0]!.item).toEqual({ team_id: TEAM_ID, invitation_id: pending[0]!["invitation_id"] });
  });

  it("チームを作るダイアログで作ると、枠の一覧を読み直し、作ったチームの R9 へ移る", async () => {
    const { host, named, reloadPlaces } = screen(handlerOf());
    await rowsReady(host);
    click(buttonNamed(host, "チームを作る"));
    // R9 の作成フォームは、名前の初期値を空にする（#4 の詳細設計の CreateTeam）
    expect(dialog(host)?.querySelector("input")?.value).toBe("");
    click(dialogButton(host, "作る"));
    expect(dialog(host)?.textContent).toContain("名前を書いてください");
    type(dialog(host)?.querySelector("input"), "acme-new");
    click(dialogButton(host, "作る"));
    await until(() => expect(where(host).dataset["path"]).toBe(`/t/${CREATED_TEAM}`));
    expect(named("teams.create")[0]!.item).toMatchObject({ name: "acme-new" });
    expect(reloadPlaces).toHaveBeenCalled();
  });

  it("メンバーにもチームを作るを出す（席の役割で許されない操作でない）", async () => {
    const { host } = screen(handlerOf(), { role: "member" });
    await rowsReady(host);
    expect(buttonNamed(host, "チームを作る")).toBeDefined();
  });

  it("受け入れ待ちの割り当ては、止め終えたものだけ受け入れられ、確認の後に移行・受け入れ先・版を送る", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    const rows = [...section(host, "transfers").querySelectorAll<HTMLElement>("[data-transfer]")];
    expect(rows.filter((r) => buttonNamed(r, "受け入れる") !== undefined)).toHaveLength(1);
    click(buttonNamed(rows.find((r) => r.dataset["transfer"] === WAITING["transfer_id"])!, "受け入れる"));
    expect(dialog(host)?.textContent).toContain(WAITING["project_name"] as string);
    click(dialogButton(host, "受け入れる"));
    await until(() => expect(named("project_transfers.accept")).toHaveLength(1));
    expect(named("project_transfers.accept")[0]!.item).toEqual({ transfer_id: WAITING["transfer_id"], team_id: TEAM_ID, version: WAITING["version"] });
  });

  it("表示したまま接続が切れたら、受け入れるを確定待ちに置き、送らずにバッジを出す", async () => {
    const { device, press } = deviceOf();
    const { host, named } = screen(handlerOf(), { device });
    await rowsReady(host);
    net.online = false;
    const row = section(host, "transfers").querySelector<HTMLElement>(`[data-transfer="${String(WAITING["transfer_id"])}"]`)!;
    click(buttonNamed(row, "受け入れる"));
    click(dialogButton(host, "受け入れる"));
    await until(() => expect(row.textContent).toContain("つながってから確定"));
    expect(press).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "project_transfers.accept",
        targetId: WAITING["transfer_id"],
        check: { version: WAITING["version"] },
        transfer: { teamId: TEAM_ID, transferId: WAITING["transfer_id"] },
      }),
    );
    expect(named("project_transfers.accept")).toHaveLength(0);
  });

  it("つながっていない間は、確定待ちにできない操作を押しても送らない", async () => {
    const { host, named } = screen(handlerOf());
    await rowsReady(host);
    net.online = false;
    const member = seatWithRole("member");
    click(buttonNamed(seatRow(host, member["user_id"]), "持ち主にする"));
    await until(() => expect(host.textContent).toContain("つながると使えます"));
    expect(named("seats.update")).toHaveLength(0);
  });
});
