import "fake-indexeddb/auto";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { MeScreen } from "../src/screens/me.tsx";
import { AuthSetupPanel, useAuthSetup } from "../src/screens/me-ndf-auth-setup.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";
import { SetupContext } from "../src/screens/setup/setup-feed.ts";
import { settle } from "./support/screen-io.ts";

// R14 の「NDF の認証」の項目と、足りない認証の続けて許可（#895。account-auth.md の「実装で落ちるべきテスト」）。
// サーバーは作り物で、PC ごとの状態とログインを持つ。PC の側の進み（許可が済んだ・失敗した）は、テストが settle で表す

type Row = Record<string, unknown>;
type Auths = { statuses: Row[]; logins: Row[]; unused: Row[] };
const HOME = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const WORK = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
const SPARE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e203";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };

const status = (kind: string, name: string | null = null, state = "ready"): Row => ({ kind, name, state, usage_percent: null, resets_at: null });
const login = (id: string, kind: string, name: string | null, over: Row = {}): Row => ({
  login_id: id,
  kind,
  name,
  removal: false,
  state: "waiting",
  url: "https://example.com/approve",
  user_code: `CODE-${id}`,
  public_key: null,
  problem: null,
  phase: null,
  build_steps: null,
  image_started_at: null,
  phase_reported_at: null,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-03T00:10:00.000Z",
  ...over,
});
const unused = (kind: string, name: string | null = null): Row => ({ kind, name });
const ALL = [status("github"), status("claude", "main"), status("claude", "sub"), status("codex"), status("kiro")];

function serverOf(machines: Record<string, Partial<Auths>>) {
  const auths = new Map(Object.entries(machines).map(([id, a]) => [id, { statuses: a.statuses ?? [], logins: a.logins ?? [], unused: a.unused ?? [] }]));
  const created: string[] = [];
  // created と同じ順の、始めた PC
  const createdOn: string[] = [];
  const handle = (name: string, item: Row): unknown => {
    const own = auths.get(String(item["machine_id"]));
    switch (name) {
      case "ndf_auths.get":
        return { ok: true, item: { machine_id: item["machine_id"], statuses: own!.statuses, reported_at: null, running_sessions: 0, unused: own!.unused, logins: own!.logins } };
      case "ndf_auth_logins.create": {
        const id = `aul_${created.length + 1}`;
        const account = (item["name"] as string | undefined) ?? null;
        created.push(account === null ? String(item["kind"]) : `${String(item["kind"])}:${account}`);
        createdOn.push(String(item["machine_id"]));
        own!.logins = [login(id, String(item["kind"]), account), ...own!.logins];
        return { ok: true, item: { login_id: id, state: "requested" } };
      }
      case "ndf_auth_logins.cancel":
        own!.logins = own!.logins.map((l) => (l["login_id"] === item["login_id"] ? { ...l, state: "failed", problem: "cancelled" } : l));
        return { ok: true, item: { login_id: item["login_id"], state: "failed" } };
      case "ndf_auths.update": {
        const auth = { kind: item["kind"], name: item["name"] ?? null };
        own!.unused = [...own!.unused.filter((a) => a["kind"] !== auth.kind || a["name"] !== auth.name), ...(item["unused"] === true ? [auth] : [])];
        return { ok: true, item: { machine_id: item["machine_id"], unused: own!.unused } };
      }
      case "users.get":
        return { ok: true, item: (usersGetDoc as { normal: { item: Row }[] }).normal[0]!.item };
      default:
        return { ok: true, items: [], next_cursor: null };
    }
  };
  const client = {
    call: async (name: string, items: readonly Row[]): Promise<ApiReply> => ({ kind: "response", status: 200, result: { ok: true, results: [handle(name, items[0]!)] as never }, retryAfter: null, date: null, owner: SESSION }),
  };
  // 進んでいるログインを閉じる。済んだら、その認証を設定済みにする
  const settle = (machineId: string, problem: string | null = null) => {
    const own = auths.get(machineId)!;
    const open = own.logins.find((l) => l["state"] === "waiting")!;
    own.logins = own.logins.map((l) => (l === open ? { ...l, state: problem === null ? "succeeded" : "failed", problem, url: null, user_code: null } : l));
    if (problem === null) own.statuses = [...own.statuses.filter((s) => s["kind"] !== open["kind"] || s["name"] !== open["name"]), status(String(open["kind"]), open["name"] as string | null)];
  };
  return { client, created, createdOn, unusedOf: (id: string) => auths.get(id)!.unused, settle };
}

