import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { ApiReply, SessionOwner } from "../src/offline/api-transport.ts";
import { AUTHZ_GENERATION_KEY, generationStoreOf } from "../src/offline/authz-generation.ts";
import type { ReadTicket } from "../src/offline/sync.ts";
import {
  type AuthzGeneration,
  createAuthzGeneration,
  createMemoryHold,
  type ReadOptions,
  type ReadPart,
  type ReadSpec,
  type ReadState,
  toScreenRead,
  useScreenRead,
} from "../src/screens/shared/read.ts";
import { classifyRead, handleAuthReply, mergePage } from "../src/screens/shared/reply-verdict.ts";
import type { RouteId } from "../src/routes/route-table.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// フロントの読み出し。写しを先に出し、読み直した結果をそろえ方の判定に通してから出す。失効の後に届いた応答・
// 別のセッションの応答・世代の進んだ値を描かない

afterEach(unmountAll);

// jsdom は Web Locks を持たない。このテストのタブは 1 つなので、錠はすぐ取れるものにする
if (!("locks" in navigator)) {
  Object.defineProperty(navigator, "locks", {
    value: { request: (_name: string, _options: unknown, fn: (lock: unknown) => unknown) => Promise.resolve(fn({})) },
  });
}

const settle = () => act(async () => {});

const OWNER: SessionOwner = { userId: "usr_example-a", fingerprint: "fp-a" };
const OTHER: SessionOwner = { userId: "usr_example-b", fingerprint: "fp-b" };

type Handler = (name: string, items: readonly unknown[]) => Promise<ApiReply> | ApiReply;

function clientOf<R extends RouteId>(handler: Handler) {
  const calls: { name: string; items: readonly unknown[] }[] = [];
  const client = {
    call: async (name: string, items: readonly unknown[]) => {
      calls.push({ name, items });
      return handler(name, items);
    },
  } as unknown as RouteClient<R>;
  return { client, calls };
}

