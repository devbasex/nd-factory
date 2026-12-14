import "fake-indexeddb/auto";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { SetupMachineDialog } from "../src/screens/me-machine-setup.tsx";
import { MachinesScreen } from "../src/screens/me-machines.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// R19 設定の「自分のマシン」（#399・#621）。登録（コマンド 1 つの登録と前の手順）・送信の一時停止・使用するチーム・登録の解除を、R14 から移した

type Row = Record<string, unknown>;

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

// 端末のデータの口の作り物。読んだ値をそのまま出す
const deviceOf = () =>
  ({
    takeRejection: () => null,
    begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
    apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
    deny: async () => "held",
    readSnapshot: async () => ({ kind: "none" }),
    pendingOf: async () => null,
    watch: () => () => {},
    records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
    subscribe: () => () => {},
  }) as unknown as ScreenDevice;
const ioOf = (o: { device?: ScreenDevice | null; readTime?: ScreenIo["readTime"] } = {}): ScreenIo => ({
  online: () => true,
  readTime: o.readTime ?? (async () => null),
  device: o.device === undefined ? deviceOf() : o.device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const FRAME: FrameState = { places: [], projectTeams: new Map(), teams: [], role: () => "unknown" };

type Handler = (name: string, item: Row) => unknown;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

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

function machinesScreen(o: { handler: Handler; device?: ScreenDevice | null; readTime?: ScreenIo["readTime"]; at?: string; frame?: FrameState }) {
  const { client, calls } = clientOf(o.handler);
  const view = render(
    <MachinesScreen client={client as unknown as RouteClient<"R19">} io={ioOf(o)} role="unknown" frame={o.frame ?? FRAME} self={null} params={{}} />,
    createI18n("ja", "UTC", () => NOW),
    o.at ?? "/me/machines",
  );
  return { ...view, calls };
}

const dialog = () => document.querySelector<HTMLElement>("dialog");
const dialogButton = (name: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === name);

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const DOWNLOAD = { url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" };
const TOKEN = "example-machine-token-1";
const REG_CODE = "example-registration-code-1";
const registration = (over: Row): Row => ({
  machine_id: MACHINE,
  step: "waiting",
  name: null,
  os: null,
  update: false,
  attempts_left: 3,
  containers: null,
  runtime_outdated: false,
  expires_at: "2026-01-03T00:10:00.000Z",
  ...over,
});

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
  response_unverified_at: null,
  container_concurrency: null,
  machine_concurrency: null,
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
  open_questions: [],
});

const machinesHandler =
  (machines: Row[], over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const replies: Record<string, (item: Row) => unknown> = {
      "machines.list": () => list(machines),
      "local_sessions.list": () => list([hostSession()]),
      "machine_downloads.list": () => list([DOWNLOAD]),
      "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: TOKEN, register_command: "node nd-runtime.mjs register --api https://api.example.com" } }),
      "machines.delete": () => ({ ok: true, item: { machine_id: MACHINE } }),
      "machine_registrations.create": () => ({ ok: true, item: { machine_id: MACHINE, code: REG_CODE, confirm_code: "123456", commands: { macos: `macos-setup ${REG_CODE}`, linux: `linux-setup ${REG_CODE}` }, expires_at: "2026-01-03T00:10:00.000Z" } }),
      "machine_registrations.get": () => ({ ok: true, item: registration({}) }),
      "ndf_auths.get": () => ({ ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, logins: [] } }),
      ...over,
    };
    return (replies[name] ?? (() => ({ ok: true, item: {} })))(item);
  };

const machines = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="local-machines"]')!;
const machineItem = (host: HTMLElement) => host.querySelector<HTMLElement>(`[data-machine="${MACHINE}"]`);
const step = () => dialog()?.querySelector("[data-step]")?.getAttribute("data-step");

