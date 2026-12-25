import installationsDoc from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import projectDoc from "@nd-factory/contracts/generated/dummy/projects.get.json";
import repositoriesDoc from "@nd-factory/contracts/generated/dummy/repositories.list.json";
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, Role, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { GITHUB_FLOW_KEY, keepGithubReturn, saveGithubFlow } from "../src/app/github-flow.ts";
import { autoLinked, GithubConnect } from "../src/screens/project-new-github.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { BLIND_KEY } from "../src/screens/shared/write.ts";
import { nameOfRepository, type ProjectDraft, ProjectNewScreen } from "../src/screens/project-new.tsx";
import { projectsPath } from "../src/routes/route-table.ts";
import { ProjectSettingsScreen } from "../src/screens/project-settings.tsx";
import { buttonNamed, click, NOW, render, unmountAll, typeInto } from "./support/render.tsx";

// R8 プロジェクトの設定と R10 プロジェクトを作る（#28 の受け入れ条件 20）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
const PROJECT = (projectDoc as { normal: { item: Row }[] }).normal[0]!.item;
const PROJECT_ID = PROJECT["project_id"] as string;
const TEAM_A = PROJECT["team_id"] as string;
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const REPOSITORIES = (repositoriesDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
const INSTALLATIONS = (installationsDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
const CREATED = "prj_01935b4e-7c2a-7d10-8f3e-00000000a301";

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

// つながりは途中で切れることがあるので、io.online() は毎回この値を読む
const net = { online: true };
const ioOf = (screenDevice: ScreenDevice | null): ScreenIo => ({
  online: () => net.online,
  readTime: async () => null,
  device: screenDevice,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const frameOf = (role: Role): FrameState => ({
  projectNames: new Map([[PROJECT_ID, "acme-web"]]),
  projectTeams: new Map([[PROJECT_ID, TEAM_A]]),
  teams: [
    { team_id: TEAM_A, name: "acme", my_role: "owner" },
    { team_id: TEAM_B, name: "acme-lab", my_role: "member" },
  ],
  // R8 は projects.get の結果の割り当て先で役割を決める
  role: (project) => (project === null ? "unknown" : role),
});

type Handler = (name: string, item: Row) => unknown;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

const handlerOf =
  (over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "projects.get":
        return { ok: true, item: PROJECT };
      case "repositories.list":
        return list(REPOSITORIES);
      case "github_installations.list":
        return list(INSTALLATIONS);
      case "projects.list":
      case "session_containers.list":
        return list([]);
      case "projects.create":
        return { ok: true, item: { project_id: CREATED, team_id: TEAM_A } };
      default:
        return { ok: true, item: {} };
    }
  };

function Where() {
  const location = useLocation();
  return <output data-path={location.pathname + location.search} data-created={String((location.state as { created?: unknown } | null)?.created === true)} />;
}

function clientOf(handler: Handler) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply([handler(name, items[0]!)]);
    },
  };
  return { client, calls };
}

function settingsScreen(handler: Handler, options: { role?: Role; device?: ScreenDevice | null } = {}) {
  const { client, calls } = clientOf(handler);
  const io = ioOf(options.device ?? null);
  const view = render(
    <>
      <ProjectSettingsScreen
        client={client as RouteClient<"R9">}
        io={io}
        role="unknown"
        frame={frameOf(options.role ?? "owner")}
        self={null}
        params={{ projectId: PROJECT_ID }}
        list={projectsPath(TEAM_A)}
      />
      <Where />
    </>,
  );
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named };
}

function newScreen(handler: Handler, role: Role = "owner", frame: Partial<FrameState> = {}, feed: SessionFeed = NO_FEED, keep: { initial?: ProjectDraft; onKeep?: (draft: ProjectDraft) => void } = {}) {
  const { client, calls } = clientOf(handler);
  // 端末のデータを使える口。送信中の記録を置けるので、照合できない間の印のダイアログを通さずに作れる
  const view = render(
    <SessionFeedContext value={feed}>
      <ProjectNewScreen client={client as RouteClient<"R9">} io={ioOf(deviceOf().device)} role={role} frame={{ ...frameOf(role), ...frame }} self={null} params={{ teamId: TEAM_A }} list={projectsPath(TEAM_A)} {...keep} />
      <Where />
    </SessionFeedContext>,
  );
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named };
}

// 設定の「チーム」の GitHub との接続の項目に置く、GitHub App を結ぶ部品（#621 で R10 から移した）
function githubScreen(handler: Handler, ready = true, io: ScreenIo = ioOf(deviceOf().device), linkSingle = false) {
  const { client, calls } = clientOf(handler);
  const onLinked = vi.fn();
  const view = render(<GithubConnect client={client as RouteClient<"R9">} io={io} teamId={TEAM_A} returnTo={`/t/${TEAM_A}?item=github`} ready={ready} onLinked={onLinked} linkSingle={linkSingle} />);
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named, onLinked };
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