const ok = (results: unknown[], owner = OWNER): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner,
});
const fail = (status: number, reason: string, retryAfter: string | null = null): ApiReply => ({
  kind: "response",
  status,
  result: { ok: false, status, reason },
  retryAfter,
  date: null,
  owner: OWNER,
});
const list = (items: unknown[], next_cursor: string | null = null) => ({ ok: true, items, next_cursor });
const one = (item: unknown) => ({ ok: true, item });
const missing = { ok: false, status: 404, reason: "not_found" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// 失効の世代の作り物。storage を Map で持ち、確かめの間隔を手で進める
function generationOf(initial: string | null = null) {
  const storage = new Map<string, string>();
  if (initial !== null) storage.set(AUTHZ_GENERATION_KEY, initial);
  let poll: (() => void) | null = null;
  const events = new Map<string, Set<(e: Event) => void>>();
  const on = (type: string, fn: (e: Event) => void) => {
    const set = events.get(type) ?? new Set();
    set.add(fn);
    events.set(type, set);
  };
  const off = (type: string, fn: (e: Event) => void) => events.get(type)?.delete(fn);
  const target = { addEventListener: on, removeEventListener: off } as unknown as Window;
  const doc = { visibilityState: "visible", addEventListener: on, removeEventListener: off } as unknown as Document;
  const generation = createAuthzGeneration({
    store: generationStoreOf(() => ({
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    })),
    window: target,
    document: doc,
    timers: { setInterval: (fn) => ((poll = fn), 1), clearInterval: () => (poll = null) },
  });
  return {
    generation,
    storage,
    doc,
    // 別のタブが世代を進めた。storage イベントは届けない
    bumpElsewhere: () => storage.set(AUTHZ_GENERATION_KEY, String(Number(storage.get(AUTHZ_GENERATION_KEY) ?? "0") + 1)),
    tick: () => act(() => poll?.()),
    fire: (type: string) => act(() => events.get(type)?.forEach((fn) => fn({ key: AUTHZ_GENERATION_KEY } as unknown as Event))),
  };
}

// 端末のデータの口の作り物。写しは Map に持ち、失効したプロジェクトの応答は apply が退けて写しにも置かない
function deviceOf(generation: AuthzGeneration) {
  const snapshots = new Map<string, { value: unknown; seq: number }>();
  const revoked = new Set<string>();
  const listeners = new Set<() => void>();
  let seq = 0;
  const applied: unknown[] = [];
  const device: ScreenDevice = {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    begin: async () => ({ fetchSeq: ++seq, generation: generation.read(), owner: OWNER }),
    async apply(ticket: ReadTicket, read, targets, show) {
      applied.push(read);
      const blocked = targets.some((t) => "project" in t && revoked.has(t.project));
      for (const s of read.snapshots) {
        const key = `${s.kind}/${s.targetId}`;
        const found = snapshots.get(key);
        if (blocked) continue;
        if (found !== undefined && found.seq > ticket.fetchSeq) return "dropped";
        snapshots.set(key, { value: s.value, seq: ticket.fetchSeq });
      }
      if (blocked) return "held";
      show();
      return "shown";
    },
    deny: async () => "held",
    async readSnapshot(kind, targetId) {
      const found = snapshots.get(`${kind}/${targetId}`);
      if (found === undefined) return { kind: "none" };
      return { kind: "value", value: found.value, receivedAt: 0, generation: generation.read() ?? 0 };
    },
    press: async () => null,
    withdraw: async () => "removed" as const,
    remember: async () => {},
    forgetOthers: async () => {},
    sent: async () => {},
    records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
    pending: async () => [],
    pendingOf: async () => null,
    takeRejection: () => null,
    watch: () => () => {},
  };
  return {
    device,
    snapshots,
    applied,
    // 別のタブが失効を書いた
    revoke: (project: string) => revoked.add(project),
    // そろえ方の読み直しで、プロジェクトがまだ見られると分かり保留を解いた
    release: (project: string) =>
      act(() => {
        revoked.delete(project);
        for (const listener of [...listeners]) listener();
      }),
  };
}

function ioOf(o: { device?: ScreenDevice | null; online?: boolean; current?: SessionOwner | null } = {}) {
  let online = o.online ?? true;
  let current = o.current === undefined ? OWNER : o.current;
  const auth = {
    current: () => current,
    isCurrent: async (owner: SessionOwner) => current !== null && owner.userId === current.userId && owner.fingerprint === current.fingerprint,
    refresh: vi.fn(async () => true),
    signin: vi.fn(async () => {}),
    sessionEnded: vi.fn(async () => {}),
  };
  const io: ScreenIo = {
    online: () => online,
    readTime: async () => null,
    device: o.device ?? null,
    auth,
    clock: { epochMs: () => Date.parse("2026-01-03T00:00:00.000Z") } as ScreenIo["clock"],
  };
  return { io, auth, setOnline: (v: boolean) => (online = v), switchTo: (owner: SessionOwner | null) => (current = owner) };
}

const APPROVAL_SPEC: ReadSpec<"R17", string> = {
  reads: [{ op: "approvals.get", item: { id: "apr_1" } }],
  snapshot: { kind: "approval", targetId: "apr_1" },
  projectId: "prj_1",
  returnTo: "/approvals/apr_1",
  select: (parts) => (parts["approvals.get"] as { name?: string } | undefined)?.name ?? "",
};

function Probe<R extends RouteId>(props: { spec: ReadSpec<R, string>; client: RouteClient<R>; io: ScreenIo; options: ReadOptions }) {
  const view = useScreenRead(props.spec, props.client, props.io, props.options);
  const kind: ReadState<string>["kind"] = view.kind;
  const text = "value" in view && view.value !== null ? view.value : "";
  const extra = view.kind === "rows" ? `${view.stale ? " stale" : ""}${view.failedAt !== null ? " failed" : ""}` : "";
  const unread = view.kind === "rows" && view.unreadProjects !== undefined ? ` unread=${view.unreadProjects}` : "";
  return (
    <p data-kind={kind}>
      {kind}:{text}
      {extra}
      {unread}
    </p>
  );
}

// 描いた DOM の文字の記録。一瞬でも出た値を見つける
const painted: string[] = [];
let observer: MutationObserver | null = null;
const watch = (host: HTMLElement) => {
  painted.length = 0;
  observer?.disconnect();
  observer = new MutationObserver(() => painted.push(host.textContent ?? ""));
  observer.observe(host, { subtree: true, childList: true, characterData: true });
};

const shownOf = (host: HTMLElement) => host.querySelector("p")?.textContent ?? "";

describe("useScreenRead（端末のデータあり）", () => {
  it("写しを先に出し、読み直しで置き換える", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    d.snapshots.set("approval/apr_1", { value: { project_id: "prj_1", name: "前の名前" }, seq: 0 });
    const reply = deferred<ApiReply>();
    const { client } = clientOf<"R17">(() => reply.promise);
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("rows:前の名前 stale");
    reply.resolve(ok([one({ project_id: "prj_1", name: "新しい名前" })]));
    await settle();
    expect(shownOf(host)).toBe("rows:新しい名前");
    expect(d.snapshots.get("approval/apr_1")?.value).toEqual({ project_id: "prj_1", name: "新しい名前" });
  });

  it("先に送った読み出しの 200 が失効の後に届いても、写しにも表示にも出ない", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const reply = deferred<ApiReply>();
    const { client } = clientOf<"R17">(() => reply.promise);
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("loading:");
    watch(host);
    // 応答を待つ間に、別のタブが失効を書いた
    d.revoke("prj_1");
    g.bumpElsewhere();
    reply.resolve(ok([one({ project_id: "prj_1", name: "外された資料" })]));
    await settle();
    expect(shownOf(host)).toBe("held:");
    expect(painted.join()).not.toContain("外された資料");
    expect(d.snapshots.has("approval/apr_1")).toBe(false);
  });

  it("世代の変化をまだ読めていなくても、apply が退けた応答は出さない", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const reply = deferred<ApiReply>();
    const { client } = clientOf<"R17">(() => reply.promise);
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    watch(host);
    // 見える対象の記録だけが先に変わった（世代の書き込みは判定の後）
    d.revoke("prj_1");
    reply.resolve(ok([one({ project_id: "prj_1", name: "外された資料" })]));
    await settle();
    expect(painted.join()).not.toContain("外された資料");
    expect(shownOf(host)).toBe("held:");
  });

  it("apply が保留にしたページは、そろえ方の読み直しで保留が解けると読み直して値を出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client, calls } = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "まだ見られる資料" })]));
    const { io } = ioOf({ device: d.device });
    d.revoke("prj_1");
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("held:");
    await d.release("prj_1");
    await settle();
    expect(calls).toHaveLength(2);
    expect(shownOf(host)).toBe("rows:まだ見られる資料");
  });

  it("既に描いた資料は、storage イベントが届かなくても確かめの間隔で DOM から消える", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client, calls } = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "承認資料" })]));
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("rows:承認資料");
    g.bumpElsewhere();
    g.tick();
    expect(shownOf(host)).toBe("held:");
    // 保留の表示を描いた後に確かめ直し、まだ見られるなら新しい世代で出し直す
    await settle();
    expect(calls).toHaveLength(2);
    expect(shownOf(host)).toBe("rows:承認資料");
  });

  it("localStorage の世代が壊れていると、プロジェクトに属する値を描かない。キーが無ければ世代 0 として描く", async () => {
    const broken = generationOf("not-a-number");
    const d1 = deviceOf(broken.generation);
    const c1 = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "資料" })]));
    const first = render(<Probe spec={APPROVAL_SPEC} client={c1.client} io={ioOf({ device: d1.device }).io} options={{ generation: broken.generation }} />);
    await settle();
    expect(first.host.textContent).not.toContain("資料");

    const fresh = generationOf();
    const d2 = deviceOf(fresh.generation);
    const c2 = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "資料" })]));
    const second = render(<Probe spec={APPROVAL_SPEC} client={c2.client} io={ioOf({ device: d2.device }).io} options={{ generation: fresh.generation }} />);
    await settle();
    expect(shownOf(second.host)).toBe("rows:資料");
  });

  it("新しい読み直しが反映した後に古い 200 が届くと、写しに残った新しい値を出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const replies = [deferred<ApiReply>(), deferred<ApiReply>()];
    let n = 0;
    const { client } = clientOf<"R17">(() => replies[n++]!.promise);
    const { io } = ioOf({ device: d.device });
    const spec = { ...APPROVAL_SPEC };
    const { host, rerender } = render(<Probe spec={spec} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    // 2 回目の読み出し（別の条件で鍵が変わる）を先に返す
    const spec2 = { ...APPROVAL_SPEC, reads: [{ op: "approvals.get" as const, item: { id: "apr_1", v: 2 } }] as const };
    rerender(<Probe spec={spec2} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    replies[1]!.resolve(ok([one({ project_id: "prj_1", name: "新しい" })]));
    await settle();
    expect(shownOf(host)).toBe("rows:新しい");
    replies[0]!.resolve(ok([one({ project_id: "prj_1", name: "古い" })]));
    await settle();
    expect(shownOf(host)).toBe("rows:新しい");
    expect(d.snapshots.get("approval/apr_1")?.value).toMatchObject({ name: "新しい" });
  });

  it("読み直せなければ写しを残し、上に失敗を出す。写しが無ければエラー", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    d.snapshots.set("approval/apr_1", { value: { project_id: "prj_1", name: "前" }, seq: 0 });
    const { client } = clientOf<"R17">(() => fail(503, "unavailable"));
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("rows:前 stale failed");

    const d2 = deviceOf(g.generation);
    const second = render(<Probe spec={APPROVAL_SPEC} client={client} io={ioOf({ device: d2.device }).io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(second.host)).toBe("error:");
  });

  it("つながっていない「読める」ルートは写しを出し、読まない", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    d.snapshots.set("approval/apr_1", { value: { project_id: "prj_1", name: "写し" }, seq: 0 });
    const { client, calls } = clientOf<"R17">(() => ok([]));
    const { io } = ioOf({ device: d.device, online: false });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("offline:写し");
    expect(calls).toEqual([]);
  });

  it("アイテムの 404 はそろえ方へ missing で渡し、見つからないを出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client } = clientOf<"R17">(() => ok([missing]));
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("notFound:");
    expect(d.applied).toEqual([{ kind: "ok", snapshots: [], missing: [{ kind: "approval", targetId: "apr_1", projectId: "prj_1" }] }]);
  });
});

