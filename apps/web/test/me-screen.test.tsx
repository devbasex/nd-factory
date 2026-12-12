import delegationsListDoc from "@nd-factory/contracts/generated/dummy/delegations.list.json";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { IssuedDialog, type LinkFlow, type LinkLogin, MeScreen, type SelfSource, type UnlinkCurrent } from "../src/screens/me.tsx";
import { buttonNamed, click, NOW, render, unmountAll, typeInto } from "./support/render.tsx";

// R14 自分の設定（#28 の受け入れ条件 16）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Self = Row & { user_id: string; logins: Row[] };
const NORMAL = (usersGetDoc as { normal: { item: Self }[] }).normal[0]!.item;
const EDGE = (usersGetDoc as { edge: { item: Self }[] }).edge[0]!.item;
const DELEGATIONS = (delegationsListDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

// 端末のデータの口の作り物。読んだ値をそのまま出し、写しは利用者の行（self）だけを持つ
const deviceOf = (snapshot: Self | null = null) => ({
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async (kind: string) =>
    kind === "self" && snapshot !== null ? { kind: "value", value: snapshot, receivedAt: NOW, generation: 0 } : { kind: "none" },
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
}) as unknown as ScreenDevice;
const ioOf = (o: { online?: boolean; device?: ScreenDevice | null; snapshot?: Self; readTime?: ScreenIo["readTime"] } = {}): ScreenIo => ({
  online: () => o.online ?? true,
  readTime: o.readTime ?? (async () => null),
  // つながっていないときは、組の準備で置いた利用者の写しを読む
  device: o.device === undefined ? deviceOf(o.online === false ? (o.snapshot ?? NORMAL) : null) : o.device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const FRAME: FrameState = {
  counts: null,
  places: [{ to: `/p/${PROJECT}`, name: "acme-web" }],
  sprintsPath: null,
  projectTeams: new Map([[PROJECT, "team_01935b4e-7c2a-7d10-8f3e-00000000a001"]]),
  teams: null,
  role: () => "unknown",
};

type Handler = (name: string, item: Row) => unknown;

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

const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });
const handlerOf =
  (self: Self = NORMAL, over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "users.get":
        return { ok: true, item: self };
      case "delegations.list":
        return list(DELEGATIONS);
      case "machines.list":
      case "local_sessions.list":
      case "machine_downloads.list":
        return list([]);
      case "delegations.create":
        return { ok: true, item: { delegation_id: "dlg_01935b4e-7c2a-7d10-8f3e-00000000f010", token: "example-delegation-token-1" } };
      default:
        return { ok: true, item: {} };
    }
  };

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

type Options = {
  handler?: Handler;
  source?: SelfSource;
  linkLogin?: LinkLogin;
  unlinkCurrent?: UnlinkCurrent;
  online?: boolean;
  device?: ScreenDevice | null;
  snapshot?: Self;
  readTime?: ScreenIo["readTime"];
};

function meScreen(o: Options = {}) {
  const { client, calls } = clientOf(o.handler ?? handlerOf());
  const view = render(
    <MeScreen
      client={client as RouteClient<"R14">}
      io={ioOf({ online: o.online, device: o.device, snapshot: o.snapshot, readTime: o.readTime })}
      role="unknown"
      frame={FRAME}
      self={o.source ?? { kind: "read" }}
      params={{}}
      linkLogin={o.linkLogin}
      unlinkCurrent={o.unlinkCurrent}
    />,
  );
  return { ...view, calls };
}

const loginRow = (host: HTMLElement, idp: string) => host.querySelector<HTMLElement>(`[data-login="${idp}"]`);
const dialog = () => document.querySelector<HTMLElement>("dialog");
const dialogButton = (name: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === name);