// 前の手順（init・register・install）の登録を開く。「マシンを登録」はコマンド 1 つの登録を開き、そこから前の手順へ移る
async function openRegister(host: HTMLElement) {
  await until(() => expect(buttonNamed(host, "マシンを登録")?.disabled).toBe(false));
  click(buttonNamed(host, "マシンを登録"));
  await until(() => expect(anyButton("前の手順で登録する")).toBeDefined());
  click(anyButton("前の手順で登録する"));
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

describe("R19 の自分のマシン", () => {
  it("一覧に、名前・キーの保存先・集めている置き場と最後に受けた時刻・`nd-runtime status` の案内を出す", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)?.querySelectorAll("[data-place]")).toHaveLength(2));
    const row = machineItem(host)!;
    expect(row.textContent).toContain("acme-pc");
    expect(row.textContent).toContain("Secure Enclave");
    const [hostPlace, container] = row.querySelectorAll("[data-place]");
    expect(hostPlace!.textContent).toContain("ホスト");
    expect(hostPlace!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T23:00:00.000Z");
    expect(container!.textContent).toContain("dev-1");
    expect(container!.textContent).toContain("dev-1-a1b2c3");
    expect(container!.textContent).toContain("停止中");
    expect(container!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T22:00:00.000Z");
    expect(machines(host).textContent).toContain("会話が出ないときは、手元で `nd-runtime status` を打つと");
  });

  it("キーの保存先がファイルなら理由の候補を出し、収集コンテナ・版・止めたマシンの文言を出す", async () => {
    const { host } = machinesScreen({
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
    const { host, calls } = machinesScreen({ handler: machinesHandler([]) });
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
      "node nd-runtime.mjs hook-install",
      "ND_RUNTIME_NO_RELAY=1 claude",
      "docker exec --user vscode dev node /tmp/nd-runtime.mjs hook-install",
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
    click(buttonNamed(dialog()!, "閉じる"));
    expect(dialog()).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(TOKEN);
    await openRegister(host);
    await until(() => expect(step()).toBe("1"));
    expect(dialog()!.innerHTML).not.toContain(TOKEN);
  });

  it("許したリポジトリと同時の数・レーンを受けられない理由を出す。許していなければ出さない", async () => {
    const lanes = { repos: [{ repo: "acme/web", concurrency: 2 }, { repo: "acme/api", concurrency: null }], max_lanes: 2, problems: ["tmux_missing"] };
    const { host } = machinesScreen({ handler: machinesHandler([machineRow({ lanes }), machineRow({ machine_id: "mch_other", lanes: { repos: [], max_lanes: 2, problems: [] } })]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    const text = machineItem(host)!.querySelector('[data-part="lane-repos"]')!.textContent!;
    for (const part of ["acme/web", "同時に進める課題 2 件", "acme/api", "NDF の設定のまま", "同時に受けるレーン 2 本"]) expect(text).toContain(part);
    expect(machineItem(host)!.querySelector('[data-notice="lanes"]')!.textContent).toContain("tmux が見つかりません");
    expect(host.querySelector('[data-machine="mch_other"] [data-part="lane-repos"]')).toBeNull();
  });

  it("止めたキーの登録は断られ、キーを作り直す手順を出す", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([], { "machines.create": () => ({ ok: false, status: 409, reason: "machine_key_retired" }) }) });
    await openRegister(host);
    await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
    click(buttonNamed(dialog()!, "次へ"));
    const inputs = dialog()!.querySelectorAll("input");
    typeInto(inputs[0], "example-fingerprint");
    typeInto(inputs[1], "acme-pc");
    click(buttonNamed(dialog()!, "登録の token を発行"));
    await until(() => expect(dialog()!.textContent).toContain("node nd-runtime.mjs init --new-key"));
    expect(step()).toBe("2");
  });

  it("配布物の値が無ければ、手順 (1) を出さない", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([], { "machine_downloads.list": () => list([]) }) });
    await openRegister(host);
    await until(() => expect(dialog()!.textContent).toContain("nd ランタイムのファイルを用意できていません"));
    expect(step()).toBeUndefined();
    expect(buttonNamed(dialog()!, "次へ")).toBeUndefined();
  });

  it("フィンガープリントと名前が空なら送らず、欄の文言を出す", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([]) });
    await openRegister(host);
    await until(() => expect(buttonNamed(dialog()!, "次へ")).toBeDefined());
    click(buttonNamed(dialog()!, "次へ"));
    click(buttonNamed(dialog()!, "登録の token を発行"));
    expect(dialog()!.textContent).toContain("フィンガープリントを入れてください");
    expect(dialog()!.textContent).toContain("マシンの名前を入れてください");
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
  });

  it("token を受け取れなければ、登録を解除してやり直す案内を出す", async () => {
    const { host } = machinesScreen({
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await issueToken(host);
    expect(dialog()!.textContent).toContain("token を受け取れませんでした");
    expect(dialog()!.querySelector('[data-part="token"]')).toBeNull();
  });

  it("登録解除は、理由の種類を選ばないと送らず、確認の後に machines.delete を送る", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()]) });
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

  it("登録を解除すると、そのマシンの会話を端末のキャッシュからも消す（#403）", async () => {
    let rows = [machineRow()];
    const written: { kind: string; targetId: string; value: unknown }[] = [];
    const device = {
      ...deviceOf(),
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, read: { snapshots: typeof written }, _p: unknown, showNow: () => void) => (written.push(...read.snapshots), showNow(), "shown"),
    } as unknown as ScreenDevice;
    const over = { "machines.list": () => list(rows), "machines.delete": () => ((rows = []), { ok: true, item: { machine_id: MACHINE } }) };
    const { host } = machinesScreen({ device, handler: machinesHandler([], over) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "no_longer_used");
    await until(() => expect(machineItem(host)).toBeNull());
    await until(() => expect(written.filter((w) => w.targetId === `${MACHINE}/host/organizer-1`)).toEqual([
      { kind: "local-sessions", targetId: `${MACHINE}/host/organizer-1`, value: { session: null } },
      { kind: "local-messages", targetId: `${MACHINE}/host/organizer-1`, value: { items: [], older: false } },
    ]));
  });

  it("端末のデータを使えないときは、登録解除も登録も、二重に届くかもしれない確認の後に送る", async () => {
    const { host, calls } = machinesScreen({ device: null, handler: machinesHandler([machineRow()]) });
    const sent = (name: string) => calls.filter((c) => c.name === name);
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(dialog()?.textContent).toContain("端末のデータを使えず、二重に届かないかを確かめられません"));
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
    const { host, calls } = machinesScreen({ device: leftDevice("machines.delete", { machine_id: MACHINE, removal_kind: "no_longer_used" }), handler: machinesHandler([machineRow()]) });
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
    const { host, calls } = machinesScreen({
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

describe("R19 の使用するチーム（#620）", () => {
  const [ALPHA, BETA] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "team_01935b4e-7c2a-7d10-8f3e-00000000a002"];
  const frame = { ...FRAME, teams: [{ team_id: ALPHA, name: "acme-alpha" }, { team_id: BETA, name: "acme-beta" }] } as unknown as FrameState;
  const boxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('[data-part="machine-teams"] input[type="checkbox"]')];
  const open = () => [...document.querySelectorAll<HTMLDialogElement>("dialog")].find((d) => d.textContent!.includes("使用するチームから外しますか"))!;

  it("所属するチームごとに変える。オフは、動いているセッションをどうするかを選ぶまで送らない", async () => {
    // まだ選んでいないマシンは、所属するすべてのチームがオン
    const { host, calls } = machinesScreen({ frame, handler: machinesHandler([machineRow({ enabled_team_ids: null })]) });
    const sent = () => calls.filter((c) => c.name === "machine_teams.update").map((c) => c.item);
    await until(() => expect(boxes(host).map((b) => b.checked)).toEqual([true, true]));
    expect(host.textContent).toContain("acme-alpha・acme-beta");
    click(boxes(host)[0]!);
    await until(() => expect(open()).toBeDefined());
    click(buttonNamed(open(), "オフにする"));
    await until(() => expect(open().querySelector('[role="alert"]')).not.toBeNull());
    expect(sent()).toEqual([]);
    typeSelect(open().querySelector("select")!, "off_stop");
    click(buttonNamed(open(), "オフにする"));
    await until(() => expect(sent()).toEqual([{ machine_id: MACHINE, team_id: ALPHA, use: "off_stop" }]));
    unmountAll();

    const on = machinesScreen({ frame, handler: machinesHandler([machineRow({ enabled_team_ids: [BETA] })]) });
    await until(() => expect(boxes(on.host).map((b) => b.checked)).toEqual([false, true]));
    click(boxes(on.host)[0]!);
    await until(() => expect(on.calls.find((c) => c.name === "machine_teams.update")?.item).toEqual({ machine_id: MACHINE, team_id: ALPHA, use: "on" }));
  });

  it("止めたマシンと、所属するチームが無いときは、項目を出さない", async () => {
    const suspended = machinesScreen({ frame, handler: machinesHandler([machineRow({ state: "suspended", suspended_reason: "token_reused" })]) });
    await until(() => expect(machineItem(suspended.host)).not.toBeNull());
    await until(() => expect(suspended.host.textContent).toContain("登録の解除"));
    expect(suspended.host.querySelector('[data-part="machine-teams"]')).toBeNull();
    unmountAll();

    const none = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(none.host.textContent).toContain("登録の解除"));
    expect(none.host.querySelector('[data-part="machine-teams"]')).toBeNull();
  });
});

