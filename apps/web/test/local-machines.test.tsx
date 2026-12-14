// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { LocalMachinesSection } from "../src/screens/local/local-machines.tsx";
import { useForgetRemovedMachines } from "../src/screens/local/session-cache.ts";
import { OrganizersView } from "../src/screens/organizers.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// R2 の「手元のマシン」のセクション（#399 の受け入れ条件 1・10・11・13）

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";

const reply = (first: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [first] as never }, retryAfter: null, date: null, owner: SESSION });
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

const io = (device: ScreenDevice | null = null): ScreenIo =>
  ({
    online: () => true,
    readTime: async () => null,
    device,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  }) as unknown as ScreenIo;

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
  paused: false,
  runtime_outdated: false,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  places: [],
  ...over,
});

const sessionRow = (over: Row = {}): Row => ({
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
  ...over,
});

const inContainer = (id: string, name: string, over: Row = {}): Row =>
  sessionRow({ container_id: id, place: { kind: "container", name }, place_state: "running", ...over });

function clientOf(machines: Row[], sessions: Row[], runs: Row[] = []) {
  const calls: string[] = [];
  const client = {
    call: async (name: string) => {
      calls.push(name);
      if (name === "machines.list") return reply(list(machines));
      if (name === "local_sessions.list") return reply(list(sessions));
      if (name === "local_runs.list") return reply(list(runs));
      return reply(list([]));
    },
  };
  return { client, calls };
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

const section = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="local-machines"]');

function show(machines: Row[], sessions: Row[], device: ScreenDevice | null = null) {
  const { client, calls } = clientOf(machines, sessions);
  const view = render(<LocalMachinesSection client={client as unknown as RouteClient<"R2">} io={io(device)} />);
  return { ...view, calls };
}