// 写しの値から組む行ありの状態。apply が退けた後の出し直しと、先に出す写し・送る列の件を重ねた写しの違いを固定する
describe("useScreenRead（写しの値から組む行ありの状態）", () => {
  type Found = Awaited<ReturnType<ScreenDevice["readSnapshot"]>>;
  const stored = (value: unknown, generation = 0): Found => ({ kind: "value", value, receivedAt: 0, generation });

  const LIST_SPEC: ReadSpec<"R17", string> = {
    ...APPROVAL_SPEC,
    reads: [{ op: "approvals.list", item: {}, pages: "first" }],
    select: (parts) => ((parts["approvals.list"] ?? []) as { name: string }[]).map((r) => r.name).join(","),
  };
  const row = (name: string, project_id = "prj_1") => ({ project_id, name });

  function MoreProbe(props: { spec: ReadSpec<"R17", string>; client: RouteClient<"R17">; io: ScreenIo; options: ReadOptions }) {
    const view = useScreenRead(props.spec, props.client, props.io, props.options);
    const text = "value" in view && view.value !== null ? view.value : "";
    const extra = view.kind === "rows" ? `${view.stale ? " stale" : ""}${view.failedAt !== null ? " failed" : ""}` : "";
    return (
      <>
        <p>
          {view.kind}:{text}
          {extra}
          {view.loadMore !== null ? " more" : ""}
        </p>
        <button onClick={view.reload}>reload</button>
      </>
    );
  }

  // 1 回目の写しの読み出しは first、apply の後の読み出しは after を返し、apply は result を返す
  async function draw(o: { first?: Found; after: Found; spec?: ReadSpec<"R17", string>; reply?: ApiReply; options?: ReadOptions }) {
    const g = generationOf();
    const d = deviceOf(g.generation);
    let applied = false;
    d.device.readSnapshot = async () => (applied ? o.after : (o.first ?? { kind: "none" }));
    d.device.apply = async () => {
      applied = true;
      return "dropped";
    };
    const { client } = clientOf<"R17">(() => o.reply ?? ok([one(row("退けた応答"))]));
    const { io } = ioOf({ device: d.device });
    const view = render(
      <MoreProbe spec={o.spec ?? APPROVAL_SPEC} client={client} io={io} options={{ generation: g.generation, ...o.options }} />,
    );
    await settle();
    return { ...view, g };
  }

  it("退けた後の写しの値は、古い印も失敗の印も無い行ありで出す", async () => {
    const { host } = await draw({ first: stored(row("前")), after: stored(row("残った値")) });
    expect(shownOf(host)).toBe("rows:残った値");
  });

  it("404 を退けた後も、写しの値を行ありで出す", async () => {
    const { host } = await draw({ after: stored(row("残った値")), reply: ok([missing]) });
    expect(shownOf(host)).toBe("rows:残った値");
  });

  it("退けた後の写しが保留なら保留、無ければ見つからない、別のセッションなら表示を変えない", async () => {
    const first = stored(row("前"));
    expect(shownOf((await draw({ first, after: { kind: "held" } })).host)).toBe("held:");
    expect(shownOf((await draw({ first, after: { kind: "none" } })).host)).toBe("notFound:");
    expect(shownOf((await draw({ first, after: { kind: "session" } })).host)).toBe("rows:前 stale");
  });

  // 見られるプロジェクトの一覧より先に読み始めた応答に、見られないプロジェクトの行があると、応答の全体が退けられる
  it("プロジェクトに属さない一覧を退けられ、写しも無ければ、見つからないにせず、新しい番号で読み直して出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { apply } = d.device;
    const tickets: number[] = [];
    d.device.apply = async (ticket, ...rest) => {
      tickets.push(ticket.fetchSeq);
      return tickets.length === 1 ? "dropped" : apply(ticket, ...rest);
    };
    const second = deferred<ApiReply>();
    let n = 0;
    const { client } = clientOf<"R17">(() => (n++ === 0 ? ok([list([row("退けた応答")])]) : second.promise));
    const { io } = ioOf({ device: d.device });
    const { projectId: _projectId, ...spec } = LIST_SPEC;
    const { host } = render(<MoreProbe spec={spec} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("loading:");
    second.resolve(ok([list([row("読み直した行")])]));
    await settle();
    expect(shownOf(host)).toBe("rows:読み直した行");
    expect(tickets).toEqual([1, 2]);
  });

  it("操作が複数なら、写しの値の操作の名前ごとに分けて出す", async () => {
    const spec: ReadSpec<"R17", string> = {
      ...APPROVAL_SPEC,
      reads: [
        { op: "approvals.get", item: { id: "apr_1" } },
        { op: "approvals.list", item: {} },
      ],
      select: (parts) => JSON.stringify(parts),
    };
    const value = { "approvals.get": row("残った値"), "approvals.list": [] };
    const { host } = await draw({ spec, after: stored(value), reply: ok([one(row("退けた応答"))]) });
    expect(shownOf(host)).toBe(`rows:${JSON.stringify(value)}`);
  });

  it("出し直す値の世代は写しの世代にする", async () => {
    const { host, g } = await draw({ after: stored(row("残った値"), 5) });
    // 今の世代が写しの世代を超えなければ、描き続ける
    g.bumpElsewhere();
    await g.tick();
    await settle();
    expect(shownOf(host)).toBe("rows:残った値");
  });

  it("出し直す値のプロジェクトは写しの値から取る", async () => {
    const hold = {
      verdict: (project: string) => (project === "prj_stored" ? "drop" : "ok"),
      subscribe: () => () => {},
      hold: async () => {},
    } as unknown as NonNullable<ReadOptions["hold"]>;
    const { host } = await draw({ after: stored(row("残った値", "prj_stored")), options: { hold } });
    expect(shownOf(host)).toBe("notFound:");
  });

  it("先に出す写しは古い印を付けて前の続きを残し、退けた後の出し直しは続きを捨てる", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const second = deferred<ApiReply>();
    let n = 0;
    const { client } = clientOf<"R17">(() => (n++ === 0 ? ok([list([row("1 件目")], "c1")]) : second.promise));
    const { io } = ioOf({ device: d.device });
    const { host } = render(<MoreProbe spec={LIST_SPEC} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("rows:1 件目 more");
    click(host.querySelector("button"));
    await settle();
    expect(shownOf(host)).toBe("rows:1 件目 stale more");
    d.device.apply = async () => "dropped";
    second.resolve(ok([list([row("退けた応答")], "c2")]));
    await settle();
    expect(shownOf(host)).toBe("rows:1 件目");
  });

  it("読み足した続きのページは、端末の写しへ置いてから前の行の後ろに出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client, calls } = clientOf<"R17">((_name, items) =>
      (items[0] as { cursor?: string }).cursor === undefined ? ok([list([row("1 件目")], "c1")]) : ok([list([row("2 件目")])]),
    );
    const { io } = ioOf({ device: d.device });
    function LoadMoreProbe() {
      const view = useScreenRead(LIST_SPEC, client, io, { generation: g.generation });
      const text = "value" in view && view.value !== null ? view.value : "";
      return (
        <>
          <p>
            {view.kind}:{text}
            {view.loadMore !== null ? " more" : ""}
          </p>
          <button onClick={() => view.loadMore?.()}>more</button>
        </>
      );
    }
    const { host } = render(<LoadMoreProbe />);
    await settle();
    expect(shownOf(host)).toBe("rows:1 件目 more");
    click(host.querySelector("button"));
    await settle();
    expect(calls.map((c) => c.items)).toEqual([[{}], [{ cursor: "c1" }]]);
    expect(shownOf(host)).toBe("rows:1 件目,2 件目");
    expect(d.snapshots.get("approval/apr_1")?.value).toEqual([row("1 件目"), row("2 件目")]);
  });

  it("送る列の件を重ねた写しの値は、古い印を付けず、読み直した続きを残して出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    let applied = false;
    d.device.readSnapshot = async () => (applied ? stored([row("読み直し"), row("送る列の件")]) : { kind: "none" });
    d.device.apply = async (_ticket, _read, _targets, show) => {
      applied = true;
      show();
      return "shown";
    };
    const { client } = clientOf<"R17">(() => ok([list([row("読み直し")], "c1")]));
    const { io } = ioOf({ device: d.device });
    const spec = { ...LIST_SPEC, overlaid: true as const };
    const { host } = render(<MoreProbe spec={spec} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("rows:読み直し,送る列の件 more");
  });
});