describe("R19 の同時実行の上限（#628）", () => {
  const part = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="machine-concurrency"]');
  const fields = (host: HTMLElement) => [...part(host)!.querySelectorAll<HTMLInputElement>("input")];

  it("決めていなければ既定を出し、2 段を保存する。マシン全体を空にすると既定に戻す", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(part(host)).not.toBeNull());
    expect(host.textContent).toContain("コンテナごと 5 件 ・ マシン全体 自動");
    expect(fields(host).map((f) => f.value)).toEqual(["5", ""]);
    typeInto(fields(host)[0], "3");
    typeInto(fields(host)[1], "12");
    click(buttonNamed(part(host)!, "保存"));
    await until(() => expect(calls.find((c) => c.name === "machine_concurrency.update")?.item).toEqual({ machine_id: MACHINE, container: 3, machine: 12 }));
    unmountAll();

    const set = machinesScreen({ handler: machinesHandler([machineRow({ container_concurrency: 3, machine_concurrency: 12 })]) });
    await until(() => expect(part(set.host)).not.toBeNull());
    expect(set.host.textContent).toContain("コンテナごと 3 件 ・ マシン全体 12 件");
    typeInto(fields(set.host)[1], "");
    click(buttonNamed(part(set.host)!, "保存"));
    await until(() => expect(set.calls.find((c) => c.name === "machine_concurrency.update")?.item).toEqual({ machine_id: MACHINE, container: 3, machine: null }));
  });

  it("1 より小さい数と整数でない数は送らず、欄に理由を出す", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(part(host)).not.toBeNull());
    typeInto(fields(host)[0], "0");
    typeInto(fields(host)[1], "2.5");
    click(buttonNamed(part(host)!, "保存"));
    await until(() => expect(part(host)!.textContent).toContain("1 から 64 までの整数を書いてください"));
    expect(part(host)!.textContent).toContain("1 から 64 までの整数を書くか、空にしてください");
    typeInto(fields(host)[0], "");
    click(buttonNamed(part(host)!, "保存"));
    await until(() => expect(part(host)!.textContent).toContain("コンテナごとの上限を書いてください"));
    expect(calls.some((c) => c.name === "machine_concurrency.update")).toBe(false);
  });
});