const placeHeadings = (host: HTMLElement) => [...host.querySelectorAll("[data-placement] h4")].map((h) => h.textContent);
const rowLinks = (host: HTMLElement) => [...host.querySelectorAll<HTMLAnchorElement>("[data-local-session] a")];

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("R2 の手元のマシン", () => {
  it("自分のマシンの下に「ホスト」と 2 つのコンテナの段を出し、段ごとにオーガナイザーとレーンの行を出して、行から R17 を開く", async () => {
    const { host } = show(
      [machineRow()],
      [
        sessionRow(),
        sessionRow({ session_id: "organizer-2", name: "acme-organizer-2" }),
        inContainer("dev-1-a1b2c3", "dev-1", { session_id: "lane-1", role: "conductor", name: "lane" }),
        inContainer("dev-2-d4e5f6", "dev-2", { session_id: "lane-1", role: "conductor", name: "lane" }),
      ],
    );
    await until(() => expect(rowLinks(host)).toHaveLength(4));
    expect(section(host)!.querySelector("h3")!.textContent).toContain("acme-pc");
    expect(placeHeadings(host)).toEqual(["ホスト", "dev-1", "dev-2"]);
    expect(rowLinks(host).map((a) => a.getAttribute("href"))).toEqual([
      `/m/${MACHINE}/c/host/sessions/organizer-1`,
      `/m/${MACHINE}/c/host/sessions/organizer-2`,
      `/m/${MACHINE}/c/dev-1-a1b2c3/sessions/lane-1`,
      `/m/${MACHINE}/c/dev-2-d4e5f6/sessions/lane-1`,
    ]);
    const lane = host.querySelector('[data-local-session="lane-1"]')!;
    expect(lane.textContent).toContain("手元");
    expect(lane.textContent).toContain("レーン");
    expect(section(host)!.textContent).toContain("コンテナの区別は表示のためのものです");
    expect(section(host)!.textContent).toContain("送らない設定（`ND_RUNTIME_NO_RELAY`）で起動した会話と、一時停止中に始まった会話はここに出ません");
  });

  it("2 台のマシンを並べ、同じ置き場と ID の会話も、それぞれのマシンの下から開ける（#403）", async () => {
    const { host } = show([machineRow(), machineRow({ machine_id: OTHER, name: "other-pc" })], [sessionRow(), sessionRow({ machine_id: OTHER })]);
    await until(() => expect(rowLinks(host)).toHaveLength(2));
    for (const [id, name] of [[MACHINE, "acme-pc"], [OTHER, "other-pc"]] as const) {
      const machine = host.querySelector<HTMLElement>(`[data-machine="${id}"]`)!;
      expect(machine.querySelector("h3")!.textContent).toContain(name);
      expect(rowLinks(machine).map((a) => a.getAttribute("href"))).toEqual([`/m/${id}/c/host/sessions/organizer-1`]);
    }
  });

  it("読み直した一覧からマシンが消えると、そのマシンの会話だけを端末のキャッシュから消す（#403）", async () => {
    const cleared: { targetId: string; value: unknown }[] = [];
    const device = {
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, read: { snapshots: { targetId: string; value: unknown }[] }) => (cleared.push(...read.snapshots), "shown"),
    } as unknown as ScreenDevice;
    const both = { machines: [machineRow(), machineRow({ machine_id: OTHER })], sessions: [sessionRow(), sessionRow({ machine_id: OTHER })] };
    const Probe = ({ listed }: { listed: typeof both | null }) => {
      useForgetRemovedMachines(device, listed as never);
      return null;
    };
    const view = render(<Probe listed={both} />);
    // 読めていない間は、消えたとみなさない
    view.rerender(<Probe listed={null} />);
    view.rerender(<Probe listed={{ ...both }} />);
    await act(async () => {});
    expect(cleared).toEqual([]);
    view.rerender(<Probe listed={{ machines: [machineRow()], sessions: [sessionRow()] }} />);
    await until(() => expect(cleared).toHaveLength(2));
    expect(cleared).toEqual([
      { kind: "local-sessions", targetId: `${OTHER}/host/organizer-1`, value: { session: null } },
      { kind: "local-messages", targetId: `${OTHER}/host/organizer-1`, value: { items: [], older: false } },
    ]);
  });

  it("ndf run で流している Issue ごとに、工程・PR・状態・費用を出し、止まったものは工程と理由を出す。操作する手段は無い", async () => {
    const run = (issue: number, over: Row): Row => ({ machine_id: MACHINE, repo: "acme-app", issue, step: "build", pr: null, state: "running", reason: null, usd: 0, updated_at: "2026-01-02T23:58:00.000Z", ...over });
    const { client } = clientOf(
      [machineRow(), machineRow({ machine_id: "mch_other", name: "other-pc" })],
      [],
      [run(101, {}), run(102, { state: "stopped", step: "check", pr: 110, reason: "2 回直しても通らない", usd: 3.15 }), run(103, { state: "done", step: "close", pr: 111, usd: 4.96 })],
    );
    const { host } = render(<LocalMachinesSection client={client as unknown as RouteClient<"R2">} io={io()} />);
    const machine = () => host.querySelector(`[data-machine="${MACHINE}"]`)!;
    await until(() => expect(machine().querySelectorAll("[data-run]")).toHaveLength(3));
    const text = (issue: number) => machine().querySelector(`[data-run="${issue}"]`)!.textContent!;
    for (const part of ["acme-app #101", "進行中", "工程: build", "PR はまだ無い"]) expect(text(101)).toContain(part);
    for (const part of ["止まった工程: check", "理由: 2 回直しても通らない", "PR #110", "3.15"]) expect(text(102)).toContain(part);
    for (const part of ["終わった", "工程: close", "PR #111", "4.96"]) expect(text(103)).toContain(part);
    expect(host.querySelector('[data-machine="mch_other"] [data-run]')).toBeNull();
    expect(machine().querySelectorAll('[data-part="local-runs"] :is(button, a, input, form)')).toHaveLength(0);
  });

  it("会話を返事待ち・作業中・待機中の順にバッジ付きで出し、終わったものは畳んで件数だけを、状態の分からないものは分けて出す", async () => {
    const at = new Date(NOW).toISOString();
    const inState = (kind: string) => sessionRow({ session_id: kind, state: { kind, at } });
    const { host } = show([machineRow()], [inState("ended"), sessionRow({ session_id: "old" }), inState("waiting"), inState("working"), inState("asking"), sessionRow({ session_id: "ended-2", state: { kind: "ended", at } })]);
    await until(() => expect(rowLinks(host)).toHaveLength(6));
    const idsIn = (scope: Element) => [...scope.querySelectorAll("[data-local-session]")].map((row) => row.getAttribute("data-local-session"));
    expect(idsIn(host)).toEqual(["asking", "working", "waiting", "old", "ended", "ended-2"]);
    const badge = (id: string) => host.querySelector(`[data-local-session="${id}"] .nd-badge`)!.textContent;
    expect(["asking", "working", "waiting", "ended"].map(badge)).toEqual(["◆返事待ち", "▶作業中", "◌待機中", "✓終わった"]);
    const ended = host.querySelector<HTMLDetailsElement>('[data-part="ended-sessions"]')!;
    expect([ended.open, ended.querySelector("summary")!.textContent, idsIn(ended)]).toEqual([false, "終わった会話 2 件", ["ended", "ended-2"]]);
    const unknown = host.querySelector('[data-part="unknown-sessions"]')!;
    expect([unknown.querySelector("h5")!.textContent, idsIn(unknown)]).toEqual(["状態が分からない会話", ["old"]]);
    expect(host.querySelector('[data-part="state-as-of"]')).toBeNull();
  });

  it("つながらないマシンの会話は、終わったと出さず、最後の状態と確かめた時刻を出す", async () => {
    const { host } = show([machineRow({ state: "offline" })], [sessionRow({ state: { kind: "working", at: "2026-01-02T20:00:00.000Z" } })]);
    await until(() => expect(rowLinks(host)).toHaveLength(1));
    const row = host.querySelector("[data-local-session]")!;
    expect(row.textContent).toContain("作業中");
    expect(row.querySelector('[data-part="state-as-of"]')!.textContent).toContain("状態を確かめた時刻");
    expect(row.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T20:00:00.000Z");
    expect(host.querySelector('[data-part="ended-sessions"]')).toBeNull();
  });

  it("自分のマシンが無ければ、セクションを出さない", async () => {
    const { host, calls } = show([], []);
    await until(() => expect(calls).toContain("local_sessions.list"));
    expect(section(host)).toBeNull();
  });

  it("会話の行が無いマシンには「まだ会話がありません」を出す", async () => {
    const { host } = show([machineRow()], []);
    await until(() => expect(section(host)?.textContent).toContain("まだ会話がありません"));
  });

  it("止まっているコンテナの段に「止まっている」のバッジと、最後に受けた時刻と読める日付を出す", async () => {
    const { host } = show([machineRow()], [inContainer("dev-1-a1b2c3", "dev-1", { place_state: "stopped", last_chunk_at: "2026-01-02T00:00:00.000Z" })]);
    await until(() => expect(host.querySelector("[data-placement]")).not.toBeNull());
    const place = host.querySelector("[data-placement]")!;
    expect(place.textContent).toContain("止まっている");
    expect(place.textContent).toContain("会話は 2026/02/01 まで読めます");
  });

  it("一時停止中・送る量の上限・nd ランタイムの更新・収集コンテナの文言を、マシンの見出しに出す", async () => {
    const { host } = show([machineRow({ paused: true, quota_state: "storage_full", runtime_outdated: true, min_runtime_version: "0.2.0", collector_state: "docker_unavailable" })], []);
    await until(() => expect(section(host)?.textContent).toContain("一時停止中です。手元で `nd-runtime resume` を打つと送り始めます"));
    const text = section(host)!.textContent!;
    expect(text).toContain("送る量の上限に達しています。手元の会話ログは残っているので、上限が戻ると続きから届きます");
    expect(text).toContain("nd ランタイムを更新してください（0.2.0 以上が要ります）。更新するまで会話は届きません");
    expect(text).toContain("コンテナの中の会話を集められません（Docker を使えません）。ホストの会話は届いています");
    // 版の文言から R14 の手順へ進める
    expect(section(host)!.querySelector('[data-notice="outdated"] a')!.getAttribute("href")).toBe("/me");
    expect(section(host)!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("一時停止中");
  });

  it("名前の無いラッパーの行は、端末のキャッシュの最後の人の発言を名前にし、無ければ起動の時刻にする", async () => {
    const line = (n: number, text: string) => JSON.stringify({ type: "user", gitBranch: "run/7", uuid: `u-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: text } });
    const bytes = new TextEncoder().encode(`${line(1, "最初の発言")}\n${line(2, "後の発言")}\n`);
    const tail = {
      items: [{ seq: 1, file_id: "0123456789abcdef-0", offset: 0, length: bytes.length, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: Buffer.from(bytes).toString("base64") }],
      older: false,
    };
    const device = {
      takeRejection: () => null,
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, showNow: () => void) => (showNow(), "shown"),
      readSnapshot: async (kind: string, targetId: string) =>
        kind === "local-messages" && targetId === `${MACHINE}/host/spoken` ? { kind: "value", value: tail, receivedAt: NOW, generation: 0 } : { kind: "none" },
      pendingOf: async () => null,
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = show([machineRow()], [sessionRow({ session_id: "spoken", name: "" }), sessionRow({ session_id: "silent", name: "", last_chunk_at: null })], device);
    await until(() => expect(rowLinks(host)[0]?.textContent).toBe("後の発言"));
    expect(rowLinks(host)[1]!.textContent).toMatch(/2026\/01\/02/);
    // ブランチは、端末のキャッシュの会話ログから出す。届いていなければ出さない
    expect([...host.querySelectorAll('[data-part="branch"]')].map((b) => b.textContent)).toEqual(["ブランチ: run/7"]);
  });

  it("R2 の画面は、サービスのオーガナイザーが無くても手元のマシンを出し、ほかの人（マシンが無い人）には出さない", async () => {
    const screen = (machines: Row[]) => {
      const { client } = clientOf(machines, [sessionRow()]);
      return render(
        <OrganizersView
          sections={{ local: true, service: true }}
          client={client as never}
          teamClient={client as never}
          io={io()}
          role="unknown"
          frame={{ counts: null, places: [], sprintsPath: null, projectTeams: new Map(), teams: [], role: () => "unknown" }}
          self={null}
          params={{}}
        />,
      );
    };
    const mine = screen([machineRow()]);
    await until(() => expect(section(mine.host)).not.toBeNull());
    expect(mine.host.textContent).toContain("オーガナイザーがありません");
    unmountAll();
    const other = screen([]);
    await until(() => expect(other.host.textContent).toContain("オーガナイザーがありません"));
    expect(section(other.host)).toBeNull();
  });
});