// 現状固定。run を分ける前の振る舞いを、ほかのテストが通らない経路で記録する
describe("useScreenRead（読み直しの結果の分け方）", () => {
  let reload = () => {};
  function Json<R extends RouteId>(props: { spec: ReadSpec<R, unknown>; client: RouteClient<R>; io: ScreenIo; options: ReadOptions }) {
    const { reload: again, loadMore: _loadMore, reloading: _reloading, ...state } = useScreenRead(props.spec, props.client, props.io, props.options);
    reload = again;
    return <p>{JSON.stringify(state)}</p>;
  }
  const stateOf = (host: HTMLElement) => JSON.parse(shownOf(host)) as unknown;
  const NOW_MS = Date.parse("2026-01-03T00:00:00.000Z");
  const GET: ReadSpec<"R17", unknown> = { ...APPROVAL_SPEC, select: (parts) => parts };
  const item = (name: string) => ({ project_id: "prj_1", name });
  const again = async () => {
    act(() => reload());
    await settle();
  };

  it("一覧の 0 件は空にする", async () => {
    const g = generationOf();
    const { client } = clientOf<"R17">(() => ok([list([])]));
    const spec = { ...GET, reads: [{ op: "approvals.list", item: {}, pages: "first" }] } satisfies ReadSpec<"R17", unknown>;
    const { host } = render(<Json spec={spec} client={client} io={ioOf().io} options={{ generation: g.generation }} />);
    await settle();
    expect(stateOf(host)).toEqual({ kind: "empty", value: { "approvals.list": [] }, generation: 0 });
  });

  it.each([true, false])("主でない読み出しだけが失敗したら、写しのその部分を残し、失敗の時刻を付ける（写し: %s）", async (snapshot) => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    if (snapshot) d.snapshots.set("approval/apr_1", { value: { "approvals.get": item("前"), "approvals.list": [item("前の行")] }, seq: 0 });
    const { client } = clientOf<"R17">((name) => (name === "approvals.get" ? ok([one(item("新"))]) : fail(503, "unavailable")));
    const spec = {
      ...GET,
      reads: [
        { op: "approvals.get", item: { id: "apr_1" } },
        { op: "approvals.list", item: {}, pages: "first" },
      ],
    } satisfies ReadSpec<"R17", unknown>;
    const { host } = render(<Json spec={spec} client={client} io={ioOf({ device: d.device }).io} options={{ generation: g.generation }} />);
    await settle();
    const value = { "approvals.get": item("新"), ...(snapshot ? { "approvals.list": [item("前の行")] } : {}) };
    expect(stateOf(host)).toEqual({ kind: "rows", value, stale: false, failedAt: NOW_MS, generation: 0 });
    expect(d.snapshots.get("approval/apr_1")?.value).toEqual(value);
  });

  it("読み直せなければ、前に読めた行ありは失敗の時刻を付けて残し、空は変えない", async () => {
    const g = generationOf();
    let reply = ok([one(item("前"))]);
    const { client } = clientOf<"R17">(() => reply);
    const rows = render(<Json spec={GET} client={client} io={ioOf().io} options={{ generation: g.generation }} />);
    await settle();
    reply = fail(503, "unavailable");
    await again();
    expect(stateOf(rows.host)).toEqual({ kind: "rows", value: { "approvals.get": item("前") }, stale: false, failedAt: NOW_MS, generation: 0 });

    reply = ok([list([])]);
    const spec = { ...GET, reads: [{ op: "approvals.list", item: {}, pages: "first" }] } satisfies ReadSpec<"R17", unknown>;
    const empty = render(<Json spec={spec} client={client} io={ioOf().io} options={{ generation: g.generation }} />);
    await settle();
    reply = fail(503, "unavailable");
    await again();
    expect(stateOf(empty.host)).toEqual({ kind: "empty", value: { "approvals.list": [] }, generation: 0 });
  });

  it("前に読めた値が無ければエラーにし、アイテムの拒否の理由を添える。送るのをやめた読み出しは表示を変えない", async () => {
    const g = generationOf();
    const kinds: [ApiReply, unknown][] = [
      [fail(503, "unavailable"), { kind: "error" }],
      [ok([{ ok: false, status: 409, reason: "example_reason" }]), { kind: "error", reason: "example_reason" }],
      [{ kind: "aborted" } as ApiReply, { kind: "loading" }],
    ];
    for (const [reply, expected] of kinds) {
      const { client } = clientOf<"R17">(() => reply);
      const { host } = render(<Json spec={GET} client={client} io={ioOf().io} options={{ generation: g.generation }} />);
      await settle();
      expect(stateOf(host)).toEqual(expected);
    }
  });

  it("つながらなくなった後の読み直しは、端末のデータが無ければ表示中の行を出す。「読めない」ルートは写しを値にしない", async () => {
    const g = generationOf();
    const { client, calls } = clientOf<"R17">(() => ok([one(item("表示中"))]));
    const t = ioOf();
    const { host } = render(<Json spec={GET} client={client} io={t.io} options={{ generation: g.generation }} />);
    await settle();
    t.setOnline(false);
    await again();
    expect(stateOf(host)).toEqual({ kind: "offline", value: { "approvals.get": item("表示中") } });
    expect(calls).toHaveLength(1);

    const d = deviceOf(g.generation);
    d.snapshots.set("approval/apr_1", { value: item("写し"), seq: 0 });
    const unreadable = render(
      <Json spec={{ ...GET, offline: "unreadable" }} client={client} io={ioOf({ device: d.device, online: false }).io} options={{ generation: g.generation }} />,
    );
    await settle();
    expect(stateOf(unreadable.host)).toEqual({ kind: "offline", value: null });
  });

  it("写しが保留なら、読み直しが終わるまで保留の表示にし、別のセッションの写しなら読まない", async () => {
    const g = generationOf();
    for (const [found, expected, sent] of [
      ["held", "held", 1],
      ["session", "loading", 0],
    ] as const) {
      const d = deviceOf(g.generation);
      d.device.readSnapshot = async () => ({ kind: found });
      const { client, calls } = clientOf<"R17">(() => new Promise<ApiReply>(() => {}));
      const { host } = render(<Json spec={GET} client={client} io={ioOf({ device: d.device }).io} options={{ generation: g.generation }} />);
      await settle();
      expect(stateOf(host)).toEqual({ kind: expected });
      expect(calls).toHaveLength(sent);
    }
  });

  it("サインインしていなければ送らない", async () => {
    const g = generationOf();
    const { client, calls } = clientOf<"R17">(() => ok([one(item("資料"))]));
    const { host } = render(<Json spec={GET} client={client} io={ioOf({ current: null }).io} options={{ generation: g.generation }} />);
    await settle();
    expect(stateOf(host)).toEqual({ kind: "loading" });
    expect(calls).toEqual([]);
  });
});

