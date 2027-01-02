import "fake-indexeddb/auto";
import { capacityFor } from "@nd-factory/contracts/capacity";
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { MachineRegisterScreen } from "../src/screens/me-machine-setup.tsx";
import { loginStage } from "../src/screens/me-ndf-auths.tsx";
import { MachinesScreen } from "../src/screens/me-machines.tsx";
import { RESTED_SESSION, stopOf } from "./support/machine-stop.ts";
import { announceWritten } from "../src/screens/shared/stale-reads.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { capacityTextOf, capacityWords } from "./support/capacity.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";

// R19 設定の「自分のマシン」（#399・#621）と、R20 のマシンの登録（コマンド 1 つの登録と前の手順。#668）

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
const ioOf = (o: { device?: ScreenDevice | null; readTime?: ScreenIo["readTime"]; online?: boolean } = {}): ScreenIo => ({
  online: () => o.online ?? true,
  readTime: o.readTime ?? (async () => null),
  device: o.device === undefined ? deviceOf() : o.device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

const FRAME: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };

type Handler = (name: string, item: Row) => unknown;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

function clientOf(handler: Handler) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply([await handler(name, items[0]!)]);
    },
  };
  return { client, calls };
}

type ScreenOptions = { handler: Handler; device?: ScreenDevice | null; readTime?: ScreenIo["readTime"]; online?: boolean; at?: string };

// 今の URL（ルーターの path と検索の値）を書き出す
let url = "";
function Url() {
  const { pathname, search } = useLocation();
  url = `${pathname}${search}`;
  return null;
}

// R20。読み直しは、今の URL で描き直して表す（フロントの状態は消える）
function registerScreen(o: ScreenOptions & { frame?: FrameState }) {
  const { client, calls } = clientOf(o.handler);
  const screen = (over: Pick<ScreenOptions, "device"> & { frame?: FrameState }) => (
    <>
      <MachineRegisterScreen client={client as unknown as RouteClient<"R20">} io={ioOf({ ...o, ...over })} frame={over.frame ?? FRAME} pollMs={5} />
      <Url />
    </>
  );
  const view = render(
    screen(o),
    createI18n("ja", "UTC", () => NOW),
    o.at ?? "/me/machines/new",
  );
  return { ...view, calls, update: (over: Parameters<typeof screen>[0]) => view.rerender(screen(over)) };
}

function machinesScreen(o: ScreenOptions & { frame?: FrameState; containers?: readonly Row[]; sessionMove?: boolean; machineDetach?: boolean; localEnvironment?: boolean; locale?: "ja" | "en" }) {
  const { client, calls } = clientOf(o.handler);
  const view = render(
    <FeatureFlagsContext value={new Map([["session_move", o.sessionMove === true], ["machine_detach", o.machineDetach !== false], ["local_environment", o.localEnvironment === true]])}>
      <SessionFeedContext value={{ ...NO_FEED, containers: (o.containers ?? []) as unknown as SessionFeed["containers"] }}>
        <MachinesScreen client={client as unknown as RouteClient<"R19">} io={ioOf(o)} role="unknown" frame={o.frame ?? FRAME} self={null} params={{}} />
        <Url />
      </SessionFeedContext>
    </FeatureFlagsContext>,
    createI18n(o.locale ?? "ja", "UTC", () => NOW),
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
const CONFIRM = "123456";
const RENEWED = "654321";
const registration = (over: Row): Row => ({
  machine_id: MACHINE,
  step: "waiting",
  name: null,
  os: null,
  update: false,
  attempts_left: 3,
  containers: null,
  runtime_outdated: false,
  cloud_tokens: true,
  handoff: true,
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
  storage: null,
  reserve_missing: false,
  offline_reason: null,
  storage_alert: null,
  storage_silence: null,
  machine_concurrency: null,
  dev_container_input: false,
  paused: false,
  runtime_outdated: false,
  cloud_tokens: true,
  handoff: true,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  places: [{ container_id: "dev-1-a1b2c3", container_name: "dev-1", state: "stopped", last_seen_at: "2026-01-02T22:00:00.000Z", removed_at: null }],
  ...over,
});

const containerSession = (): Row => ({
  machine_id: MACHINE,
  container_id: "dev-0",
  place: { name: "dev-0" },
  place_state: "running",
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
      "local_sessions.list": () => list([containerSession()]),
      "machine_downloads.list": () => list([DOWNLOAD]),
      "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: TOKEN, register_command: "node nd-runtime.mjs register --api https://api.example.com" } }),
      "machines.delete": () => ({ ok: true, item: { machine_id: MACHINE } }),
      "machine_registrations.create": () => ({ ok: true, item: { machine_id: MACHINE, code: REG_CODE, confirm_code: CONFIRM, commands: { macos: `macos-setup ${REG_CODE}`, linux: `linux-setup ${REG_CODE}` }, expires_at: "2026-01-03T00:10:00.000Z" } }),
      "machine_registrations.confirm_code": () => ({ ok: true, item: { machine_id: MACHINE, confirm_code: RENEWED } }),
      "machine_registrations.get": () => ({ ok: true, item: registration({}) }),
      "ndf_auths.get": () => ({ ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [] } }),
      "dev_containers.list": () => list([]),
      ...over,
    };
    return (replies[name] ?? (() => ({ ok: true, item: {} })))(item);
  };

const machines = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="local-machines"]')!;
const machineItem = (host: HTMLElement) => host.querySelector<HTMLElement>(`[data-machine="${MACHINE}"]`);
// R20 のページと、今の段
const reg = () => document.querySelector<HTMLElement>('[data-part="machine-register"]')!;
const step = () => reg().querySelector("[data-step]")?.getAttribute("data-step");
const LEGACY = "/me/machines/new?legacy=1";

async function issueToken() {
  await until(() => expect(buttonNamed(reg(), "次へ")).toBeDefined());
  click(buttonNamed(reg(), "次へ"));
  const inputs = reg().querySelectorAll("input");
  typeInto(inputs[0], "example-fingerprint");
  typeInto(inputs[1], "acme-pc");
  click(buttonNamed(reg(), "登録トークンを発行"));
}

describe("R19 の自分のマシン", () => {
  it("一覧に、名前・キーの保存先・集めている置き場と最後に受けた時刻・`nd-runtime status` の案内を出す", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)?.querySelectorAll("[data-place]")).toHaveLength(2));
    const row = machineItem(host)!;
    expect(row.textContent).toContain("acme-pc");
    expect(row.textContent).toContain("Secure Enclave");
    const [receiving, container] = row.querySelectorAll("[data-place]");
    expect(receiving!.textContent).toContain("dev-0");
    expect(receiving!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T23:00:00.000Z");
    expect(container!.textContent).toContain("dev-1");
    expect(container!.textContent).toContain("dev-1-a1b2c3");
    expect(container!.textContent).toContain("停止中");
    expect(container!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T22:00:00.000Z");
    expect(machines(host).textContent).toContain("会話が出ないときは、PC で `nd-runtime status` を実行すると");
  });

  it.each([
    ["受信が続いている", { state: "online" }, "done", true],
    ["受信が途絶えた", { state: "offline", last_heartbeat_at: "2026-01-02T23:44:00.000Z" }, "unknown", false],
  ])("動作環境は、%s PC で「設定済み」を出すかを受信で決める（#1129）", async (_label, over, itemState, showsDone) => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow(over)]) });
    await until(() => expect(host.querySelector('[data-item="environment"]')).not.toBeNull());
    const item = host.querySelector<HTMLElement>('[data-item="environment"]')!;
    expect(item.getAttribute("data-item-state")).toBe(itemState);
    expect(item.textContent!.includes("設定済み")).toBe(showsDone);
  });

  it("キーの保存先がファイルなら理由の候補を出し、収集コンテナ・版・止めたマシンの文言を出す", async () => {
    const { host } = machinesScreen({
      handler: machinesHandler([
        machineRow({ key_storage: "file", collector_state: "not_running", runtime_outdated: true, min_runtime_version: "0.2.0", state: "suspended", suspended_reason: "token_reused" }),
      ]),
    });
    await until(() => expect(machineItem(host)).not.toBeNull());
    const text = machineItem(host)!.textContent!;
    expect(text).toContain("このPCのキーはファイルに置いています（キーの保管庫を使えませんでした）");
    expect(text).toContain("Intel の Mac・WSL2・TPM が無い");
    expect(text).toContain("セッションの会話を PC から集められていません");
    expect(text).not.toContain("収集コンテナ");
    expect(text).toContain("nd ランタイムを更新してください（0.2.0 以上が必要です）");
    expect(text).toContain("盗まれた兆候");
    // 鍵の作り直しは同梱の Node.js で動く入口で打ち、PC の Node.js を前提にしない（#1718）
    expect(text).toContain("`bin/nd-runtime init --new-key`");
    expect(text).not.toContain("node nd-runtime.mjs");
    // 版の文言から更新の手順（配布物と install）へ進める
    click(buttonNamed(machineItem(host)!, "更新の手順"));
    await until(() => expect(dialog()?.textContent).toContain(DOWNLOAD.sha256));
    expect(dialog()!.textContent).toContain("node nd-runtime.mjs install");
    expect(dialog()!.querySelector('[data-part="run-on-machine"]')?.textContent).toContain("acme-pc");
  });

  it("登録解除は「使わなくなった」を選んでおき、確認を残して、確認の後に machines.delete を送る（#1543）", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    click(buttonNamed(machineItem(host)!, "登録を解除"));
    expect(dialog()!.querySelector("select")!.value).toBe("no_longer_used");
    expect([...dialog()!.querySelectorAll("option")].map((o) => o.value)).toEqual(["no_longer_used", "compromised"]);
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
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
    await until(() => expect(written.filter((w) => w.targetId === `${MACHINE}/dev-0/organizer-1`)).toEqual([
      { kind: "local-sessions", targetId: `${MACHINE}/dev-0/organizer-1`, value: { session: null } },
      { kind: "local-messages", targetId: `${MACHINE}/dev-0/organizer-1`, value: { items: [], older: false } },
    ]));
  });

  it("オフラインの PC は、確認の後に切り離し、PC が一覧から消えても残りの手順を閉じるまで出す（#2814）", async () => {
    let rows = [machineRow({ state: "offline" })];
    const over = { "machines.list": () => list(rows), "machine_detaches.create": () => ((rows = []), { ok: true, item: { machine_id: MACHINE, secret_names: ["ACME_API_TOKEN"] } }) };
    const { host, calls } = machinesScreen({ handler: machinesHandler([], over) });
    const steps = () => host.querySelector('[data-part="machine-detached"]');
    await until(() => expect(buttonNamed(host, "このPC を切り離す")).toBeDefined());
    click(buttonNamed(host, "このPC を切り離す"));
    // 拾った人が同じキーで登録し直せない側を選んでおく
    expect(dialog()!.querySelector("select")!.value).toBe("compromised");
    expect(calls.some((c) => c.name === "machine_detaches.create")).toBe(false);
    click(dialogButton("このPC を切り離す"));
    await until(() => expect(steps()?.textContent).toContain("ACME_API_TOKEN"));
    expect(calls.find((c) => c.name === "machine_detaches.create")!.item).toEqual({ machine_id: MACHINE, removal_kind: "compromised", idempotency_key: expect.any(String) });
    await until(() => expect(machineItem(host)).toBeNull());
    expect(steps()!.textContent).toContain("acme-pc を切り離しました");
    click(buttonNamed(host, "手順を閉じる"));
    expect(steps()).toBeNull();
  });

  it.each([
    ["機能を知らせていない、つながっている PC", { state: "online" }, true],
    ["トグルが Off の間、オフラインの PC", { state: "offline" }, false],
    ["トグルが Off の間、機能を知らせている、つながっている PC", { state: "online", detach: { supported: true, progress: null } }, false],
  ])("%s には「このPC を切り離す」を出さず、登録の解除は残す（#2814・#3002）", async (_label, over, machineDetach) => {
    const { host } = machinesScreen({ machineDetach, handler: machinesHandler([machineRow(over)]) });
    await until(() => expect(buttonNamed(host, "登録を解除")).toBeDefined());
    expect(buttonNamed(host, "このPC を切り離す")).toBeUndefined();
  });

  describe("つながっている PC の切り離し（#3002）", () => {
    const DETACH_ID = "01935b4e-7c2a-7d10-8f3e-00000000e401";
    const change = (id: string, over: Row = {}): Row => ({ change_id: id.repeat(64), session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", repository: "acme/web", kind: "repo", path: "web", choices: ["push", "export", "discard"], unknown: false, changes: 2, commits: 1, stashes: 0, digest: "a".repeat(64), ...over });
    const detaching = (phase: string, changes: readonly Row[] | null = null): Row => ({ supported: true, progress: { detach_id: DETACH_ID, phase, problem: null, at: "2026-01-02T00:00:00.000Z", changes } });
    const part = (host: HTMLElement) => host.querySelector('[data-part="machine-detach-connected"]');
    const sent = (calls: readonly { name: string; item: Row }[]) => calls.filter((c) => c.name === "machine_detaches.create").map(({ item }) => item);

    it("トグルが On で、機能を知らせているときに出し、押すと確認を挟まずに止め始める", async () => {
      const over = { "machine_detaches.create": () => ({ ok: true, item: { machine_id: MACHINE, secret_names: [] } }) };
      const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow({ state: "online", detach: { supported: true, progress: null } })], over) });
      await until(() => expect(buttonNamed(host, "このPC を切り離す")).toBeDefined());
      click(buttonNamed(host, "このPC を切り離す"));
      await until(() => expect(sent(calls)).toEqual([{ machine_id: MACHINE, removal_kind: "no_longer_used", connected: { step: "start" }, idempotency_key: expect.any(String) }]));
      expect(dialog()).toBeNull();
    });

    it.each([
      ["届いていれば、今の値・上限・減らし方も出す", capacityFor("machine_detach_changes", 201, 200)],
      ["前の版の nd ランタイムの知らせなら、理由の文だけを出す", undefined],
    ])("残っている変更が多すぎて断られたとき、%s", async (_label, capacity) => {
      const detach = detaching("failed");
      const progress = { ...(detach["progress"] as Row), problem: "too_many_changes", ...(capacity === undefined ? {} : { capacity }) };
      const { host } = machinesScreen({ handler: machinesHandler([machineRow({ state: "online", detach: { ...detach, progress } })]) });
      await until(() => expect(part(host)?.querySelector('[role="alert"]')?.textContent).toMatch(/残っている変更が多すぎます/));
      expect(capacityTextOf(part(host)!)).toBe(capacity === undefined ? undefined : capacityWords(capacity));
    });

    it("すべて選んで確認するまで答えを送らず、選べない残し方は出さない", async () => {
      const changes = [change("b"), change("c", { kind: "volume", path: "", choices: ["discard"], unknown: true, changes: 0, commits: 0 })];
      const over = { "machine_detaches.create": () => ({ ok: true, item: { machine_id: MACHINE, secret_names: [] } }) };
      const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow({ state: "online", detach: detaching("choosing", changes) })], over) });
      await until(() => expect(part(host)?.querySelectorAll("input")).toHaveLength(4));
      const radios = [...part(host)!.querySelectorAll("input")];
      expect(radios.some((radio) => radio.checked)).toBe(false);
      const next = () => buttonNamed(host, "切り離しに進む") as HTMLButtonElement;
      click(radios[1]);
      expect(next().disabled).toBe(true);
      click(radios[3]);
      expect(next().disabled).toBe(false);
      click(next());
      expect(sent(calls)).toEqual([]);
      click(dialogButton("消して切り離す"));
      const counted = ({ change_id, changes: files, commits, stashes, digest }: Row) => ({ change_id, changes: files, commits, stashes, digest });
      await until(() => expect(sent(calls).map((item) => item["connected"])).toEqual([{ step: "answer", detach_id: DETACH_ID, answers: [{ ...counted(changes[0]!), choice: "export" }, { ...counted(changes[1]!), choice: "discard" }] }]));
    });

    it("選んでいる間に PC がつながらなくなって断られても、選んだ答えが残り、理由と次の一手を出す。つながり直すまで進めず、送るのは押したときだけ", async () => {
      const row = (state: string) => machineRow({ state, detach: detaching("choosing", [change("b")]) });
      const rows = [row("online")];
      let isOffline = true;
      const over = {
        "machines.list": () => list(rows),
        "machine_detaches.create": () => {
          if (!isOffline) return { ok: true, item: { machine_id: MACHINE, secret_names: [] } };
          rows[0] = row("offline");
          return { ok: false, status: 409, reason: "machine_offline" };
        },
      };
      const { host, calls } = machinesScreen({ handler: machinesHandler(rows, over) });
      await until(() => expect(part(host)?.querySelectorAll("input")).toHaveLength(3));
      const picked = () => [...part(host)!.querySelectorAll("input")].map((radio) => radio.checked);
      const next = () => buttonNamed(host, "切り離しに進む") as HTMLButtonElement;
      click(part(host)!.querySelectorAll("input")[1]);
      click(next());
      click(dialogButton("消して切り離す"));
      await until(() => expect(part(host)?.textContent).toContain("PC に接続すると続けます"));
      expect(part(host)!.querySelector('[role="alert"]')!.textContent).toContain("PC に接続できません");
      expect(part(host)!.querySelector('[data-part="refusal-next"] a')!.getAttribute("href")).toContain(MACHINE);
      expect([picked(), next().disabled, sent(calls).length]).toEqual([[false, true, false], true, 1]);
      isOffline = false;
      rows[0] = row("online");
      act(() => announceWritten("machine_stops.create"));
      await until(() => expect(next().disabled).toBe(false));
      expect([picked(), sent(calls).length]).toEqual([[false, true, false], 1]);
      click(buttonNamed(host, "同じ内容でもう一度"));
      await until(() => expect(sent(calls)).toHaveLength(2));
      expect(sent(calls)[1]!["connected"]).toEqual(sent(calls)[0]!["connected"]);
    });

    it("機能を知らせていない版の PC では、始めるボタンの代わりに、理由と更新へ進む一手を出す", async () => {
      const { host } = machinesScreen({ handler: machinesHandler([machineRow({ state: "online", detach: { supported: false, progress: null } })]) });
      await until(() => expect([...(part(host)?.children ?? [])].map((e) => e.textContent)).toEqual(["PC の nd ランタイムを更新すると、オンラインのこのPC を、変更を残してから切り離せます", "nd ランタイムを更新する"]));
      expect(buttonNamed(host, "このPC を切り離す")).toBeUndefined();
    });

    it.each([
      ["止めている", "online", detaching("stopping"), ["切り離すために止めています", "止め終えると、このPC に残っている変更の一覧が出ます"]],
      ["変更を残している", "online", detaching("answered"), ["選んだとおりに変更を残しています", "変更を残し終えると、登録を解除し、PC から nd-factory のデータを消します"]],
      ["一覧を作れなかった", "online", detaching("choosing"), ["変更の残し方を選ぶのを待っています", "変更の一覧を受け取れていません。もう一度始めてください", "もう一度始める", "切り離しをキャンセルするときは、「戻す」を押します"]],
      ["一覧を作れず、つながっていない", "offline", detaching("choosing"), ["変更の残し方を選ぶのを待っています", "PC に接続すると続けます", "PC の接続を確認する", "変更の一覧を受け取れていません。もう一度始めてください", "切り離しをキャンセルするときは、「戻す」を押します"]],
      ["失敗した", "online", detaching("failed"), ["変更の一覧を作成できませんでした", "もう一度始める", "切り離しをキャンセルするときは、「戻す」を押します"]],
      ["失敗して、つながっていない", "offline", detaching("failed"), ["変更の一覧を作成できませんでした", "PC に接続すると続けます", "PC の接続を確認する", "切り離しをキャンセルするときは、「戻す」を押します"]],
    ])("%s ときに出す文とボタンを、上から順に並べる", async (_name, state, detach, expected) => {
      const { host } = machinesScreen({ handler: machinesHandler([machineRow({ state, detach })]) });
      await until(() => expect([...(part(host)?.children ?? [])].map((e) => e.textContent)).toEqual(expected));
    });

    it("変更を残している途中の PC の登録をフロントから解除しても、切り離しを終えたとは出さない", async () => {
      let rows = [machineRow({ state: "online", detach: detaching("saving") })];
      const over = { "machines.list": () => list(rows), "machines.delete": () => ((rows = []), { ok: true, item: { machine_id: MACHINE } }) };
      const { host } = machinesScreen({ handler: machinesHandler([], over) });
      await until(() => expect(part(host)?.textContent).toContain("選んだとおりに変更を残しています"));
      expect(host.querySelector('[data-part="machine-stop"]')).toBeNull();
      await pressRemove(host, "no_longer_used");
      await until(() => expect(machineItem(host)).toBeNull());
      expect(host.querySelector('[data-part="machine-detach-done"]')).toBeNull();
    });
  });

  // 登録の解除は 2 回送っても結果が増えないので、照合できない間も聞かずに送る（#688）
  it("端末のデータを使えないときも、登録解除をほかのダイアログ無しに送る", async () => {
    const { host, calls } = machinesScreen({ device: null, handler: machinesHandler([machineRow()]) });
    const sent = (name: string) => calls.filter((c) => c.name === name);
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
    expect(sent("machines.delete")).toHaveLength(1);
    expect(sent("machines.delete")[0]!.item).toMatchObject({ machine_id: MACHINE, removal_kind: "compromised" });
    expect(dialog()).toBeNull();
  });

  it("結果の分からない登録解除が残っていれば、確かめ直すか、確認の後に今の押下の値を新しいキーで送る", async () => {
    const { host, calls } = machinesScreen({ device: leftDevice("machines.delete", { machine_id: MACHINE, removal_kind: "no_longer_used" }), handler: machinesHandler([machineRow()]) });
    await until(() => expect(machineItem(host)).not.toBeNull());
    await pressRemove(host, "compromised");
    await until(() => expect(buttonNamed(machines(host), "確認し直す")).toBeDefined());
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
    click(buttonNamed(machines(host), "新しく送る"));
    click(dialogButton("新しく送る"));
    await until(() => expect(machines(host).textContent).toContain("登録を解除しました"));
    const item = calls.find((c) => c.name === "machines.delete")!.item;
    expect(item).toMatchObject({ machine_id: MACHINE, removal_kind: "compromised" });
    expect(item["idempotency_key"]).not.toBe(LEFT_KEY);
  });

});