function linkOf(flow: LinkFlow | null): LinkLogin & { [K in keyof LinkLogin]: ReturnType<typeof vi.fn> } {
  return {
    start: vi.fn(async () => "redirected" as const),
    resume: vi.fn(async () => flow),
    confirm: vi.fn(async (id: string): Promise<LinkFlow> => ({ id, stage: "linked" })),
    cancel: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("R14 の利用者の表示の出所", () => {
  it("本番の mode（boot）では、起動が fetchSelf で読んだ利用者を出す", async () => {
    const boot: SelfSource = { kind: "boot", self: { kind: "ok", user: { id: "sub-boot", created_at: "2026-01-02T23:30:00.000Z" } } };
    const { host } = meScreen({ source: boot, handler: handlerOf(NORMAL, { "users.get": () => ({ ok: false, status: 503, reason: "unavailable" }) }) });
    await until(() => expect(host.querySelector('[data-part="identity"]')?.textContent).toContain("sub-boot"));
    expect(host.querySelector('[data-part="identity"]')?.textContent).not.toContain(NORMAL.user_id);
  });

  it("ダミーの mode（read）では、users.get の見本の利用者を出す", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(host.querySelector('[data-part="identity"]')?.textContent).toContain(NORMAL.user_id));
    expect(calls.some((c) => c.name === "users.get")).toBe(true);
  });
});

describe("サインインの手段", () => {
  it("最後の 1 つの手段には「外す」を出さない", async () => {
    const { host } = meScreen({ handler: handlerOf(EDGE), unlinkCurrent: vi.fn() });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(host, "google")!, "外す")).toBeUndefined();
  });

  it("2 つあれば、今のログインでない手段の「外す」は確認の後に logins.delete を送る", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(loginRow(host, "github")).not.toBeNull());
    click(buttonNamed(loginRow(host, "github")!, "外す"));
    click(dialogButton("外す"));
    await until(() => expect(calls.some((c) => c.name === "logins.delete")).toBe(true));
    expect(calls.find((c) => c.name === "logins.delete")!.item).toMatchObject({ idp: "github", bound_auth_time: expect.any(String) });
  });

  it("今のログインの「外す」は、確認の後に入口（unlinkCurrent）を呼び、write.ts を通らない", async () => {
    const unlink = vi.fn<UnlinkCurrent>(async () => "done");
    const { host, calls } = meScreen({ unlinkCurrent: unlink });
    await until(() => expect(loginRow(host, "google")).not.toBeNull());
    click(buttonNamed(loginRow(host, "google")!, "外す"));
    expect(unlink).not.toHaveBeenCalled();
    click(dialogButton("外す"));
    await until(() => expect(unlink).toHaveBeenCalledTimes(1));
    expect(calls.some((c) => c.name === "logins.delete")).toBe(false);
  });

  it("今のログインの「外す」は、入口が無ければ出さず、端末のデータを使えないときとつながっていないときは押せない", async () => {
    const none = meScreen();
    await until(() => expect(loginRow(none.host, "google")).not.toBeNull());
    expect(buttonNamed(loginRow(none.host, "google")!, "外す")).toBeUndefined();
    for (const o of [{ device: null }, { online: false }] as const) {
      const view = meScreen({ ...o, unlinkCurrent: vi.fn() });
      await until(() => expect(loginRow(view.host, "google")).not.toBeNull());
      expect(buttonNamed(loginRow(view.host, "google")!, "外す")?.disabled).toBe(true);
    }
  });
});