const rowsReady = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="rows"]')).not.toBeNull());
const choose = (select: HTMLSelectElement | null | undefined, value: string) => {
  if (!select) throw new Error("選ぶ欄が無い");
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const dialogButton = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === name);
const section = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-section="${name}"]`)!;

// 移す先に TEAM_B を選び、「移す」を押して確認のダイアログで確定する
function transfer(host: HTMLElement) {
  choose(section(host, "assignment").querySelector("select"), TEAM_B);
  click(buttonNamed(section(host, "assignment"), "移管"));
  click(dialogButton(host, "移管"));
}

const openArchive = (host: HTMLElement) => click(buttonNamed(section(host, "danger"), "永久にアーカイブ"));

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
  net.online = true;
});
afterEach(() => {
  unmountAll();
});

describe("プロジェクトの設定（R8）", () => {
  it.each([
    ["project_transfer_in_progress", "プロジェクトを別のチームへ移管している途中です"],
    ["credential_rotation_in_progress", "資格情報を差し替えている途中です"],
  ])("割り当てを移すで 409 %s を受けると、文言のキーで理由を出し、確定しない", async (reason, text) => {
    const { host, named } = settingsScreen(handlerOf({ "project_transfers.create": () => ({ ok: false, status: 409, reason }) }));
    await rowsReady(host);
    transfer(host);
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(text));
    expect(named("project_transfers.create")).toHaveLength(1);
    expect(named("project_transfers.create")[0]!.item).toMatchObject({ project_id: PROJECT_ID, to_team_id: TEAM_B, version: PROJECT["version"] });
    // 確定していないので、移す先は無いままで、もう一度「移す」を押せる
    expect(section(host, "assignment").textContent).toContain("移管していません");
    expect(buttonNamed(section(host, "assignment"), "移管")?.disabled).toBe(false);
    expect(buttonNamed(section(host, "assignment"), "移管を取り消す")).toBeUndefined();
  });

  it("移すの確認のダイアログに、止まるセッションの数を出す。やめれば送らない", async () => {
    const { host, named } = settingsScreen(handlerOf());
    await rowsReady(host);
    choose(section(host, "assignment").querySelector("select"), TEAM_B);
    click(buttonNamed(section(host, "assignment"), "移管"));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(`動いているセッション ${PROJECT["running_sessions"] as number} 件を止めます`);
    click(dialogButton(host, "キャンセル"));
    expect(named("project_transfers.create")).toHaveLength(0);
  });

  it("移す先を選ばずに「移す」を押すと入力欄の文言を出し、確認のダイアログを開かない", async () => {
    const { host } = settingsScreen(handlerOf());
    await rowsReady(host);
    click(buttonNamed(section(host, "assignment"), "移管"));
    expect(host.querySelector('[data-field-error="to_team_id"]')?.textContent).toBe("移管先のチームを選んでください");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("移す先の選択肢は自分のチームのうち今の割り当て先でないものだけ", async () => {
    const { host } = settingsScreen(handlerOf());
    await rowsReady(host);
    const options = [...section(host, "assignment").querySelectorAll("option")].map((o) => o.value);
    expect(options).toEqual(["", TEAM_B]);
    expect(section(host, "assignment").textContent).toContain("acme");
  });

  it("表示したまま接続が切れたら、割り当てを移すを確定待ちに置き、送らずにバッジを出す", async () => {
    const { device, press } = deviceOf();
    const { host, named } = settingsScreen(handlerOf(), { device });
    await rowsReady(host);
    net.online = false;
    transfer(host);
    await until(() => expect(host.textContent).toContain("オンラインになってから確定"));
    expect(press).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "project_transfers.create", targetId: PROJECT_ID, input: { to_team_id: TEAM_B }, check: { version: PROJECT["version"] } }),
    );
    expect(named("project_transfers.create")).toHaveLength(0);
    // 確定待ちの間は危険な操作を出さない
    expect(host.querySelector('[data-section="danger"]')).toBeNull();
  });

  it("移管とアーカイブの確認に、失われるプロジェクトのシークレットの名前を出し、読めなければそう書く", async () => {
    const { host, named } = settingsScreen(handlerOf({ "secrets.list": () => list([{ name: "ACME_DATABASE_URL", secret_id: "sec_example", kind: "env", delivery: "always", project_ids: null, has_value: true, updated_at: "2026-01-02T23:00:00.000Z" }]) }));
    await rowsReady(host);
    choose(section(host, "assignment").querySelector("select"), TEAM_B);
    const names = () => host.querySelector('[role="dialog"] [data-part="secret-names"]')?.textContent;
    click(buttonNamed(section(host, "assignment"), "移管"));
    await until(() => expect(names()).toContain("ACME_DATABASE_URL"));
    click(dialogButton(host, "キャンセル"));
    openArchive(host);
    await until(() => expect(names()).toContain("ACME_DATABASE_URL"));
    expect(named("secrets.list").every((c) => c.item["holder"] === "project" && c.item["project_id"] === PROJECT_ID)).toBe(true);
    unmountAll();

    const refused = settingsScreen(handlerOf({ "secrets.list": () => ({ ok: false, status: 503, reason: "unavailable" }) }));
    await rowsReady(refused.host);
    openArchive(refused.host);
    await until(() => expect(refused.host.querySelector('[role="dialog"] [data-part="secret-names-unread"]')).not.toBeNull());
  });

  it("表示したまま接続が切れたら、永久にアーカイブするを確定待ちに置ける", async () => {
    const { device, press } = deviceOf();
    const { host, named } = settingsScreen(handlerOf(), { device });
    await rowsReady(host);
    net.online = false;
    openArchive(host);
    const dialog = host.querySelector('[role="dialog"]')?.textContent;
    // 見えなくなること・残るもの・戻せないこと（#730）
    expect(dialog).toContain("どのチームからも、プロジェクトとその設定が見えなくなります");
    expect(dialog).toContain("プロジェクトとセッションの記録は消えずに残ります");
    expect(dialog).toContain("元に戻せません");
    typeInto(host.querySelector('[role="dialog"] input'), PROJECT["name"] as string);
    click(dialogButton(host, "永久にアーカイブ"));
    await until(() => expect(press).toHaveBeenCalledWith(expect.objectContaining({ operation: "projects.archive", targetId: PROJECT_ID, check: { version: PROJECT["version"] } })));
    expect(named("projects.archive")).toHaveLength(0);
  });

  it.each([
    ["sessions_not_stopped", "動いているセッションがあるため、アーカイブできません。先に止めてください"],
    ["organizers_not_ended", "終わっていないオーガナイザーがあるため、アーカイブできません。先に終えてください"],
  ])("永久にアーカイブするが 409 %s で拒まれたら、その理由を出す", async (reason, text) => {
    const { host } = settingsScreen(handlerOf({ "projects.archive": () => ({ ok: false, status: 409, reason }) }), { device: deviceOf().device });
    await rowsReady(host);
    openArchive(host);
    typeInto(host.querySelector('[role="dialog"] input'), PROJECT["name"] as string);
    click(dialogButton(host, "永久にアーカイブ"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(text));
  });

  it("プロジェクトの名前が違えばアーカイブを送らず、開き直すと打った名前を消す", async () => {
    const { host, named } = settingsScreen(handlerOf(), { device: deviceOf().device });
    await rowsReady(host);
    openArchive(host);
    const input = () => host.querySelector<HTMLInputElement>('[role="dialog"] input');
    typeInto(input(), "acme");
    click(dialogButton(host, "永久にアーカイブ"));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("プロジェクトの名前と一致しません");
    expect(named("projects.archive")).toHaveLength(0);
    click(dialogButton(host, "キャンセル"));
    openArchive(host);
    expect(input()?.value).toBe("");
  });

  it("移行中なら移す先と状態を出し、取り下げるは表示したまま接続が切れても移行の ID とバージョンで確定待ちに置ける", async () => {
    const transferring = { ...PROJECT, version: 3, transfer: { transfer_id: "trf_01935b4e-7c2a-7d10-8f3e-00000000a201", to_team_id: TEAM_B, to_team_name: "acme-lab", state: "waiting", created_at: "2026-01-02T03:00:00.000Z" } };
    const { device, press } = deviceOf();
    const { host } = settingsScreen(handlerOf({ "projects.get": () => ({ ok: true, item: transferring }) }), { device });
    await rowsReady(host);
    expect(section(host, "assignment").textContent).toContain("acme-lab");
    expect(section(host, "assignment").textContent).toContain("受け入れ待ち");
    expect(section(host, "assignment").querySelector("select")).toBeNull();
    // もう一度頼めば戻せるので、確かめずにすぐ行う。止めたセッションが止まったままなのは、ボタンの横に書く（#1545）
    expect(section(host, "assignment").querySelector('[data-part="withdraw-note"]')?.textContent).toContain("止めたセッションは止まったままです");
    net.online = false;
    click(buttonNamed(section(host, "assignment"), "移管を取り消す"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await until(() =>
      expect(press).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "project_transfers.delete", targetId: transferring.transfer.transfer_id, check: { version: 3 } }),
      ),
    );
  });

  it("確定すると、移した後の状態を読み直して出す", async () => {
    let reads = 0;
    const moved = { ...PROJECT, version: 2, transfer: { transfer_id: "trf_01935b4e-7c2a-7d10-8f3e-00000000a201", to_team_id: TEAM_B, to_team_name: "acme-lab", state: "stopping", created_at: "2026-01-02T03:00:00.000Z" } };
    const { host } = settingsScreen(handlerOf({ "projects.get": () => ({ ok: true, item: reads++ === 0 ? PROJECT : moved }) }));
    await rowsReady(host);
    transfer(host);
    await until(() => expect(section(host, "assignment").textContent).toContain("停止処理中"));
    expect(host.querySelector('[data-part="note"]')?.textContent).toBe("移管を始めました");
  });

  it("名前を変えるは、対象のバージョンを添えて送る。つながっていなければ押せない", async () => {
    const { host, named } = settingsScreen(handlerOf());
    await rowsReady(host);
    const input = section(host, "name").querySelector("input")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "acme-web-2");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(buttonNamed(section(host, "name"), "名前を変更"));
    await until(() => expect(named("projects.update")).toHaveLength(1));
    expect(named("projects.update")[0]!.item).toEqual({ project_id: PROJECT_ID, name: "acme-web-2", version: PROJECT["version"] });
  });

  it("空の名前は、欄に文言を出して送らない。足すリポジトリの欄で「—」に戻しても送らない", async () => {
    const { host, named } = settingsScreen(handlerOf(), { device: deviceOf().device });
    await rowsReady(host);
    typeInto(section(host, "name").querySelector("input"), "");
    click(buttonNamed(section(host, "name"), "名前を変更"));
    expect(section(host, "name").textContent).toContain("名前を入力してください");
    const repos = section(host, "repositories");
    await until(() => expect(repos.querySelector('[data-part="add"] select')).not.toBeNull());
    choose(repos.querySelector('[data-part="add"] select'), "");
    expect(named("projects.update")).toHaveLength(0);
    expect(named("repositories.add")).toHaveLength(0);
  });

  it("「永久にアーカイブ」の理由が長すぎると、欄に文言を出して送らない", async () => {
    const { host, named } = settingsScreen(handlerOf(), { device: deviceOf().device });
    await rowsReady(host);
    click(buttonNamed(section(host, "danger"), "永久にアーカイブ"));
    typeInto(host.querySelector('[role="dialog"] textarea'), "x".repeat(10_001));
    click(dialogButton(host, "永久にアーカイブ"));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("理由が長すぎます");
    expect(named("projects.archive")).toHaveLength(0);
  });

  it("リポジトリは主を先に出し、主には「外す」を出さない。足す候補は導入の対象から登録済みを除いたもの", async () => {
    // 足すは冪等キーつきなので、照合できない間の印のダイアログを通さないよう、端末のデータを使える口で開く
    const { host, named } = settingsScreen(handlerOf(), { device: deviceOf().device });
    await rowsReady(host);
    const repos = section(host, "repositories");
    const rows = [...repos.querySelectorAll<HTMLElement>("[data-repository]")];
    expect(rows.map((r) => r.dataset["repository"])).toEqual(["acme/web", "acme/ui"]);
    expect(buttonNamed(rows[0]!, "プロジェクトから削除")).toBeUndefined();
    expect(buttonNamed(rows[1]!, "プロジェクトから削除")).toBeDefined();
    // GitHub のリポジトリが消えないことは、押す前に分かる
    expect(section(host, "repositories").textContent).toContain("GitHub のリポジトリは残ります");
    expect(section(host, "repositories").textContent).toContain("サブリポジトリで進めるのは、依頼した開発と、メインリポジトリの開発・運用に必要な開発だけです");
    await until(() => expect(repos.querySelector('[data-part="add"] select')).not.toBeNull());
    const options = [...repos.querySelectorAll<HTMLOptionElement>('[data-part="add"] option')].map((o) => o.value);
    expect(options).toEqual(["", "acme/docs", "acme/api"]);
    // 選んだら足す。「追加」は押さない（#1545）
    expect(buttonNamed(repos, "追加")).toBeUndefined();
    expect(repos.querySelector('[data-part="add"]')?.textContent).toContain("選ぶと追加します");
    choose(repos.querySelector('[data-part="add"] select'), "acme/docs");
    await until(() => expect(named("repositories.add")).toHaveLength(1));
    expect(named("repositories.add")[0]!.item).toMatchObject({ project_id: PROJECT_ID, github_repo: "acme/docs" });
    await until(() => expect(host.querySelector('[data-part="note"]')?.textContent).toBe("リポジトリを追加しました"));
    click(buttonNamed(rows[1]!, "プロジェクトから削除"));
    await until(() => expect(named("repositories.remove")).toHaveLength(1));
    expect(named("repositories.remove")[0]!.item).toEqual({ repo_id: REPOSITORIES[1]!["repo_id"], project_id: PROJECT_ID });
  });

  it("足せるリポジトリが無ければ、理由と GitHub App 連携へのリンクを出す（#775）", async () => {
    const { host } = settingsScreen(handlerOf({ "github_installations.list": () => list([{ ...INSTALLATIONS[0]!, repositories: ["ACME/web", "acme/ui"] }]) }));
    await rowsReady(host);
    const empty = () => section(host, "repositories").querySelector('[data-part="no-candidates"]');
    await until(() => expect(empty()?.textContent).toContain("追加できるものがありません"));
    expect(empty()?.querySelector("a")?.getAttribute("href")).toBe(`/t/${TEAM_A}?item=github`);
  });

  it("リポジトリの行から、そのリポジトリの文書を開ける。メンバーにも出す", async () => {
    const { host } = settingsScreen(handlerOf(), { role: "member" });
    await rowsReady(host);
    expect([...section(host, "repositories").querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      `/p/${PROJECT_ID}/docs?repo=acme%2Fweb`,
      `/p/${PROJECT_ID}/docs?repo=acme%2Fui`,
    ]);
  });

  it("持ち主は、文書を読むブランチと置き場を保存できる。空のブランチは既定のブランチとして送る", async () => {
    const { host, named } = settingsScreen(handlerOf());
    await rowsReady(host);
    const repos = section(host, "repositories");
    click(buttonNamed(repos, "文書の場所"));
    const fields = () => [...repos.querySelectorAll('[data-part="document-places"] input')];
    typeInto(fields()[0], "");
    typeInto(fields()[1], "docs/guide/, design");
    click(buttonNamed(repos, "保存"));
    await until(() => expect(named("repositories.update")).toHaveLength(1));
    expect(named("repositories.update")[0]!.item).toMatchObject({ repo_id: REPOSITORIES[0]!["repo_id"], project_id: PROJECT_ID, doc_branch: null, doc_paths: ["docs/guide", "design"] });
    await until(() => expect(host.querySelector('[data-part="note"]')?.textContent).toBe("文書の場所を保存しました"));
  });

  it.each(["", "../secret", "/etc"])("正しくない文書の置き場（%j）は、欄に文言を出して送らない", async (places) => {
    const { host, named } = settingsScreen(handlerOf());
    await rowsReady(host);
    const repos = section(host, "repositories");
    click(buttonNamed(repos, "文書の場所"));
    typeInto(repos.querySelectorAll('[data-part="document-places"] input')[1], places);
    click(buttonNamed(repos, "保存"));
    expect(repos.querySelector('[data-part="document-places"]')?.textContent).toMatch(/文書のフォルダー(を 1 つ以上|は、docs)/);
    expect(named("repositories.update")).toHaveLength(0);
  });

  it("シークレットはこのプロジェクトの置き場を読み、持ち主にだけ登録を出す", async () => {
    for (const role of ["owner", "member"] as const) {
      const { host, named } = settingsScreen(handlerOf({ "secrets.list": () => list([]) }), { role });
      await until(() => expect(section(host, "secrets")?.textContent).toContain("シークレットはまだありません"));
      expect(named("secrets.list").map((c) => c.item)).toEqual([{ holder: "project", project_id: PROJECT_ID }]);
      expect(section(host, "secrets").querySelectorAll("button")).toHaveLength(role === "owner" ? 1 : 0);
      unmountAll();
    }
  });

  it("メンバーには操作を出さず、名前・リポジトリ・割り当てたチーム・移す先と状態を読むだけ。導入は読まない", async () => {
    const { host, calls } = settingsScreen(handlerOf(), { role: "member" });
    await rowsReady(host);
    expect(host.querySelectorAll("button, select, input, textarea")).toHaveLength(0);
    expect(section(host, "name").textContent).toContain(PROJECT["name"] as string);
    expect(section(host, "repositories").querySelectorAll("[data-repository]")).toHaveLength(2);
    expect(section(host, "assignment").textContent).toContain("acme");
    expect(section(host, "assignment").textContent).toContain("移管していません");
    expect(calls.some((c) => c.name === "github_installations.list")).toBe(false);
  });

  it("つながっていない端末で開くと、中身を出さずに「つながると読めます」を出し、読まない", async () => {
    net.online = false;
    const { host, calls } = settingsScreen(handlerOf());
    await until(() => expect(host.querySelector('[data-state="offlineNotCached"]')).not.toBeNull());
    expect(host.querySelector('[data-section="assignment"]')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("プロジェクトが見つからなければ「見つからないか、見る権限がありません」を出す", async () => {
    const { host } = settingsScreen(handlerOf({ "projects.get": () => ({ ok: false, status: 404, reason: "not_found" }) }));
    await until(() => expect(host.querySelector('[data-state="notFound"]')).not.toBeNull());
  });
  // 確定待ちの件の取り下げ。pendingId を対象にした件が 1 つ残っている端末で開く
  const TRANSFERRING = { ...PROJECT, version: 3, transfer: { transfer_id: "trf_01935b4e-7c2a-7d10-8f3e-00000000a201", to_team_id: TEAM_B, to_team_name: "acme-lab", state: "waiting", created_at: "2026-01-02T03:00:00.000Z" } };
  const UNKNOWN = "送った操作が確定したかは分かりません";
  const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

  async function pendingScreen(pendingId: string, project: Row, withdraw: (tag: string) => Promise<string>) {
    const device = {
      ...deviceOf().device,
      pendingOf: async (targetId: string) => (targetId === pendingId ? { answerTag: "tag-7", deadline: "2026-01-03T00:00:00.000Z" } : null),
      withdraw,
    } as unknown as ScreenDevice;
    const view = settingsScreen(handlerOf({ "projects.get": () => ({ ok: true, item: project }) }), { device });
    await rowsReady(view.host);
    await until(() => expect(buttonNamed(section(view.host, "assignment"), "取り下げる")).toBeDefined());
    await settled();
    const press = () => click(buttonNamed(section(view.host, "assignment"), "取り下げる"));
    const note = () => view.host.querySelector('[data-part="note"]');
    return { ...view, press, note, reads: () => view.named("projects.get").length };
  }

  describe.each([
    ["プロジェクトを対象にした確定待ち", PROJECT_ID, PROJECT],
    ["移行を対象にした確定待ち", TRANSFERRING.transfer.transfer_id, TRANSFERRING],
  ])("%sの取り下げ", (_label, pendingId, project) => {
    it("端末から消せたら、知らせを出さず、読み直さない", async () => {
      const withdraw = vi.fn(async () => "removed");
      const { press, note, reads } = await pendingScreen(pendingId, project, withdraw);
      const before = reads();
      press();
      await settled();
      expect(withdraw.mock.calls).toEqual([["tag-7"]]);
      expect(note()).toBeNull();
      expect(reads()).toBe(before);
    });

    it.each([
      ["held", async () => "held"],
      ["enqueued", async () => "enqueued"],
      ["unconfirmed", async () => "unconfirmed"],
      ["失敗", async () => Promise.reject(new Error("作り物の失敗"))],
    ])("結果が %s なら、確定したか分からないことを状態として出して読み直す", async (_result, withdraw) => {
      const { press, note, reads } = await pendingScreen(pendingId, project, withdraw);
      const before = reads();
      press();
      await until(() => {
        expect(note()?.textContent).toBe(UNKNOWN);
        expect(reads()).toBeGreaterThan(before);
      });
      expect(note()?.getAttribute("role")).toBe("status");
    });

    it("押した時点で、前の知らせを消す", async () => {
      let presses = 0;
      // 2 回目は結果が返らないままにする
      const { host, press, note } = await pendingScreen(pendingId, project, () => (presses++ === 0 ? Promise.resolve("held") : new Promise<string>(() => {})));
      press();
      await until(() => {
        expect(note()?.textContent).toBe(UNKNOWN);
        expect(buttonNamed(section(host, "assignment"), "取り下げる")).toBeDefined();
      });
      await settled();
      press();
      expect(presses).toBe(2);
      expect(note()).toBeNull();
    });
  });
});

describe("プロジェクトを作る（R27。旧 R10）", () => {
  const radio = (host: HTMLElement, repo: string) => host.querySelector<HTMLInputElement>(`[data-candidate="${repo}"] input[type="radio"]`)!;
  const sub = (host: HTMLElement, repo: string) => host.querySelector<HTMLInputElement>(`[data-candidate="${repo}"] input[type="checkbox"]`)!;
  const typeName = (host: HTMLElement, value: string) => {
    const input = host.querySelector<HTMLInputElement>('[data-state="rows"] > .nd-field input, [data-state="rows"] input[type="text"], [data-state="rows"] input:not([type])')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("主のリポジトリを選ばずに「作る」を押すと「主のリポジトリを 1 つ選んでください」を出し、確定しない", async () => {
    const { host, named } = newScreen(handlerOf());
    await rowsReady(host);
    typeName(host, "acme-new");
    click(sub(host, "acme/ui"));
    click(buttonNamed(host, "作成"));
    expect(host.querySelector('[data-field-error="primary_repository"]')?.textContent).toBe("メインリポジトリを 1 つ選んでください");
    expect(named("projects.create")).toHaveLength(0);
  });

  it("サブを選びすぎて「作る」を押すと、多すぎることを出し、確定しない（現状固定。#1101）", async () => {
    const subs = Array.from({ length: 11 }, (_, i) => `acme/sub-${i}`);
    const { host, named } = newScreen(handlerOf({ "github_installations.list": () => list([{ ...INSTALLATIONS[0]!, repositories: ["acme/web", ...subs] }]) }));
    await until(() => expect(radio(host, "acme/web")).not.toBeNull());
    typeName(host, "acme-new");
    click(radio(host, "acme/web"));
    for (const repo of subs) click(sub(host, repo));
    click(buttonNamed(host, "作成"));
    const error = host.querySelector('[data-field-error="sub_repositories"]');
    expect([error?.textContent, error?.className, error?.getAttribute("role")]).toEqual(["サブリポジトリが多すぎます", "nd-error", "alert"]);
    expect(named("projects.create")).toHaveLength(0);
  });

  it("名前・主・サブとチームを送り、作ったプロジェクトの設定へ移って「作りました」を出す。主に選んだものはサブにできない", async () => {
    const { host, named } = newScreen(handlerOf());
    await rowsReady(host);
    expect(host.textContent).toContain("acme");
    typeName(host, "acme-new");
    click(sub(host, "acme/web"));
    click(radio(host, "acme/web"));
    expect(sub(host, "acme/web").checked).toBe(false);
    expect(sub(host, "acme/web").disabled).toBe(true);
    click(sub(host, "acme/ui"));
    click(buttonNamed(host, "作成"));
    await until(() => expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe(`/p/${CREATED}/settings`));
    expect(host.querySelector("[data-path]")?.getAttribute("data-created")).toBe("true");
    expect(named("projects.create")[0]!.item).toMatchObject({ team_id: TEAM_A, name: "acme-new", primary_repository: "acme/web", sub_repositories: ["acme/ui"] });
    expect(named("projects.create")[0]!.item["idempotency_key"]).toEqual(expect.any(String));
  });

  it("メンバーが直に開いたら、作る操作を出さずに持ち主に頼むよう案内する", async () => {
    const { host } = newScreen(handlerOf(), "member");
    await rowsReady(host);
    expect(host.querySelector("[data-member]")?.textContent).toBe("チームのオーナーに作成を依頼してください");
    expect(buttonNamed(host, "作成")).toBeUndefined();
    expect(host.querySelectorAll("input")).toHaveLength(0);
  });

  it("チームに GitHub App が入っていなければ、その旨を出す", async () => {
    const { host } = newScreen(handlerOf({ "github_installations.list": () => list([]) }));
    await until(() => expect(host.querySelector('[data-state="empty"]')?.textContent).toContain("「acme」はまだ GitHub App に接続していません"));
  });

  it("変換中の Esc と、ほかの部品が受けた Esc では閉じず、欄の中の Esc で一覧へ戻る（#776）", async () => {
    const { host } = newScreen(handlerOf());
    await rowsReady(host);
    const path = () => host.querySelector("[data-path]")?.getAttribute("data-path");
    const field = host.querySelector("input")!;
    const escape = (init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    const start = path();
    act(() => void field.dispatchEvent(escape({ isComposing: true })));
    const taken = escape();
    taken.preventDefault();
    act(() => void field.dispatchEvent(taken));
    expect(path()).toBe(start);
    act(() => void field.dispatchEvent(escape()));
    expect(path()).toBe(`/projects?team=${TEAM_A}`);
  });

  it("リポジトリを選んだだけでも、キャンセルで確かめずに一覧へ戻り、書きかけを渡す。渡した書きかけで開き直せる（#1545）", async () => {
    const onKeep = vi.fn();
    const { host } = newScreen(handlerOf(), "owner", {}, NO_FEED, { onKeep });
    await rowsReady(host);
    click(sub(host, "acme/ui"));
    click(buttonNamed(host, "キャンセル"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe(`/projects?team=${TEAM_A}`);
    expect(onKeep).toHaveBeenCalledWith({ name: null, primary: "", subs: ["acme/ui"] });
    unmountAll();
    const again = newScreen(handlerOf(), "owner", {}, NO_FEED, { initial: { name: "acme-kept", primary: "acme/docs", subs: ["acme/ui"] } });
    await rowsReady(again.host);
    expect(radio(again.host, "acme/docs").checked).toBe(true);
    expect(sub(again.host, "acme/ui").checked).toBe(true);
    expect(again.host.querySelector<HTMLInputElement>('[data-state="rows"] input:not([type])')?.value).toBe("acme-kept");
  });

  it("何も変えずにキャンセルしたら、書きかけを渡さない（#1545）", async () => {
    const onKeep = vi.fn();
    const { host } = newScreen(handlerOf(), "owner", {}, NO_FEED, { onKeep });
    await rowsReady(host);
    click(buttonNamed(host, "キャンセル"));
    expect(onKeep).not.toHaveBeenCalled();
  });

  it("メインのリポジトリを名前より先に置き、選ぶとその名前を名前の欄に入れておく。入れ直した名前は選び直しても変えない（#1545）", async () => {
    const { host, named } = newScreen(handlerOf());
    await rowsReady(host);
    const nameField = () => host.querySelector<HTMLInputElement>('[data-state="rows"] input:not([type])')!;
    expect(host.querySelector('[data-section="repositories"]')!.compareDocumentPosition(nameField()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nameField().value).toBe("");
    click(radio(host, "acme/docs"));
    expect(nameField().value).toBe("docs");
    click(buttonNamed(host, "作成"));
    await until(() => expect(named("projects.create")).toHaveLength(1));
    expect(named("projects.create")[0]!.item).toMatchObject({ name: "docs", primary_repository: "acme/docs" });
    unmountAll();
    const typed = newScreen(handlerOf());
    await rowsReady(typed.host);
    typeName(typed.host, "acme-own");
    click(radio(typed.host, "acme/web"));
    expect(typed.host.querySelector<HTMLInputElement>('[data-state="rows"] input:not([type])')!.value).toBe("acme-own");
    expect(nameOfRepository("acme/web")).toBe("web");
  });

  it("メインにできる候補が 1 つなら選んでおき、その名前を入れておくので、「作成」を押すだけで作れる（#1545）", async () => {
    const { host, named } = newScreen(handlerOf({ "github_installations.list": () => list([{ ...INSTALLATIONS[0]!, repositories: ["acme/web"] }]) }));
    await rowsReady(host);
    expect(radio(host, "acme/web").checked).toBe(true);
    click(buttonNamed(host, "作成"));
    await until(() => expect(named("projects.create")).toHaveLength(1));
    expect(named("projects.create")[0]!.item).toMatchObject({ name: "web", primary_repository: "acme/web" });
  });

  // 枠が読んだ、チームのプロジェクトとそのメイン
  const feedOf = (primaries: string[], team_id = TEAM_A): SessionFeed => ({
    ...NO_FEED,
    projects: primaries.map((repo) => ({ project_id: `prj_${repo}`, team_id, name: `${repo}-project` })) as unknown as SessionFeed["projects"],
    repositories: primaries.flatMap((repo) => [
      { project_id: `prj_${repo}`, github_repo: repo.toUpperCase(), primary: true },
      { project_id: `prj_${repo}`, github_repo: "acme/docs", primary: false },
    ]) as unknown as SessionFeed["repositories"],
  });

  it("ほかのプロジェクトのメインは、理由を添えてメインに選べなくし、サブには選べる。ほかのプロジェクトのサブはメインに選べる（#775）", async () => {
    const { host, named } = newScreen(handlerOf(), "owner", {}, feedOf(["acme/web"]));
    await rowsReady(host);
    expect([...host.querySelectorAll<HTMLElement>("[data-candidate]")].map((c) => c.dataset["candidate"])).toEqual(["acme/web", "acme/ui", "acme/docs", "acme/api"]);
    expect(radio(host, "acme/web").disabled).toBe(true);
    expect(host.querySelector('[data-candidate="acme/web"]')?.textContent).toContain("acme/web-project のメイン");
    typeName(host, "acme-new");
    click(radio(host, "acme/docs"));
    click(sub(host, "acme/web"));
    click(buttonNamed(host, "作成"));
    await until(() => expect(named("projects.create")).toHaveLength(1));
    expect(named("projects.create")[0]!.item).toMatchObject({ primary_repository: "acme/docs", sub_repositories: ["acme/web"] });
  });

  it("ほかのチームのプロジェクトのメインは、メインに選べる（#775）", async () => {
    const { host } = newScreen(handlerOf(), "owner", {}, feedOf(["acme/web"], TEAM_B));
    await rowsReady(host);
    expect(radio(host, "acme/web").disabled).toBe(false);
  });

  it.each([
    ["どれもほかのプロジェクトのメイン", INSTALLATIONS, "「acme」で使えるリポジトリは、どれも既にほかのプロジェクトのメインです"],
    ["使えるリポジトリが無い", [{ ...INSTALLATIONS[0]!, state: "suspended", repositories: [] }], "「acme」の GitHub App の対象に、使えるリポジトリがありません"],
  ])("メインにできるものが無ければ（%s）、理由と、GitHub App 連携・持ち主のほかのチームへのリンクを出す（#775）", async (_name, installations, reason) => {
    const teams = [...frameOf("owner").teams!, { team_id: "team_c", name: "acme-own", my_role: "owner" }];
    const { host } = newScreen(handlerOf({ "github_installations.list": () => list(installations) }), "owner", { teams }, feedOf(["acme/web", "acme/ui", "acme/docs", "acme/api"]));
    await until(() => expect(host.querySelector('[data-state="empty"]')?.textContent).toContain(reason));
    expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([`/t/${TEAM_A}?item=github`, "/projects?team=team_c&new=1"]);
    // 取り消すものが無いので「閉じる」だけを出し、一覧へ戻る（#776）
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["閉じる"]);
    click(buttonNamed(host, "閉じる"));
    expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe(`/projects?team=${TEAM_A}`);
  });

  describe("共有文書の置き場にしているリポジトリ（#1064）", () => {
    const settingsOf = (id: string) => `/p/${id}/settings`;
    const placeOf = (repo: string, id: string, name: string, team_id = TEAM_A) => ({ project_id: id, team_id, name, shared_document_repository: repo });
    const candidate = (host: HTMLElement, repo: string) => host.querySelector(`[data-candidate="${repo}"]`);
    const hrefs = (el: Element | null) => [...(el?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"));

    it("見えるプロジェクトの置き場は、チームが違っても、メインもサブも選べず、プロジェクトの名前を添える", async () => {
      const { host } = newScreen(handlerOf({ "projects.list": () => list([placeOf("ACME/docs", "prj_a", "acme-web"), placeOf("acme/docs", "prj_b", "acme-lab-web", TEAM_B), placeOf("acme/ui", "prj_c", "acme-ui")]) }));
      await rowsReady(host);
      for (const [repo, label] of [["acme/docs", "acme-web ・ acme-lab-web の共有文書の置き場"], ["acme/ui", "acme-ui の共有文書の置き場"]] as const) {
        expect(radio(host, repo).disabled).toBe(true);
        expect(sub(host, repo).disabled).toBe(true);
        expect(candidate(host, repo)?.textContent).toContain(label);
      }
      expect(radio(host, "acme/web").disabled).toBe(false);
      expect(candidate(host, "acme/web")?.textContent).not.toContain("共有文書の置き場");
    });

    it.each([
      ["置き場だけ", [], "places", "どれも共有文書の置き場のため、登録できません"],
      ["置き場とほかのプロジェクトのメインだけ", ["acme/web"], "primaryOrPlaces", "どれも既にほかのプロジェクトのメインか、共有文書の置き場です"],
    ])("使えるリポジトリが%sなら、理由と、どのプロジェクトの置き場かと、次に開く所を出す", async (_name, primaries, code, reason) => {
      const repositories = ["acme/docs", ...primaries];
      const { host } = newScreen(
        handlerOf({ "github_installations.list": () => list([{ ...INSTALLATIONS[0]!, repositories }]), "projects.list": () => list([placeOf("acme/docs", "prj_a", "acme-web")]) }),
        "owner",
        {},
        feedOf(primaries),
      );
      const empty = () => host.querySelector('[data-state="empty"]');
      await until(() => expect(empty()?.textContent).toContain(reason));
      expect(empty()?.getAttribute("data-reason")).toBe(code);
      expect(empty()?.querySelector('[data-place="acme/docs"]')?.textContent).toContain("acme-web の共有文書の置き場");
      expect(hrefs(empty())).toEqual([settingsOf("prj_a"), `/t/${TEAM_A}?item=github`]);
    });

    it("開いた後に置き場になって断られたら、対象と置き場の設定へのリンクを誤りの見た目で出し、選び直して作れる", async () => {
      let placed = false;
      const { host, named } = newScreen(
        handlerOf({
          "projects.list": () => list(placed ? [placeOf("acme/docs", "prj_a", "acme-web")] : []),
          "projects.create": (item) => {
            if (item["primary_repository"] !== "acme/docs") return { ok: true, item: { project_id: CREATED, team_id: TEAM_A } };
            placed = true;
            return { ok: false, status: 409, reason: "repository_is_document_place" };
          },
        }),
      );
      await rowsReady(host);
      typeName(host, "acme-new");
      click(radio(host, "acme/docs"));
      click(buttonNamed(host, "作成"));
      const alert = () => host.querySelector('[role="alert"]');
      await until(() => expect(alert()?.textContent).toContain("「acme/docs」は acme-web の共有文書の置き場のため、登録できません"));
      expect(alert()?.className).toBe("nd-error");
      expect(hrefs(alert())).toEqual([settingsOf("prj_a")]);
      expect(radio(host, "acme/docs").checked).toBe(false);
      click(radio(host, "acme/web"));
      click(buttonNamed(host, "作成"));
      await until(() => expect(named("projects.create")).toHaveLength(2));
      expect(named("projects.create")[1]!.item).toMatchObject({ name: "acme-new", primary_repository: "acme/web" });
    });

    it("断られた後に置き場を読み直せなくても、送ったリポジトリの名前と、設定を変える場所を出す", async () => {
      const { host } = newScreen(handlerOf({ "projects.list": () => ({ ok: false, status: 503, reason: "unavailable" }), "projects.create": () => ({ ok: false, status: 409, reason: "repository_is_document_place" }) }));
      await rowsReady(host);
      typeName(host, "acme-new");
      click(radio(host, "acme/docs"));
      click(sub(host, "acme/ui"));
      click(buttonNamed(host, "作成"));
      await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/acme\/docs, acme\/ui.*プロジェクトの設定の「共有文書の置き場」/));
    });

    it("ほかの理由で断られた文も、誤りの見た目で出す", async () => {
      const { host } = newScreen(handlerOf({ "projects.create": () => ({ ok: false, status: 409, reason: "repository_is_work" }) }));
      await rowsReady(host);
      typeName(host, "acme-new");
      click(radio(host, "acme/docs"));
      click(buttonNamed(host, "作成"));
      await until(() => expect(host.querySelector('[role="alert"]')?.className).toBe("nd-error"));
    });

    describe("サブを追加する欄", () => {
      const add = (host: HTMLElement) => section(host, "repositories").querySelector('[data-part="add"]');
      const option = (host: HTMLElement, repo: string) => add(host)?.querySelector<HTMLOptionElement>(`option[value="${repo}"]`);

      it("ほかのプロジェクトの置き場は選べず、プロジェクトの名前を添える", async () => {
        const { host } = settingsScreen(handlerOf({ "projects.list": () => list([placeOf("acme/docs", "prj_b", "acme-api")]) }));
        await until(() => expect(option(host, "acme/docs")?.disabled).toBe(true));
        expect(option(host, "acme/docs")?.textContent).toContain("acme-api の共有文書の置き場");
        expect(option(host, "acme/api")?.disabled).toBe(false);
      });

      it("追加できるものが置き場だけなら、理由と次に開く所を出す", async () => {
        const { host } = settingsScreen(handlerOf({ "projects.list": () => list([placeOf("acme/docs", "prj_b", "acme-api"), placeOf("acme/api", "prj_b", "acme-api")]) }));
        const empty = () => section(host, "repositories")?.querySelector('[data-part="no-candidates"]') ?? null;
        await until(() => expect(empty()?.textContent).toContain("どれも共有文書の置き場です"));
        expect(hrefs(empty())).toEqual([settingsOf("prj_b"), `/t/${TEAM_A}?item=github`]);
      });

      it("開いた後に置き場になって断られたら、対象と置き場の設定へのリンクを誤りの見た目で 1 か所だけに出す", async () => {
        let placed = false;
        const { host } = settingsScreen(
          handlerOf({
            "projects.list": () => list(placed ? [placeOf("acme/docs", "prj_b", "acme-api")] : []),
            "repositories.add": () => ((placed = true), { ok: false, status: 409, reason: "repository_is_document_place" }),
          }),
          { device: deviceOf().device },
        );
        await until(() => expect(add(host)).not.toBeNull());
        choose(add(host)?.querySelector("select"), "acme/docs");
        await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("「acme/docs」は acme-api の共有文書の置き場のため、登録できません"));
        const alerts = host.querySelectorAll('[role="alert"]');
        expect(alerts).toHaveLength(1);
        expect(alerts[0]!.className).toBe("nd-error");
        expect(hrefs(alerts[0]!)).toEqual([settingsOf("prj_b")]);
      });
    });
  });

  describe("GitHub App を結ぶ（#259。設定の「チーム」の GitHub との接続）", () => {
    const STATE = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    const github = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-section="github"]')!;
    const note = (host: HTMLElement) => github(host).querySelector('[data-part="github-note"]')?.textContent;
    const repo = (repository_id: number, name: string, linked = false, uses: { project: string; as: "repository" | "shared_documents" }[] = [], elsewhere = false) => ({ repository_id, name, linked, elsewhere, uses });
    const VERIFIED = { state: STATE, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "all" as const, repositories: [repo(2001, "acme/web"), repo(2002, "acme/ui")] }] };
    // 5 件のうち 2 件（web と ui）を結んだチーム。web はプロジェクトのリポジトリ、ui は共有文書の置き場に使っている。new は結んだ後に GitHub で増えたもの
    const RELINKED = {
      state: STATE,
      installations: [
        {
          installation_id: 1001,
          account: "acme",
          linked: true,
          selection: "all" as const,
          repositories: [
            repo(2001, "acme/web", true, [{ project: "acme-web", as: "repository" }]),
            repo(2002, "acme/ui", true, [{ project: "acme-web", as: "shared_documents" }]),
            repo(2003, "acme/docs"),
            repo(2004, "acme/api"),
            repo(2005, "acme/new"),
          ],
        },
      ],
    };
    const checked = (host: HTMLElement) => [...github(host).querySelectorAll<HTMLInputElement>("input")].filter((i) => i.checked).map((i) => i.value);
    const unlinkedMarks = (host: HTMLElement) => [...github(host).querySelectorAll('[data-part="unlinked"]')].map((m) => m.closest("label")!.querySelector("input")!.value);
    const returned = (search: string) => {
      saveGithubFlow(sessionStorage, TEAM_A, STATE);
      expect(keepGithubReturn(sessionStorage, search)).toBe(`/t/${TEAM_A}?item=github`);
    };
    afterEach(() => sessionStorage.clear());

    it("GitHub から戻ると、読めるリポジトリを確かめ、選んだものだけを結んで一覧を読み直す", async () => {
      returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
      const { host, named, onLinked } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: VERIFIED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(2));
      expect(named("github_installations.verify")[0]!.item).toMatchObject({ team_id: TEAM_A, state: STATE, code: "acme-code", installation_id: 1001 });
      // 認可コードは渡したら残さない
      expect(sessionStorage.getItem(GITHUB_FLOW_KEY)).toBeNull();
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/ui"]')!);
      click(buttonNamed(github(host), "選んだリポジトリを接続"));
      await until(() => expect(note(host)).toBe("GitHub App に接続しました"));
      expect(named("github_installations.link")[0]!.item).toMatchObject({ team_id: TEAM_A, state: STATE, installation_id: 1001, repository_ids: [2001] });
      await until(() => expect(onLinked).toHaveBeenCalled());
    });

    it("セットアップでは、確かめた導入が 1 つなら選ぶ欄を出さず、初めのチェックのまま結ぶ（#1542）", async () => {
      returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
      const { host, named, onLinked } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: VERIFIED }) }), true, ioOf(deviceOf().device), true);
      await until(() => expect(onLinked).toHaveBeenCalled());
      expect(named("github_installations.link")[0]!.item).toMatchObject({ team_id: TEAM_A, state: STATE, installation_id: 1001, repository_ids: [2001, 2002] });
      expect(github(host).querySelectorAll("input")).toHaveLength(0);
    });

    it("リポジトリを選ぶのをキャンセルすると、何も結ばずに始めるボタンへ戻る。変えていなければ確かめない（#776）", async () => {
      returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
      const { host, named } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: VERIFIED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(2));
      click(buttonNamed(github(host), "キャンセル"));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(buttonNamed(github(host), "GitHub App インストール"));
      expect(named("github_installations.link")).toHaveLength(0);
    });

    it("接続し直すと、接続済みのリポジトリだけをオンで出し、ほかはオフで「未接続」と分かる（#969）", async () => {
      returned(`?code=acme-code&installation_id=1001&state=${STATE}`);
      const { host } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: RELINKED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(5));
      expect(checked(host)).toEqual(["acme/web", "acme/ui"]);
      expect(unlinkedMarks(host)).toEqual(["acme/docs", "acme/api", "acme/new"]);
      expect(github(host).querySelector('[data-part="unlinked"]')?.textContent).toBe("未接続");
    });

    it("初めて接続する導入は、すべてオンで出し、「未接続」の印を付けない（#969）", async () => {
      returned(`?code=acme-code&installation_id=1001&state=${STATE}`);
      const { host } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: VERIFIED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(2));
      expect(checked(host)).toEqual(["acme/web", "acme/ui"]);
      expect(unlinkedMarks(host)).toEqual([]);
    });

    it("導入ごとに判定し、接続済みの導入と初めての導入を並べて出す（#969）", async () => {
      returned(`?code=acme-code&state=${STATE}`);
      const both = { state: STATE, installations: [...RELINKED.installations, { installation_id: 1002, account: "other", linked: false, selection: "all" as const, repositories: [repo(3001, "other/app")] }] };
      const { host } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: both }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(6));
      expect(checked(host)).toEqual(["acme/web", "acme/ui", "other/app"]);
    });

    it("1 件足して保存すると、前の 2 件と合わせた 3 件を送り、確認を出さない（#969）", async () => {
      returned(`?code=acme-code&installation_id=1001&state=${STATE}`);
      const { host, named } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: RELINKED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(5));
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/new"]')!);
      click(buttonNamed(github(host), "選んだリポジトリを接続"));
      await until(() => expect(note(host)).toBe("GitHub App に接続しました"));
      expect(named("github_installations.link")[0]!.item).toMatchObject({ installation_id: 1001, repository_ids: [2001, 2002, 2005] });
    });

    it("使っているリポジトリを外すと、使えなくなるものを接続のボタンの上に出し、押せば確かめずに送る（#969・#1545）", async () => {
      returned(`?code=acme-code&installation_id=1001&state=${STATE}`);
      const { host, named } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: RELINKED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(5));
      const losing = () => [...github(host).querySelectorAll('[data-part="losing"] li')].map((li) => li.textContent);
      expect(losing()).toEqual([]);
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/web"]')!);
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/ui"]')!);
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/docs"]')!);
      expect(losing()).toEqual(["acme/web: プロジェクト「acme-web」のリポジトリ", "acme/ui: プロジェクト「acme-web」の共有文書の置き場"]);
      // 押す前に読める所で、ボタンより前に並ぶ
      const box = github(host).querySelector('[data-part="losing"]')!;
      expect(box.compareDocumentPosition(buttonNamed(github(host), "選んだリポジトリを接続")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      click(buttonNamed(github(host), "選んだリポジトリを接続"));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      await until(() => expect(note(host)).toBe("GitHub App に接続しました"));
      expect(named("github_installations.link")[0]!.item).toMatchObject({ repository_ids: [2003] });
    });

    it("接続済みの導入を変えずにキャンセルすると確認を出さず、変えたときだけ確かめる（#969）", async () => {
      returned(`?code=acme-code&installation_id=1001&state=${STATE}`);
      const { host } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: RELINKED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(5));
      // 一度変えて戻したものは、変えていないと数える
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/new"]')!);
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/new"]')!);
      click(buttonNamed(github(host), "キャンセル"));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(buttonNamed(github(host), "GitHub App に接続")).toBeDefined();
    });

    it("接続済みの導入で選びを変えてキャンセルしても確かめず、「入力に戻る」で同じ選びのまま開き直せる（#1545）", async () => {
      returned(`?code=acme-code&installation_id=1001&state=${STATE}`);
      const { host, named } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: RELINKED }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(5));
      click(github(host).querySelector<HTMLInputElement>('input[value="acme/new"]')!);
      click(buttonNamed(github(host), "キャンセル"));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(github(host).querySelectorAll("input")).toHaveLength(0);
      expect(github(host).querySelector('[data-part="kept"]')?.textContent).toContain("入力をキャンセルしました");
      click(buttonNamed(github(host), "入力に戻る"));
      expect(checked(host)).toEqual(["acme/web", "acme/ui", "acme/new"]);
      expect(github(host).querySelector('[data-part="kept"]')).toBeNull();
      click(buttonNamed(github(host), "選んだリポジトリを接続"));
      await until(() => expect(named("github_installations.link")).toHaveLength(1));
      expect(named("github_installations.link")[0]!.item).toMatchObject({ repository_ids: [2001, 2002, 2005] });
    });

    it("GitHub で「選んだリポジトリだけ」を許して戻ると、選ぶ欄を出さずに許したリポジトリのすべてを結ぶ（#1545）", async () => {
      returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
      const selected = { ...VERIFIED, installations: [{ ...VERIFIED.installations[0]!, selection: "selected" as const }] };
      const { host, named, onLinked } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: selected }) }));
      await until(() => expect(onLinked).toHaveBeenCalled());
      expect(named("github_installations.link")[0]!.item).toMatchObject({ team_id: TEAM_A, state: STATE, installation_id: 1001, repository_ids: [2001, 2002] });
      expect(github(host).querySelectorAll("input")).toHaveLength(0);
    });

    it("自動で接続するのは、導入が 1 つで、ほかのチームと結んだリポジトリが無く、選んだリポジトリだけか、セットアップのときだけ（#1545）", () => {
      const one = (selection: "all" | "selected", elsewhere = false) => ({ installations: [{ ...VERIFIED.installations[0]!, selection, repositories: [repo(2001, "acme/web"), repo(2002, "acme/ui", false, [], elsewhere)] }] });
      expect(autoLinked(one("selected"), false)?.installation_id).toBe(1001);
      expect(autoLinked(one("all"), false)).toBeNull();
      expect(autoLinked(one("all"), true)?.installation_id).toBe(1001);
      // ほかのチームと結んだリポジトリが含まれれば、セットアップでも結ばない
      expect(autoLinked(one("selected", true), false)).toBeNull();
      expect(autoLinked(one("all", true), true)).toBeNull();
      // 導入が 2 つ・リポジトリが無いときも結ばない
      expect(autoLinked({ installations: [...one("selected").installations, ...one("selected").installations] }, true)).toBeNull();
      expect(autoLinked({ installations: [{ ...one("selected").installations[0]!, repositories: [] }] }, true)).toBeNull();
    });

    it("「選んだリポジトリだけ」でも、ほかのチームと結んだリポジトリが含まれれば、自動で接続せずに選ぶ欄を出す（#1545）", async () => {
      returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
      const shared = { ...VERIFIED, installations: [{ ...VERIFIED.installations[0]!, selection: "selected" as const, repositories: [repo(2001, "acme/web"), repo(2002, "acme/ui", false, [], true)] }] };
      const { host, named } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: shared }) }));
      await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(2));
      expect(named("github_installations.link")).toHaveLength(0);
    });

    it("端末のデータを開いている途中は確かめを始めず、戻りの値を残す", async () => {
      returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
      const { named } = githubScreen(handlerOf(), false);
      await until(() => undefined);
      expect(named("github_installations.verify")).toHaveLength(0);
      expect(sessionStorage.getItem(GITHUB_FLOW_KEY)).toContain("acme-code");
    });

    it.each([
      ["?error=access_denied", "GitHub での確認が完了していません。始め直してください"],
      ["?setup_action=request", "組織の管理者に GitHub App の承認を依頼しました。承認の後に「GitHub App に接続」を押してください"],
    ])("結べずに戻ったら（%s）、確かめずに案内を出す", async (search, text) => {
      returned(`${search}&state=${STATE}`);
      const { host, named } = githubScreen(handlerOf());
      await until(() => expect(note(host)).toBe(text));
      expect(named("github_installations.verify")).toHaveLength(0);
    });

    it("セットアップ（R18）から始めた戻りは、始めた所へ戻す。アプリの外のパスは使わず、R9 の項目へ戻す（#1542）", () => {
      saveGithubFlow(sessionStorage, TEAM_A, STATE, "/setup");
      expect(keepGithubReturn(sessionStorage, `?code=x&state=${STATE}`)).toBe("/setup");
      saveGithubFlow(sessionStorage, TEAM_A, STATE, "//example.com/setup");
      expect(keepGithubReturn(sessionStorage, `?code=x&state=${STATE}`)).toBe(`/t/${TEAM_A}?item=github`);
    });

    it("始めた記録と合わない戻りは、値を保存せず / を開く", () => {
      expect(keepGithubReturn(sessionStorage, `?code=x&state=${STATE}`)).toBe("/");
      saveGithubFlow(sessionStorage, TEAM_A, STATE);
      expect(keepGithubReturn(sessionStorage, "?code=x&state=other")).toBe("/");
      expect(sessionStorage.getItem(GITHUB_FLOW_KEY)).not.toContain("code");
    });

    // 照合できない間の印が立つタブ。端末のデータを使えないタブと、別のタブの印が残っているタブ（#687）
    const BLINDED: [string, () => ScreenDevice | null][] = [
      ["端末のデータを使えないタブ", () => null],
      [
        "照合できない間の印が残っているタブ",
        () => {
          localStorage.setItem(BLIND_KEY, JSON.stringify([{ n: "mark-other-tab", until: NOW + 60_000 }]));
          return deviceOf().device;
        },
      ],
    ];
    const STARTED = { state: STATE, install_url: "https://github.com/apps/acme-nd-factory/installations/new", authorize_url: "https://github.com/login/oauth/authorize" };
    const flowState = () => (JSON.parse(sessionStorage.getItem(GITHUB_FLOW_KEY) ?? "null") as { state?: string } | null)?.state;

    // GitHub との接続を始める・確かめる・結ぶは 2 回送っても結果が増えないので、照合できない間も聞かずに送る（#688）
    describe.each(BLINDED)("%s", (_tab, device) => {
      it.each(["GitHub App インストール", "GitHub App に接続"])("「%s」はダイアログを出さずに始め、GitHub へ移る", async (label) => {
        const { host, named } = githubScreen(handlerOf({ "github_installations.start": () => ({ ok: true, item: STARTED }) }), true, ioOf(device()));
        click(buttonNamed(github(host), label));
        // GitHub へ移る直前に、戻りを受け取るための state を残す
        await until(() => expect(flowState()).toBe(STATE));
        expect(named("github_installations.start")).toHaveLength(1);
        expect(named("github_installations.start")[0]!.item).toMatchObject({ team_id: TEAM_A });
        expect(host.querySelector('[role="dialog"]')).toBeNull();
      });

      it("GitHub から戻った後の確かめと結ぶも、ダイアログを出さずに最後まで進む", async () => {
        returned(`?code=acme-code&installation_id=1001&setup_action=install&state=${STATE}`);
        const { host, named, onLinked } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: true, item: VERIFIED }) }), true, ioOf(device()));
        await until(() => expect(github(host).querySelectorAll("input")).toHaveLength(2));
        expect(named("github_installations.verify")[0]!.item).toMatchObject({ team_id: TEAM_A, state: STATE, code: "acme-code", installation_id: 1001 });
        click(buttonNamed(github(host), "選んだリポジトリを接続"));
        await until(() => expect(note(host)).toBe("GitHub App に接続しました"));
        expect(host.querySelector('[role="dialog"]')).toBeNull();
        expect(named("github_installations.link")[0]!.item).toMatchObject({ team_id: TEAM_A, state: STATE, installation_id: 1001, repository_ids: [2001, 2002] });
        await until(() => expect(onLinked).toHaveBeenCalled());
      });
    });

    it("結果の分からない始める件が残っていれば、確かめ直す操作を出し、確定したら GitHub へ移る", async () => {
      const LEFT_KEY = "01935b4e-7c2a-7d10-8f3e-00000000c001";
      const write = {
        id: "left-1",
        operation: "github_installations.start",
        userId: SESSION.userId,
        target: JSON.stringify([["team_id", TEAM_A]]),
        projectId: null,
        item: { team_id: TEAM_A, idempotency_key: LEFT_KEY },
        input: {},
        idempotencyKey: LEFT_KEY,
        resend: "with_body",
        phase: "stopped",
        sentAt: NOW,
        sentPerf: 0,
        lastReply: null,
      };
      const records = { claim: async (_w: unknown, anew: boolean) => (anew ? { kind: "created" } : { kind: "existing", write }), update: async () => {}, remove: async () => {} };
      const device = { ...deviceOf().device, records } as unknown as ScreenDevice;
      // 確かめ直すは、冪等キーの期限の内かを API の時刻で確かめてから同じキーで送る
      const io = { ...ioOf(device), readTime: async () => ({ reply: reply([]), apiNow: NOW, since: { perf: 0, wall: NOW } }) } as ScreenIo;
      const { host, named } = githubScreen(handlerOf({ "github_installations.start": () => ({ ok: true, item: STARTED }) }), true, io);
      click(buttonNamed(github(host), "GitHub App インストール"));
      await until(() => expect(buttonNamed(github(host), "確認し直す")).toBeDefined());
      expect(named("github_installations.start")).toHaveLength(0);
      click(buttonNamed(github(host), "確認し直す"));
      await until(() => expect(flowState()).toBe(STATE));
      expect(named("github_installations.start").map((c) => c.item["idempotency_key"])).toEqual([LEFT_KEY]);
    });

    it("確かめるのを断られたら理由を出し、始め直せる", async () => {
      returned(`?code=acme-code&state=${STATE}`);
      const { host } = githubScreen(handlerOf({ "github_installations.verify": () => ({ ok: false, status: 409, reason: "github_installation_not_visible" }) }));
      await until(() => expect(note(host)).toContain("あなたの GitHub アカウントで使えるインストールが見つかりません"));
      expect(buttonNamed(github(host), "GitHub App インストール")).toBeDefined();
    });
  });
});

describe("共有文書の置き場（#860）", () => {
  const installation = (over: Row) => ({ ...INSTALLATIONS[0]!, state: "active", repositories: ["acme/web", "acme/open", "acme/shared"], private_repositories: ["acme/web", "acme/shared"], readers: null, ...over });
  const installations = (readers: number | null) => (item: Row) => list([installation(item["readers_of"] === undefined ? {} : { readers })]);
  const placed = { ...PROJECT, shared_document_repository: "acme/shared" };
  const place = (host: HTMLElement) => section(host, "shared-documents");
  const radio = (host: HTMLElement, name: string) => place(host).querySelector<HTMLInputElement>(`input[value="${name}"]`);

  async function choosing(over: Partial<Record<string, (item: Row) => unknown>>) {
    const view = settingsScreen(handlerOf(over));
    await rowsReady(view.host);
    click(buttonNamed(place(view.host), "リポジトリを選ぶ"));
    await until(() => expect(radio(view.host, "acme/shared")).not.toBeNull());
    return view;
  }

  it("非公開でないものと、プロジェクトに登録したものは理由を出して選べず、選ぶと読める人の数を見せてから決める", async () => {
    const { host, named } = await choosing({ "github_installations.list": installations(3) });
    for (const [name, reason] of [["acme/open", "非公開（private）でないため"], ["acme/web", "プロジェクトに登録している"]] as const) {
      expect(radio(host, name)?.disabled).toBe(true);
      expect(radio(host, name)?.closest("label")?.textContent).toContain(reason);
    }
    expect(buttonNamed(place(host), "このリポジトリを使用")).toBeUndefined();
    click(radio(host, "acme/shared"));
    await until(() => expect(place(host).querySelector('[data-part="readers"]')?.textContent).toMatch(/3 人.*チームの外でも/));
    click(buttonNamed(place(host), "このリポジトリを使用"));
    await until(() => expect(named("shared_document_places.update")).toHaveLength(1));
    expect(named("shared_document_places.update")[0]!.item).toEqual({ project_id: PROJECT_ID, github_repo: "acme/shared", version: PROJECT["version"] });
  });

  it("読める人を数えられなければ、GitHub の設定を見る案内とリンクを出す", async () => {
    const { host } = await choosing({ "github_installations.list": installations(null) });
    click(radio(host, "acme/shared"));
    await until(() => expect(place(host).querySelector('[data-part="readers"]')?.textContent).toContain("GitHub の設定を確認してください"));
    expect(place(host).querySelector('a[href="https://github.com/acme/shared/settings/access"]')).not.toBeNull();
  });

  it("サーバーが断った理由を出す", async () => {
    const { host } = await choosing({ "github_installations.list": installations(1), "shared_document_places.update": () => ({ ok: false, status: 409, reason: "repository_is_work" }) });
    click(radio(host, "acme/shared"));
    await until(() => expect(buttonNamed(place(host), "このリポジトリを使用")).toBeDefined());
    click(buttonNamed(place(host), "このリポジトリを使用"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("あなたの ndf-home のリポジトリです"));
  });

  it("決めた置き場は、リポジトリを足す候補に出さず、移管の確認で引き継がれないと伝え、外せる", async () => {
    const { host, named } = settingsScreen(handlerOf({ "projects.get": () => ({ ok: true, item: placed }), "github_installations.list": () => list([installation({ repositories: ["acme/shared", "acme/more"] })]) }));
    await rowsReady(host);
    await until(() => expect([...section(host, "repositories").querySelectorAll("option")].map((o) => o.value)).toEqual(["", "acme/more"]));
    choose(section(host, "assignment").querySelector("select"), TEAM_B);
    click(buttonNamed(section(host, "assignment"), "移管"));
    expect(host.querySelector('[role="dialog"] [data-part="lost-place"]')).not.toBeNull();
    click(dialogButton(host, "キャンセル"));
    click(buttonNamed(place(host), "設定を削除"));
    await until(() => expect(named("shared_document_places.update")).toHaveLength(1));
    expect(named("shared_document_places.update")[0]!.item).toMatchObject({ github_repo: null });
  });

  it("メンバーには置き場の名前だけを出す", async () => {
    const { host } = settingsScreen(handlerOf({ "projects.get": () => ({ ok: true, item: placed }) }), { role: "member" });
    await rowsReady(host);
    expect(place(host).textContent).toContain("acme/shared");
    expect(place(host).querySelectorAll("button")).toHaveLength(0);
  });
});

describe("クラウドの連携（#1019）", () => {
  const ROLE = "arn:aws:iam::123456789012:role/acme-deploy";
  const PROVIDER = "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory";
  const EMPTY = { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM_A}:${PROJECT_ID}`, aws: null, gcp: null };
  const AWS = { ...EMPTY, aws: { role_arn: ROLE, delivery: "ask" } };
  const withFederation = (cloud_federation: unknown) => handlerOf({ "projects.get": () => ({ ok: true, item: { ...PROJECT, cloud_federation } }) });
  const part = (host: HTMLElement, cloud: "aws" | "gcp") => section(host, "cloud-federation").querySelector<HTMLElement>(`[data-cloud="${cloud}"]`)!;
  const field = (host: HTMLElement, cloud: "aws" | "gcp", k = 0) => part(host, cloud).querySelectorAll<HTMLInputElement>("input")[k]!;
  async function opened(federation: unknown, role: Role = "owner") {
    const view = settingsScreen(withFederation(federation), { role });
    await rowsReady(view.host);
    return { ...view, updates: () => view.named("cloud_federations.update").map((c) => c.item) };
  }

  it("連携を使わない設置では、節を出さない", async () => {
    const { host } = await opened(null);
    expect(section(host, "cloud-federation")).toBeNull();
  });

  it("持ち主が AWS のロールを決める。形の違う値は送らずに、欄の下に理由を出す", async () => {
    const { host, updates } = await opened(EMPTY);
    for (const text of ["", "acme-deploy"]) {
      typeInto(field(host, "aws"), text);
      click(buttonNamed(part(host, "aws"), "保存"));
      expect(part(host, "aws").querySelector(".nd-error")?.textContent).toContain("ロールの ARN");
    }
    expect(updates()).toEqual([]);
    typeInto(field(host, "aws"), ` ${ROLE} `);
    choose(part(host, "aws").querySelector("select"), "ask");
    click(buttonNamed(part(host, "aws"), "保存"));
    await until(() => expect(updates()).toEqual([{ project_id: PROJECT_ID, version: PROJECT["version"], cloud: "aws", role_arn: ROLE, delivery: "ask" }]));
  });

  it("Google Cloud のサービスアカウントは省ける", async () => {
    const { host, updates } = await opened(EMPTY);
    typeInto(field(host, "gcp"), PROVIDER);
    click(buttonNamed(part(host, "gcp"), "保存"));
    await until(() => expect(updates()).toEqual([expect.objectContaining({ cloud: "gcp", provider: PROVIDER, service_account: null, delivery: "always" })]));
  });

  it("決めたクラウドだけを削除でき、移管の確認で引き継がれないと伝える", async () => {
    const { host, updates } = await opened(AWS);
    expect(buttonNamed(part(host, "gcp"), "設定を削除")).toBeUndefined();
    choose(section(host, "assignment").querySelector("select"), TEAM_B);
    click(buttonNamed(section(host, "assignment"), "移管"));
    expect(host.querySelector('[role="dialog"] [data-part="lost-cloud"]')).not.toBeNull();
    click(dialogButton(host, "キャンセル"));
    click(buttonNamed(part(host, "aws"), "設定を削除"));
    await until(() => expect(updates()).toEqual([expect.objectContaining({ cloud: "aws", role_arn: null })]));
  });

  it("まだ設定していないクラウドは準備の手順を開いておき、設定したクラウドは閉じておく（#1545）", async () => {
    const { host } = await opened(AWS);
    expect(buttonNamed(part(host, "aws"), "クラウド側の準備の手順")?.getAttribute("aria-expanded")).toBe("false");
    expect(part(host, "aws").querySelector('[data-part="cloud-guide"]')).toBeNull();
    expect(buttonNamed(part(host, "gcp"), "クラウド側の準備の手順")?.getAttribute("aria-expanded")).toBe("true");
    expect(part(host, "gcp").querySelector('[data-part="cloud-guide"]')).not.toBeNull();
  });

  it("手順のコマンドに、発行者の URL とこのプロジェクトの sub を埋める", async () => {
    const { host } = await opened(EMPTY);
    for (const cloud of ["aws", "gcp"] as const) {
      const commands = part(host, cloud).querySelector('[data-part="cloud-guide"]')!.textContent;
      expect(commands).toContain(EMPTY.issuer);
      expect(commands).toContain(EMPTY.subject);
    }
    // 信頼ポリシーは、発行者の URL から https:// を除いた名前で、対象者と sub の両方を条件にする
    const trust = [...part(host, "aws").querySelectorAll("pre")].map((pre) => /<<'EOF'\n([\s\S]*)\nEOF\n/.exec(pre.textContent)?.[1]).find((text) => text !== undefined);
    expect((JSON.parse(trust!) as { Statement: { Condition: unknown }[] }).Statement[0]!.Condition).toEqual({
      StringEquals: { "api.example.com/oidc/cloud:aud": "sts.amazonaws.com", "api.example.com/oidc/cloud:sub": EMPTY.subject },
    });
  });

  it("Google Cloud の手順は、要る API を有効にするコマンドから始まる（#1434）", async () => {
    const { host } = await opened(EMPTY);
    const first = part(host, "gcp").querySelector('[data-part="cloud-guide"] pre')!.textContent;
    expect(first).toMatch(/^gcloud services enable /);
    for (const api of ["iam", "sts", "iamcredentials", "cloudresourcemanager"]) expect(first).toContain(` ${api}.googleapis.com`);
  });

  it("メンバーには値だけを出す", async () => {
    const { host } = await opened(AWS, "member");
    expect(part(host, "aws").textContent).toContain(ROLE);
    expect(part(host, "gcp").textContent).toContain("設定されていません");
    expect(section(host, "cloud-federation").querySelectorAll("button, input, select")).toHaveLength(0);
  });
});