describe("useScreenRead（端末のデータ無し）", () => {
  it("写しを使わず、つながっているときだけ読む。つながっていなければ読まない", async () => {
    const g = generationOf();
    const { client, calls } = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "資料" })]));
    const offline = ioOf({ online: false });
    const first = render(<Probe spec={APPROVAL_SPEC} client={client} io={offline.io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(first.host)).toBe("offline:");
    expect(calls).toEqual([]);

    const second = render(<Probe spec={APPROVAL_SPEC} client={client} io={ioOf().io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(second.host)).toBe("rows:資料");
  });

  it("別のアカウントへ切り替えた後に届いた応答を出さない", async () => {
    const g = generationOf();
    const reply = deferred<ApiReply>();
    const { client } = clientOf<"R17">(() => reply.promise);
    const t = ioOf();
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation }} />);
    await settle();
    t.switchTo(OTHER);
    reply.resolve(ok([one({ project_id: "prj_1", name: "前の利用者の資料" })]));
    await settle();
    expect(host.textContent).not.toContain("前の利用者の資料");
  });

  it("送った後に世代が進んでいれば出さず、確かめ直してから新しい世代で読み直す", async () => {
    const g = generationOf();
    const first = deferred<ApiReply>();
    const second = deferred<ApiReply>();
    let n = 0;
    const { client, calls } = clientOf<"R17">(() => (n++ === 0 ? first.promise : second.promise));
    const t = ioOf();
    const checked = deferred<void>();
    const recheck = vi.fn(() => checked.promise);
    const hold = { hold: vi.fn(), verdict: () => "show" as const, subscribe: () => () => {}, recheck, start: () => () => {} };
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation, hold }} />);
    await settle();
    watch(host);
    g.bumpElsewhere();
    first.resolve(ok([one({ project_id: "prj_1", name: "失効の前の資料" })]));
    await settle();
    expect(shownOf(host)).toBe("held:");
    expect(recheck).toHaveBeenCalled();
    // 確かめ直しが終わると、保留の表示のままにせず読み直す
    checked.resolve();
    await settle();
    expect(calls).toHaveLength(2);
    second.resolve(ok([one({ project_id: "prj_1", name: "まだ見られる資料" })]));
    await settle();
    expect(shownOf(host)).toBe("rows:まだ見られる資料");
    expect(painted.join()).not.toContain("失効の前の資料");
  });

  it.each([
    ["世代が同じ読み直しでは、読めなかった部分を前の値のまま残す", false, "rows:acme のページ"],
    ["世代が進んだ後の読み直しでは、読めなかった部分に失効の前の値を残さない", true, "rows:"],
  ])("%s", async (_name, revoked, expected) => {
    const g = generationOf();
    let down = false;
    const { client } = clientOf<"R16">((name) => {
      if (name === "notices.list") return ok([list([{ project_id: "prj_1" }])]);
      return down ? { kind: "network", owner: OWNER } : ok([list([{ project_id: "prj_2", name: "acme のページ" }])]);
    });
    const spec: ReadSpec<"R16", string> = {
      reads: [
        { op: "notices.list", item: {}, pages: "all" },
        { op: "approvals.list", item: {}, pages: "all" },
      ],
      snapshot: { kind: "notices", targetId: "list" },
      returnTo: "/",
      select: (parts) => ((parts["approvals.list"] ?? []) as { name: string }[]).map((p) => p.name).join(),
    };
    let reload = () => {};
    function Reloadable({ io }: { io: ScreenIo }) {
      const view = useScreenRead(spec, client, io, { generation: g.generation });
      reload = view.reload;
      return (
        <p>
          {view.kind}:{view.kind === "rows" ? view.value : ""}
        </p>
      );
    }
    const { host } = render(<Reloadable io={ioOf().io} />);
    await settle();
    expect(shownOf(host)).toBe("rows:acme のページ");
    down = true;
    if (revoked) {
      // ほかのタブが失効の世代を進めた。世代の変化を受けて読み直す
      g.bumpElsewhere();
      g.tick();
    } else act(() => reload());
    await settle();
    expect(shownOf(host)).toBe(expected);
  });

  it("アカウントを切り替えた直後の同じ読み出しに、前のアカウントで送った進行中の応答を渡さない", async () => {
    const g = generationOf();
    const before = deferred<ApiReply>();
    const after = deferred<ApiReply>();
    let n = 0;
    const { client, calls } = clientOf<"R17">(() => (n++ === 0 ? before.promise : after.promise));
    const t = ioOf();
    const first = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation }} />);
    await settle();
    t.switchTo(OTHER);
    const second = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation }} />);
    await settle();
    // 同じ操作とアイテムでも、セッションが違えば別に送る
    expect(calls).toHaveLength(2);
    before.resolve(ok([one({ project_id: "prj_1", name: "前のアカウントの資料" })]));
    await settle();
    expect(second.host.textContent).not.toContain("前のアカウントの資料");
    expect(first.host.textContent).not.toContain("前のアカウントの資料");
    after.resolve(ok([one({ project_id: "prj_1", name: "今のアカウントの資料" })], OTHER));
    await settle();
    expect(shownOf(second.host)).toBe("rows:今のアカウントの資料");
  });

  it("送る前に取ったセッションと違うセッションで送られた応答は、今のセッションでも出さない", async () => {
    const g = generationOf();
    // 送る前に取ったのは OWNER だが、送る口は既に OTHER で送った
    const { client } = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "別のセッションの資料" })], OTHER));
    const t = ioOf();
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation }} />);
    await settle();
    expect(host.textContent).not.toContain("別のセッションの資料");
  });

  it("世代を読めない間の保留の表示は、世代を読めるようになると読み直して値を出す", async () => {
    const g = generationOf();
    const { client } = clientOf<"R17">(() => ok([one({ project_id: "prj_1", name: "資料" })]));
    const t = ioOf();
    // 世代を読めない間は保留の表示を続ける
    g.storage.set(AUTHZ_GENERATION_KEY, "not-a-number");
    const hold = createMemoryHold({ generation: g.generation, refresh: async () => ({ kind: "ok", projectIds: ["prj_1"] }), visibility: g.doc });
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation, hold }} />);
    await settle();
    expect(shownOf(host)).toBe("held:");
    // 世代が読めるようになり、知らせが届いた
    g.storage.set(AUTHZ_GENERATION_KEY, "1");
    g.tick();
    await settle();
    expect(shownOf(host)).toBe("rows:資料");
  });

  it("アイテムの 404 はメモリの保留へプロジェクトを渡し、見つからないを出す", async () => {
    const g = generationOf();
    const { client } = clientOf<"R17">(() => ok([missing]));
    const t = ioOf();
    const hold = { hold: vi.fn(async () => {}), verdict: () => "show" as const, subscribe: () => () => {}, recheck: async () => {}, start: () => () => {} };
    const { host } = render(<Probe spec={APPROVAL_SPEC} client={client} io={t.io} options={{ generation: g.generation, hold }} />);
    await settle();
    expect(shownOf(host)).toBe("notFound:");
    expect(hold.hold).toHaveBeenCalledWith("prj_1");
  });
});