describe("サインインの手段をつなぐ", () => {
  const READY: LinkFlow = { id: "flow-1", stage: "confirm_ready", idp: "github", accountLabel: "ops@example.com" };

  it("戻った後の確認のダイアログに、サーバーが照合したアカウントを出し、「つなぐ」を押したときだけ結ぶ", async () => {
    const link = linkOf(READY);
    const { calls } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()?.textContent).toContain("ops@example.com"));
    expect(link.confirm).not.toHaveBeenCalled();
    click(dialogButton("つなぐ"));
    await until(() => expect(link.confirm).toHaveBeenCalledWith("flow-1"));
    expect(calls.some((c) => c.name === "logins.create" || c.name === "login_links.create")).toBe(false);
  });

  it("「やめる」なら結ばず、流れを取り下げる", async () => {
    const link = linkOf(READY);
    meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(dialog()).not.toBeNull());
    click(dialogButton("やめる"));
    await until(() => expect(link.cancel).toHaveBeenCalledWith("flow-1"));
    expect(link.confirm).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("表示の名前が空なら確定の操作を出さない", async () => {
    meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf({ ...READY, accountLabel: "" }) });
    await until(() => expect(document.body.textContent).toContain("メールアドレス"));
    expect(dialogButton("つなぐ")).toBeUndefined();
  });

  it("「つなぐ」は入口の start を呼び、一般の送信で送らない。入口が無ければ出さず、つながっていなければ押せない", async () => {
    const link = linkOf(null);
    const { host, calls } = meScreen({ handler: handlerOf(EDGE), linkLogin: link });
    await until(() => expect(buttonNamed(host, "GitHub をつなぐ")).toBeDefined());
    click(buttonNamed(host, "GitHub をつなぐ"));
    await until(() => expect(link.start).toHaveBeenCalledWith("github"));
    expect(calls.some((c) => c.name === "login_links.create")).toBe(false);

    const none = meScreen({ handler: handlerOf(EDGE) });
    await until(() => expect(loginRow(none.host, "google")).not.toBeNull());
    expect(buttonNamed(none.host, "GitHub をつなぐ")).toBeUndefined();

    const offline = meScreen({ linkLogin: linkOf(null), online: false, snapshot: EDGE });
    await until(() => expect(buttonNamed(offline.host, "GitHub をつなぐ")).toBeDefined());
    expect(buttonNamed(offline.host, "GitHub をつなぐ")?.disabled).toBe(true);
  });

  it.each([
    ["already_linked", "別のアカウント"],
    ["account_unidentifiable", "メールアドレス"],
    ["link_invalid", "始め直して"],
  ] as const)("流れが %s で終わったら案内を出す", async (reason, text) => {
    const { host } = meScreen({ handler: handlerOf(EDGE), linkLogin: linkOf({ id: "flow-1", stage: "failed", reason }) });
    await until(() => expect(host.querySelector('[data-part="link-note"]')?.textContent).toContain(text));
  });
});