const device = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
} as unknown as ScreenDevice;
const ioOf = (online: boolean): ScreenIo => ({
  online: () => online,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});
const feedOf = (states: Record<string, string>): SessionFeed => ({
  ...NO_FEED,
  kind: "ready",
  machines: Object.entries(states).map(([machine_id, state]) => ({ machine_id, name: machine_id === HOME ? "自宅" : machine_id === WORK ? "会社" : "予備", state })) as unknown as SessionFeed["machines"],
});

type Options = { at?: string; online?: boolean; states?: Record<string, string>; inSetup?: boolean };
type Server = ReturnType<typeof serverOf>;

function Panel({ client, io }: { client: RouteClient<"R14">; io: ScreenIo }) {
  const { pathname, search } = useLocation();
  return (
    <>
      <AuthSetupPanel client={client} io={io} setup={useAuthSetup(client, io, 5)} />
      <output data-part="location">{search}</output>
      <output data-part="path">{pathname}</output>
    </>
  );
}
function panel(server: Server, { at = "/me?item=auth", online = true, states = { [HOME]: "online", [WORK]: "online" }, inSetup = false }: Options = {}) {
  return render(
    <SessionFeedContext value={feedOf(states)}>
      <SetupContext value={{ progress: null, active: inSetup, reload: () => {}, installations: [], auths: new Map(), passHome: () => {}, passAccount: () => {}, passRepository: () => {}, start: null, chooseStart: () => {} }}>
        <Panel client={server.client as unknown as RouteClient<"R14">} io={ioOf(online)} />
      </SetupContext>
    </SessionFeedContext>,
    createI18n("ja", "UTC", () => NOW),
    at,
  ).host;
}