describe("R19 のコマンド 1 つの登録（#619）", () => {
  function setupDialog(handler: Handler) {
    const { client, calls } = clientOf(handler);
    const legacy = vi.fn();
    render(<SetupMachineDialog client={client as unknown as RouteClient<"R19">} io={ioOf()} onLegacy={legacy} onClose={() => {}} pollMs={5} />, createI18n("ja", "UTC", () => NOW));
    return { calls, legacy };
  }
  const setupStep = () => dialog()?.querySelector("[data-step]")?.getAttribute("data-step");

  it("「マシンを登録」でコマンド 1 つの登録を開く", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(buttonNamed(host, "マシンを登録")?.disabled).toBe(false));
    click(buttonNamed(host, "マシンを登録"));
    await until(() => expect(setupStep()).toBe("waiting"));
    expect(calls.filter((c) => c.name === "machine_registrations.create")).toHaveLength(1);
  });

  it("開くと登録コードを作り、OS ごとのコマンドを 1 つ出す。確認コードは見つかるまで出さない", async () => {
    const { calls } = setupDialog(machinesHandler([]));
    await until(() => expect(setupStep()).toBe("waiting"));
    expect(calls.filter((c) => c.name === "machine_registrations.create")).toHaveLength(1);
    expect(dialog()!.textContent).toContain(`linux-setup ${REG_CODE}`);
    expect(dialog()!.textContent).not.toContain("123456");
    click(buttonNamed(dialog()!, "macOS"));
    await until(() => expect(dialog()!.textContent).toContain(`macos-setup ${REG_CODE}`));
    click(buttonNamed(dialog()!, "Windows（WSL2）"));
    await until(() => expect(dialog()!.textContent).toContain("WSL の Ubuntu のターミナル"));
    expect(dialog()!.textContent).toContain(`linux-setup ${REG_CODE}`);
  });

  it("待っている → 見つかった（確認コード）→ 常駐サービス → 動作環境（Docker の直し方）→ 終わり、と自分で進む", async () => {
    let current: Row = registration({});
    const { calls } = setupDialog(machinesHandler([], { "machine_registrations.get": () => ({ ok: true, item: current }) }));
    await until(() => expect(setupStep()).toBe("waiting"));
    current = registration({ step: "found", name: "acme-linux", os: "linux" });
    await until(() => expect(setupStep()).toBe("found"));
    expect(dialog()!.querySelector('[data-part="confirm-code"]')?.textContent).toBe("123456");
    expect(dialog()!.textContent).toContain("acme-linux（Linux）");
    current = registration({ step: "installing", name: "acme-linux", os: "linux" });
    await until(() => expect(setupStep()).toBe("installing"));
    expect(dialog()!.textContent).not.toContain("123456");
    current = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "docker_unavailable" });
    await until(() => expect(setupStep()).toBe("environment"));
    expect(dialog()!.textContent).toContain("Docker");
    expect(dialog()!.textContent).toContain("sudo usermod -aG docker");
    current = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready" });
    await until(() => expect(setupStep()).toBe("done"));
    expect(dialog()!.textContent).toContain("acme-linux を登録しました");
    const reads = calls.filter((c) => c.name === "machine_registrations.get").length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.filter((c) => c.name === "machine_registrations.get").length).toBe(reads);
  });

  it("動作環境の案内は OS ごとに変える（macOS は Docker Desktop、WSL2 は WSL integration）", async () => {
    let current: Row = registration({ step: "ready", name: "acme-mac", os: "macos", containers: "docker_unavailable" });
    setupDialog(machinesHandler([], { "machine_registrations.get": () => ({ ok: true, item: current }) }));
    await until(() => expect(setupStep()).toBe("environment"));
    expect(dialog()!.textContent).toContain("Docker Desktop を入れて起動してください");
    current = registration({ step: "ready", name: "acme-win", os: "wsl", containers: "docker_unavailable" });
    await until(() => expect(dialog()!.textContent).toContain("WSL integration"));
  });

  it("期限切れ・断った・3 回違えたときは、理由を出してコードを作り直せる", async () => {
    let current: Row = registration({ step: "failed", attempts_left: 0 });
    const { calls } = setupDialog(machinesHandler([], { "machine_registrations.get": () => ({ ok: true, item: current }) }));
    await until(() => expect(setupStep()).toBe("failed"));
    expect(dialog()!.textContent).toContain("3 回違えた");
    current = registration({});
    click(buttonNamed(dialog()!, "コードを作り直す"));
    await until(() => expect(calls.filter((c) => c.name === "machine_registrations.create")).toHaveLength(2));
    await until(() => expect(setupStep()).toBe("waiting"));
  });

  it("前の手順（init・register・install）へ移れる", async () => {
    const { legacy } = setupDialog(machinesHandler([]));
    await until(() => expect(setupStep()).toBe("waiting"));
    click(buttonNamed(dialog()!, "前の手順で登録する"));
    expect(legacy).toHaveBeenCalledTimes(1);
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


describe("R19 の NDF の認証（#626）", () => {
  const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
  // 作り物の認証コード
  const PLAIN = "example-auth-code-0123456789#example-state";
  const auths = (over: Row = {}): Row => ({ machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, logins: [], ...over });
  const login = (over: Row = {}): Row => ({ login_id: LOGIN, kind: "claude", name: "main", removal: false, state: "waiting", url: "https://claude.example.com/oauth/authorize", user_code: null, public_key: null, problem: null, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-01-03T00:10:00.000Z", ...over });
  const panel = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="ndf-auths"]');
  const READY = [
    { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
    { kind: "claude", name: "main", state: "ready", usage_percent: 42, resets_at: "2026-01-03T05:00:00.000Z" },
  ];

  it("状態と使用率を出し、再ログインが要るアカウントがあれば要対応にする", async () => {
    const statuses = [...READY, { kind: "claude", name: "sub", state: "relogin", usage_percent: null, resets_at: null }];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelectorAll('[data-part="ndf-auth-account"]')).toHaveLength(2));
    expect(host.textContent).toContain("sub の再ログインが必要です");
    expect(host.textContent).toContain("要対応");
    expect(panel(host)!.textContent).toContain("使用率 42%");
    expect(panel(host)!.textContent).toContain("claude auth login");
  });

  it("必須の認証がそろえば設定済みになり、Claude アカウントを名前を付けて足せる", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY }) }), "ndf_auth_logins.create": () => ({ ok: true, item: { login_id: LOGIN, state: "requested" } }) }), at: "/me/machines?item=auth" });
    await until(() => expect(host.textContent).toContain("GitHub ・ Claude アカウント 1 件"));
    typeInto(panel(host)!.querySelector('[data-part="ndf-auth-add"] input'), "sub");
    click(buttonNamed(panel(host)!, "アカウントを追加"));
    await until(() => expect(calls.find((c) => c.name === "ndf_auth_logins.create")?.item).toMatchObject({ machine_id: MACHINE, kind: "claude", name: "sub" }));
  });

  it("認証コードはマシンの公開鍵でブラウザーの中で暗号化して送り、平文を送らない", async () => {
    const { createOpeningKey } = await import("@nd-factory/core/sealed-code");
    const key = await createOpeningKey();
    const { host, calls } = machinesScreen({
      handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ logins: [login({ public_key: key.publicKey })] }) }), "ndf_auth_logins.code": () => ({ ok: true, item: { login_id: LOGIN, state: "sent" } }) }),
      at: "/me/machines?item=auth",
    });
    await until(() => expect(host.querySelector('[data-part="ndf-auth-login"] input')).not.toBeNull());
    typeInto(host.querySelector('[data-part="ndf-auth-login"] input'), PLAIN);
    click(buttonNamed(host.querySelector<HTMLElement>('[data-part="ndf-auth-login"]')!, "登録"));
    await until(() => expect(calls.find((c) => c.name === "ndf_auth_logins.code")).toBeDefined());
    const sent = calls.find((c) => c.name === "ndf_auth_logins.code")!.item;
    expect(sent).toMatchObject({ machine_id: MACHINE, login_id: LOGIN });
    expect(JSON.stringify(calls)).not.toContain(PLAIN);
    expect(await key.open(sent["sealed"] as never)).toBe(PLAIN);
  });

  it("デバイスの形のログインはコードと許可の画面を出し、失敗したログインは理由とやり直しを出す", async () => {
    const logins = [login({ kind: "github", name: null, user_code: "ABCD-1234", url: "https://github.com/login/device" }), login({ login_id: `aul_01935b4e-7c2a-7d10-8f3e-00000000e802`, state: "failed", problem: "rejected", url: null })];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: [{ kind: "claude", name: "main", state: "relogin", usage_percent: null, resets_at: null }], logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(host.querySelector('[data-part="ndf-auth-user-code"]')?.textContent).toBe("ABCD-1234"));
    expect(buttonNamed(host, "許可の画面を開く")).toBeDefined();
    expect(panel(host)!.textContent).toContain("認証コードが違うか、期限が切れています");
    expect(buttonNamed(panel(host)!.querySelector('[data-part="ndf-auth-account"]')!, "再ログイン")).toBeDefined();
  });

  it("認証を外す前に動いているセッションを知らせ、確かめると、その認証だけを外す指示を送る", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY, running_sessions: 2 }) }), "ndf_auths.delete": () => ({ ok: true, item: { login_id: LOGIN, state: "requested" } }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-account"]')).not.toBeNull());
    // 未設定の認証には、外すボタンを出さない
    expect(buttonNamed(panel(host)!.querySelector('[data-part="ndf-auth-codex"]')!, "外す")).toBeUndefined();
    click(buttonNamed(panel(host)!.querySelector('[data-part="ndf-auth-account"]')!, "外す"));
    expect(dialog()!.textContent).toContain("Claude アカウント main");
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain("セッションが 2 件動いています");
    expect(calls.some((c) => c.name === "ndf_auths.delete")).toBe(false);
    click(dialogButton("外す"));
    await until(() => expect(calls.find((c) => c.name === "ndf_auths.delete")?.item).toMatchObject({ machine_id: MACHINE, kind: "claude", name: "main" }));
  });

  it("外した認証は未設定になり、外せなかったアカウントは理由を出す。外している間は取り消しを出さない", async () => {
    const removal = (n: number, over: Row) => login({ login_id: `aul_01935b4e-7c2a-7d10-8f3e-00000000e80${String(n)}`, removal: true, url: null, ...over });
    const logins = [removal(1, { kind: "codex", name: null, state: "succeeded" }), removal(2, { state: "failed", problem: "account_in_use" }), removal(3, { kind: "github", name: null, state: "requested" })];
    const statuses = [...READY, { kind: "codex", name: null, state: "unset", usage_percent: null, resets_at: null }];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses, logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-removal"]')?.textContent).toContain("GitHub"));
    const codex = panel(host)!.querySelector('[data-part="ndf-auth-codex"]')!;
    expect(codex.textContent).toContain("未設定");
    expect(codex.textContent).toContain("認証を外しました");
    expect(panel(host)!.querySelector('[data-part="ndf-auth-account"]')!.textContent).toContain("外していません");
    expect(panel(host)!.querySelector('[data-part="ndf-auth-login"]')).toBeNull();
  });
});