describe("useScreenRead（R16 のプロジェクトごとの読み分け）", () => {
  const spec = (projects: () => Promise<{ kind: "ok"; projectIds: string[] } | { kind: "failed" }>): ReadSpec<"R16", string> => ({
    reads: [{ op: "approvals.list", item: { state: "waiting" }, perProject: { kind: "approvals-list", prefix: "waiting" } }],
    perProject: { projects },
    returnTo: "/approvals",
    select: (parts) => ((parts["approvals.list"] as { id: string }[] | undefined) ?? []).map((r) => r.id).join(","),
  });

  it("プロジェクトごとのアイテム（project_ids にプロジェクト 1 つ）で送り、成功の行だけを出し、404 を数えない", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client, calls } = clientOf<"R16">(() =>
      ok([list([{ id: "apr_1", project_id: "prj_1" }]), missing]),
    );
    const { io } = ioOf({ device: d.device });
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    await settle();
    expect(calls).toEqual([
      { name: "approvals.list", items: [{ state: "waiting", project_ids: ["prj_1"] }, { state: "waiting", project_ids: ["prj_2"] }] },
    ]);
    expect(shownOf(host)).toBe("rows:apr_1 unread=0");
    expect(d.applied).toMatchObject([{ missing: [{ kind: "approvals-list", targetId: "waiting:prj_2", projectId: "prj_2" }] }]);
  });

  it("要求全体の 503 でプロジェクトごとに分け、読み直しで今も返る失敗したプロジェクトだけを数える", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client, calls } = clientOf<"R16">((_name, items) => {
      if (items.length > 1) return fail(503, "unavailable");
      const project = (items[0] as { project_ids: string[] }).project_ids[0];
      return project === "prj_1" ? ok([list([{ id: "apr_1", project_id: "prj_1" }])]) : fail(503, "unavailable");
    });
    const reads = [
      { kind: "ok" as const, projectIds: ["prj_1", "prj_2", "prj_3"] },
      { kind: "ok" as const, projectIds: ["prj_1", "prj_2"] },
    ];
    let n = 0;
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={spec(async () => reads[n++]!)} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(calls.map((c) => c.items.length)).toEqual([3, 1, 1, 1]);
    expect(shownOf(host)).toBe("rows:apr_1 unread=1");
    // 返らなかった prj_3 は数えず、missing として渡す
    expect(d.applied).toMatchObject([{ missing: [{ targetId: "waiting:prj_3", projectId: "prj_3" }] }]);
  });

  it("要求全体の 429 では分けず、待ってから同じリクエストを 1 回送る", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    let n = 0;
    const { client, calls } = clientOf<"R16">(() => (n++ === 0 ? fail(429, "rate_limited", "0") : ok([list([]), list([])])));
    const { io } = ioOf({ device: d.device });
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    // 待つ長さは実行の速さで変わるので、時間でなく結果が出るまで待つ
    await vi.waitFor(async () => {
      await settle();
      expect(shownOf(host)).toBe("empty:");
    });
    expect(calls.map((c) => c.items.length)).toEqual([2, 2]);
  });

  it("続きのページも同じ project_ids と条件に cursor を足して読み、全ページの行を出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client, calls } = clientOf<"R16">((_name, items) =>
      (items[0] as { cursor?: string }).cursor === undefined
        ? ok([list([{ id: "apr_1", project_id: "prj_1" }], "c1"), list([{ id: "apr_3", project_id: "prj_2" }])])
        : ok([list([{ id: "apr_2", project_id: "prj_1" }])]),
    );
    const { io } = ioOf({ device: d.device });
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    await settle();
    expect(calls.map((c) => c.items)).toEqual([
      [
        { state: "waiting", project_ids: ["prj_1"] },
        { state: "waiting", project_ids: ["prj_2"] },
      ],
      [{ state: "waiting", project_ids: ["prj_1"], cursor: "c1" }],
    ]);
    expect(shownOf(host)).toBe("rows:apr_1,apr_2,apr_3 unread=0");
    expect(d.snapshots.get("approvals-list/waiting:prj_1")?.value).toEqual([
      { id: "apr_1", project_id: "prj_1" },
      { id: "apr_2", project_id: "prj_1" },
    ]);
  });

  it("端末のデータを使えないとき、送った後に世代が進むと読み込み中で止まらず、保留の表示にして読み直す", async () => {
    const g = generationOf();
    const first = deferred<ApiReply>();
    let n = 0;
    const { client, calls } = clientOf<"R16">(() => (n++ === 0 ? first.promise : ok([list([{ id: "apr_1", project_id: "prj_1" }])])));
    const { io } = ioOf();
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    await settle();
    watch(host);
    g.bumpElsewhere();
    first.resolve(ok([list([{ id: "apr_old", project_id: "prj_1" }])]));
    await settle();
    expect(calls).toHaveLength(2);
    expect(shownOf(host)).toBe("rows:apr_1 unread=0");
    expect(painted.join()).toContain("held:");
    expect(painted.join()).not.toContain("apr_old");
  });

  it("前のセッションで送った応答は、プロジェクトごとの読み分けでも出さない", async () => {
    const g = generationOf();
    const { client } = clientOf<"R16">(() => ok([list([{ id: "apr_other", project_id: "prj_1" }])], OTHER));
    const { io } = ioOf();
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    await settle();
    expect(host.textContent).not.toContain("apr_other");
  });

  it("読めた行が 0 件でも、読めないプロジェクトがあれば数を持つ行ありにする", async () => {
    const g = generationOf();
    const { client } = clientOf<"R16">((_name, items) => {
      if (items.length > 1) return fail(503, "unavailable");
      return (items[0] as { project_ids: string[] }).project_ids[0] === "prj_1" ? ok([list([])]) : fail(503, "unavailable");
    });
    const { io } = ioOf({ device: deviceOf(g.generation).device });
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    await settle();
    expect(shownOf(host)).toBe("rows: unread=1");
  });

  it("つながっていなければ、場所の一覧の写しのプロジェクトごとの写しをつないで出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    d.snapshots.set("places/places", { value: { projects: [{ project_id: "prj_1" }, { project_id: "prj_2" }] }, seq: 1 });
    d.snapshots.set("approvals-list/waiting:prj_1", { value: [{ id: "apr_1", project_id: "prj_1" }], seq: 1 });
    d.snapshots.set("approvals-list/waiting:prj_2", { value: [{ id: "apr_2", project_id: "prj_2" }], seq: 1 });
    const { client, calls } = clientOf<"R16">(() => ok([]));
    const { io } = ioOf({ device: d.device, online: false });
    const projects = vi.fn(async () => ({ kind: "failed" as const }));
    const { host } = render(<Probe spec={spec(projects)} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("offline:apr_1,apr_2");
    expect(calls).toEqual([]);
    expect(projects).not.toHaveBeenCalled();
  });

  // #449。送っている間にそろえ方の回が新しい写しを置くと、この応答は退けられる。読み込み中のまま残さず、置かれた写しを出す
  it("応答を写しが退けたら、後に置かれたプロジェクトごとの写しをつないで出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client } = clientOf<"R16">(() => {
      d.snapshots.set("places/places", { value: { projects: [{ project_id: "prj_1" }] }, seq: 99 });
      d.snapshots.set("approvals-list/waiting:prj_1", { value: [{ id: "apr_9", project_id: "prj_1" }], seq: 99 });
      return ok([list([{ id: "apr_1", project_id: "prj_1" }])]);
    });
    const { io } = ioOf({ device: d.device });
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1"] }))} client={client} io={io} options={{ generation: g.generation }} />,
    );
    await settle();
    expect(shownOf(host)).toMatch(/^rows:apr_9/);
  });

  // 現状固定（#1475）。run と runPerProject の応答の出し方をまとめる前に、端末のデータの有無で分かれる経路を固定する
  it("端末のデータを使えないとき、404 のプロジェクトをメモリの保留へ渡し、読めた行を出す", async () => {
    const g = generationOf();
    const { client } = clientOf<"R16">(() => ok([list([{ id: "apr_1", project_id: "prj_1" }]), missing]));
    const { io } = ioOf();
    const hold = { hold: vi.fn(async () => {}), verdict: () => "show" as const, subscribe: () => () => {}, recheck: async () => {}, start: () => () => {} };
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] }))} client={client} io={io} options={{ generation: g.generation, hold }} />,
    );
    await settle();
    expect(shownOf(host)).toBe("rows:apr_1 unread=0");
    expect(hold.hold.mock.calls).toEqual([["prj_2"]]);
  });

  // 現状固定（#1475）。端末のデータを使う経路では、404 のプロジェクトをメモリの保留へ渡さない
  it("端末のデータが応答を保留したら保留の表示にし、404 のプロジェクトをメモリの保留へ渡さない", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    d.device.apply = async () => "held";
    const { client } = clientOf<"R16">(() => ok([list([{ id: "apr_1", project_id: "prj_1" }]), missing]));
    const { io } = ioOf({ device: d.device });
    const hold = { hold: vi.fn(async () => {}), verdict: () => "show" as const, subscribe: () => () => {}, recheck: async () => {}, start: () => () => {} };
    const { host } = render(
      <Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] }))} client={client} io={io} options={{ generation: g.generation, hold }} />,
    );
    await settle();
    expect(shownOf(host)).toBe("held:");
    expect(hold.hold).not.toHaveBeenCalled();
  });

  // 現状固定（#3206）。runPerProject を分ける前に、前の写しで補う経路と、読み直せない経路を固定する
  it("同じ対象の操作が 2 つなら 1 件の写しにまとめ、一時的に読めないプロジェクトは前の写しの行を出して数える", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    d.snapshots.set("approvals-list/waiting:prj_2", { value: { "approvals.list": [{ id: "apr_old" }], "notices.list": [{ id: "ntc_old" }] }, seq: 0 });
    const { client } = clientOf<"R16">((name, items) => {
      const project = (items[0] as { project_ids: string[] }).project_ids[0];
      return items.length === 1 && project === "prj_1" ? ok([list([{ id: name === "approvals.list" ? "apr_1" : "ntc_1" }])]) : fail(503, "unavailable");
    });
    const { io } = ioOf({ device: d.device });
    const perProject = { kind: "approvals-list" as const, prefix: "waiting" };
    const both = {
      ...spec(async () => ({ kind: "ok", projectIds: ["prj_1", "prj_2"] })),
      reads: [{ op: "approvals.list", item: {}, perProject }, { op: "notices.list", item: {}, perProject }],
      select: (parts) => ["approvals.list", "notices.list"].map((op) => (parts[op] as { id: string }[]).map((r) => r.id).join(",")).join("/"),
    } as ReadSpec<"R16", string>;
    const { host } = render(<Probe spec={both} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("rows:apr_1,apr_old/ntc_1,ntc_old unread=1");
    expect(d.applied).toEqual([
      { kind: "ok", missing: [], snapshots: [{ kind: "approvals-list", targetId: "waiting:prj_1", value: { "approvals.list": [{ id: "apr_1" }], "notices.list": [{ id: "ntc_1" }] } }] },
    ]);
  });

  it("一時的に失敗した後に projects.list も読めなければ、失敗したプロジェクトを数えず、読めた行だけを出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client } = clientOf<"R16">(() => ok([list([{ id: "apr_1" }]), { ok: false, status: 503, reason: "unavailable" }]));
    const projects = vi.fn<() => Promise<{ kind: "ok"; projectIds: string[] } | { kind: "failed" }>>(async () => ({ kind: "failed" })).mockResolvedValueOnce({ kind: "ok", projectIds: ["prj_1", "prj_2"] });
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={spec(projects)} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(projects).toHaveBeenCalledTimes(2);
    expect(shownOf(host)).toBe("rows:apr_1 unread=0");
    expect(d.applied).toMatchObject([{ missing: [] }]);
  });

  it("行を出した後に projects.list を読めなければ、数を外して行を残し、失敗の印を付ける", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    const { client } = clientOf<"R16">(() => ok([list([{ id: "apr_1" }])]));
    const projects = vi.fn<() => Promise<{ kind: "ok"; projectIds: string[] } | { kind: "failed" }>>(async () => ({ kind: "failed" })).mockResolvedValueOnce({ kind: "ok", projectIds: ["prj_1"] });
    const { io } = ioOf({ device: d.device });
    const options = { generation: g.generation };
    const listSpec = spec(projects);
    function Shown() {
      const { reload, loadMore: _loadMore, reloading: _reloading, ...state } = useScreenRead(listSpec, client, io, options);
      return <button onClick={reload}>{JSON.stringify(state)}</button>;
    }
    const { host } = render(<Shown />);
    await settle();
    const button = host.querySelector("button")!;
    const rows = { kind: "rows", value: "apr_1", stale: false, generation: 0 };
    expect(JSON.parse(button.textContent)).toEqual({ ...rows, failedAt: null, unreadProjects: 0 });
    click(button);
    await settle();
    expect(projects).toHaveBeenCalledTimes(2);
    expect(JSON.parse(button.textContent)).toEqual({ ...rows, failedAt: io.clock.epochMs() });
  });

  it("応答を写しが退けて、場所の一覧の写しも無ければ、読み直して出す", async () => {
    const g = generationOf();
    const d = deviceOf(g.generation);
    let sent = 0;
    const { client } = clientOf<"R16">(() => {
      if (++sent === 1) d.snapshots.set("approvals-list/waiting:prj_1", { value: [{ id: "apr_9" }], seq: 1.5 });
      return ok([list([{ id: `apr_${sent}` }])]);
    });
    const { io } = ioOf({ device: d.device });
    const { host } = render(<Probe spec={spec(async () => ({ kind: "ok", projectIds: ["prj_1"] }))} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(sent).toBe(2);
    expect(shownOf(host)).toBe("rows:apr_2 unread=0");
  });

  it("projects.list を読み切れないと、数を出さずにエラーにする", async () => {
    const g = generationOf();
    const { client, calls } = clientOf<"R16">(() => ok([]));
    const { io } = ioOf({ device: deviceOf(g.generation).device });
    const { host } = render(<Probe spec={spec(async () => ({ kind: "failed" }))} client={client} io={io} options={{ generation: g.generation }} />);
    await settle();
    expect(shownOf(host)).toBe("error:");
    expect(calls).toEqual([]);
  });
});