const line = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-part="auth-setup-machine"][data-machine="${id}"]`);
const wizard = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="auth-setup-wizard"]');
const code = (host: HTMLElement) => host.querySelector('[data-part="ndf-auth-user-code"]')?.textContent;
const WIZARD = `/me?item=auth&machine=${WORK}`;

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("足りない認証", () => {
  it.each([
    ["必須の GitHub と Claude アカウントは、比べる PC が無くても数える", {}, { [WORK]: {} }, "あと 2 件", ["GitHub", "Claude アカウント"]],
    ["再ログインの要る認証を数える", {}, { [WORK]: { statuses: [status("github", null, "relogin"), status("claude", "main"), status("kiro", null, "relogin")] } }, "あと 2 件", ["GitHub（再ログイン）", "Kiro（再ログイン）"]],
    ["本人のほかの PC だけにある認証を数える", { [HOME]: { statuses: ALL } }, { [WORK]: { statuses: [status("github"), status("claude", "main")] } }, "あと 3 件", ["Claude アカウント sub", "Codex", "Kiro"]],
    [
      "「使わない」にした認証は、再ログインの要るものも数えない",
      { [HOME]: { statuses: ALL } },
      { [WORK]: { statuses: [status("github"), status("claude", "main"), status("codex", null, "relogin")], unused: [unused("claude", "sub"), unused("codex")] } },
      "あと 1 件",
      ["Kiro"],
    ],
    ["Claude アカウントをすべて「使わない」にしても、必須の 1 件は求める", { [HOME]: { statuses: ALL } }, { [WORK]: { statuses: [status("github")], unused: [unused("claude", "main"), unused("claude", "sub"), unused("codex"), unused("kiro")] } }, "あと 1 件", ["Claude アカウント"]],
    [
      "ほかの PC の API キーは、フロントからログインしないので求めない（#1238）",
      { [HOME]: { statuses: [status("github"), status("claude", "main"), { ...status("claude", "key"), account: { kind: "api_key", email: null, org_name: null, state: "usable", percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, pinned: false, fetched_at: null, error: null } }] } },
      { [WORK]: { statuses: [status("github"), status("claude", "main")] } },
      "設定済み",
      [],
    ],
    ["ほかの PC で設定済みでない任意の認証は求めない", { [HOME]: { statuses: [status("github"), status("claude", "main"), status("codex", null, "relogin")] } }, { [WORK]: { statuses: [status("github"), status("claude", "main")] } }, "設定済み", []],
  ])("%s", async (_title, others, own, count, names) => {
    const machines = { ...others, ...own };
    const host = panel(serverOf(machines), { states: Object.fromEntries(Object.keys(machines).map((id) => [id, "online"])) });
    await until(() => expect(line(host, WORK)?.querySelector(".nd-badge")?.textContent).toContain(count));
    // 文言の出典: i18n/messages/ja/settings/auth-setup.json の settings.authSetup.missingNames・none
    expect(line(host, WORK)!.querySelector(".nd-auth-note")!.textContent).toBe(names.length === 0 ? "足りない認証はありません" : `足りない認証: ${names.join("、")}`);
  });

  it("アカウントの項目の行に、すべての PC の足りない件数を出し、足りなくても要対応にしない", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: {} });
    const frame: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };
    const { host } = render(
      <SessionFeedContext value={feedOf({ [HOME]: "online", [WORK]: "online" })}>
        <MeScreen client={server.client as unknown as RouteClient<"R14">} io={ioOf(true)} role="unknown" frame={frame} self={{ kind: "read" }} params={{}} idps={["google"]} />
      </SessionFeedContext>,
      createI18n("ja", "UTC", () => NOW),
      "/me",
    );
    await until(() => expect(host.querySelector('[data-item="auth"] .nd-settings-name')?.textContent).toContain("あと 5 件"));
    expect(host.querySelector('[data-item="auth"]')?.getAttribute("data-item-state")).toBe("unset");
    expect(host.querySelector('[data-item-state="action"]')).toBeNull();
  });

  it("オフラインでは状態も操作も出さない", async () => {
    const host = panel(serverOf({ [HOME]: {}, [WORK]: {} }), { online: false });
    await settle();
    expect(line(host, WORK)).toBeNull();
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("続けて許可", () => {
  it("押すと、GitHub・Claude アカウント・Codex・Kiro の順に 1 件ずつ、前が済んでから自動で進む", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: {} });
    const host = panel(server);
    await until(() => expect(line(host, WORK)).not.toBeNull());
    await until(() => expect(buttonNamed(line(host, WORK)!, "5 件を続けて許可")).toBeDefined());
    click(buttonNamed(line(host, WORK)!, "5 件を続けて許可"));
    const order = ["github", "claude:main", "claude:sub", "codex", "kiro"];
    for (let n = 1; n <= order.length; n++) {
      await until(() => expect(code(host)).toBe(`CODE-aul_${n}`));
      // 済むまでは、何度読み直しても次を始めない
      await settle();
      expect(server.created).toEqual(order.slice(0, n));
      server.settle(WORK);
    }
    await until(() => expect(wizard(host)?.textContent).toContain("会社 の認証がそろいました"));
    expect(server.created).toEqual(order);
  });

  it("読み直すか別の端末で開いても、進んでいるログインを続け、済むと次を始める", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: [status("github")], logins: [login("aul_before", "claude", "main")] } });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(code(host)).toBe("CODE-aul_before"));
    await settle();
    expect(server.created).toEqual([]);
    server.settle(WORK);
    await until(() => expect(server.created).toEqual(["claude:sub"]));
  });

  it("開いただけではログインを始めない", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: {} });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(buttonNamed(wizard(host)!, "5 件を続けて許可")).toBeDefined());
    await settle();
    expect(server.created).toEqual([]);
  });

  it("期限切れで止まり、「やり直す」と同じ認証を始め直す", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { logins: [login("aul_before", "github", null)] } });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(code(host)).toBe("CODE-aul_before"));
    server.settle(WORK, "expired");
    await until(() => expect(buttonNamed(wizard(host)!, "やり直す")).toBeDefined());
    expect(buttonNamed(wizard(host)!, "飛ばす")).toBeDefined();
    await settle();
    expect(server.created).toEqual([]);
    click(buttonNamed(wizard(host)!, "やり直す"));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    expect(server.created).toEqual(["github"]);
  });

  it("「飛ばす」と次の認証へ進み、飛ばした分は残りとして出す", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: ALL.slice(0, 3), logins: [login("aul_before", "codex", null, { state: "failed", problem: "expired" })] } });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(buttonNamed(wizard(host)!, "飛ばす")).toBeDefined());
    click(buttonNamed(wizard(host)!, "飛ばす"));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    expect(server.created).toEqual(["kiro"]);
    server.settle(WORK);
    await until(() => expect(wizard(host)?.getAttribute("data-step")).toBe("finished"));
    expect(wizard(host)!.textContent).toContain("あと 1 件残っています");
    expect(server.created).toEqual(["kiro"]);
  });

  it("「あとで続ける」は、進んでいるログインを取り消さずに一覧へ戻る", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { logins: [login("aul_before", "github", null)] } });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(code(host)).toBe("CODE-aul_before"));
    click(buttonNamed(wizard(host)!, "あとで続ける"));
    await until(() => expect(buttonNamed(line(host, WORK)!, "続きから許可")).toBeDefined());
    click(buttonNamed(line(host, WORK)!, "続きから許可"));
    await until(() => expect(code(host)).toBe("CODE-aul_before"));
    expect(server.created).toEqual([]);
  });

  it("1 台目の PC では、GitHub の後に、入っている名前 main で Claude アカウントのログインを続けて始める（#1543）", async () => {
    const server = serverOf({ [WORK]: {} });
    const host = panel(server, { at: WIZARD, states: { [WORK]: "online" } });
    await until(() => expect(buttonNamed(wizard(host)!, "2 件を続けて許可")).toBeDefined());
    click(buttonNamed(wizard(host)!, "2 件を続けて許可"));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    server.settle(WORK);
    await until(() => expect(server.created).toEqual(["github", "claude:main"]));
    expect(wizard(host)?.querySelector("form input")).toBeNull();
    server.settle(WORK);
    await until(() => expect(wizard(host)?.getAttribute("data-step")).toBe("finished"));
  });

  it("この PC が main を使わないにしていれば、Claude アカウントの名前を入れてもらう", async () => {
    const server = serverOf({ [WORK]: { statuses: [status("github")], unused: [{ kind: "claude", name: "main" }] } });
    const host = panel(server, { at: WIZARD, states: { [WORK]: "online" } });
    await until(() => expect(buttonNamed(wizard(host)!, "1 件を続けて許可")).toBeDefined());
    click(buttonNamed(wizard(host)!, "1 件を続けて許可"));
    await until(() => expect(wizard(host)?.querySelector("form input")).not.toBeNull());
    expect(server.created).toEqual([]);
    typeInto(wizard(host)!.querySelector("form input"), "team");
    click(buttonNamed(wizard(host)!, "ログインを始める"));
    await until(() => expect(server.created).toEqual(["claude:team"]));
  });

  it("「次へ」が ?start=1 で開くと、押さずに 1 件目を始め、URL から start を外す（#1543）", async () => {
    const server = serverOf({ [WORK]: {} });
    const host = panel(server, { at: `${WIZARD}&start=1`, states: { [WORK]: "online" } });
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    expect(server.created).toEqual(["github"]);
    expect(host.querySelector('[data-part="location"]')!.textContent).toBe(`?item=auth&machine=${WORK}`);
  });

  it("PC がつながっていない間は始められず、理由を出す", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: {} });
    const host = panel(server, { states: { [HOME]: "online", [WORK]: "offline" } });
    await until(() => expect(buttonNamed(line(host, WORK)!, "5 件を続けて許可")?.disabled).toBe(true));
    expect(line(host, WORK)!.textContent).toContain("このPCは接続されていません");
  });

  it("続けて許可の中でも、PC がつながっていなければ理由を出し、始められない", async () => {
    const host = panel(serverOf({ [HOME]: { statuses: ALL }, [WORK]: {} }), { at: WIZARD, states: { [HOME]: "online", [WORK]: "offline" } });
    await until(() => expect(buttonNamed(wizard(host)!, "5 件を続けて許可")?.disabled).toBe(true));
    expect(wizard(host)!.textContent).toContain("このPCは接続されていません");
  });

  it("始めている間は接続中と出し、ほかの操作を押せない", async () => {
    const host = panel(serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: ALL.slice(0, 4) } }), { at: WIZARD });
    await until(() => expect(buttonNamed(wizard(host)!, "1 件を続けて許可")).toBeDefined());
    expect(buttonNamed(wizard(host)!, "このPCでは使わない")!.disabled).toBe(false);
    click(buttonNamed(wizard(host)!, "1 件を続けて許可"));
    expect(wizard(host)!.textContent).toContain("PC に接続しています");
    expect(buttonNamed(wizard(host)!, "このPCでは使わない")!.disabled).toBe(true);
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    expect(wizard(host)!.textContent).not.toContain("PC に接続しています");
  });

  it("足りない認証の一覧に、飛ばした・再ログインの別を添え、今の認証に印を付ける", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: [...ALL.slice(0, 3), status("kiro", null, "relogin")], logins: [login("aul_before", "codex", null, { state: "failed", problem: "expired" })] } });
    const host = panel(server, { at: WIZARD });
    const rows = () => [...wizard(host)!.querySelectorAll("ol li")].map((li) => [li.firstChild!.textContent, li.getAttribute("aria-current")]);
    await until(() => expect(buttonNamed(wizard(host)!, "飛ばす")).toBeDefined());
    expect(rows()).toEqual([["Codex", "step"], ["Kiro（再ログイン）", null]]);
    click(buttonNamed(wizard(host)!, "飛ばす"));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    expect(rows()).toEqual([["Codex（飛ばした）", null], ["Kiro（再ログイン）", "step"]]);
  });

  it.each([
    ["github", null, ["Issue の読み取り", "workflow の権限"]],
    ["claude", "main", []],
    ["kiro", null, ["クロスレビュー"]],
  ])("%s のログインの間は、その認証の使い道を出す", async (kind, name, leads) => {
    const host = panel(serverOf({ [HOME]: { statuses: ALL }, [WORK]: { logins: [login("aul_before", kind, name)] } }), { at: WIZARD });
    await until(() => expect(code(host)).toBe("CODE-aul_before"));
    expect(["Issue の読み取り", "workflow の権限", "Claude セッションと", "クロスレビュー"].filter((lead) => wizard(host)!.textContent!.includes(lead))).toEqual(leads);
  });

  it.each([
    ["途中なら、認証がそろうとセットアップへ戻る", true, ["/setup", undefined]],
    ["途中でなければ、認証がそろってもそのページに残る", false, ["/me", "finished"]],
  ])("セットアップの%s", async (_title, inSetup, after) => {
    const server = serverOf({ [WORK]: { statuses: [status("github")], logins: [login("aul_before", "claude", "main")] } });
    const host = panel(server, { at: WIZARD, states: { [WORK]: "online" }, inSetup });
    const shown = () => host.querySelector('[data-part="path"]')!.textContent;
    await until(() => expect(code(host)).toBe("CODE-aul_before"));
    expect(shown()).toBe("/me");
    server.settle(WORK);
    await until(() => expect([shown(), wizard(host)?.getAttribute("data-step")]).toEqual(after));
  });
});

describe("この PC では使わない（#896）", () => {
  // 送る前に形を見る取り消しの操作に渡すので、本物の形の ID にする
  const OPEN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
  // 文言の出典: i18n/messages/ja/settings/machines.json の settings.machines.auth.stopUsing・use
  const item = (host: HTMLElement, name: string) => [...wizard(host)!.querySelectorAll<HTMLElement>("ol li")].find((li) => li.textContent!.startsWith(name))!;

  it("選ぶと足りない件数から外れ、一覧から「使う」に戻すとまた数える。PC がつながっていなくても戻せる", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: ALL.slice(0, 4) } });
    const states = { [HOME]: "online", [WORK]: "offline" };
    const host = panel(server, { at: WIZARD, states });
    await until(() => expect(item(host, "Kiro")).toBeDefined());
    click(buttonNamed(item(host, "Kiro"), "このPCでは使わない"));
    await until(() => expect(wizard(host)?.textContent).toContain("会社 の認証がそろいました"));
    click(buttonNamed(wizard(host)!, "閉じる"));
    await until(() => expect(line(host, WORK)?.querySelector(".nd-badge")?.textContent).toContain("設定済み"));
    const list = line(host, WORK)!.querySelector<HTMLElement>('[data-part="auth-setup-unused"]')!;
    expect(list.querySelector("li")?.textContent).toContain("Kiro");
    click(buttonNamed(list, "使う"));
    await until(() => expect(line(host, WORK)?.querySelector(".nd-badge")?.textContent).toContain("あと 1 件"));
    expect(line(host, WORK)!.querySelector('[data-part="auth-setup-unused"] li')).toBeNull();
  });

  it("GitHub と、名前の決まっていない Claude アカウントには出さない", async () => {
    const host = panel(serverOf({ [HOME]: { statuses: [status("codex")] }, [WORK]: {} }), { at: WIZARD });
    await until(() => expect(item(host, "Codex")).toBeDefined());
    expect(buttonNamed(item(host, "Codex"), "このPCでは使わない")).toBeDefined();
    expect(item(host, "GitHub").querySelector("button")).toBeNull();
    expect(item(host, "Claude アカウント").querySelector("button")).toBeNull();
  });

  it("ログインの途中で選ぶと、そのログインを取り消してから、次の認証へ進む", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: ALL.slice(0, 2), logins: [login(OPEN, "claude", "sub")] } });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(code(host)).toBe(`CODE-${OPEN}`));
    click(buttonNamed(item(host, "Claude アカウント sub"), "このPCでは使わない"));
    await until(() => expect(server.created).toEqual(["codex"]));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
  });

  it("ほかの PC の Claude アカウントを使わないにすると、取り消したログインでは止まらず、この PC で使う名前の入力へ進む", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL.slice(0, 2) }, [WORK]: { statuses: [status("github")], logins: [login(OPEN, "claude", "main")] } });
    const host = panel(server, { at: WIZARD });
    await until(() => expect(code(host)).toBe(`CODE-${OPEN}`));
    click(buttonNamed(item(host, "Claude アカウント main"), "このPCでは使わない"));
    await until(() => expect(wizard(host)?.getAttribute("data-step")).toBe("name"));
    expect(server.created).toEqual([]);
  });
});

describe("Claude アカウントを追加（#927）", () => {
  // 文言の出典: i18n/messages/ja/settings/ の settings.machines.auth.addAccount と settings.authSetup の add*
  const ADD = "Claude アカウントを追加";
  const START = "追加を始める";
  const form = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="auth-add"]');
  const result = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="auth-add-result"]');
  const box = (host: HTMLElement, id: string) => form(host)!.querySelector<HTMLInputElement>(`[data-machine="${id}"] input`)!;
  const missingOn = (host: HTMLElement, id: string) => line(host, id)?.querySelector(".nd-badge")?.textContent;
  const three = () => serverOf({ [HOME]: { statuses: ALL }, [WORK]: { statuses: ALL }, [SPARE]: { statuses: ALL } });
  const states = (over: Record<string, string> = {}) => ({ [HOME]: "online", [WORK]: "online", [SPARE]: "online", ...over });

  async function open(host: HTMLElement, name: string) {
    await until(() => expect(missingOn(host, HOME)).toContain("設定済み"));
    click(buttonNamed(host, ADD));
    typeInto(form(host)!.querySelector("input"), name);
  }

  it("認証がすべてそろっていても出て、PC はすべて選ばれ、始める前に許可の件数を示す", async () => {
    const server = three();
    const host = panel(server, { states: states() });
    await open(host, "third");
    expect([HOME, WORK, SPARE].map((id) => box(host, id).checked)).toEqual([true, true, true]);
    expect(form(host)!.querySelector('[data-part="auth-add-count"]')?.textContent).toContain("3 件");
    expect(buttonNamed(form(host)!, START)?.disabled).toBe(false);
    await settle();
    expect(server.created).toEqual([]);
  });

  it("名前を 1 回入れると、選んだ PC の順に 1 件ずつ、前が済んでから始まる", async () => {
    const server = three();
    const host = panel(server, { states: states() });
    await open(host, "third");
    click(buttonNamed(form(host)!, START));
    const order = [HOME, WORK, SPARE];
    for (let n = 1; n <= order.length; n++) {
      await until(() => expect(code(host)).toBe(`CODE-aul_${n}`));
      await settle();
      expect(server.createdOn).toEqual(order.slice(0, n));
      server.settle(order[n - 1]!);
    }
    await until(() => expect(result(host)?.textContent).toContain("認証がそろいました"));
    expect(server.created).toEqual(["claude:third", "claude:third", "claude:third"]);
    click(buttonNamed(result(host)!, "もう 1 つ追加"));
    expect(form(host)!.querySelector("input")!.value).toBe("");
  });

  it("1 台目の途中で読み直すと続きへ戻れ、済んだ後は残りの PC から続けられる", async () => {
    const server = three();
    let host = panel(server, { states: states() });
    await open(host, "third");
    click(buttonNamed(form(host)!, START));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));

    unmountAll();
    host = panel(server, { states: states() });
    await until(() => expect(buttonNamed(line(host, HOME)!, "続きから許可")).toBeDefined());
    server.settle(HOME);

    unmountAll();
    host = panel(server, { states: states() });
    await until(() => expect(missingOn(host, WORK)).toContain("あと 1 件"));
    expect(missingOn(host, HOME)).toContain("設定済み");
    click(buttonNamed(line(host, WORK)!, "1 件を続けて許可"));
    await until(() => expect(server.createdOn).toEqual([HOME, WORK]));
    expect(server.created).toEqual(["claude:third", "claude:third"]);
  });

  it("読み直した後に 1 台目の追加が失敗したら、そろったとは出さず、止まってやり直せる", async () => {
    const server = three();
    const before = panel(server, { states: states() });
    await open(before, "third");
    click(buttonNamed(form(before)!, START));
    await until(() => expect(code(before)).toBe("CODE-aul_1"));
    unmountAll();
    const host = panel(server, { at: `/me?item=auth&machine=${HOME}`, states: states() });
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    server.settle(HOME, "expired");
    await until(() => expect(buttonNamed(wizard(host)!, "やり直す")).toBeDefined());
  });

  it("チェックを外した PC は「使わない」になり、ログインを始めず、足りない件数にも入らない", async () => {
    const server = three();
    const host = panel(server, { states: states() });
    await open(host, "third");
    click(box(host, WORK));
    expect(form(host)!.querySelector('[data-part="auth-add-count"]')?.textContent).toContain("2 件");
    click(buttonNamed(form(host)!, START));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    // 印は、1 台目の許可より先に付いている
    expect(server.unusedOf(WORK)).toEqual([unused("claude", "third")]);
    server.settle(HOME);
    await until(() => expect(code(host)).toBe("CODE-aul_2"));
    server.settle(SPARE);
    await until(() => expect(result(host)).not.toBeNull());
    expect(server.createdOn).toEqual([HOME, SPARE]);
    click(buttonNamed(result(host)!, "閉じる"));
    await until(() => expect(missingOn(host, WORK)).toContain("設定済み"));
  });

  it("前に「使わない」にした名前でも、選んだ PC では「使う」に戻して追加する", async () => {
    const server = serverOf({ [HOME]: { statuses: ALL, unused: [unused("claude", "third")] } });
    const host = panel(server, { states: { [HOME]: "online" } });
    await open(host, "third");
    click(buttonNamed(form(host)!, START));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    expect(server.unusedOf(HOME)).toEqual([]);
  });

  it("つながっていない PC は理由を出して飛ばし、残りの PC へ進む", async () => {
    const server = three();
    const host = panel(server, { states: states({ [HOME]: "offline" }) });
    await open(host, "third");
    expect(form(host)!.querySelector(`[data-machine="${HOME}"]`)?.textContent).toContain("接続されていない");
    click(buttonNamed(form(host)!, START));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    server.settle(WORK);
    await until(() => expect(code(host)).toBe("CODE-aul_2"));
    server.settle(SPARE);
    await until(() => expect(result(host)?.textContent).toContain("自宅: 接続されていません"));
    expect(server.createdOn).toEqual([WORK, SPARE]);
    click(buttonNamed(result(host)!, "閉じる"));
    await until(() => expect(missingOn(host, HOME)).toContain("あと 1 件"));
  });

  it("失敗で止まり、「飛ばす」と次の PC へ進む", async () => {
    const server = three();
    const host = panel(server, { states: states() });
    await open(host, "third");
    click(buttonNamed(form(host)!, START));
    await until(() => expect(code(host)).toBe("CODE-aul_1"));
    server.settle(HOME, "expired");
    await until(() => expect(buttonNamed(wizard(host)!, "飛ばす")).toBeDefined());
    await settle();
    expect(server.createdOn).toEqual([HOME]);
    click(buttonNamed(wizard(host)!, "飛ばす"));
    await until(() => expect(server.createdOn).toEqual([HOME, WORK]));
  });

  it.each([
    ["既にある名前", "main", "既にあります"],
    ["使えない文字の名前", "Third", "英小文字"],
  ])("%sは、始める前に知らせて始めさせない", async (_title, name, words) => {
    const server = three();
    const host = panel(server, { states: states() });
    await open(host, name);
    expect(form(host)!.querySelector(".nd-error")?.textContent).toContain(words);
    expect(buttonNamed(form(host)!, START)?.disabled).toBe(true);
  });
});