// MachinesScreen を分ける前に、直接のテストが無かった枝の今の振る舞いを固定する（現状固定。#3168）
describe("R19 のページの現状固定（#3168）", () => {
  const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
  const itemIds = (host: HTMLElement) => [...host.querySelectorAll("[data-item]")].map((item) => item.getAttribute("data-item"));
  // 項目の並びと、それぞれの状態
  const ITEM_STATES = [["environment", "done"], ["local-env", "unknown"], ["auth", "action"], ["teams", "done"], ["containers", "done"], ["dev-containers", "unknown"], ["limits", "done"], ["session-carry", "unset"], ["removal", "unknown"]];
  const itemOf = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-item="${id}"]`)!;

  it("項目の並び・状態・行の値を出す", async () => {
    const frame = { ...FRAME, teams: [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme-alpha" }] } as unknown as FrameState;
    const { host } = machinesScreen({ frame, sessionMove: true, localEnvironment: true, handler: machinesHandler([machineRow({ session_carry: false })], { "local_envs.list": () => list([]) }) });
    await until(() => expect(itemIds(host).map((id) => [id, itemOf(host, id!).getAttribute("data-item-state")])).toEqual(ITEM_STATES));
    expect(itemOf(host, "teams").textContent).toContain("acme-alpha");
    expect(machines(host).getAttribute("data-state")).toBe("rows");
  });

  it("マシンが無ければ、登録の項目だけを要対応で出し、選ぶ欄を出さない", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([]) });
    await until(() => expect(itemIds(host)).toEqual(["register"]));
    expect(itemOf(host, "register").getAttribute("data-item-state")).toBe("action");
    expect(buttonNamed(host, "PC を登録")!.disabled).toBe(false);
    expect(host.querySelector('[data-part="machine-select"]')).toBeNull();
    expect(machines(host).getAttribute("data-state")).toBe("empty");
    expect(machines(host).hasAttribute("data-machine")).toBe(false);
  });

  it("設定するマシンは ?machine= で指し、無い ID なら先頭にする。選び直すとほかの検索の値を残して URL を替える", async () => {
    const rows = [machineRow(), machineRow({ machine_id: OTHER, name: "acme-pc-2" })];
    const first = machinesScreen({ handler: machinesHandler(rows), at: "/me/machines?machine=none&item=removal" });
    await until(() => expect(machines(first.host).getAttribute("data-machine")).toBe(MACHINE));
    const select = first.host.querySelector<HTMLSelectElement>('[data-part="machine-select"] select')!;
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([[MACHINE, "acme-pc"], [OTHER, "acme-pc-2"]]);
    typeSelect(select, OTHER);
    await until(() => expect(machines(first.host).getAttribute("data-machine")).toBe(OTHER));
    expect(url).toBe(`/me/machines?machine=${OTHER}&item=removal`);
  });

  it("読めなければ理由とやり直しを出し、やり直すと読み直す", async () => {
    let broken = true;
    const over = { "machines.list": () => (broken ? { ok: false, error: { code: "internal", reason: "internal" } } : list([machineRow()])) };
    const { host } = machinesScreen({ handler: machinesHandler([], over) });
    await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(itemIds(host)).toEqual([]);
    expect(machines(host).hasAttribute("data-state")).toBe(false);
    broken = false;
    click(host.querySelector('[role="alert"] button'));
    await until(() => expect(machineItem(host)).not.toBeNull());
  });

  it("登録解除の理由が長すぎれば送らずに欄へ理由を出し、閉じて開き直すと初めの値に戻す", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    const reason = () => dialog()!.querySelector("textarea")!;
    await until(() => expect(machineItem(host)).not.toBeNull());
    click(buttonNamed(machineItem(host)!, "登録を解除"));
    expect(dialog()!.textContent).toContain("acme-pc");
    typeSelect(dialog()!.querySelector("select")!, "compromised");
    typeInto(reason(), "あ".repeat(100_000));
    click(dialogButton("登録を解除"));
    expect(reason().getAttribute("aria-invalid")).toBe("true");
    expect(calls.some((c) => c.name === "machines.delete")).toBe(false);
    click(dialogButton("キャンセル"));
    expect(dialog()).toBeNull();
    click(buttonNamed(machineItem(host)!, "登録を解除"));
    expect([dialog()!.querySelector("select")!.value, reason().value, reason().getAttribute("aria-invalid")]).toEqual(["no_longer_used", "", "false"]);
    typeInto(reason(), "example-reason");
    click(dialogButton("登録を解除"));
    await until(() => expect(calls.find((c) => c.name === "machines.delete")?.item).toMatchObject({ machine_id: MACHINE, reason: "example-reason" }));
  });

  it("結果の分からない切り離しを確かめ直して確定したら、残りの手順を出す", async () => {
    const device = leftDevice("machine_detaches.create", { machine_id: MACHINE, removal_kind: "compromised" });
    const readTime = async () => ({ reply: reply([]), apiNow: NOW, since: { perf: 0, wall: NOW } });
    const over = { "machine_detaches.create": () => ({ ok: true, item: { machine_id: MACHINE, secret_names: ["ACME_API_TOKEN"] } }) };
    const { host, calls } = machinesScreen({ device, readTime, handler: machinesHandler([machineRow({ state: "offline" })], over) });
    await until(() => expect(buttonNamed(host, "このPC を切り離す")).toBeDefined());
    click(buttonNamed(host, "このPC を切り離す"));
    click(dialogButton("このPC を切り離す"));
    await until(() => expect(buttonNamed(machines(host), "確認し直す")).toBeDefined());
    click(buttonNamed(machines(host), "確認し直す"));
    await until(() => expect(host.querySelector('[data-part="machine-detached"]')?.textContent).toContain("ACME_API_TOKEN"));
    expect(calls.find((c) => c.name === "machine_detaches.create")!.item["idempotency_key"]).toBe(LEFT_KEY);
  });
});

describe("R19 の使用するチーム（#620）", () => {
  const [ALPHA, BETA] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "team_01935b4e-7c2a-7d10-8f3e-00000000a002"];
  const frame = { ...FRAME, teams: [{ team_id: ALPHA, name: "acme-alpha" }, { team_id: BETA, name: "acme-beta" }] } as unknown as FrameState;
  const boxes = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('[data-part="machine-teams"] input[type="checkbox"]')];

  it("所属するチームごとに変える。チェックを外すと確認を出さずに「終わるまで続ける」でオフにする（#1543）", async () => {
    // まだ選んでいないマシンは、所属するすべてのチームがオン
    const { host, calls } = machinesScreen({ frame, handler: machinesHandler([machineRow({ enabled_team_ids: null })]) });
    const sent = () => calls.filter((c) => c.name === "machine_teams.update").map((c) => (({ idempotency_key: _, ...item }) => item)(c.item));
    await until(() => expect(boxes(host).map((b) => b.checked)).toEqual([true, true]));
    expect(host.textContent).toContain("acme-alpha・acme-beta");
    click(boxes(host)[0]!);
    await until(() => expect(sent()).toEqual([{ machine_id: MACHINE, team_id: ALPHA, use: "off_keep" }]));
    expect(dialog()).toBeNull();
    // 動いているセッションが無ければ、「今すぐ停止」は出さない
    await until(() => expect(host.textContent).toContain("使用するチームを保存しました"));
    expect(buttonNamed(host, "今すぐ停止")).toBeUndefined();
    unmountAll();

    const on = machinesScreen({ frame, handler: machinesHandler([machineRow({ enabled_team_ids: [BETA] })]) });
    await until(() => expect(boxes(on.host).map((b) => b.checked)).toEqual([false, true]));
    click(boxes(on.host)[0]!);
    await until(() => expect(on.calls.find((c) => c.name === "machine_teams.update")?.item).toEqual({ machine_id: MACHINE, team_id: ALPHA, use: "on" }));
  });

  it("オフにしたチームのセッションがこの PC で動いていれば、結果の知らせに「今すぐ停止」を添え、押すと停止を送る（#1543）", async () => {
    const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
    const withProject = { ...frame, projectTeams: new Map([[PROJECT, ALPHA]]), projectNames: new Map([[PROJECT, "acme-web"]]) } as unknown as FrameState;
    const container = (state: string, machine = MACHINE) => ({ machine_id: machine, session_id: `ses_${state}`, project_id: PROJECT, state });
    // 動いている 1 件と準備中の 1 件を数え、止まったものとほかの PC のものは数えない
    const containers = [container("running"), container("preparing"), container("stopped"), container("running", "mch_01935b4e-7c2a-7d10-8f3e-00000000e299")];
    const { host, calls } = machinesScreen({ frame: withProject, containers, handler: machinesHandler([machineRow({ enabled_team_ids: null })]) });
    const sent = () => calls.filter((c) => c.name === "machine_teams.update").map((c) => c.item["use"]);
    await until(() => expect(boxes(host).map((b) => b.checked)).toEqual([true, true]));
    click(boxes(host)[0]!);
    await until(() => expect(host.querySelector('[data-part="machine-teams-running"]')?.textContent).toContain("acme-alpha のセッションが、このPCで 2 件動いています"));
    expect(sent()).toEqual(["off_keep"]);
    expect(dialog()).toBeNull();
    click(buttonNamed(host, "今すぐ停止"));
    await until(() => expect(sent()).toEqual(["off_keep", "off_stop"]));
    await until(() => expect(host.querySelector('[data-part="machine-teams-running"]')).toBeNull());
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
    expect(host.textContent).toContain("コンテナごと 5 件 ・ PC 全体 自動");
    expect(fields(host).map((f) => f.value)).toEqual(["5", ""]);
    typeInto(fields(host)[0], "3");
    typeInto(fields(host)[1], "12");
    click(buttonNamed(part(host)!, "保存"));
    await until(() => expect(calls.find((c) => c.name === "machine_concurrency.update")?.item).toEqual({ machine_id: MACHINE, container: 3, machine: 12 }));
    unmountAll();

    const set = machinesScreen({ handler: machinesHandler([machineRow({ container_concurrency: 3, machine_concurrency: 12 })]) });
    await until(() => expect(part(set.host)).not.toBeNull());
    expect(set.host.textContent).toContain("コンテナごと 3 件 ・ PC 全体 12 件");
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
    await until(() => expect(part(host)!.textContent).toContain("1 から 64 までの整数を入力してください"));
    expect(part(host)!.textContent).toContain("1 から 64 までの整数を入力するか、空にしてください");
    typeInto(fields(host)[0], "");
    click(buttonNamed(part(host)!, "保存"));
    await until(() => expect(part(host)!.textContent).toContain("コンテナごとの上限を入力してください"));
    expect(calls.some((c) => c.name === "machine_concurrency.update")).toBe(false);
  });
});

describe("R19 の別の PC で再開するためのコピー（#2251）", () => {
  const box = (host: HTMLElement) => host.querySelector<HTMLInputElement>('[data-part="session-carry"] input') ?? null;

  it("確認を出さずに切れて、もう一度押すと戻せる。フィーチャートグルが Off の間は切り替えを出さない", async () => {
    let enabled = true;
    const handler: Handler = (name, item) => {
      if (name === "machine_session_carry.update") enabled = item["enabled"] === true;
      return machinesHandler([machineRow({ session_carry: enabled })])(name, item);
    };
    const { host, calls } = machinesScreen({ handler, sessionMove: true });
    await until(() => expect(box(host)?.checked).toBe(true));
    for (const next of [false, true]) {
      click(box(host));
      await until(() => expect([box(host)!.checked, box(host)!.disabled]).toEqual([next, false]));
      expect(dialog()).toBeNull();
    }
    expect(calls.filter((c) => c.name === "machine_session_carry.update").map((c) => c.item["enabled"])).toEqual([false, true]);
    unmountAll();

    const off = machinesScreen({ handler });
    await until(() => expect(off.host.textContent).toContain("登録の解除"));
    expect(box(off.host)).toBeNull();
  });
});

describe("R19 の nd ランタイムの更新（#700）", () => {
  const AT = new Date(NOW - 5_000).toISOString();
  const update = (over: Row = {}): Row => ({ available_version: "0.5.0", supported: true, auto: true, state: null, ...over });
  const at = (phase: string, over: Row = {}): Row => ({ phase, version: "0.5.0", problem: null, started_at: AT, at: AT, ...over });
  const open = async (runtimeUpdate: Row, over: Row = {}, locale: "ja" | "en" = "ja") => {
    const rows = [machineRow({ runtime_version: "0.4.0", runtime_update: runtimeUpdate, ...over })];
    const screen = machinesScreen({ locale, handler: machinesHandler(rows, { "machine_runtime.update": () => ({ ok: true, item: { machine_id: MACHINE, version: "0.5.0" } }), "machine_auto_update.update": () => ({ ok: true, item: { machine_id: MACHINE, enabled: false } }) }) });
    await until(() => expect(machineItem(screen.host)).not.toBeNull());
    return { ...screen, item: machineItem(screen.host)!, rows };
  };
  const part = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="runtime-update"]');

  it("新しい版があれば「更新する」を出し、押すと求めて、進んでいる段階から新しい版までを出す", async () => {
    const { host, calls, rows } = await open(update());
    expect(part(host)!.textContent).toContain("0.5.0 があります");
    rows[0] = machineRow({ runtime_version: "0.4.0", runtime_update: update({ state: at("fetching") }) });
    click(buttonNamed(part(host)!, "更新する"));
    await until(() => expect(calls.find((c) => c.name === "machine_runtime.update")?.item).toEqual({ machine_id: MACHINE }));
    await until(() => expect(part(host)!.textContent).toContain("0.5.0 を取得しています"));
    expect(buttonNamed(part(host)!, "更新する")).toBeUndefined();
    unmountAll();

    const done = await open(update({ available_version: null, state: at("succeeded") }), { runtime_version: "2027.105.903" });
    expect(part(done.host)!.textContent).toBe("nd ランタイムを 2027.01.05-0903 に更新しました");
  });

  it.each([
    ["requested", "PC に伝えています", "spinner", null],
    ["restarting", "再接続しています", "bar", "4 / 4 段"],
  ])("%s の間は、インジケーターと今の段階と経過時間を出す", async (phase, label, indicator, steps) => {
    const { host } = await open(update({ state: at(phase) }), { runtime_outdated: true });
    const working = part(host)!.querySelector('[data-part="working"]')!;
    expect(working.getAttribute("data-indicator")).toBe(indicator);
    expect(working.textContent).toContain(label);
    expect(working.textContent).toContain("経過 0 分 5 秒");
    if (steps !== null) expect(working.textContent).toContain(steps);
    expect(buttonNamed(host, "更新の手順")).toBeUndefined();
  });

  it.each([
    ["signature_invalid", "署名を確認できなかったため、更新しませんでした", false],
    ["node_missing", "nd ランタイムが使う Node.js が見つかりません", true],
  ])("%s で失敗したら理由とやり直すボタンを出し、PC での打ち直しが要るときだけ手順を添える", async (problem, reason, manual) => {
    const { host } = await open(update({ state: at("failed", { problem }) }));
    expect(part(host)!.querySelector('[role="alert"]')!.textContent).toContain(reason);
    expect(buttonNamed(part(host)!, "更新する")).toBeDefined();
    expect(buttonNamed(host, "更新の手順") !== undefined).toBe(manual);
  });

  it.each<["ja" | "en", string, string, RegExp]>([
    ["ja", "古いバージョンのため", "することはありません", /署名/],
    ["en", "older than", "nothing you need to do", /signature/],
  ])("版の条件で入れなかったときは、古いので入れなかったことと、することが無いことを %s で出し、署名の文もボタンも出さない（#4225）", async (locale, reason, nothing, signature) => {
    const { host } = await open(update({ available_version: null, state: at("failed", { problem: "version_refused" }) }), {}, locale);
    const text = part(host)!.querySelector('[role="alert"]')!.textContent;
    expect(text).toContain(reason);
    expect(text).toContain(nothing);
    expect(text).not.toMatch(signature);
    expect(part(host)!.querySelector("button")).toBeNull();
  });

  it("つながっていない PC に求めた更新は、断らずに受け、つながると始めることと、接続の確認へ進む一手を出す", async () => {
    const { host } = await open(update({ state: at("requested") }), { state: "offline" });
    expect(part(host)!.textContent).toContain("PC に接続すると、更新を始めます");
    expect(part(host)!.querySelector('[data-part="reason-next"]')?.getAttribute("data-next")).toBe("connect");
  });

  it("フロントから更新できない版では、1 回だけ PC で更新する手順を出す", async () => {
    const { host } = await open(update({ supported: false }), { runtime_version: "0.2.0" });
    expect(part(host)!.textContent).toContain("1 回だけ PC で更新すると");
    expect(buttonNamed(part(host)!, "更新する")).toBeUndefined();
    expect(buttonNamed(part(host)!, "更新の手順")).toBeDefined();
  });

  it("自動の更新は初めからオンで、オフにできる", async () => {
    const { host, calls } = await open(update());
    const box = (scope: HTMLElement) => scope.querySelector<HTMLInputElement>('[data-part="auto-update"] input')!;
    expect(box(host).checked).toBe(true);
    click(box(host));
    await until(() => expect(calls.find((c) => c.name === "machine_auto_update.update")?.item).toEqual({ machine_id: MACHINE, enabled: false }));
  });
});

describe("R20 の前の手順の登録", () => {
  it("3 つの手順が順に出て、ページを離れると token が消える", async () => {
    const { calls } = registerScreen({ at: LEGACY, handler: machinesHandler([]) });
    await until(() => expect(reg().textContent).toContain(DOWNLOAD.url));
    expect(step()).toBe("1");
    expect(reg().textContent).toContain(DOWNLOAD.sha256);
    expect(reg().textContent).toContain("sha256sum nd-runtime.mjs");
    expect(reg().textContent).toContain("shasum -a 256 nd-runtime.mjs");
    click(buttonNamed(reg(), "次へ"));
    expect(step()).toBe("2");
    expect(reg().textContent).toContain("node nd-runtime.mjs init");
    const inputs = reg().querySelectorAll("input");
    typeInto(inputs[0], "example-fingerprint");
    typeInto(inputs[1], "acme-pc");
    click(buttonNamed(reg(), "登録トークンを発行"));
    await until(() => expect(step()).toBe("3"));
    expect(calls.find((c) => c.name === "machines.create")!.item).toMatchObject({ fingerprint: "example-fingerprint", name: "acme-pc" });
    expect(reg().querySelector('[data-part="token"]')!.textContent).toBe(TOKEN);
    const text = reg().textContent!;
    for (const part of [
      "node nd-runtime.mjs register --api https://api.example.com",
      "node nd-runtime.mjs install",
      "ND_RUNTIME_NO_RELAY=1 claude",
      "nd-runtime status",
    ]) {
      expect(text).toContain(part);
    }
    // hook の手順も、開発コンテナを作り直す手順も出さない（#794）
    for (const gone of ["hook-install", "nd-relay", "docker"]) expect(text).not.toContain(gone);
    // ページを離れると token はどこにも残らない。同じ URL を読み直すと、やり直す案内を出す
    expect(url).toBe("/me/machines/new?legacy=3");
    unmountAll();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(TOKEN);
    registerScreen({ at: url, handler: machinesHandler([]) });
    await until(() => expect(reg().textContent).toContain("トークンを受け取れませんでした"));
    expect(reg().innerHTML).not.toContain(TOKEN);
  });

  it("止めたキーの登録は断られ、キーを作り直す手順を出す", async () => {
    registerScreen({ at: LEGACY, handler: machinesHandler([], { "machines.create": () => ({ ok: false, status: 409, reason: "machine_key_retired" }) }) });
    await until(() => expect(buttonNamed(reg(), "次へ")).toBeDefined());
    click(buttonNamed(reg(), "次へ"));
    const inputs = reg().querySelectorAll("input");
    typeInto(inputs[0], "example-fingerprint");
    typeInto(inputs[1], "acme-pc");
    click(buttonNamed(reg(), "登録トークンを発行"));
    await until(() => expect(reg().textContent).toContain("node nd-runtime.mjs init --new-key"));
    expect(step()).toBe("2");
  });

  it("配布物の値が無ければ、手順 (1) を出さない", async () => {
    registerScreen({ at: LEGACY, handler: machinesHandler([], { "machine_downloads.list": () => list([]) }) });
    await until(() => expect(reg().textContent).toContain("nd ランタイムのファイルを用意できていません"));
    expect(step()).toBeUndefined();
    expect(buttonNamed(reg(), "次へ")).toBeUndefined();
  });

  it("フィンガープリントと名前が空なら送らず、欄の文言を出す", async () => {
    const { calls } = registerScreen({ at: LEGACY, handler: machinesHandler([]) });
    await until(() => expect(buttonNamed(reg(), "次へ")).toBeDefined());
    click(buttonNamed(reg(), "次へ"));
    click(buttonNamed(reg(), "登録トークンを発行"));
    expect(reg().textContent).toContain("フィンガープリントを入力してください");
    expect(reg().textContent).toContain("PC の名前を入力してください");
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
  });

  it("token を受け取れなければ、登録を解除してやり直す案内を出す", async () => {
    registerScreen({ at: LEGACY,
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await issueToken();
    await until(() => expect(step()).toBe("3"));
    expect(reg().textContent).toContain("トークンを受け取れませんでした");
    expect(reg().querySelector('[data-part="token"]')).toBeNull();
  });

  it("結果の分からない登録が残っていれば、確かめ直すと同じキーで送り直し、token を受け取れない案内まで進む", async () => {
    const { calls } = registerScreen({ at: LEGACY,
      device: leftDevice("machines.create", { fingerprint: "example-fingerprint", name: "acme-pc" }),
      readTime: async () => ({ reply: reply([]), apiNow: NOW, since: { perf: 0, wall: NOW } }),
      handler: machinesHandler([], { "machines.create": () => ({ ok: true, item: { machine_id: MACHINE, token: null, register_command: "node nd-runtime.mjs register" } }) }),
    });
    await issueToken();
    await until(() => expect(buttonNamed(reg(), "確認し直す")).toBeDefined());
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
    click(buttonNamed(reg(), "確認し直す"));
    await until(() => expect(reg().textContent).toContain("トークンを受け取れませんでした"));
    expect(calls.filter((c) => c.name === "machines.create").map((c) => c.item["idempotency_key"])).toEqual([LEFT_KEY]);
  });

  // マシンの登録は確かめる方法が無いので、何が 2 回起きるかを書いて聞く（#688）
  it("端末のデータを使えないときは、同じマシンが 2 つ登録されることを示して聞き、送るを押してから送る", async () => {
    const { calls } = registerScreen({ at: LEGACY, device: null, handler: machinesHandler([]) });
    await issueToken();
    await until(() => expect(dialog()?.textContent).toContain("前に押していると、同じ PC が 2 つ登録されます"));
    expect(dialog()?.textContent).not.toMatch(/端末のデータ|二重に届/);
    expect(calls.some((c) => c.name === "machines.create")).toBe(false);
    click(dialogButton("送る"));
    await until(() => expect(step()).toBe("3"));
    expect(reg().querySelector('[data-part="token"]')!.textContent).toBe(TOKEN);
  });
});

describe("R20 のコマンド 1 つの登録（#619・#668）", () => {
  const getOf = (read: () => Row) => ({ "machine_registrations.get": () => ({ ok: true, item: read() }) });
  const count = (calls: { name: string }[], name: string) => calls.filter((c) => c.name === name).length;

  it("R19 の「マシンを登録」は R20 を開く", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()]) });
    await until(() => expect(buttonNamed(host, "PC を登録")?.disabled).toBe(false));
    click(buttonNamed(host, "PC を登録"));
    expect(url).toBe("/me/machines/new");
    expect(dialog()).toBeNull();
  });

  it("開くと登録コードを作り、OS ごとのコマンドを 1 つ出す。確認コードは見つかるまで出さない", async () => {
    const { calls } = registerScreen({ handler: machinesHandler([]) });
    await until(() => expect(step()).toBe("waiting"));
    expect(count(calls, "machine_registrations.create")).toBe(1);
    expect(reg().textContent).toContain(`linux-setup ${REG_CODE}`);
    expect(reg().textContent).not.toContain(CONFIRM);
    // 通信を監視するツールが証明書を差し替えると、登録の後のセッションの準備が失敗する
    expect(reg().textContent).toMatch(/Netskope.*最初のセッションが始まるまでオフ/);
    // 長いコマンドを手で選ばずに写せる
    expect(reg().querySelector(".nd-command + .nd-copy")?.getAttribute("aria-label")).toContain("コピー");
    // どの OS でも、Node.js の用意（#1718）と Mac の許可の窓（#1965）を案内しない
    const guidesNothing = () => expect(reg().textContent).not.toMatch(/Node\.js|brew install|ほかのアプリのデータ/);
    guidesNothing();
    click(buttonNamed(reg(), "macOS"));
    await until(() => expect(reg().textContent).toContain(`macos-setup ${REG_CODE}`));
    guidesNothing();
    click(buttonNamed(reg(), "Windows（WSL2）"));
    await until(() => expect(reg().textContent).toContain("WSL の Ubuntu のターミナル"));
    guidesNothing();
    expect(reg().textContent).toContain(`linux-setup ${REG_CODE}`);
  });

  it("端末のデータを開き終えるまで登録を作らず、開いた後に確認を出さずに 1 回だけ作る", async () => {
    const { calls, update } = registerScreen({ device: null, frame: { ...FRAME, deviceOpening: true }, handler: machinesHandler([]) });
    await until(() => expect(buttonNamed(reg(), "以前の方法で登録する")).toBeDefined());
    expect(count(calls, "machine_registrations.create")).toBe(0);
    expect(dialog()).toBeNull();
    update({ device: deviceOf() });
    await until(() => expect(step()).toBe("waiting"));
    expect(count(calls, "machine_registrations.create")).toBe(1);
    expect(dialog()).toBeNull();
  });

  it("待っている → 見つかった（確認コード）→ 常駐サービス → 動作環境（Docker の直し方）→ 終わり、と自分で進む", async () => {
    let current: Row = registration({});
    const { calls } = registerScreen({ handler: machinesHandler([], getOf(() => current)) });
    await until(() => expect(step()).toBe("waiting"));
    current = registration({ step: "found", name: "acme-linux", os: "linux" });
    await until(() => expect(step()).toBe("found"));
    expect(reg().querySelector('[data-part="confirm-code"]')?.textContent).toBe(CONFIRM);
    expect(reg().textContent).toContain("acme-linux（Linux）");
    current = registration({ step: "installing", name: "acme-linux", os: "linux" });
    await until(() => expect(step()).toBe("installing"));
    expect(reg().textContent).not.toContain(CONFIRM);
    current = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "docker_unavailable" });
    await until(() => expect(step()).toBe("environment"));
    expect(reg().textContent).toContain("Docker");
    expect(reg().textContent).toContain("sudo usermod -aG docker");
    current = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready" });
    await until(() => expect(step()).toBe("done"));
    expect(reg().textContent).toContain("acme-linux を登録しました");
    // 続けて、同じマシンの、足りない認証の続けて許可を開ける（#895）
    expect([...reg().querySelectorAll("a")].find((a) => a.textContent!.includes("NDF の認証"))?.getAttribute("href")).toBe(`/me?item=auth&machine=${MACHINE}&start=1`);
    const reads = count(calls, "machine_registrations.get");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(count(calls, "machine_registrations.get")).toBe(reads);
  });

  // 現状固定（#1067）
  it.each([
    ["expired", "コードの期限が切れました。再発行してください。"],
    ["declined", "ターミナルでキャンセルしました。何も登録していません。"],
    ["failed", "確認コードを 3 回間違えたので、このコードは使えなくなりました。再発行してください。"],
  ])("登録が %s で閉じると、理由とコードの再発行を出す", async (closed, text) => {
    registerScreen({ handler: machinesHandler([], getOf(() => registration({ step: closed }))) });
    await until(() => expect(step()).toBe(closed));
    expect(reg().querySelector('[data-step] [role="alert"]')!.textContent).toBe(text);
    expect(buttonNamed(reg(), "コードを再発行")?.getAttribute("data-variant")).toBe("primary");
  });

  it("動作環境の足りないものを、直し方と並べて出す（現状固定。#1067）", async () => {
    registerScreen({ handler: machinesHandler([], getOf(() => registration({ step: "ready", name: "acme-linux", os: "linux", containers: "docker_too_old", runtime_outdated: true }))) });
    await until(() => expect(step()).toBe("environment"));
    const rows = [...reg().querySelectorAll("[data-step] li")].map((li) => li.textContent!);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Docker のバージョンが古すぎます（26 以上が必要です）。");
    expect(rows[1]).toBe("nd ランタイム が古いバージョンです。コードを再発行して、もう一度コマンドを実行してください。 コードを再発行");
    expect([...reg().querySelectorAll("[data-step-state]")].map((li) => li.getAttribute("data-step-state"))).toEqual(["done", "done", "open"]);
  });

  it("コマンドを打つ前後に読み直しても、登録を作り直さずに待ち、見つかれば確認コードを出し直して続ける", async () => {
    let current: Row = registration({});
    const handler = machinesHandler([], getOf(() => current));
    registerScreen({ handler });
    await until(() => expect(step()).toBe("waiting"));
    expect(url).toBe(`/me/machines/new?machine=${MACHINE}`);
    unmountAll();

    const { calls } = registerScreen({ handler, at: url });
    await until(() => expect(step()).toBe("waiting"));
    expect(reg().textContent).toContain("もう実行したなら、このまま待ってください");
    expect(reg().textContent).not.toContain(REG_CODE);
    current = registration({ step: "found", name: "acme-linux", os: "linux" });
    await until(() => expect(step()).toBe("found"));
    expect(reg().querySelector('[data-part="confirm-code"]')).toBeNull();
    click(buttonNamed(reg(), "確認コードを出し直す"));
    await until(() => expect(reg().querySelector('[data-part="confirm-code"]')?.textContent).toBe(RENEWED));
    expect(calls.find((c) => c.name === "machine_registrations.confirm_code")!.item).toMatchObject({ machine_id: MACHINE });
    expect(count(calls, "machine_registrations.create")).toBe(0);
    current = registration({ step: "installing", name: "acme-linux", os: "linux" });
    await until(() => expect(step()).toBe("installing"));
  });

  it("登録コードと確認コードを、URL・端末の写し・端末の保存先・ログに残さない", async () => {
    const logged: unknown[][] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args)));
    const urls: string[] = [];
    const written: unknown[] = [];
    const device = {
      ...deviceOf(),
      apply: async (_t: unknown, read: { snapshots: unknown[] }, _p: unknown, show: () => void) => (written.push(...read.snapshots), show(), "shown"),
      records: { claim: async (write: unknown) => (written.push(write), { kind: "created" }), update: async (...write: unknown[]) => void written.push(write), remove: async () => {} },
    } as unknown as ScreenDevice;
    let current: Row = registration({});
    const handler = machinesHandler([], getOf(() => current));
    registerScreen({ device, handler });
    await until(() => expect(reg().textContent).toContain(REG_CODE));
    urls.push(url);
    current = registration({ step: "found", name: "acme-linux", os: "linux" });
    await until(() => expect(reg().textContent).toContain(CONFIRM));
    urls.push(url);
    unmountAll();
    registerScreen({ device, handler, at: url });
    await until(() => expect(buttonNamed(reg(), "確認コードを出し直す")).toBeDefined());
    click(buttonNamed(reg(), "確認コードを出し直す"));
    await until(() => expect(reg().textContent).toContain(RENEWED));
    urls.push(url);
    const kept = JSON.stringify({ urls, written, logged, storage: { ...window.localStorage, ...window.sessionStorage } });
    for (const spy of spies) spy.mockRestore();
    // 「送信中」の記録は置くので、写しと記録を見る口が働いている
    expect(written.length).toBeGreaterThan(0);
    for (const code of [REG_CODE, CONFIRM, RENEWED]) expect(kept).not.toContain(code);
  });

  it("登録の行が消えていれば、期限切れとしてコードを作り直せる", async () => {
    let gone = true;
    const { calls } = registerScreen({
      at: `/me/machines/new?machine=${MACHINE.replace(/1$/, "2")}`,
      handler: machinesHandler([], { "machine_registrations.get": () => (gone ? { ok: false, status: 404, reason: "not_found" } : { ok: true, item: registration({}) }) }),
    });
    await until(() => expect(step()).toBe("expired"));
    gone = false;
    click(buttonNamed(reg(), "コードを再発行"));
    await until(() => expect(step()).toBe("waiting"));
    expect(count(calls, "machine_registrations.create")).toBe(1);
    expect(url).toBe(`/me/machines/new?machine=${MACHINE}`);
  });

  it("つながらずに開くと、登録を作らず「つながると読めます」を出す", async () => {
    const { calls } = registerScreen({ online: false, handler: machinesHandler([]) });
    await until(() => expect(reg().textContent).toContain("オンラインになると表示できます"));
    expect(calls).toEqual([]);
  });

  it("動作環境の案内は OS ごとに変える（macOS は Docker Desktop、WSL2 は WSL integration）", async () => {
    let current: Row = registration({ step: "ready", name: "acme-mac", os: "macos", containers: "docker_unavailable" });
    registerScreen({ handler: machinesHandler([], getOf(() => current)) });
    await until(() => expect(step()).toBe("environment"));
    expect(reg().textContent).toContain("Docker Desktop をインストールして起動してください");
    current = registration({ step: "ready", name: "acme-win", os: "wsl", containers: "docker_unavailable" });
    await until(() => expect(reg().textContent).toContain("WSL integration"));
  });

  it("3 回違えたときは、理由を出してコードを作り直せる", async () => {
    let current: Row = registration({ step: "failed", attempts_left: 0 });
    const { calls } = registerScreen({ handler: machinesHandler([], getOf(() => current)) });
    await until(() => expect(step()).toBe("failed"));
    expect(reg().textContent).toContain("3 回間違えた");
    // 作り直した登録は、別の ID を持つ
    const next = MACHINE.replace(/1$/, "3");
    current = registration({ machine_id: next });
    click(buttonNamed(reg(), "コードを再発行"));
    await until(() => expect(count(calls, "machine_registrations.create")).toBe(2));
  });

  it("登録コードを作り終える前に前の手順へ移っても、遅れて届いた結果で元のページへ戻さない", async () => {
    let finish = (_reply: unknown) => {};
    const created = new Promise((resolve) => (finish = resolve));
    const { calls } = registerScreen({ handler: machinesHandler([], { "machine_registrations.create": () => created }) });
    await until(() => expect(count(calls, "machine_registrations.create")).toBe(1));
    act(() => {
      buttonNamed(reg(), "以前の方法で登録する")!.click();
      finish({ ok: true, item: { machine_id: MACHINE, code: REG_CODE, confirm_code: CONFIRM, commands: { macos: "x", linux: "x" }, expires_at: "2026-01-03T00:10:00.000Z" } });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(url).toBe(LEGACY);
    expect(step()).toBe("1");
  });

  // 現状固定（#3399）
  it.each([
    ["storage_reserving", "PC のディスクに予備の領域を作っています"],
    ["docker_not_restarted", "ディスクの満杯で止まり"],
  ])("予備の領域を待つ間（%s）は、Docker を入れ直す手順を出さない", async (containers, text) => {
    registerScreen({ handler: machinesHandler([], getOf(() => registration({ step: "ready", name: "acme-linux", os: "linux", containers }))) });
    await until(() => expect(step()).toBe("environment"));
    expect(reg().querySelector("[data-step] li")!.textContent).toContain(text);
    expect(reg().textContent).not.toContain("sudo usermod -aG docker");
  });

  it("続きから開いて進みを読めなければ、読めないことを出し、読み直すと続ける", async () => {
    let isDown = true;
    registerScreen({ at: `/me/machines/new?machine=${MACHINE}`, handler: machinesHandler([], { "machine_registrations.get": () => (isDown ? { ok: false, status: 503, reason: "unavailable" } : { ok: true, item: registration({ step: "installing" }) }) }) });
    await until(() => expect(buttonNamed(reg(), "もう一度")).toBeDefined());
    expect(step()).toBeUndefined();
    isDown = false;
    click(buttonNamed(reg(), "もう一度"));
    await until(() => expect(step()).toBe("installing"));
  });

  it("更新が終わると、更新したことと、マシンを指さない認証の設定への入口を出す", async () => {
    registerScreen({ handler: machinesHandler([], getOf(() => registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready", update: true }))) });
    await until(() => expect(step()).toBe("done"));
    expect(reg().querySelector('[data-step] [role="status"]')!.textContent).toBe("acme-linux を更新しました。");
    expect(reg().querySelector("[data-step] a")!.getAttribute("href")).toBe("/me?item=auth");
  });

  it("会話の案内から開いた登録が終わると、その会話へ戻る入口を出す", async () => {
    const talk = `/m/${MACHINE}/c/ses_01935b4e-7c2a-7d10-8f3e-00000000e911/sessions/claude-1`;
    registerScreen({ at: `/me/machines/new?from=${encodeURIComponent(talk)}`, handler: machinesHandler([], getOf(() => registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready" }))) });
    await until(() => expect(step()).toBe("done"));
    const link = reg().querySelector("[data-step] a")!;
    expect([link.textContent, link.getAttribute("href")]).toEqual(["会話に戻って続ける", talk]);
  });

  it("前の手順（init・register・install）へ移れる", async () => {
    registerScreen({ handler: machinesHandler([]) });
    await until(() => expect(step()).toBe("waiting"));
    click(buttonNamed(reg(), "以前の方法で登録する"));
    await until(() => expect(step()).toBe("1"));
    expect(reg().textContent).toContain(DOWNLOAD.sha256);
  });
});

describe("R19 をつながらずに開く（#668）", () => {
  const offline = (over: { value?: unknown } = {}) => {
    const value = over.value ?? { "machines.list": [machineRow({ enabled_team_ids: null })], "local_sessions.list": [containerSession()] };
    const asked: string[] = [];
    const device = {
      ...deviceOf(),
      readSnapshot: async (kind: string) => (asked.push(kind), kind === "own-machines" ? { kind: "value", value, receivedAt: NOW, generation: 0 } : { kind: "none" }),
    } as unknown as ScreenDevice;
    return { device, asked };
  };

  it("端末の写しからマシンと置き場を出し、書く操作はどれも押せず、API を呼ばない", async () => {
    const { device } = offline();
    const frame = { ...FRAME, teams: [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme-alpha" }] } as unknown as FrameState;
    const { host, calls } = machinesScreen({ online: false, device, frame, handler: machinesHandler([]) });
    await until(() => expect(machineItem(host)?.querySelectorAll("[data-place]")).toHaveLength(2));
    expect(machineItem(host)!.textContent).toContain("acme-pc");
    for (const name of ["PC を登録", "保存", "登録を解除"]) expect(buttonNamed(host, name)!.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('[data-part="machine-teams"] input')!.disabled).toBe(true);
    // NDF の認証は写しに置かないので、操作ごと出さない
    const auth = host.querySelector<HTMLElement>('[data-item="auth"]')!;
    expect(auth.textContent).toContain("オンラインになると表示できます");
    expect(auth.querySelectorAll(".nd-settings-body button")).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it("写しが無ければ「つながると読めます」を出す", async () => {
    const { host } = machinesScreen({ online: false, handler: machinesHandler([]) });
    await until(() => expect(host.querySelector('[data-state="offlineNotCached"]')).not.toBeNull());
  });
});

const LEFT_KEY = "01935b4e-7c2a-7d10-8f3e-00000000c001";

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
  const auths = (over: Row = {}): Row => ({ machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [], ...over });
  const login = (over: Row = {}): Row => ({ login_id: LOGIN, kind: "claude", name: "main", removal: false, state: "waiting", url: "https://claude.example.com/oauth/authorize", user_code: null, public_key: null, problem: null, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-01-03T00:10:00.000Z", ...over });
  const panel = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="ndf-auths"]');
  // Claude アカウントの行の操作は「⋯」のメニューの中にある（#1319）。開いて、その中身を返す
  const menuOf = (row: HTMLElement) => {
    const opener = row.querySelector<HTMLButtonElement>(".nd-account-menu .nd-menu-button")!;
    if (opener.getAttribute("aria-expanded") !== "true") click(opener);
    return row.querySelector<HTMLElement>(".nd-account-menu .nd-menu-panel")!;
  };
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
  });

  it("Claude アカウントは ndf relay account list と同じ順の表で、1 件 1 行に名前・種類・メール・状態・5 時間と 7 日の割合と戻る時刻・固定を出す（#1238・#1319）", async () => {
    const account = (over: Row): Row => ({
      kind: "oauth",
      email: "ops@example.com",
      org_name: "Acme",
      state: "usable",
      percent: 42,
      five_hour: 42,
      seven_day: 18,
      five_hour_resets_at: "2026-01-03T05:00:00.000Z",
      seven_day_resets_at: "2026-01-08T00:00:00.000Z",
      pinned: true,
      fetched_at: "2026-01-03T00:00:00.000Z",
      error: null,
      ...over,
    });
    const statuses = [
      READY[0],
      { kind: "claude", name: "g2", state: "ready", usage_percent: 42, resets_at: "2026-01-03T05:00:00.000Z", account: account({}) },
      { kind: "claude", name: "g1", state: "ready", usage_percent: null, resets_at: null, account: account({ state: "limited", pinned: false }) },
      { kind: "claude", name: "key", state: "ready", usage_percent: null, resets_at: null, account: account({ kind: "api_key", email: null, org_name: null, percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, pinned: false, fetched_at: null }) },
    ];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses }) }) }), at: "/me/machines?item=auth" });
    const rows = () => [...panel(host)!.querySelectorAll<HTMLElement>('[data-part="ndf-auth-account"]')];
    await until(() => expect(rows()).toHaveLength(3));
    expect(rows().map((r) => r.getAttribute("data-name"))).toEqual(["g2", "g1", "key"]);
    const table = panel(host)!.querySelector<HTMLTableElement>('[data-part="ndf-auth-accounts"]')!;
    // 見出しは scope="col" で、読み上げが列の名前を言える。操作の列の名前は読み上げにだけ出す
    expect([...table.querySelectorAll("thead th")].map((th) => [th.getAttribute("scope"), th.textContent])).toEqual([
      ["col", "名前"],
      ["col", "メール"],
      ["col", "状態"],
      ["col", "5 時間"],
      ["col", "7 日"],
      ["col", "固定"],
      ["col", "操作"],
    ]);
    expect(table.querySelector("caption")?.textContent).toContain("ndf relay account list");
    // 1 件は 1 行。名前は行の見出し（scope="row"）で、種類は名前の横の印。組織の名前はメールのセルの title
    const line = (row: HTMLElement) => row.querySelector<HTMLTableRowElement>("tr.nd-account-line")!;
    const cells = (row: HTMLElement) => [...line(row).cells].map((c) => (c.classList.contains("nd-account-name") ? `${c.querySelector(".nd-account-label")!.textContent}|${c.querySelector(".nd-account-kind")!.textContent}` : c.textContent));
    expect(rows().map((row) => row.querySelectorAll("tr").length)).toEqual([1, 1, 1]);
    expect(cells(rows()[0]!).slice(0, 6)).toEqual(["g2|OAuth", "ops@example.com", "✓使える", "42%（05:00 に戻る）", "18%（01/08 00:00 に戻る）", "●固定している"]);
    expect(line(rows()[0]!).cells[0]!.getAttribute("scope")).toBe("row");
    expect(line(rows()[0]!).cells[1]!.getAttribute("title")).toBe("Acme");
    expect(cells(rows()[1]!).slice(2, 6)).toEqual(["■上限", "42%（05:00 に戻る）", "18%（01/08 00:00 に戻る）", "固定していない"]);
    expect(cells(rows()[2]!).slice(0, 6)).toEqual(["key|API キー", "—", "✓使える", "—", "—", "固定していない"]);
    // 読んだ時刻は、どの行も同じ回に読むので、表の上に 1 つだけ出す
    expect(panel(host)!.querySelectorAll('[data-part="ndf-auth-fetched-at"]')).toHaveLength(1);
    expect(panel(host)!.querySelector('[data-part="ndf-auth-fetched-at"]')!.textContent).toBe("読んだ時刻 2026/01/03 00:00 UTC");
    // スマートフォンの幅で名前を押すと、メールと組織がその行の下に開く
    click(rows()[0]!.querySelector<HTMLButtonElement>(".nd-account-open")!);
    const more = rows()[0]!.querySelector('[data-part="ndf-auth-account-more"]')!;
    expect([...more.querySelectorAll("dl > div")].map((d) => `${d.querySelector("dt")!.textContent}=${d.querySelector("dd")!.textContent}`)).toEqual([
      "メール=ops@example.com",
      "組織=Acme",
      "種類=OAuth",
      "5 時間=42%（05:00 に戻る）",
      "7 日=18%（01/08 00:00 に戻る）",
      "固定=固定している",
    ]);
    expect(rows()[0]!.querySelector(".nd-account-open")!.getAttribute("aria-expanded")).toBe("true");
    // API キーはフロントからログインし直さず、外さないので、操作のメニューを出さない
    expect(rows()[2]!.querySelector(".nd-account-menu")).toBeNull();
    expect(buttonNamed(rows()[2]!, "ログインし直す")).toBeUndefined();
    expect(buttonNamed(rows()[2]!, "削除")).toBeUndefined();
    // ほかの行の操作は「⋯」のメニューで、どのアカウントの操作かを読み上げる
    expect(rows()[0]!.querySelector(".nd-account-menu .nd-menu-button")!.getAttribute("aria-label")).toBe("g2 の操作");
    expect([...menuOf(rows()[0]!).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["ログインし直す", "削除"]);
  });

  // 現状固定（#1393 のリファクタリングの前の出力）: アカウントを送らない前の版の行は、使用率を 2 列にまとめ、名前を押すとメールと組織だけを開く
  it("アカウントを送らない前の版の Claude の行は、使用率を 2 列にまとめ、開くとメールと組織だけを出す", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY }) }) }), at: "/me/machines?item=auth" });
    const row = () => panel(host)?.querySelector<HTMLElement>('[data-part="ndf-auth-account"]');
    await until(() => expect(row()).toBeTruthy());
    const line = row()!.querySelector<HTMLTableRowElement>("tr.nd-account-line")!;
    expect([...line.cells].map((c) => [c.colSpan, c.textContent])).toEqual([
      [1, "mainmain"],
      [1, "—"],
      [1, "✓設定済み"],
      [2, "使用率 42%"],
      [1, "固定していない"],
      [1, "⋯"],
    ]);
    click(row()!.querySelector<HTMLButtonElement>(".nd-account-open")!);
    const more = row()!.querySelector('[data-part="ndf-auth-account-more"]')!;
    expect([...more.querySelectorAll("dl > div")].map((d) => `${d.querySelector("dt")!.textContent}=${d.querySelector("dd")!.textContent}`)).toEqual(["メール=—", "組織=—"]);
  });

  it("使用率を読めなかった Claude アカウントは、理由を出す（#1238）", async () => {
    const unreadable = { kind: "oauth", email: "ops@example.com", org_name: null, state: "unreadable", percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, pinned: false, fetched_at: null, error: "timeout" };
    const statuses = [READY[0], { kind: "claude", name: "main", state: "ready", usage_percent: null, resets_at: null, account: unreadable }];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses }) }) }), at: "/me/machines?item=auth" });
    const row = () => panel(host)?.querySelector<HTMLElement>('[data-part="ndf-auth-account"]');
    await until(() => expect(row()).not.toBeNull());
    expect(row()!.getAttribute("data-account-state")).toBe("unreadable");
    expect(row()!.querySelector("tr.nd-account-line")!.textContent).toContain("使用率を取れなかった");
    // 理由は、その行の下に表の幅いっぱいの 1 行で出す
    const error = row()!.querySelector<HTMLTableCellElement>('[data-part="ndf-auth-account-error"] > td')!;
    expect(error.textContent).toBe("読めなかった理由: timeout");
    expect(error.colSpan).toBe(7);
  });

  it("ほかの PC だけにある認証を「使わない」にでき、「使う」に戻せる。GitHub には出さない（#896）", async () => {
    const HOME = MACHINE.replace(/.$/, (last) => (last === "9" ? "8" : "9"));
    const readyOf = (kind: string, name: string | null = null) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null });
    let unused: Row[] = [];
    const { host, calls } = machinesScreen({
      handler: machinesHandler([machineRow(), machineRow({ machine_id: HOME, name: "home" })], {
        "ndf_auths.get": (item) => ({ ok: true, item: item["machine_id"] === HOME ? auths({ machine_id: HOME, statuses: [readyOf("github"), readyOf("claude", "sub")] }) : auths({ statuses: READY.slice(1), unused }) }),
        "ndf_auths.update": (item) => {
          unused = item["unused"] === true ? [{ kind: item["kind"], name: item["name"] ?? null }] : [];
          return { ok: true, item: { machine_id: MACHINE, unused } };
        },
      }),
      at: `/me/machines?item=auth&machine=${MACHINE}`,
    });
    const sub = () => panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-account"][data-name="sub"]')!;
    await until(() => expect(sub()).not.toBeNull());
    // GitHub は足りなくても出さず、ほかの PC で使っていない Codex にも出さない
    expect(buttonNamed(panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-github"]')!, "このPCでは使わない")).toBeUndefined();
    expect(buttonNamed(panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-codex"]')!, "このPCでは使わない")).toBeUndefined();
    click(buttonNamed(menuOf(sub()), "このPCでは使わない"));
    await until(() => expect(sub().getAttribute("data-state")).toBe("unused"));
    expect(calls.find((c) => c.name === "ndf_auths.update")?.item).toEqual({ machine_id: MACHINE, kind: "claude", name: "sub", unused: true });
    expect([...menuOf(sub()).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["使う"]);
    click(buttonNamed(menuOf(sub()), "使う"));
    await until(() => expect(sub().getAttribute("data-state")).toBe("unset"));
  });

  it("「使わない」にした認証の再ログインは求めない（#896）", async () => {
    const statuses = [...READY, { kind: "claude", name: "sub", state: "relogin", usage_percent: null, resets_at: null }];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses, unused: [{ kind: "claude", name: "sub" }] }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-name="sub"]')?.getAttribute("data-state")).toBe("unused"));
    expect(host.textContent).not.toContain("再ログイン");
    expect(host.textContent).not.toContain("要対応");
  });

  it("PC で使っている Claude アカウントも、ここで 1 回ログインすれば使えると伝え、両方でのログインを止めない（#701）", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths() }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)).not.toBeNull());
    const text = panel(host)!.querySelector('[data-part="ndf-auth-claude"]')!.textContent;
    // 文言の出典: i18n/messages/ja/settings/machines.json の settings.machines.auth.separateLogin
    expect(text).toContain("PC で使っている Claude アカウントも、ここで 1 回ログインすれば使えます。PC のログインはそのまま使えます。");
    expect(text).not.toContain("両方でログインしないでください");
  });

  it("必須の認証がそろえば設定済みになり、Claude アカウントを名前を付けて足せる", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY }) }), "ndf_auth_logins.create": () => ({ ok: true, item: { login_id: LOGIN, state: "requested" } }) }), at: "/me/machines?item=auth" });
    await until(() => expect(host.textContent).toContain("GitHub ・ Claude アカウント 1 件"));
    // 名前の入力は、Claude アカウントの並びの最後の行で、押したときにその場に開き、入力欄へフォーカスが移る
    const add = panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-claude"] [data-part="ndf-auth-add"]')!;
    expect(add.querySelector("input")).toBeNull();
    click(buttonNamed(add, "Claude アカウントを追加"));
    expect(document.activeElement).toBe(add.querySelector("input"));
    typeInto(add.querySelector("input"), "sub");
    click(buttonNamed(add.querySelector("form")!, "追加"));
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
    // 「登録」と「キャンセル」は同じ行に並べる
    expect([...host.querySelectorAll('[data-part="ndf-auth-login"] > .nd-auth-actions button')].map((e) => e.textContent)).toEqual(["登録", "キャンセル"]);
    const code = host.querySelector<HTMLInputElement>('[data-part="ndf-auth-login"] input')!;
    typeInto(code, PLAIN);
    // 見せたまま送っても、送った後は伏せた空の欄に戻る
    click(host.querySelector(".nd-secret-input > button"));
    expect(code.type).toBe("text");
    click(buttonNamed(host.querySelector<HTMLElement>('[data-part="ndf-auth-login"]')!, "登録"));
    await until(() => expect(calls.find((c) => c.name === "ndf_auth_logins.code")).toBeDefined());
    expect([code.type, code.value]).toEqual(["password", ""]);
    const sent = calls.find((c) => c.name === "ndf_auth_logins.code")!.item;
    expect(sent).toMatchObject({ machine_id: MACHINE, login_id: LOGIN });
    expect(JSON.stringify(calls)).not.toContain(PLAIN);
    expect(await key.open(sent["sealed"] as never)).toBe(PLAIN);
  });

  it("認証コードとログインの URL とコードを、ページの URL・端末の写し・端末の保存先・ログに残さない（#668）", async () => {
    const { createOpeningKey } = await import("@nd-factory/core/sealed-code");
    const key = await createOpeningKey();
    const logged: unknown[][] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args)));
    const written: unknown[] = [];
    const device = {
      ...deviceOf(),
      apply: async (_t: unknown, read: { snapshots: unknown[] }, _p: unknown, show: () => void) => (written.push(...read.snapshots), show(), "shown"),
      records: { claim: async (write: unknown) => (written.push(write), { kind: "created" }), update: async (...write: unknown[]) => void written.push(write), remove: async () => {} },
    } as unknown as ScreenDevice;
    const logins = [login({ public_key: key.publicKey }), login({ login_id: LOGIN.replace(/1$/, "3"), kind: "github", name: null, user_code: "ABCD-1234", url: "https://github.com/login/device" })];
    const { host, calls } = machinesScreen({
      device,
      handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ logins }) }), "ndf_auth_logins.code": () => ({ ok: true, item: { login_id: LOGIN, state: "sent" } }) }),
      at: "/me/machines?item=auth",
    });
    await until(() => expect(host.querySelector('[data-part="ndf-auth-user-code"]')).not.toBeNull());
    const claude = host.querySelector<HTMLElement>('[data-part="ndf-auth-account"] [data-part="ndf-auth-login"]')!;
    typeInto(claude.querySelector("input"), PLAIN);
    click(buttonNamed(claude, "登録"));
    await until(() => expect(calls.some((c) => c.name === "ndf_auth_logins.code")).toBe(true));
    await until(() => expect(written.some((w) => (w as Row)["kind"] === "own-machines")).toBe(true));
    const sealed = calls.find((c) => c.name === "ndf_auth_logins.code")!.item["sealed"] as Row;
    const kept = JSON.stringify({ url, written, logged, storage: { ...window.localStorage, ...window.sessionStorage } });
    for (const spy of spies) spy.mockRestore();
    for (const secret of [PLAIN, "ABCD-1234", "claude.example.com", ...Object.values(sealed).map(String)]) expect(kept).not.toContain(secret);
  });

  it("デバイスの形のログインはコードと許可の画面を出し、失敗したログインは理由とやり直しを出す", async () => {
    const logins = [login({ kind: "github", name: null, user_code: "ABCD-1234", url: "https://github.com/login/device" }), login({ login_id: `aul_01935b4e-7c2a-7d10-8f3e-00000000e802`, state: "failed", problem: "rejected", url: null })];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: [{ kind: "claude", name: "main", state: "relogin", usage_percent: null, resets_at: null }], logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(host.querySelector('[data-part="ndf-auth-user-code"]')?.textContent).toBe("ABCD-1234"));
    expect(buttonNamed(host, "コードをコピーして許可の画面を開く")).toBeDefined();
    expect(panel(host)!.textContent).toContain("認証コードが違うか、期限が切れています");
    expect(buttonNamed(menuOf(panel(host)!.querySelector('[data-part="ndf-auth-account"]')!), "ログインし直す")).toBeDefined();
  });

  it.each([
    ["決まった行き先なら、コードを写して確認を出さずに開く", "https://github.com/login/device", true],
    ["一覧のホストに後ろの文字が付いた行き先では、今と同じ確認を出す", "https://github.com.example.com/login/device", false],
    ["一覧のホストの下位のドメインでは、今と同じ確認を出す", "https://gist.github.com/login/device", false],
  ])("「コードをコピーして許可の画面を開く」は、%s（#1543）", async (_, url, direct) => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => void copied.push(text) }, configurable: true });
    const logins = [login({ kind: "github", name: null, user_code: "ABCD-1234", url })];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(buttonNamed(host, "コードをコピーして許可の画面を開く")).toBeDefined());
    click(buttonNamed(host, "コードをコピーして許可の画面を開く"));
    await until(() => expect(copied).toEqual(["ABCD-1234"]));
    if (direct) {
      expect(opened).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
      expect(dialog()).toBeNull();
    } else {
      expect(opened).not.toHaveBeenCalled();
      expect(dialog()!.textContent).toContain(url);
    }
    opened.mockRestore();
  });

  it("認証を外す影響（動いているセッションの数）を押す前に行の中に書き、押すと確認を出さずに、その認証だけを外す指示を送る（#1543）", async () => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY, running_sessions: 2 }) }), "ndf_auths.delete": () => ({ ok: true, item: { login_id: LOGIN, state: "requested" } }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-account"]')).not.toBeNull());
    // 未設定の認証には、外すボタンも影響も出さない
    expect(buttonNamed(panel(host)!.querySelector('[data-part="ndf-auth-codex"]')!, "削除")).toBeUndefined();
    expect(panel(host)!.querySelector('[data-part="ndf-auth-codex"] [data-part="ndf-auth-removal-impact"]')).toBeNull();
    expect(panel(host)!.querySelector('[data-part="ndf-auth-github"] [data-part="ndf-auth-removal-impact"]')?.textContent).toContain("セッションが 2 件動いています");
    expect(panel(host)!.querySelector('[data-part="ndf-auth-claude"] > [data-part="ndf-auth-removal-impact"]')?.textContent).toContain("セッションが 2 件動いています");
    click(buttonNamed(menuOf(panel(host)!.querySelector('[data-part="ndf-auth-account"]')!), "削除"));
    expect(dialog()).toBeNull();
    await until(() => expect(calls.find((c) => c.name === "ndf_auths.delete")?.item).toMatchObject({ machine_id: MACHINE, kind: "claude", name: "main" }));
  });

  it("動いているセッションが無ければ、外す影響を書かない", async () => {
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY, running_sessions: 0 }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-account"]')).not.toBeNull());
    expect(panel(host)!.querySelector('[data-part="ndf-auth-removal-impact"]')).toBeNull();
  });

  describe("待っている間の印（#691）", () => {
    const at = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
    const github = (over: Row) => login({ kind: "github", name: null, state: "requested", url: null, phase: null, build_steps: null, image_started_at: null, phase_reported_at: null, created_at: at(1), ...over });
    const opened = (logins: Row[], more: Record<string, (item: Row) => unknown> = {}) =>
      machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY, logins }) }), ...more }), at: "/me/machines?item=auth" });
    const working = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="ndf-auth-login"] [data-part="working"]');

    it("段階は、受け取り・準備の知らせ・コード・確かめの順に決まり、60 秒応答が無ければ応答が無いとする", () => {
      const base = { state: "requested", phase: null, created_at: at(0), phase_reported_at: null } as const;
      expect(loginStage(base, NOW + 59_000)).toBe("connecting");
      expect(loginStage(base, NOW + 60_000)).toBe("noResponse");
      expect(loginStage({ ...base, phase: "image", phase_reported_at: at(-600) }, NOW + 610_000)).toBe("image");
      expect(loginStage({ ...base, phase: "image", phase_reported_at: at(0) }, NOW + 60_000)).toBe("noResponse");
      expect(loginStage({ ...base, phase: "starting", phase_reported_at: at(0) }, NOW)).toBe("starting");
      expect(loginStage({ ...base, state: "waiting" }, NOW + 3_600_000)).toBe("code");
      expect(loginStage({ ...base, state: "received" }, NOW)).toBe("checking");
    });

    it("PC が受け取る前は回る印と「PC に接続しています」を、項目の行には「準備中」を出す", async () => {
      const { host } = opened([github({})]);
      await until(() => expect(working(host)?.textContent).toContain("PC に接続しています"));
      expect(working(host)?.getAttribute("data-indicator")).toBe("spinner");
      expect(working(host)?.querySelector('[role="status"]')?.textContent).toBe("PC に接続しています");
      expect(panel(host)!.querySelector('[data-part="ndf-auth-github"]')?.textContent).toContain("準備中");
    });

    it("初回の準備は、段の数のバーと経過時間と一文を出す。段の数が分からなければ回る印と経過時間を出す", async () => {
      const { host } = opened([github({ phase: "image", build_steps: { step: 3, total: 8 }, image_started_at: at(95), phase_reported_at: at(5) })]);
      await until(() => expect(working(host)?.textContent).toContain("初回の準備をしています。数分かかります（2 回目からは不要です）"));
      const bar = working(host)!.querySelector("progress")!;
      expect([bar.value, bar.max]).toEqual([3, 8]);
      expect(working(host)!.textContent).toContain("3 / 8 段");
      expect(working(host)!.textContent).toContain("経過 1 分 35 秒");
      unmountAll();
      const unknown = opened([github({ phase: "image", image_started_at: at(10), phase_reported_at: at(5) })]).host;
      await until(() => expect(working(unknown)?.getAttribute("data-indicator")).toBe("spinner"));
      expect(working(unknown)!.querySelector("progress")).toBeNull();
      expect(working(unknown)!.textContent).toContain("経過 0 分 10 秒");
    });

    it("用意が済むと「ログインを準備しています」、コードが出たらその下に許可を待つ印、許可の後は確かめている印を出す", async () => {
      const { host } = opened([github({ phase: "starting", phase_reported_at: at(1) })]);
      await until(() => expect(working(host)?.textContent).toContain("ログインを準備しています"));
      unmountAll();
      const code = opened([github({ state: "waiting", user_code: "ABCD-1234", url: "https://github.com/login/device" })]).host;
      await until(() => expect(working(code)?.textContent).toContain("GitHub での許可を待っています"));
      expect(buttonNamed(code, "許可の画面を開く")).toBeDefined();
      unmountAll();
      const checking = opened([login({ state: "received", url: null })]).host;
      await until(() => expect(working(checking)?.textContent).toContain("PC が設定を確認しています"));
    });

    it("PC から 60 秒応答が無ければ、確かめることと「やり直す」を出し、押すと取り消してから始め直す", async () => {
      const { host, calls } = opened([github({ created_at: at(61) })], {
        "ndf_auth_logins.cancel": () => ({ ok: true, item: { login_id: LOGIN, state: "failed" } }),
        "ndf_auth_logins.create": () => ({ ok: true, item: { login_id: LOGIN, state: "requested" } }),
      });
      await until(() => expect(host.querySelector('[data-part="ndf-auth-no-response"]')).not.toBeNull());
      const alert = host.querySelector<HTMLElement>('[data-part="ndf-auth-no-response"]')!;
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toContain("PC から応答がありません");
      expect(alert.textContent).toContain("起動しているか");
      click(buttonNamed(alert, "やり直す"));
      await until(() => expect(calls.find((c) => c.name === "ndf_auth_logins.create")?.item).toMatchObject({ machine_id: MACHINE, kind: "github" }));
      expect(calls.findIndex((c) => c.name === "ndf_auth_logins.cancel")).toBeLessThan(calls.findIndex((c) => c.name === "ndf_auth_logins.create"));
    });

    it("初回の準備の失敗は、ログインの失敗にまとめず理由と直し方を出す。済んだら設定済みの印を出し、処理中の印を消す", async () => {
      const { host } = opened([github({ state: "failed", problem: "image_failed" })]);
      await until(() => expect(panel(host)?.textContent).toContain("初回の準備"));
      expect(panel(host)!.textContent).toContain("Docker が動いているか");
      expect(panel(host)!.textContent).not.toContain("ログインを進められませんでした");
      unmountAll();
      const done = opened([github({ state: "succeeded" })]).host;
      await until(() => expect(panel(done)?.querySelector('[data-part="ndf-auth-github"]')?.textContent).toContain("✓設定済み"));
      expect(panel(done)!.querySelector('[data-part="working"]')).toBeNull();
    });

    it("認証を外している間も、同じ処理中の印を出す", async () => {
      const { host } = opened([github({ removal: true })]);
      await until(() => expect(host.querySelector('[data-part="ndf-auth-removal"] [data-part="working"]')?.textContent).toContain("GitHub"));
    });
  });

  it("Claude アカウントと GitHub のログインが成功すると、どの行にも「設定済み」は 1 つだけ出て、成功は読み上げに伝わる（#711）", async () => {
    const logins = [login({ state: "succeeded", url: null }), login({ login_id: LOGIN.replace(/1$/, "2"), kind: "github", name: null, state: "succeeded", url: null })];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY, logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-account"]')).not.toBeNull());
    for (const row of [panel(host)!.querySelector('[data-part="ndf-auth-account"]')!, panel(host)!.querySelector('[data-part="ndf-auth-github"]')!]) {
      expect(row.textContent!.split("設定済み")).toHaveLength(2);
      const status = row.querySelector<HTMLElement>('[role="status"]');
      // 文言の出典: i18n/messages/ja/settings/machines.json の settings.machines.auth.succeeded
      expect(status?.textContent).toBe("ログインしました。");
      expect(status?.className).toBe("nd-visually-hidden");
    }
  });

  it("GitHub に workflow の権限が無ければ、設定済みのまま案内と「権限を追加」を出す（#781）", async () => {
    const statuses = [{ ...READY[0], workflow_missing: true }, READY[1]];
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses }) }), "ndf_auth_logins.create": () => ({ ok: true, item: { login_id: LOGIN, state: "requested" } }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-workflow-missing"]')).not.toBeNull());
    // 必須の認証はそろっている扱いのまま
    expect(host.textContent).toContain("GitHub ・ Claude アカウント 1 件");
    expect(host.textContent).not.toContain("要対応");
    click(buttonNamed(panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-github"]')!, "権限を追加"));
    await until(() => expect(calls.find((c) => c.name === "ndf_auth_logins.create")?.item).toMatchObject({ machine_id: MACHINE, kind: "github" }));
  });

  it("どの行も、状態のラベルは 1 つで、同じ働きのボタンは同じ名前にする（#712）", async () => {
    const statuses = [...READY, { kind: "claude", name: "sub", state: "relogin", usage_percent: null, resets_at: null }];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelectorAll('[data-part="ndf-auth-account"]')).toHaveLength(2));
    const rows = [...panel(host)!.querySelectorAll<HTMLElement>(".nd-auth-row:not([data-part='ndf-auth-add']), [data-part='ndf-auth-account']")];
    expect(rows.map((row) => row.getAttribute("data-part"))).toEqual(["ndf-auth-github", "ndf-auth-account", "ndf-auth-account", "ndf-auth-codex", "ndf-auth-kiro"]);
    const buttons = (row: HTMLElement) => [...(row.matches("tbody") ? menuOf(row) : row).querySelectorAll(".nd-auth-actions button, .nd-menu-item")].map((b) => b.textContent);
    // 文言の出典: i18n/messages/ja/settings/ の settings.states と settings.machines.auth の set・relogin・remove・reloginNeeded
    expect(rows.map((row) => [row.querySelectorAll(".nd-badge").length, row.querySelector(".nd-badge")!.textContent!.slice(1), buttons(row)])).toEqual([
      [1, "設定済み", ["ログインし直す", "削除"]],
      [1, "設定済み", ["ログインし直す", "削除"]],
      [1, "再ログインが必要", ["ログインし直す", "このPCでは使わない", "削除"]],
      [1, "未設定", ["設定する"]],
      [1, "未設定", ["設定する"]],
    ]);
    // Claude アカウントは見出しの下の表に 1 件 1 行で並び、追加の行が表の後に来る（#1319）
    const claude = panel(host)!.querySelector('[data-part="ndf-auth-claude"]')!;
    expect(claude.querySelector("h4")?.textContent).toBe("Claude アカウント");
    expect([...claude.querySelectorAll('[data-part="ndf-auth-account"], [data-part="ndf-auth-add"]')].map((e) => e.getAttribute("data-name") ?? e.getAttribute("data-part"))).toEqual(["main", "sub", "ndf-auth-add"]);
  });

  it("設定の途中は、その認証の行の下に出し、行の状態は処理中の 1 つだけにする。別の場所にカードを出さない（#712）", async () => {
    const logins = [
      login({ kind: "github", name: null, user_code: "ABCD-1234", url: "https://github.com/login/device" }),
      login({ login_id: LOGIN.replace(/1$/, "2"), name: "sub", state: "requested", url: null, phase: null, phase_reported_at: null, created_at: new Date(NOW).toISOString() }),
    ];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses: READY.slice(1), logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelectorAll('[data-part="ndf-auth-login"]')).toHaveLength(2));
    const github = panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-github"]')!;
    expect(github.querySelector('[data-part="ndf-auth-login"] [data-part="ndf-auth-user-code"]')?.textContent).toBe("ABCD-1234");
    expect(github.querySelector('[data-part="ndf-auth-login"]')?.getAttribute("aria-label")).toBe("GitHub");
    expect([...github.querySelectorAll(".nd-badge")].map((b) => b.textContent)).toEqual(["▶準備中"]);
    expect(github.querySelectorAll(".nd-auth-line > .nd-auth-actions button")).toHaveLength(0);
    // 追加の途中のアカウントも、Claude アカウントの並びに 1 行として出る
    const sub = panel(host)!.querySelector<HTMLElement>('[data-part="ndf-auth-account"][data-name="sub"]')!;
    expect(sub.querySelector('[data-part="ndf-auth-login"]')?.getAttribute("aria-label")).toBe("Claude アカウント sub");
    expect(sub.querySelector('[data-part="working"]')?.textContent).toContain("PC に接続しています");
    expect([...panel(host)!.querySelectorAll('[data-part="ndf-auth-login"]')].every((card) => card.closest(".nd-auth-row, [data-part='ndf-auth-account']") !== null)).toBe(true);
  });

  it("外した認証は未設定になり、外せなかったアカウントは理由を出す。外している間は取り消しを出さない", async () => {
    const removal = (n: number, over: Row) => login({ login_id: `aul_01935b4e-7c2a-7d10-8f3e-00000000e80${String(n)}`, removal: true, url: null, ...over });
    const logins = [removal(1, { kind: "codex", name: null, state: "succeeded" }), removal(2, { state: "failed", problem: "account_in_use" }), removal(3, { kind: "github", name: null, state: "requested" })];
    const statuses = [...READY, { kind: "codex", name: null, state: "unset", usage_percent: null, resets_at: null }];
    const { host } = machinesScreen({ handler: machinesHandler([machineRow()], { "ndf_auths.get": () => ({ ok: true, item: auths({ statuses, logins }) }) }), at: "/me/machines?item=auth" });
    await until(() => expect(panel(host)?.querySelector('[data-part="ndf-auth-removal"]')?.textContent).toContain("GitHub"));
    const codex = panel(host)!.querySelector('[data-part="ndf-auth-codex"]')!;
    expect(codex.textContent).toContain("未設定");
    expect(codex.textContent).toContain("認証を削除しました");
    expect(panel(host)!.querySelector('[data-part="ndf-auth-account"]')!.textContent).toContain("削除していません");
    expect(panel(host)!.querySelector('[data-part="ndf-auth-login"]')).toBeNull();
  });
});

describe("R19 の ndfコンテナとその他のコンテナ（#792・#793・#931・#956）", () => {
  const container = (name: string, state: string, source: Row | null = null, over: Row = {}): Row => ({ docker_container_id: name, name, source, state, requested: null, ...over });
  const listOfContainers = (items: Row[] | null, over: Row = {}) => () => list(items === null ? [] : [{ machine_id: MACHINE, items, reported_at: "2026-01-02T23:59:00.000Z", ...over }]);
  const opened = (items: Row[] | null, o: { machine?: Row; sessions?: Row[]; at?: string; list?: Row } = {}) =>
    machinesScreen({
      handler: machinesHandler([machineRow({ places: [], ...o.machine })], { "dev_containers.list": listOfContainers(items, o.list), "local_sessions.list": () => list(o.sessions ?? []) }),
      at: `/me/machines?item=${o.at ?? "dev-containers"}`,
    });
  const ndf = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-item="containers"]')!;
  const others = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-item="dev-containers"]')!;
  const head = (item: HTMLElement) => item.querySelector(".nd-settings-head")!.textContent;
  const row = (item: HTMLElement, name: string) => item.querySelector<HTMLElement>(`[data-dev-container="${name}"]`);
  const names = (item: HTMLElement) => [...item.querySelectorAll("[data-dev-container]")].map((li) => li.getAttribute("data-dev-container"));
  const placeRow = (over: Row = {}): Row => ({ container_id: "web-dev-1-a1b2c3", container_name: "web-dev-1", state: "running", last_seen_at: "2026-01-02T22:00:00.000Z", removed_at: null, ...over });
  const sessionIn = (id: string, name: string): Row => ({ ...containerSession(), container_id: id, place: { kind: "container", name } });

  it("送信と回答を許したマシンでは、まだ設定していないものだけを「その他のコンテナ」に、理由と一緒に並べる。表示できないものは、ボタンを押せない", async () => {
    const { host } = opened(
      [
        container("batch-dev-1", "not_installed", { kind: "compose", name: "batch" }),
        container("legacy-dev-1", "node_missing"),
        container("tools-dev-1", "stopped"),
        container("web-dev-1", "shown"),
        container("broken-dev-1", "install_failed"),
      ],
      { machine: { dev_container_input: true } },
    );
    await until(() => expect(names(others(host))).toEqual(["batch-dev-1", "legacy-dev-1", "tools-dev-1"]));
    const text = (name: string) => row(others(host), name)!.textContent;
    expect(text("batch-dev-1")).toContain("compose ・ batch ・ 起動中 ・ 会話は表示していません");
    expect(text("legacy-dev-1")).toContain("Node.js 24 以降");
    expect(text("tools-dev-1")).toContain("停止中 ・ 起動すると表示できます");
    expect(["batch-dev-1", "legacy-dev-1", "tools-dev-1"].map((name) => buttonNamed(row(others(host), name)!, "会話を表示する")?.disabled)).toEqual([false, true, true]);
    expect(names(ndf(host))).toEqual(["web-dev-1", "broken-dev-1"]);
    expect([head(ndf(host)), head(others(host))]).toEqual([expect.stringContaining("ndfコンテナ2 件 ・ うち自分で作成 2 件"), expect.stringContaining("その他のコンテナ3 件")]);
    expect(head(others(host))).not.toContain("表示のみ");
  });

  it("送信と回答を許していなければ、表示しているコンテナも「その他のコンテナ」に「会話を表示中（表示のみ）」と出し、「ndfコンテナ」に出さない", async () => {
    const PLACE = "web-dev-1-a1b2c3";
    const { host } = opened(
      [container("batch-dev-1", "not_installed"), container("web-dev-1", "shown", null, { container_id: PLACE }), container("broken-dev-1", "install_failed")],
      { machine: { places: [placeRow()] }, sessions: [sessionIn(PLACE, "web-dev-1")] },
    );
    await until(() => expect(names(others(host))).toEqual(["batch-dev-1", "web-dev-1", "broken-dev-1"]));
    expect(names(ndf(host))).toEqual([]);
    expect(ndf(host).querySelector(`[data-place="${PLACE}"]`)).toBeNull();
    expect(row(others(host), "web-dev-1")!.textContent).toContain("会話を表示中（表示のみ）");
    expect(row(others(host), "web-dev-1")!.textContent).toContain("会話 1 件を表示中");
    expect(row(others(host), "batch-dev-1")!.textContent).not.toContain("表示のみ");
    expect(head(others(host))).toContain("3 件 ・ うち表示のみ 2 件");
  });

  it("表示のみの行には、次にすること（送信と回答を許すコマンド）と「表示を終了する」を出し、「会話を表示する」は出さない", async () => {
    const { host } = opened([container("batch-dev-1", "not_installed"), container("web-dev-1", "shown", null, { container_id: "web-dev-1-a1b2c3" })]);
    await until(() => expect(row(others(host), "web-dev-1")).not.toBeNull());
    const viewOnly = row(others(host), "web-dev-1")!;
    expect(viewOnly.querySelector('[data-part="dev-container-input"]')!.textContent).toContain("次にすること");
    expect(viewOnly.querySelector('[data-part="dev-container-input"] pre')!.textContent).toContain("dev-containers input on");
    expect(viewOnly.querySelector('[data-part="run-on-machine"]')?.textContent).toContain("acme-pc");
    expect(buttonNamed(viewOnly, "表示を終了する")).toBeDefined();
    expect(buttonNamed(viewOnly, "会話を表示する")).toBeUndefined();
    // コマンドは、段 1 が済んだ行のそばだけに出す
    expect(row(others(host), "batch-dev-1")!.querySelector('[data-part="dev-container-input"]')).toBeNull();
    expect(others(host).querySelectorAll('[data-part="dev-container-input"]')).toHaveLength(1);
  });

  it.each([
    ["許す", true, ["web-dev-1"], []],
    ["やめる", false, [], ["web-dev-1"]],
  ])("PC で送信と回答を%sと、表示しているコンテナは%sの項目へ移る", async (_name, input, inNdf, inOthers) => {
    const { host } = opened([container("web-dev-1", "shown", null, { container_id: "web-dev-1-a1b2c3" })], { machine: { dev_container_input: input, places: [placeRow()] } });
    await until(() => expect(names(ndf(host)).length + names(others(host)).length).toBe(1));
    expect([names(ndf(host)), names(others(host))]).toEqual([inNdf, inOthers]);
    expect(ndf(host).querySelectorAll('[data-place="web-dev-1-a1b2c3"]')).toHaveLength(inNdf.length);
  });

  it("2 段で「ndfコンテナ」になることを、会話を読む段と送信と回答を許す段に分けて出す", async () => {
    const { host } = opened([]);
    await until(() => expect(others(host).textContent).toContain("次の 2 段で「ndfコンテナ」になり"));
    const [read, send] = others(host).querySelectorAll('[data-part="dev-container-steps"] > li');
    expect(read!.textContent).toContain("「会話を表示する」を押すと、中の Claude Code の会話を読めます");
    expect(read!.textContent).not.toContain("ndfコンテナ");
    expect(send!.textContent).toContain("dev-containers input on");
    expect(send!.textContent).toContain("「ndfコンテナ」になります");
    expect(others(host).textContent).toContain("nd-runtime dev-containers");
  });

  it.each(["containers", "dev-containers"])("PC が一覧を上限で切ったら、残りの数と全部を見る方法を出す。数が届かなければ、一覧だけを出す: %s（#3931）", async (at) => {
    const item = (host: HTMLElement) => (at === "containers" ? ndf(host) : others(host));
    const items = [container("batch-dev-1", "not_installed"), container("web-dev-1", "shown")];
    const open = async (list: Row) => {
      const { host } = opened(items, { at, list, machine: { dev_container_input: true } });
      await until(() => expect(names(item(host))).toEqual([at === "containers" ? "web-dev-1" : "batch-dev-1"]));
      return item(host).querySelector('[data-part="remaining"]')?.textContent;
    };
    expect(await open({ remaining: 3 })).toMatch(/ほかに 3 件.*docker ps --all/);
    expect(await open({})).toBeUndefined();
  });

  it("PC がセッションのコンテナの一覧を上限で切ったら、「ndfコンテナ」にだけ、残りの数と全部を見る方法を出す。数が届かなければ、一覧だけを出す（#3932）", async () => {
    const open = async (machine: Row) => {
      const { host } = opened([container("batch-dev-1", "not_installed"), container("web-dev-1", "shown")], { at: "containers", machine: { dev_container_input: true, ...machine } });
      await until(() => expect(names(ndf(host))).toEqual(["web-dev-1"]));
      return [ndf(host), others(host)].map((item) => item.querySelector('[data-part="remaining"]')?.textContent);
    };
    expect(await open({ session_containers_remaining: 2 })).toEqual([expect.stringMatching(/ほかに 2 件.*docker ps --all --filter label=dev\.nd-factory\.role=session/), undefined]);
    expect(await open({})).toEqual([undefined, undefined]);
  });

  it("まだ届いていない PC と、届いて 0 件の PC を、別の文で出す", async () => {
    const before = opened(null);
    await until(() => expect(others(before.host).textContent).toContain("PC から一覧がまだ届いていません"));
    const none = opened([]);
    await until(() => expect(others(none.host).textContent).toContain("Claude Code の入ったコンテナはありません"));
    expect(others(none.host).textContent).not.toContain("PC から一覧がまだ届いていません");
  });

  it("送信と回答を許したマシンで「会話を表示する」を押したコンテナは「ndfコンテナ」へ移り、「表示を終了する」で「その他のコンテナ」へ戻る", async () => {
    const ID = "a".repeat(64);
    const PLACE = "batch-dev-1-a1b2c3";
    let current = container("batch-dev-1", "not_installed", null, { docker_container_id: ID });
    const { host, calls } = machinesScreen({
      handler: machinesHandler([machineRow({ places: [], dev_container_input: true })], {
        "dev_containers.list": () => listOfContainers([current])(),
        // 前にも表示していたので、会話の置き場が残っている
        "local_sessions.list": () => list([sessionIn(PLACE, "batch-dev-1")]),
        // PC が表示を始めるのは押した後、やめるのは次のハートビートの後。どちらも、押してから済むまでは requested が付く
        "dev_containers.update": (sent) => {
          current = { ...current, requested: sent["show"] === true ? "show" : "hide" };
          return { ok: true, item: sent };
        },
      }),
      at: "/me/machines?item=dev-containers",
    });
    const sent = () => calls.filter((c) => c.name === "dev_containers.update").map((c) => c.item);
    await until(() => expect(names(others(host))).toEqual(["batch-dev-1"]));
    expect(ndf(host).querySelectorAll("[data-place]")).toHaveLength(0);
    click(buttonNamed(row(others(host), "batch-dev-1")!, "会話を表示する"));
    expect(row(others(host), "batch-dev-1")!.textContent).toContain("コンテナは再作成しません");
    click(buttonNamed(row(others(host), "batch-dev-1")!, "キャンセル"));
    expect(sent()).toEqual([]);
    click(buttonNamed(row(others(host), "batch-dev-1")!, "会話を表示する"));
    click(buttonNamed(row(others(host), "batch-dev-1")!, "表示する"));
    await until(() => expect(row(ndf(host), "batch-dev-1")?.textContent).toContain("準備しています"));
    expect(names(others(host))).toEqual([]);
    expect(others(host).textContent).toContain("「ndfコンテナ」に表示します");
    expect(row(ndf(host), "batch-dev-1")!.querySelectorAll("button")).toHaveLength(0);
    unmountAll();

    current = { ...current, state: "shown", container_id: PLACE, requested: null };
    const after = machinesScreen({
      handler: machinesHandler([machineRow({ places: [], dev_container_input: true })], {
        "dev_containers.list": () => listOfContainers([current])(),
        "local_sessions.list": () => list([sessionIn(PLACE, "batch-dev-1")]),
        "dev_containers.update": (item) => {
          current = { ...current, requested: "hide" };
          return { ok: true, item };
        },
      }),
      at: "/me/machines?item=containers",
    });
    await until(() => expect(row(ndf(after.host), "batch-dev-1")?.textContent).toContain("会話 1 件を表示中 ・ 送信できます"));
    expect(row(ndf(after.host), "batch-dev-1")!.getAttribute("data-place")).toBe(PLACE);
    click(buttonNamed(row(ndf(after.host), "batch-dev-1")!, "表示を終了する"));
    await until(() => expect(row(others(after.host), "batch-dev-1")?.textContent).toContain("表示を終了しています"));
    expect(ndf(after.host).querySelectorAll("li")).toHaveLength(0);
    expect([...sent(), ...after.calls.filter((c) => c.name === "dev_containers.update").map((c) => c.item)]).toEqual([
      { machine_id: MACHINE, docker_container_id: ID, show: true },
      { machine_id: MACHINE, docker_container_id: ID, show: false },
    ]);
  });

  it("「ndfコンテナ」に、新しいセッションごとのものと自分で作成したものを見分けて出す", async () => {
    const SES = "ses_01935b4e-7c2a-7d10-8f3e-000000000001";
    const { host } = opened([container("web-dev-1", "shown", null, { container_id: "web-dev-1-a1b2c3" })], { machine: { places: [placeRow()], dev_container_input: true }, sessions: [sessionIn(SES, "web-dev-1")], at: "containers" });
    await until(() => expect(names(ndf(host))).toEqual(["web-dev-1"]));
    const own = [...ndf(host).querySelectorAll("[data-place]")].map((li) => [li.getAttribute("data-place"), li.querySelector('[data-part="own-container"]') !== null]);
    expect(own).toEqual(expect.arrayContaining([[SES, false], ["web-dev-1-a1b2c3", true]]));
    expect(own).toHaveLength(2);
    expect(head(ndf(host))).toContain("2 件 ・ うち自分で作成 1 件");
  });

  it.each([
    ["表示を続けるもの", "stopped", ["web-dev-1"], []],
    ["表示をやめたもの", "removed", [], ["web-dev-1"]],
  ])("停止中のコンテナは、PC が置き場を知らせ続けているかで分ける: %s", async (_name, state, inNdf, inOthers) => {
    const { host } = opened([container("web-dev-1", "stopped")], { machine: { places: [placeRow({ state })], dev_container_input: true } });
    await until(() => expect(names(ndf(host)).length + names(others(host)).length).toBe(1));
    expect([names(ndf(host)), names(others(host))]).toEqual([inNdf, inOthers]);
    expect(ndf(host).querySelectorAll("[data-place]")).toHaveLength(inNdf.length);
  });

  it("PC で送信と回答を許していれば、送信できることと、止めるコマンドを出す（#794）", async () => {
    const { host } = opened([container("web-dev-1", "shown", null, { container_id: "web-dev-1-a1b2c3" })], { machine: { dev_container_input: true }, at: "containers" });
    await until(() => expect(row(ndf(host), "web-dev-1")?.textContent).toContain("送信できます"));
    const input = ndf(host).querySelector('[data-part="dev-container-input"]')!;
    expect(input.textContent).toContain("input off");
    expect(input.querySelectorAll("button")).toHaveLength(0);
    expect(others(host).textContent).toContain("許可済み");
    expect(others(host).querySelector('[data-part="dev-container-input"]')).toBeNull();
  });
});

describe("PC を休ませる・戻す（#1924）", () => {
  const LABEL = "acme-talk（acme/web）";
  const held = [{ machine_id: MACHINE, session_id: RESTED_SESSION, project_id: "prj_a", repository: "acme/web", name: "acme-talk", state: "running" }];
  const nextOf = (part: HTMLElement) => [...part.querySelectorAll('[data-part="reason-next"]')].map((step) => step.getAttribute("data-next"));
  const opened = async (machine: Row, over: Record<string, () => unknown> = {}) => {
    const { host, calls } = machinesScreen({ handler: machinesHandler([machineRow({ containers: "ready", stop: { supported: true, quit_supported: true, reported: null, wanted: null }, ...machine })], over), containers: held, at: "/me/machines?item=environment" });
    await until(() => expect(host.querySelector('[data-part="machine-stop"]')).not.toBeNull());
    const part = host.querySelector<HTMLElement>('[data-part="machine-stop"]')!;
    const sent = () => calls.filter(({ name }) => name === "machine_stops.create" || name === "machine_starts.create").map(({ name, item }) => [name, item["force"] ?? item["generation"]]);
    return { host, part, sent, calls };
  };
  const stopping = (progress: Parameters<typeof stopOf>[0] = {}) => ({ stop: stopOf({ mark: { phase: "stopping" }, ...progress }) });

  it("動いている PC は、確認を出さずに休ませる指示を送る", async () => {
    const { part, sent } = await opened({});
    expect(part.textContent).toContain("動いています");
    click(buttonNamed(part, "このPC を休ませる"));
    expect(document.querySelector("dialog[open]")).toBeNull();
    await until(() => expect(sent()).toEqual([["machine_stops.create", false]]));
  });

  it.each([["os", "動いています"], ["pc", "戻しています"]] as const)("起こすセッションを載せきれなかったら、残りの数と全部を見る方法を出す。数が届かなければ出さない: %s（#4047）", async (from, state) => {
    const open = async (over: object) => {
      const { stop } = { stop: stopOf({ mark: { phase: "starting", from } }) };
      const { part } = await opened({ stop: { ...stop, reported: { ...stop.reported, ...over } } });
      expect(part.textContent).toContain(state);
      return part.querySelector('[data-part="remaining"]')?.textContent;
    };
    expect(await open({ sessions_remaining: 2 })).toMatch(/ほかに 2 件.*docker ps --all --filter label=dev\.nd-factory\.role=session/);
    expect(await open({})).toBeUndefined();
  });

  it("止めている間は、段階・待っている Git の書き込み・残りの見込みと、失われうるものを出し、今すぐ止められる", async () => {
    const { part, sent } = await opened(stopping({ progress: { sessions: [{ session_id: RESTED_SESSION, step: "stop", git: "git push", commits: null }], failed: false } }));
    expect(part.querySelector('[aria-current="step"]')!.getAttribute("data-step")).toBe("stop");
    expect(part.querySelector('[data-part="rest-waiting"]')!.textContent).toContain(`${LABEL} の git push`);
    expect(part.querySelector('[data-part="rest-remaining"]')!.textContent).toContain("最長 12 分");
    expect(part.querySelector('[data-part="rest-now"]')!.textContent).toContain(`区切っていない工程: ${LABEL} の git push`);
    click(buttonNamed(part, "今すぐ止める"));
    await until(() => expect(sent()).toEqual([["machine_stops.create", true]]));
  });

  it("失われうるものに、区切っていない工程・直していない引継ぎ文書・push していないコミットの数を、ボタンの上に並べる", async () => {
    const { part } = await opened(stopping({ progress: { sessions: [{ session_id: RESTED_SESSION, step: "settle", git: null, commits: 2 }], failed: false } }));
    const now = part.querySelector('[data-part="rest-now"]')!;
    expect([...now.querySelectorAll("li")].map((li) => li.textContent)).toEqual([`区切っていない工程: ${LABEL}`, `直していない引継ぎ文書: ${LABEL}`, "push していないコミット: 2"]);
    expect(now.querySelector("ul")!.compareDocumentPosition(buttonNamed(part, "今すぐ止める")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("止め終えられなければ、もう一度休ませるボタンを出す", async () => {
    const failed = await opened(stopping({ progress: { sessions: [], failed: true } }));
    expect(buttonNamed(failed.part, "今すぐ止める")).toBeUndefined();
    click(buttonNamed(failed.part, "もう一度休ませる"));
    await until(() => expect(failed.sent()).toEqual([["machine_stops.create", false]]));
    unmountAll();
    const left = await opened({ stop: stopOf({ mark: { left: ["nd-session-1"] } }) });
    expect(left.part.textContent).toContain("止まらなかったコンテナがあります: nd-session-1");
    expect(buttonNamed(left.part, "もう一度休ませる")).toBeDefined();
  });

  it("休ませた PC には止めた時刻と「戻す」を出し、見えていた印の世代で戻す", async () => {
    const { host, part, sent } = await opened({ state: "offline", collector_state: "docker_unavailable", stop: stopOf() });
    expect(part.textContent).toMatch(/休止中（.*12:30.* から）/u);
    expect(part.textContent).toContain(LABEL);
    expect(host.querySelector('[data-notice="offline"], [data-notice="collector"]')).toBeNull();
    click(buttonNamed(part, "戻す"));
    await until(() => expect(sent()).toEqual([["machine_starts.create", 7]]));
  });

  it.each(["stop", "reserve_missing"])("休ませている間も、ディスクの満杯による停止と予備タンクが無いことの知らせは出す: %s", async (level) => {
    const { host } = await opened({ stop: stopOf(), reserve_missing: level === "reserve_missing", storage_alert: { level, acknowledged_at: null } });
    expect(host.querySelector('[data-part="machine-storage-notice"]')!.textContent).not.toBe("");
  });

  it("終了した PC には止めた時刻と PC で打つコマンドだけを出し、「戻す」を出さない", async () => {
    const { host, part } = await opened({ state: "offline", stop: stopOf({ mark: { kind: "quit" } }) });
    expect(part.textContent).toMatch(/終了しました（.*12:30.*）/u);
    expect(part.querySelector("pre")!.textContent).toBe("node nd-runtime.mjs start");
    expect(buttonNamed(part, "戻す")).toBeUndefined();
    expect(host.querySelector('[data-notice="offline"]')).toBeNull();
  });

  it("終了するボタンのそばに戻し方を出し、確認を出さずに終了する指示を送る", async () => {
    const { part, calls } = await opened({});
    expect(part.querySelector('[data-part="machine-quit"]')!.textContent).toContain("node nd-runtime.mjs start");
    click(buttonNamed(part, "nd-factory を終了する"));
    expect(document.querySelector("dialog[open]")).toBeNull();
    await until(() => expect(calls.find(({ name }) => name === "machine_stops.create")?.item).toMatchObject({ kind: "quit", force: false }));
  });

  it("終了する指示を受けられない版の PC には、休ませるだけを出して更新を案内する", async () => {
    const { part } = await opened({ stop: { supported: true, quit_supported: false, reported: null, wanted: null } });
    expect(buttonNamed(part, "このPC を休ませる")).toBeDefined();
    expect(buttonNamed(part, "nd-factory を終了する")).toBeUndefined();
    expect(part.textContent).toContain("更新すると");
    expect(nextOf(part)).toEqual(["update"]);
  });

  it("終了を終えられなかった PC には、終了したと出さずに、もう一度終了するを出す", async () => {
    const { part, calls } = await opened({ stop: stopOf({ mark: { kind: "quit", left: ["nd-session-1"] } }) });
    expect(part.textContent).toContain("止まらなかったコンテナがあります: nd-session-1");
    expect(part.textContent).not.toContain("終了しました");
    click(buttonNamed(part, "もう一度終了する"));
    await until(() => expect(calls.find(({ name }) => name === "machine_stops.create")?.item).toMatchObject({ kind: "quit" }));
  });

  it("指示を受けられない版の PC には、ボタンを出さずに更新を案内する", async () => {
    const { part } = await opened({ stop: { supported: false, quit_supported: false, reported: null, wanted: null } });
    expect(part.querySelectorAll("button")).toHaveLength(0);
    expect(part.textContent).toContain("更新すると");
    expect(nextOf(part)).toEqual(["update"]);
  });

  it("つながっていない PC に送った指示は、つながると始めることと、接続の確認へ進む一手を出す", async () => {
    const { part } = await opened({ state: "offline", stop: { supported: true, quit_supported: true, reported: null, wanted: { kind: "rest", force: false, at: "2026-01-02T00:00:00.000Z" } } });
    expect(part.textContent).toContain("PC に接続すると始めます");
    expect(nextOf(part)).toEqual(["connect"]);
  });

  it.each([
    ["このPC を休ませる", "runtime_outdated", "update"],
    ["nd-factory を終了する", "runtime_outdated", "update"],
  ])("「%s」を %s で断られたら、理由と次の一手を出し、同じ内容でもう一度押すまで送らない", async (name, reason, kind) => {
    const { part, sent } = await opened({}, { "machine_stops.create": () => ({ ok: false, status: 409, reason }) });
    click(buttonNamed(part, name));
    await until(() => expect(part.querySelector('[data-part="refusal-next"]')?.getAttribute("data-next")).toBe(kind));
    expect(part.querySelector('[role="alert"]')!.textContent).toContain("nd ランタイムが古い");
    expect(sent()).toHaveLength(1);
    click(buttonNamed(part, "同じ内容でもう一度"));
    await until(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toEqual(sent()[0]);
  });
});