describe("classifyRead", () => {
  it("一覧の 0 件で empty、1 件の読み出しの 404 で notFound、行があれば rows", () => {
    expect(classifyRead(ok([list([])]), "list").kind).toBe("empty");
    expect(classifyRead(ok([list([{ id: "x" }])]), "list").kind).toBe("rows");
    expect(classifyRead(ok([missing]), "get").kind).toBe("notFound");
  });

  it("response_invalid・5xx・network で error、401 で auth、aborted で aborted", () => {
    expect(classifyRead(fail(0, "response_invalid"), "get").kind).toBe("error");
    expect(classifyRead(fail(503, "unavailable"), "get").kind).toBe("error");
    expect(classifyRead({ kind: "network", owner: OWNER }, "get").kind).toBe("error");
    expect(classifyRead(fail(401, "unauthorized"), "get")).toMatchObject({ kind: "auth", reason: "unauthorized" });
    expect(classifyRead({ kind: "aborted", reason: "session" }, "get").kind).toBe("aborted");
  });
});

describe("toScreenRead", () => {
  const spec: ReadSpec<"R17", unknown> = {
    reads: [
      { op: "approvals.get", item: { id: "apr_1" } },
      { op: "approvals.list", item: {} },
      { op: "local_inputs.list", item: {} },
    ],
    snapshot: { kind: "approval", targetId: "apr_1" },
    returnTo: "/",
    select: (p) => p,
  };
  const okPart = (value: unknown, complete = true) => ({ kind: "ok" as const, value, complete });

  it("1 つのページの 3 つの操作が、写しの 1 件にそろう", () => {
    const read = toScreenRead(spec, {
      groups: [
        {
          snapshot: spec.snapshot,
          parts: new Map([
            ["approvals.get", okPart({ project_id: "prj_1" })],
            ["approvals.list", okPart([{ id: "l1" }])],
            ["local_inputs.list", okPart([{ id: "e1" }])],
          ]),
          previous: null,
        },
      ],
    });
    expect(read.snapshots).toEqual([
      {
        kind: "approval",
        targetId: "apr_1",
        value: { "approvals.get": { project_id: "prj_1" }, "approvals.list": [{ id: "l1" }], "local_inputs.list": [{ id: "e1" }] },
      },
    ]);
  });

  it("1 つだけ読めないと、その部分を前の値のまま残す", () => {
    const read = toScreenRead(spec, {
      groups: [
        {
          snapshot: spec.snapshot,
          parts: new Map<string, ReadPart>([
            ["approvals.get", okPart({ project_id: "prj_1", v: 2 })],
            ["approvals.list", { kind: "error" as const }],
            ["local_inputs.list", okPart([])],
          ]),
          previous: { "approvals.get": { project_id: "prj_1" }, "approvals.list": [{ id: "前の行" }], "local_inputs.list": [{ id: "e0" }] },
        },
      ],
    });
    expect(read.snapshots[0]?.value).toEqual({
      "approvals.get": { project_id: "prj_1", v: 2 },
      "approvals.list": [{ id: "前の行" }],
      "local_inputs.list": [],
    });
  });

  it("対象の ID の違う承認待ちが別の写しになる", () => {
    const parts = new Map([["approvals.list", okPart([])]]);
    const first = toScreenRead(spec, { groups: [{ snapshot: { kind: "approvals-list", targetId: "waiting:prj_1" }, parts, previous: null }] });
    const second = toScreenRead(spec, { groups: [{ snapshot: { kind: "approvals-list", targetId: "waiting:prj_2" }, parts, previous: null }] });
    expect(first.snapshots[0]?.targetId).not.toBe(second.snapshots[0]?.targetId);
  });
});