describe("委任", () => {
  async function issue(host: HTMLElement) {
    await until(() => expect(buttonNamed(host, "委任を発行する")).toBeDefined());
    click(buttonNamed(host, "委任を発行する"));
    const name = dialog()!.querySelector<HTMLInputElement>("input:not([type])");
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(name, "acme-ci");
      name!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const project = dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    click(project);
    click(dialogButton("発行する"));
  }

  it("発行のダイアログは token を 1 度だけ出し、閉じた後の画面に出さない", async () => {
    const { host, calls } = meScreen();
    await issue(host);
    await until(() => expect(document.body.textContent).toContain("example-delegation-token-1"));
    expect(calls.find((c) => c.name === "delegations.create")!.item).toMatchObject({ client_name: "acme-ci", project_ids: [PROJECT] });
    click(dialogButton("閉じる"));
    await until(() => expect(document.body.textContent).not.toContain("example-delegation-token-1"));
  });

  it("クライアントの名前が空なら確定せず、その項目の文言を出す", async () => {
    const { host, calls } = meScreen();
    await until(() => expect(buttonNamed(host, "委任を発行する")).toBeDefined());
    click(buttonNamed(host, "委任を発行する"));
    click(dialogButton("発行する"));
    await until(() => expect(dialog()?.textContent).toContain("クライアントの名前を書いてください"));
    expect(calls.some((c) => c.name === "delegations.create")).toBe(false);
  });

  it("送り直しの成功で token が無ければ、token を表示できないことと、取り消してから発行し直す案内を出す", () => {
    const { host } = render(<IssuedDialog issued={{ kind: "lost" }} onClose={() => {}} />);
    expect(document.body.textContent).toContain("発行は済みましたが、token を表示できません");
    expect(document.body.textContent).toContain("取り消してから");
    expect(host.textContent).not.toContain("example-delegation-token");
  });

  it("token を受け取れなかった委任を取り消すまで、発行し直しのボタンを出さない", async () => {
    const lostId = DELEGATIONS[0]!["delegation_id"] as string;
    const handler = handlerOf(NORMAL, { "delegations.create": () => ({ ok: true, item: { delegation_id: lostId, token: null } }) });
    const { host } = meScreen({ handler });
    await issue(host);
    await until(() => expect(document.body.textContent).toContain("token を表示できません"));
    click(dialogButton("閉じる"));
    await until(() => expect(buttonNamed(host, "委任を発行する")).toBeUndefined());
  });

  it("取り消すは確認のダイアログの後に delegations.revoke を送る", async () => {
    const { host, calls } = meScreen();
    const id = DELEGATIONS[0]!["delegation_id"] as string;
    await until(() => expect(host.querySelector(`[data-delegation="${id}"]`)).not.toBeNull());
    click(buttonNamed(host.querySelector(`[data-delegation="${id}"]`)!, "取り消す"));
    expect(calls.some((c) => c.name === "delegations.revoke")).toBe(false);
    click(dialogButton("取り消す"));
    await until(() => expect(calls.find((c) => c.name === "delegations.revoke")?.item).toMatchObject({ delegation_id: id }));
  });

  it("取り消す理由が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = meScreen();
    const id = DELEGATIONS[0]!["delegation_id"] as string;
    await until(() => expect(host.querySelector(`[data-delegation="${id}"]`)).not.toBeNull());
    click(buttonNamed(host.querySelector(`[data-delegation="${id}"]`)!, "取り消す"));
    typeInto(dialog()?.querySelector("input, textarea"), "x".repeat(2_001));
    click(dialogButton("取り消す"));
    await until(() => expect(dialog()?.textContent).toContain("理由が長すぎます"));
    expect(calls.some((c) => c.name === "delegations.revoke")).toBe(false);
  });
});

// R14 の「手元のマシン」（#399 の受け入れ条件 1・5・10・13）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const DOWNLOAD = { url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" };
const TOKEN = "example-machine-token-1";

const machineRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  name: "acme-pc",
  state: "online",
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  key_storage: "secure_enclave",
  collector_state: "running",
  suspended_reason: null,
  runtime_version: "0.1.0",
  clock_skew_seconds: 0,
  paused: false,
  runtime_outdated: false,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  places: [{ container_id: "dev-1-a1b2c3", container_name: "dev-1", state: "stopped", last_seen_at: "2026-01-02T22:00:00.000Z", removed_at: null }],
  ...over,
});

const hostSession = (): Row => ({
  machine_id: MACHINE,
  container_id: "host",
  place: { kind: "host", name: null },
  place_state: "online",
  session_id: "organizer-1",
  agent_id: null,
  parent_file_id: null,
  tool_use_id: null,
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: "2026-01-02T23:00:00.000Z",
  status: null,
  status_received_at: null,
});

const machinesHandler = (machines: Row[], over: Partial<Record<string, (item: Row) => unknown>> = {}) =>
  handlerOf(NORMAL, {
    "machines.list": () => list(machines),
    "local_sessions.list": () => list([hostSession()]),
    "machine_downloads.list": () => list([DOWNLOAD]),
    "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: TOKEN, register_command: "node nd-runtime.mjs register --api https://api.example.com" } }),
    "machines.delete": () => ({ ok: true, item: { machine_id: MACHINE } }),
    ...over,
  });

const machines = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="local-machines"]')!;
const machineItem = (host: HTMLElement) => host.querySelector<HTMLElement>(`[data-machine="${MACHINE}"]`);
const step = () => dialog()?.querySelector("[data-step]")?.getAttribute("data-step");

async function openRegister(host: HTMLElement) {
  await until(() => expect(buttonNamed(host, "マシンを登録")?.disabled).toBe(false));
  click(buttonNamed(host, "マシンを登録"));
}

