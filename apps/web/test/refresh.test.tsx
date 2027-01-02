import { OPERATIONS } from "@nd-factory/contracts/operations";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFrameData } from "../src/app/App.tsx";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { ROUTE_OPERATIONS } from "../src/routes/route-operations.generated.ts";
import { useNdfAuths } from "../src/screens/me-ndf-auths.tsx";
import { usePollTargets, usePollWhile } from "../src/screens/shared/poll.ts";
import { announceWritten, onStaleReads, STALE_READS } from "../src/screens/shared/stale-reads.ts";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 書いた後の読み直しの表と、間隔ごとの読み直しの共通の部品（web-reload.md の「書いた後の読み直し」「間隔ごとの読み直し」。#1134）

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
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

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
const net = { online: true };
const io: ScreenIo = {
  online: () => net.online,
  readTime: async () => null,
  device,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
};

function clientOf(handler: (name: string, item: Row) => unknown) {
  const calls: string[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push(name);
      return reply([handler(name, items[0]!)]);
    },
  };
  return { client, calls };
}

const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      check();
      return;
    } catch {
      await wait(5);
    }
  }
  check();
}

afterEach(() => {
  unmountAll();
  net.online = true;
});

describe("書いた後の読み直しの表", () => {
  // フロントと枠のクライアントが呼べる操作
  const callable = new Set<string>([...Object.values(ROUTE_OPERATIONS).flat(), "teams.list", "projects.list"]);
  const ops = OPERATIONS.filter((op) => callable.has(op.name));

  it("呼べる書く操作のすべてに、読み直す対象を決めている。表の鍵は書く操作だけ", () => {
    const writes = ops.filter((op) => op.access === "write").map((op) => op.name).sort();
    expect(Object.keys(STALE_READS).sort()).toEqual(writes);
  });

  it("読み直す対象は、どれも呼べる読む操作", () => {
    const reads = new Set(ops.filter((op) => op.access === "read").map((op) => op.name));
    for (const [write, stale] of Object.entries(STALE_READS)) for (const read of stale) expect(reads.has(read), `${write} → ${read}`).toBe(true);
  });

  it("書く操作が済んだと知らせると、その操作で古くなる読み出しを持つ受け手だけを呼ぶ", () => {
    const projects = vi.fn();
    const secrets = vi.fn();
    const stops = [onStaleReads(["projects.list"], projects), onStaleReads(["secrets.list"], secrets)];
    announceWritten("projects.create");
    expect(projects).toHaveBeenCalledTimes(1);
    expect(secrets).not.toHaveBeenCalled();
    stops.forEach((stop) => stop());
    announceWritten("projects.create");
    expect(projects).toHaveBeenCalledTimes(1);
  });

  it("プロジェクトを作ったら、枠の一覧（teams.list・projects.list）を読み直す（#970）", async () => {
    const rows: Row[] = [];
    const { client, calls } = clientOf((name) => list(name === "projects.list" ? rows : []));
    const shown: string[] = [];
    function Frame() {
      const source = useFrameData(client as unknown as RouteClient<"frame">, false, true);
      shown.push((source.projects ?? []).map((p) => p["name"]).join(","));
      return null;
    }
    render(<Frame />);
    await until(() => expect(calls.filter((n) => n === "projects.list")).toHaveLength(1));
    rows.push({ project_id: "prj_example", team_id: "team_example", name: "acme-new" });
    act(() => announceWritten("projects.create"));
    await until(() => expect(shown.at(-1)).toBe("acme-new"));
    expect(calls.filter((n) => n === "teams.list")).toHaveLength(2);
  });
});

describe("間隔ごとの読み直しの共通の部品", () => {
  it("条件が成り立つ間だけ読み直し、止まったらもう 1 回読んでから止める", async () => {
    const reload = vi.fn();
    function Poll({ active }: { active: boolean }) {
      usePollWhile(reload, active, 5, io);
      return null;
    }
    const view = render(<Poll active={false} />);
    await wait(30);
    expect(reload).not.toHaveBeenCalled();
    view.rerender(<Poll active />);
    await until(() => expect(reload.mock.calls.length).toBeGreaterThanOrEqual(2));
    const stopped = reload.mock.calls.length;
    view.rerender(<Poll active={false} />);
    // 止める条件が成り立った後の 1 回
    expect(reload).toHaveBeenCalledTimes(stopped + 1);
    await wait(30);
    expect(reload).toHaveBeenCalledTimes(stopped + 1);
  });

  it("つながっていない間は読まず、止めた後の 1 回も読まない", async () => {
    net.online = false;
    const reload = vi.fn();
    function Poll({ active }: { active: boolean }) {
      usePollWhile(reload, active, 5, io);
      return null;
    }
    const view = render(<Poll active />);
    await wait(30);
    view.rerender(<Poll active={false} />);
    await wait(10);
    expect(reload).not.toHaveBeenCalled();
  });

  it("対象ごとに読み、外れた対象だけをもう 1 回読む", async () => {
    const read = vi.fn<(targets: readonly string[]) => void>();
    function Poll({ targets }: { targets: readonly string[] }) {
      usePollTargets(read, targets, 5, io);
      return null;
    }
    const view = render(<Poll targets={["a", "b"]} />);
    await until(() => expect(read).toHaveBeenCalledWith(["a", "b"]));
    read.mockClear();
    view.rerender(<Poll targets={["a"]} />);
    await wait(0);
    expect(read.mock.calls[0]).toEqual([["b"]]);
    await until(() => expect(read).toHaveBeenCalledWith(["a"]));
    expect(read.mock.calls.filter(([t]) => t.includes("b"))).toHaveLength(1);
  });

  it("NDF の認証は、ログインの完了が新しい状態より先に届いても、止めた後の 1 回で新しい状態を出す", async () => {
    const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
    const open = { login_id: "aul_01935b4e-7c2a-7d10-8f3e-00000000e801", kind: "claude", name: "main", removal: false, state: "waiting", url: null, user_code: null, public_key: null, problem: null, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-01-03T00:10:00.000Z" };
    const ready = [{ kind: "claude", name: "main", state: "ready", usage_percent: null, resets_at: null }];
    const auths = (over: Row) => ({ ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [], ...over } });
    // 1 回目はログインの途中、2 回目は完了だけが届いて状態はまだ古い、3 回目から新しい状態
    const replies = [auths({ logins: [open] }), auths({}), auths({ statuses: ready })];
    let read = 0;
    const { client } = clientOf(() => replies[Math.min(read++, replies.length - 1)]);
    function Auths() {
      const { value } = useNdfAuths(client as unknown as RouteClient<"R19">, io, MACHINE, 5);
      return <output>{value === null ? "" : value.statuses.map((s) => s.state).join(",") || "unset"}</output>;
    }
    const view = render(<Auths />);
    await until(() => expect(view.host.textContent).toBe("ready"));
    expect(read).toBe(3);
  });
});