describe("mergePage", () => {
  it("会話は先頭に、進捗の事象は末尾に足す", () => {
    expect(mergePage([3, 4], [1, 2], "prepend", undefined)).toEqual([1, 2, 3, 4]);
    expect(mergePage([4, 3], [2, 1], "append", undefined)).toEqual([4, 3, 2, 1]);
  });

  it("上限を超えたら最も古い行を落とす", () => {
    const prev = Array.from({ length: 200 }, (_, i) => i + 1);
    // 昇順の会話に古いページを先頭に足すと、古い側（先頭）を落とし最新の 200 件を残す
    expect(mergePage(prev, [-1, 0], "prepend", 200)).toEqual(prev);
    // 新しい順の一覧に古いページを末尾に足すと、末尾を落とす
    expect(mergePage([3, 2], [1, 0], "append", 3)).toEqual([3, 2, 1]);
  });
});

describe("handleAuthReply", () => {
  const authOf = (current: SessionOwner, refreshed = true) => ({
    current: () => current,
    isCurrent: async (o: SessionOwner) => o.userId === current.userId && o.fingerprint === current.fingerprint,
    refresh: vi.fn(async () => refreshed),
    signin: vi.fn(async () => {}),
    sessionEnded: vi.fn(async () => {}),
  });

  it("現行のセッションの unauthorized は取り直し、取れれば retry、取れなければ signin", async () => {
    const auth = authOf(OWNER);
    expect(await handleAuthReply(fail(401, "unauthorized"), auth, "/back")).toBe("retry");
    const failing = authOf(OWNER, false);
    expect(await handleAuthReply(fail(401, "unauthorized"), failing, "/back")).toBe("signin");
    expect(failing.signin).toHaveBeenCalledWith("/back");
  });

  it("前のセッションの session_ended で今のセッションからサインアウトさせない", async () => {
    const auth = authOf(OTHER);
    expect(await handleAuthReply(fail(401, "session_ended"), auth, "/back")).toBe("ignored");
    expect(auth.sessionEnded).not.toHaveBeenCalled();
    expect(auth.signin).not.toHaveBeenCalled();
  });

  it("現行のセッションの session_ended はサインアウトの手順へ渡す", async () => {
    const auth = authOf(OWNER);
    expect(await handleAuthReply(fail(401, "session_ended"), auth, "/back")).toBe("signin");
    expect(auth.sessionEnded).toHaveBeenCalledWith(OWNER);
  });
});

describe("createMemoryHold", () => {
  it("合図を受けたタブは表示中のプロジェクトを保留し、projects.list で返ったものだけ解き、返らなければ消す", async () => {
    const g = generationOf();
    const refresh = deferred<{ kind: "ok"; projectIds: string[] }>();
    const hold = createMemoryHold({ generation: g.generation, refresh: () => refresh.promise, visibility: g.doc });
    const stop = hold.start();
    g.bumpElsewhere();
    g.fire("storage");
    expect(hold.verdict("prj_1")).toBe("hold");
    expect(hold.verdict("prj_2")).toBe("hold");
    refresh.resolve({ kind: "ok", projectIds: ["prj_1"] });
    await settle();
    expect(hold.verdict("prj_1")).toBe("show");
    expect(hold.verdict("prj_2")).toBe("drop");
    stop();
  });

  it("読み直しの最中に次の合図が届くと、先の読み直しでは解かず、もう一度読んでから解く", async () => {
    const g = generationOf();
    const refreshes = [deferred<{ kind: "ok"; projectIds: string[] }>(), deferred<{ kind: "ok"; projectIds: string[] }>()];
    let n = 0;
    const hold = createMemoryHold({ generation: g.generation, refresh: () => refreshes[n++]!.promise, visibility: g.doc });
    const stop = hold.start();
    g.bumpElsewhere();
    g.fire("storage");
    // 先の読み直しの最中に、prj_2 の失効の合図が届いた
    g.bumpElsewhere();
    g.fire("storage");
    refreshes[0]!.resolve({ kind: "ok", projectIds: ["prj_1", "prj_2"] });
    await settle();
    expect(hold.verdict("prj_2")).toBe("hold");
    expect(n).toBe(2);
    refreshes[1]!.resolve({ kind: "ok", projectIds: ["prj_1"] });
    await settle();
    expect(hold.verdict("prj_1")).toBe("show");
    expect(hold.verdict("prj_2")).toBe("drop");
    stop();
  });

  it("途中のページの失敗では保留を続け、フォーカスが戻ると確かめ直す", async () => {
    const g = generationOf();
    const results = [{ kind: "failed" as const }, { kind: "ok" as const, projectIds: ["prj_1"] }];
    let n = 0;
    const hold = createMemoryHold({ generation: g.generation, refresh: async () => results[n++]!, visibility: g.doc });
    const stop = hold.start();
    await act(() => hold.hold("prj_1"));
    expect(hold.verdict("prj_1")).toBe("hold");
    g.fire("focus");
    await settle();
    expect(hold.verdict("prj_1")).toBe("show");
    stop();
  });

  it("タブの間にプロジェクトの ID もアイテムも流さない。自分の合図ではほかのプロジェクトを保留しない", async () => {
    const g = generationOf();
    const hold = createMemoryHold({ generation: g.generation, refresh: async () => ({ kind: "failed" }), visibility: g.doc });
    const stop = hold.start();
    await act(() => hold.hold("prj_secret"));
    expect([...g.storage.entries()]).toEqual([[AUTHZ_GENERATION_KEY, "1"]]);
    g.fire("storage");
    expect(hold.verdict("prj_secret")).toBe("hold");
    expect(hold.verdict("prj_other")).toBe("show");
    stop();
  });
});