async function issueToken(host: HTMLElement) {
  await openRegister(host);
  await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
  click(buttonNamed(dialog()!, "次へ"));
  const inputs = dialog()!.querySelectorAll("input");
  typeInto(inputs[0], "example-fingerprint");
  typeInto(inputs[1], "acme-pc");
  click(buttonNamed(dialog()!, "登録の token を発行"));
  await until(() => expect(step()).toBe("3"));
}

describe("R14 の手元のマシン", () => {
  it("一覧に、名前・キーの保存先・集めている置き場と最後に受けた時刻・`nd-runtime status` の案内を出す", async () => {
    const { host } = meScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)?.querySelectorAll("[data-place]")).toHaveLength(2));
    const row = machineItem(host)!;
    expect(row.textContent).toContain("acme-pc");
    expect(row.textContent).toContain("Secure Enclave");
    const [hostPlace, container] = row.querySelectorAll("[data-place]");
    expect(hostPlace!.textContent).toContain("ホスト");
    expect(hostPlace!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T23:00:00.000Z");
    expect(container!.textContent).toContain("dev-1");
    expect(container!.textContent).toContain("dev-1-a1b2c3");
    expect(container!.textContent).toContain("止まっている");
    expect(container!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T22:00:00.000Z");
    expect(machines(host).textContent).toContain("会話が出ないときは、手元で `nd-runtime status` を打つと");
  });

  it("キーの保存先がファイルなら理由の候補を出し、収集コンテナ・版・止めたマシンの文言を出す", async () => {
    const { host } = meScreen({
      handler: machinesHandler([
        machineRow({ key_storage: "file", collector_state: "not_running", runtime_outdated: true, min_runtime_version: "0.2.0", state: "suspended", suspended_reason: "token_reused" }),
      ]),
    });
    await until(() => expect(machineItem(host)).not.toBeNull());
    const text = machineItem(host)!.textContent!;
    expect(text).toContain("このマシンのキーはファイルに置いています（鍵の保管庫を使えませんでした）");
    expect(text).toContain("Intel の Mac・WSL2・TPM が無い");
    expect(text).toContain("収集コンテナが動いていません");
    expect(text).toContain("nd ランタイムを更新してください（0.2.0 以上が要ります）");
    expect(text).toContain("盗まれた兆候");
    expect(text).toContain("init --new-key");
    // 版の文言から更新の手順（配布物と install）へ進める
    click(buttonNamed(machineItem(host)!, "更新の手順"));
    await until(() => expect(dialog()?.textContent).toContain(DOWNLOAD.sha256));
    expect(dialog()!.textContent).toContain("node nd-runtime.mjs install");
  });

  it("3 つの手順が順に出て、閉じると token が消える", async () => {
    const { host, calls } = meScreen({ handler: machinesHandler([]) });
    await openRegister(host);
    await until(() => expect(dialog()!.textContent).toContain(DOWNLOAD.url));
    expect(step()).toBe("1");
    expect(dialog()!.textContent).toContain(DOWNLOAD.sha256);
    expect(dialog()!.textContent).toContain("sha256sum nd-runtime.mjs");
    expect(dialog()!.textContent).toContain("shasum -a 256 nd-runtime.mjs");
    click(buttonNamed(dialog()!, "次へ"));
    expect(step()).toBe("2");
    expect(dialog()!.textContent).toContain("node nd-runtime.mjs init");
    const inputs = dialog()!.querySelectorAll("input");
    typeInto(inputs[0], "example-fingerprint");
    typeInto(inputs[1], "acme-pc");
    click(buttonNamed(dialog()!, "登録の token を発行"));
    await until(() => expect(step()).toBe("3"));
    expect(calls.find((c) => c.name === "machines.create")!.item).toMatchObject({ fingerprint: "example-fingerprint", name: "acme-pc" });
    expect(dialog()!.querySelector('[data-part="token"]')!.textContent).toBe(TOKEN);
    const text = dialog()!.textContent!;
    for (const part of [
      "node nd-runtime.mjs register --api https://api.example.com",
      "node nd-runtime.mjs install",
      "NDF_RELAY_EXPORT_DIR",
      "ndf relay run --name <名前> --role organizer",
      "ndf relay run --name <名前> --role organizer --no-relay",
      "nd-runtime status",
    ]) {
      expect(text).toContain(part);
    }
    // 開発コンテナを使う人向け: 収集コンテナのコマンドと、定義に足す数行と、設置の手順の中身
    expect(text).toContain("docker run -d --name nd-relay-collector --restart unless-stopped");
    expect(text).toContain("source=nd-relay,target=/nd-relay,type=volume");
    expect(text).toContain('ln -sfn "$dir/projects" "$link"');
    // compose では設置の手順が自動で動かないので、コンテナの中で打つコマンドまで出す
    expect(text).toContain("docker compose exec -T dev sh -s < nd-relay-container-setup.sh");
    // 作り直すと消える会話ログの退避と復元を、どちらの定義の場合にも出す
    expect(text).toContain("コンテナの中だけにある会話ログは消えます");
    expect(text).toContain('docker exec --user vscode dev sh -c "$logs" sh save');
    expect(text).toContain('docker exec -i --user vscode dev sh -c "$logs" sh restore');
    expect(text).toContain('docker compose exec -T dev sh -c "$logs" sh restore');
    expect(text).toContain("同じ行を今のシェルでも打つか、新しいシェルを開いてから");
    click(buttonNamed(dialog()!, "閉じる"));
    expect(dialog()).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(TOKEN);
    await openRegister(host);
    await until(() => expect(step()).toBe("1"));
    expect(dialog()!.innerHTML).not.toContain(TOKEN);
  });

  it("配布物の値が無ければ、手順 (1) を出さない", async () => {
    const { host } = meScreen({ handler: machinesHandler([], { "machine_downloads.list": () => list([]) }) });
    await openRegister(host);
    await until(() => expect(dialog()!.textContent).toContain("nd ランタイムのファイルを用意できていません"));
    expect(step()).toBeUndefined();
    expect(buttonNamed(dialog()!, "次へ")).toBeUndefined();
  });

  it("フィンガープリントと名前が空なら送らず、欄の文言を出す", async () => {
    const { host, calls } = meScreen({ handler: machinesHandler([]) });
    await openRegister(host);
    await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
    click(buttonNamed(dialog()!, "次へ"));
    click(buttonNamed(dialog()!, "登録の token を発行"));
    expect(dialog()!.textContent).toContain("フィンガープリントを入れてください");
    expect(dialog()!.textContent).toContain("マシンの名前を入れてください");
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
  });

  it("token を受け取れなければ、登録を解除してやり直す案内を出す", async () => {
    const { host } = meScreen({
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await issueToken(host);
    expect(dialog()!.textContent).toContain("token を受け取れませんでした");
    expect(dialog()!.querySelector('[data-part="token"]')).toBeNull();
  });

  it("登録解除は、理由の種類を選ばないと送らず、確認の後に machines.delete を送る", async () => {
    const { host, calls } = meScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    click(buttonNamed(machineItem(host)!, "登録を解除"));
    click(dialogButton("登録を解除"));
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toMatch(/^外す理由の種類を選/);
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
    typeSelect(dialog()!.querySelector("select")!, "no_longer_used");
    click(dialogButton("登録を解除"));
    await until(() => expect(calls.some((c) => c.name === "machines.delete")).toBe(true));
    expect(calls.find((c) => c.name === "machines.delete")!.item).toEqual({ machine_id: MACHINE, removal_kind: "no_longer_used", idempotency_key: expect.any(String) });
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
  });

  it("端末のデータを使えないときは、登録解除も登録も、二重に届くかもしれない確認の後に送る", async () => {
    const { host, calls } = meScreen({ device: null, handler: machinesHandler([machineRow()]) });
    const sent = (name: string) => calls.filter((c) => c.name === name);
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(dialog()?.textContent).toContain("前の操作の結果を確かめられていません"));
    expect(sent("machines.delete")).toHaveLength(0);
    click(dialogButton("新しく送る"));
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
    expect(sent("machines.delete")).toHaveLength(1);
    expect(sent("machines.delete")[0]!.item).toMatchObject({ machine_id: MACHINE, removal_kind: "compromised" });

    await openRegister(host);
    await fillRegister();
    await until(() => expect(anyButton("新しく送る")).toBeDefined());
    expect(sent("machines.create")).toHaveLength(0);
    click(anyButton("新しく送る"));
    await until(() => expect(step()).toBe("3"));
    expect(dialog()!.querySelector('[data-part="token"]')!.textContent).toBe(TOKEN);
  });

  it("結果の分からない登録解除が残っていれば、確かめ直すか、確認の後に今の押下の値を新しいキーで送る", async () => {
    const { host, calls } = meScreen({ device: leftDevice("machines.delete", { machine_id: MACHINE, removal_kind: "no_longer_used" }), handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(buttonNamed(machines(host), "確かめ直す")).toBeDefined());
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
    click(buttonNamed(machines(host), "新しく送る"));
    click(dialogButton("新しく送る"));
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
    const item = calls.find((c) => c.name === "machines.delete")!.item;
    expect(item).toMatchObject({ machine_id: MACHINE, removal_kind: "compromised" });
    expect(item["idempotency_key"]).not.toBe(LEFT_KEY);
  });

  it("結果の分からない登録が残っていれば、確かめ直すと同じキーで送り直し、token を受け取れない案内まで進む", async () => {
    const { host, calls } = meScreen({
      device: leftDevice("machines.create", { fingerprint: "example-fingerprint", name: "acme-pc" }),
      readTime: async () => ({ reply: reply([]), apiNow: NOW, since: { perf: 0, wall: NOW } }),
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await openRegister(host);
    await fillRegister();
    await until(() => expect(anyButton("確かめ直す")).toBeDefined());
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
    click(anyButton("確かめ直す"));
    await until(() => expect(dialog()!.textContent).toContain("token を受け取れませんでした"));
    expect(calls.filter((c) => c.name === "machines.create").map((c) => c.item["idempotency_key"])).toEqual([LEFT_KEY]);
  });
});

const LEFT_KEY = "01935b4e-7c2a-7d10-8f3e-00000000c001";
const anyButton = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((b) => b.textContent === name);

// 前の送信の結果が分からないまま残っている端末。新しく始め直す押下だけ記録を作れる
function leftDevice(operation: string, fields: Row): ScreenDevice {
  const write = {
    id: "left-1",
    operation,
    userId: SESSION.userId,
    target: JSON.stringify(operation === "machines.delete" ? [["machine_id", MACHINE]] : []),
    projectId: null,
    item: { ...fields, idempotency_key: LEFT_KEY },
    input: fields,
    idempotencyKey: LEFT_KEY,
    resend: "with_body",
    phase: "stopped",
    sentAt: NOW,
    sentPerf: 0,
    lastReply: null,
  };
  const records = {
    claim: async (_write: unknown, anew: boolean) => (anew ? { kind: "created" } : { kind: "existing", write }),
    update: async () => {},
    remove: async () => {},
  };
  return { ...deviceOf(), records } as unknown as ScreenDevice;
}

async function pressRemove(host: HTMLElement, kind: string) {
  click(buttonNamed(machineItem(host)!, "登録を解除"));
  typeSelect(dialog()!.querySelector("select")!, kind);
  click(dialogButton("登録を解除"));
}

async function fillRegister() {
  await until(() => expect(anyButton("次へ")).toBeDefined());
  click(anyButton("次へ"));
  const inputs = dialog()!.querySelectorAll("input");
  typeInto(inputs[0], "example-fingerprint");
  typeInto(inputs[1], "acme-pc");
  click(anyButton("登録の token を発行"));
}

function typeSelect(field: HTMLSelectElement, value: string): void {
  act(() => {
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
