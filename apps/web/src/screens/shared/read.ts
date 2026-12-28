import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { ScreenDevice } from "../../app/device-view.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import type { ApiReply, SessionOwner } from "../../offline/api-transport.ts";
import { AUTHZ_GENERATION_KEY, bumpGeneration, type GenerationStore, localGeneration } from "../../offline/authz-generation.ts";
import { retryUntilFrom } from "../../offline/send-wait.ts";
import { kindDefOf, projectIdsOf, type SnapshotKind } from "../../offline/snapshot-kinds.ts";
import type { ReadTicket, ScreenRead } from "../../offline/sync.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { onStaleReads } from "./stale-reads.ts";

// ページの読み出し（#28 の詳細設計の「読み出し」）。写しがあれば先に出し、裏で読み直した結果を状態に分け、
// そろえ方の判定（apply）を通ったものだけを表示に反映する。写しの書き換えはそろえ方に任せ、ここでは書かない

// ページが見えている間に失効の世代を確かめる間隔。表示中の DOM を保留へ切り替えるまでの最大の遅れ
const AUTHZ_POLL_MS = 1_000;
// 認証の取り直しの後に、同じ読み出しを送り直す回数
const AUTH_RETRY = 1;

type OkRead = Extract<ScreenRead, { kind: "ok" }>;
type Response = Extract<ApiReply, { kind: "response" }>;

// ---- 失効の世代 ----

/** @internal */
export type AuthzGeneration = {
  // localStorage の nd-authz-gen を同期で読む。キーが無ければ 0、読めないか壊れていれば null
  read(): number | null;
  bump(): Promise<number>;
  // 世代が変わったときだけ呼ぶ
  subscribe(cb: () => void): () => void;
};

type EventTarget = Pick<Window, "addEventListener" | "removeEventListener">;

type AuthzGenerationDeps = {
  store: GenerationStore;
  // storage と focus のイベントを受ける窓
  window: EventTarget;
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  timers: { setInterval(fn: () => void, ms: number): number; clearInterval(id: number): void };
};

// 世代の変化を、storage イベント・見えている間の AUTHZ_POLL_MS ごとの確かめ・見える状態に戻ったとき・focus で知らせる
/** @internal */
export function createAuthzGeneration(d: AuthzGenerationDeps): AuthzGeneration {
  const listeners = new Set<() => void>();
  let last = d.store.read();
  let stop: (() => void) | null = null;
  const check = () => {
    const now = d.store.read();
    if (now === last) return;
    last = now;
    for (const cb of [...listeners]) cb();
  };
  const onStorage = (event: Event) => {
    const key = (event as StorageEvent).key;
    if (key === null || key === undefined || key === AUTHZ_GENERATION_KEY) check();
  };
  const onVisible = () => {
    if (d.document.visibilityState === "visible") check();
  };
  const listen = () => {
    d.window.addEventListener("storage", onStorage);
    d.window.addEventListener("focus", check);
    d.document.addEventListener("visibilitychange", onVisible);
    const timer = d.timers.setInterval(onVisible, AUTHZ_POLL_MS);
    return () => {
      d.window.removeEventListener("storage", onStorage);
      d.window.removeEventListener("focus", check);
      d.document.removeEventListener("visibilitychange", onVisible);
      d.timers.clearInterval(timer);
    };
  };
  return {
    read: () => d.store.read(),
    async bump() {
      const next = await bumpGeneration(d.store);
      check();
      return next;
    },
    subscribe(cb) {
      listeners.add(cb);
      if (stop === null) {
        last = d.store.read();
        stop = listen();
      }
      return () => {
        listeners.delete(cb);
        if (listeners.size === 0 && stop !== null) {
          stop();
          stop = null;
        }
      };
    },
  };
}

let windowGeneration: AuthzGeneration | null = null;

// フロントの localStorage の世代。タブに 1 つ
function defaultGeneration(): AuthzGeneration {
  windowGeneration ??= createAuthzGeneration({
    store: localGeneration(),
    window,
    document,
    timers: { setInterval: (fn, ms) => window.setInterval(fn, ms), clearInterval: (id) => window.clearInterval(id) },
  });
  return windowGeneration;
}

// ---- メモリの保留 ----

// projects.list の全ページを読んだ結果。読み切れなければ failed
export type ProjectsCheck = { kind: "ok"; projectIds: readonly string[] } | { kind: "failed" };

export type MemoryHold = {
  // 端末のデータを使えないときの拒否と 404。そのプロジェクトを保留し、世代を進めてほかのタブへ合図し、読み直す
  hold(projectId: string): Promise<void>;
  // 表示してよいか。hold は確かめ直すまでの保留、drop は読み直しで返らなかった
  verdict(projectId: string): "show" | "hold" | "drop";
  subscribe(cb: () => void): () => void;
  // 保留があれば projects.list を全ページ読み直す
  recheck(): Promise<void>;
  // 世代の変化とフォーカスの戻りを受け始める
  start(): () => void;
};

/** @internal */
export function createMemoryHold(d: {
  generation: AuthzGeneration;
  refresh: () => Promise<ProjectsCheck>;
  visibility: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
}): MemoryHold {
  // 保留したプロジェクトと、保留した時点の番号
  const held = new Map<string, number>();
  const gone = new Set<string>();
  const listeners = new Set<() => void>();
  // 保留と合図のたびに 1 つ進む番号。読み直しを始めた後の保留と合図は、その読み直しでは解かない
  let epoch = 0;
  // 最後に合図を受けた時点の番号
  let signaledAt = 0;
  // 合図を受けた。どのプロジェクトが失効したかを知らないので、表示中のすべてを保留する
  let all = false;
  // 合図の後の読み直しで返ったプロジェクト。ここに無いプロジェクトは出さない
  let allowed: ReadonlySet<string> | null = null;
  // このタブが進めた世代。自分の合図では、ほかのプロジェクトまで保留しない
  let own: number | null = null;
  let checking: Promise<void> | null = null;
  let again = false;

  const notify = () => {
    for (const cb of [...listeners]) cb();
  };

  async function readOnce(): Promise<void> {
    const start = epoch;
    const result = await d.refresh();
    // 途中のページの失敗では、保留を続ける
    if (result.kind !== "ok") return;
    const ids = new Set(result.projectIds);
    // 読み直しの最中に保留したプロジェクトは、失効の前に読んだ結果かもしれないので、次の読み直しまで解かない
    for (const [id, at] of [...held]) {
      if (at > start) continue;
      held.delete(id);
      if (!ids.has(id)) gone.add(id);
    }
    for (const id of [...gone]) if (ids.has(id) && !held.has(id)) gone.delete(id);
    if (all) {
      // 読み直しの最中に合図が届いていれば、すべての保留を続け、もう一度読む
      if (signaledAt <= start) {
        all = false;
        allowed = ids;
      }
    } else if (allowed !== null) allowed = ids;
    notify();
  }

  const recheck = async (): Promise<void> => {
    if (!all && held.size === 0) return;
    if (checking !== null) {
      again = true;
      return checking;
    }
    checking = (async () => {
      do {
        again = false;
        await readOnce();
      } while (again && (all || held.size > 0));
    })().finally(() => {
      checking = null;
    });
    return checking;
  };

  // 世代を進めている間に届いた知らせ。進め終えてから、自分の世代と違えば合図として扱う
  let bumping = 0;
  let missed = false;
  const onSignal = () => {
    if (bumping > 0) {
      missed = true;
      return;
    }
    if (d.generation.read() === own) return;
    signaledAt = ++epoch;
    all = true;
    notify();
    void recheck();
  };

  return {
    async hold(projectId) {
      held.set(projectId, ++epoch);
      gone.delete(projectId);
      notify();
      bumping++;
      try {
        own = await d.generation.bump();
      } finally {
        bumping--;
      }
      if (missed && bumping === 0) {
        missed = false;
        onSignal();
      }
      await recheck();
    },
    verdict(projectId) {
      if (gone.has(projectId)) return "drop";
      if (all || held.has(projectId)) return "hold";
      if (allowed !== null && !allowed.has(projectId)) return "drop";
      return "show";
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    recheck,
    start() {
      const stop = d.generation.subscribe(onSignal);
      const onFocus = () => {
        if (d.visibility.visibilityState === "visible") void recheck();
      };
      d.visibility.addEventListener("visibilitychange", onFocus);
      d.visibility.addEventListener("focus", onFocus);
      return () => {
        stop();
        d.visibility.removeEventListener("visibilitychange", onFocus);
        d.visibility.removeEventListener("focus", onFocus);
      };
    },
  };
}

// ---- 応答の分け方 ----

type ReadVerdict =
  | { kind: "rows" | "empty"; results: readonly unknown[] }
  | { kind: "notFound" }
  // reason は、1 件のアイテムの拒否の理由（API が理由を決めた操作だけが持つ）
  | { kind: "error"; status: number | null; retryAfter: string | null; date: string | null; reason?: string }
  | { kind: "auth"; reason: string; owner: SessionOwner }
  | { kind: "aborted" };

type ItemResult = { ok: true; item?: unknown; items?: unknown[]; next_cursor?: string | null } | { ok: false; status: number; reason: string };

// 応答を行あり・空・エラー・見つからない・認証・送っていないに分ける。1 つでもアイテムの 404 があれば見つからない。
// SaaS 管理ページが利用者を 1 回だけ引く読み出しも、この分け方で読む
export function classifyRead(reply: ApiReply, verb: "get" | "list"): ReadVerdict {
  if (reply.kind === "aborted") return { kind: "aborted" };
  if (reply.kind === "network") return { kind: "error", status: null, retryAfter: null, date: null };
  const { result } = reply;
  if (!result.ok) {
    if (reply.status === 401) return { kind: "auth", reason: result.reason, owner: reply.owner };
    return { kind: "error", status: result.status === 0 ? null : result.status, retryAfter: reply.retryAfter, date: reply.date };
  }
  const items = result.results as readonly ItemResult[];
  if (items.some((item) => !item.ok && item.status === 404)) return { kind: "notFound" };
  const refused = items.find((item) => !item.ok);
  if (refused !== undefined && !refused.ok) return { kind: "error", status: null, retryAfter: null, date: reply.date, reason: refused.reason };
  const empty = verb === "list" && items.every((item) => item.ok && (item.items ?? []).length === 0);
  return { kind: empty ? "empty" : "rows", results: items };
}

// ---- 認証 ----

type ScreenAuth = ScreenIo["auth"];

// 401 を、送ったセッションが今のものかで分けて扱う。前のセッションの 401 で今のセッションからサインアウトさせない
export async function handleAuthReply(reply: ApiReply, auth: ScreenAuth, returnTo: string): Promise<"retry" | "signin" | "ignored"> {
  if (reply.kind !== "response" || reply.status !== 401 || reply.result.ok) return "ignored";
  // 送ったセッションが現行でない（切り替えの後に届いた）なら、その応答だけを捨てる
  if (!(await auth.isCurrent(reply.owner))) return "ignored";
  if (reply.result.reason === "session_ended") {
    await auth.sessionEnded(reply.owner);
    return "signin";
  }
  if (await auth.refresh()) return "retry";
  await auth.signin(returnTo);
  return "signin";
}

// ---- ページ ----

// 続きのページを並びの順を保って足し、上限を超えた最も古い行を落とす。append は新しい順の一覧（末尾が古い）、
// prepend は時系列の昇順で過去へ遡る一覧（先頭が古い）
/** @internal */
export function mergePage(prev: unknown[], page: unknown[], order: "append" | "prepend", limit: number | undefined): unknown[] {
  if (order === "append") {
    const merged = [...prev, ...page];
    return limit === undefined ? merged : merged.slice(0, limit);
  }
  const merged = [...page, ...prev];
  return limit === undefined || merged.length <= limit ? merged : merged.slice(merged.length - limit);
}

// ---- 写しへ置く単位 ----

type RouteOp<R extends RouteId> = Parameters<RouteClient<R>["call"]>[0];

type ReadOp<R extends RouteId> = {
  op: RouteOp<R>;
  // 読む条件のアイテム。続きのページは cursor を足して送る
  item: Readonly<Record<string, unknown>>;
  // all は next_cursor が null になるまで読む。first は最初のページだけ読み、続きは loadMore で読む
  pages?: "all" | "first";
  // perProject のとき、このアイテムの写しの対象。対象の ID は `<prefix>:<プロジェクトの ID>`
  perProject?: { kind: SnapshotKind; prefix: string };
};

// 操作の名前を鍵にした、読めた結果（get は item、list は行の配列）
type ReadParts = Readonly<Record<string, unknown>>;

export type ReadSpec<R extends RouteId, T> = {
  reads: readonly [ReadOp<R>, ...ReadOp<R>[]];
  // 1 件にまとめて写しへ置く対象（「写しへ置く単位」の表の行）
  snapshot?: { kind: SnapshotKind; targetId: string };
  order?: "append" | "prepend";
  // R16 のプロジェクトごとの読み分け。今見られるプロジェクトを projects.list の全ページで決める
  perProject?: { projects: () => Promise<ProjectsCheck> };
  // 対象が属するプロジェクト。404 を受けたときに保留へ渡す。無ければ前の値から集める
  projectId?: string;
  // ページ一覧の「オフライン」の列
  offline?: "readable" | "unreadable";
  // 読み直しを写しへ置いた後、送る列の件を重ねた写しの値を出す（会話への投稿の先映し。#28 の Task 12）
  overlaid?: true;
  // サインインの戻り先
  returnTo: string;
  select: (parts: ReadParts) => T;
};

/** @internal */
export type ReadPart = { kind: "ok"; value: unknown; complete: boolean } | { kind: "error" } | { kind: "notFound" };

type ReadGroup = {
  snapshot?: { kind: SnapshotKind; targetId: string };
  projectId?: string;
  // 読み出しの操作の名前ごとの結果
  parts: ReadonlyMap<string, ReadPart>;
  // 前の写しの値。読めなかった部分を残すのに使う
  previous: unknown;
};

type ReadResults = { groups: readonly ReadGroup[] };

// 写しの 1 件の値を、操作の名前を鍵にした値へ戻す。操作が 1 つなら値そのものがその操作の結果
function partsOf(ops: readonly string[], value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (ops.length === 1) return { [ops[0]!]: value };
  return typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
}

function snapshotValueOf(ops: readonly string[], parts: Record<string, unknown>): unknown {
  return ops.length === 1 ? parts[ops[0]!] : parts;
}

// 写しの値が、今の読み出しの置く形か。前の版のフロントは、同じ対象に別の操作の組で置いていることがある（#584）。
// 読めなかった操作は組に無いことがあるので、足りない操作は許し、余る操作は形の違いとする
function fitsReads(ops: readonly string[], value: unknown): boolean {
  const isRecord = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  const fits = (op: string, v: unknown) => (verbOf(op) === "list" ? Array.isArray(v) : isRecord(v));
  if (ops.length === 1) return fits(ops[0]!, value);
  return isRecord(value) && Object.entries(value as object).every(([op, v]) => ops.includes(op) && fits(op, v));
}

type Device = NonNullable<ScreenIo["device"]>;

// ページの読み出しの写しを読む。今の読み出しと形の違う写しは使わず、mismatch にする
async function readStored(
  device: Device,
  snapshot: { kind: SnapshotKind; targetId: string },
  ops: readonly string[],
): Promise<Awaited<ReturnType<Device["readSnapshot"]>> | { kind: "mismatch" }> {
  const found = await device.readSnapshot(snapshot.kind, snapshot.targetId);
  return found.kind === "value" && !fitsReads(ops, found.value) ? { kind: "mismatch" } : found;
}

// 1 つのページの読み出しの結果を、写しの種類と対象の ID の組に組む。読めなかった部分は前の値のまま残す
/** @internal */
export function toScreenRead<R extends RouteId>(spec: ReadSpec<R, unknown>, results: ReadResults): OkRead {
  const out: OkRead = { kind: "ok", snapshots: [], missing: [] };
  for (const group of results.groups) {
    if (group.snapshot === undefined) continue;
    const ops = [...group.parts.keys()];
    const statuses = [...group.parts.values()];
    if (statuses.some((p) => p.kind === "notFound")) {
      const projectId = group.projectId ?? projectIdsOf(group.snapshot.kind, group.previous)[0];
      if (projectId !== undefined) out.missing.push({ ...group.snapshot, projectId });
      continue;
    }
    if (!statuses.some((p) => p.kind === "ok")) continue;
    const parts = partsOf(ops, group.previous);
    for (const [op, part] of group.parts) if (part.kind === "ok") parts[op] = part.value;
    out.snapshots.push({ ...group.snapshot, value: snapshotValueOf(ops, parts) });
  }
  return out;
}

// ---- 状態 ----

/** @internal */
export type ReadState<T> =
  | { kind: "loading" }
  | {
      kind: "rows";
      value: T;
      // 写しを出している（読み直しの前か、読み直せなかった）
      stale: boolean;
      // 読み直せなかった時刻
      failedAt: number | null;
      // perProject のとき、一時的に読めなかったプロジェクトの数
      unreadProjects?: number;
      generation: number;
    }
  | { kind: "empty"; value: T; generation: number }
  | { kind: "error"; reason?: string }
  | { kind: "notFound" }
  | { kind: "offline"; value: T | null }
  | { kind: "held" };

export type ScreenReadView<T> = ReadState<T> & {
  reload(): void;
  // first で読んだ一覧の続きがあれば読み足す
  loadMore: (() => void) | null;
  // 読み直しを頼んでから、その読み出しが終わるまでの間。読み直しの間も前の値を出し続けるので、古い値と見分けるのに使う
  reloading: boolean;
};

/** 読み出しの応答の一覧の値を行の並びにする。配列でなければ 0 件 */
export const rowsOf = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

// 読み出しの値。読み込み中・エラーなどで値が無ければ null
export function valueOf<T>(read: ScreenReadView<T>): T | null {
  return read.kind === "rows" || read.kind === "empty" || read.kind === "offline" ? read.value : null;
}

// 内側の状態。parts は描き分けの前の値で、プロジェクトの照合に使う
type Inner = {
  state: ReadState<ReadParts>;
  projects: readonly string[];
  cursors: Readonly<Record<string, string | null>>;
};

const LOADING: Inner = { state: { kind: "loading" }, projects: [], cursors: {} };

export type ReadOptions = {
  generation?: AuthzGeneration;
  // 端末のデータを使えないときのメモリの保留
  hold?: MemoryHold;
};

type Fetched = { verdict: ReadVerdict; value: unknown; cursor: string | null };

// 同じセッション・操作・アイテムの組の読み出しは、進行中の 1 つにまとめる。アカウントを切り替えた直後の読み出しに、
// 前のセッションで送った応答を渡さない
const inflight = new WeakMap<object, Map<string, Promise<ApiReply>>>();

function callShared<R extends RouteId>(client: RouteClient<R>, owner: SessionOwner, op: RouteOp<R>, item: unknown): Promise<ApiReply> {
  let byKey = inflight.get(client);
  if (byKey === undefined) {
    byKey = new Map();
    inflight.set(client, byKey);
  }
  const key = JSON.stringify([owner.userId, owner.fingerprint, op, item]);
  const found = byKey.get(key);
  if (found !== undefined) return found;
  const map = byKey;
  const call = (client.call as unknown as (n: string, items: readonly [unknown]) => Promise<ApiReply>)(op, [item]).finally(() =>
    map.delete(key),
  );
  map.set(key, call);
  return call;
}

// ページは送る口の値を import しない（screens-use-route-client-only）ので、セッションの照合をここに持つ
const sameSession = (a: SessionOwner, b: SessionOwner): boolean => a.userId === b.userId && a.fingerprint === b.fingerprint;

const verbOf = (op: string): "get" | "list" => (op.endsWith(".list") ? "list" : "get");

function pageOf(verdict: ReadVerdict): { value: unknown; cursor: string | null } {
  if (verdict.kind !== "rows" && verdict.kind !== "empty") return { value: undefined, cursor: null };
  const first = verdict.results[0] as Extract<ItemResult, { ok: true }> | undefined;
  if (first?.items !== undefined) return { value: first.items, cursor: first.next_cursor ?? null };
  return { value: first?.item, cursor: null };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function useScreenRead<R extends RouteId, T>(
  spec: ReadSpec<R, T>,
  client: RouteClient<R>,
  io: ScreenIo,
  options: ReadOptions = {},
): ScreenReadView<T> {
  const generation = options.generation ?? defaultGeneration();
  const hold = options.hold;
  const [inner, setInner] = useState<Inner>(LOADING);
  const innerRef = useRef(inner);
  innerRef.current = inner;
  const specRef = useRef(spec);
  specRef.current = spec;
  // 対象ごとの最後に反映した送信の順番（端末のデータを使えないとき）
  const order = useRef({ sent: 0, applied: 0 });
  // 表示している値の読み出しの鍵と、その鍵で読み足したページの数。読み直しは同じページの数まで読む
  const shownKey = useRef("");
  const depth = useRef({ key: "", pages: 1 });
  const [round, setRound] = useState(0);
  const key = useMemo(
    () => JSON.stringify([spec.reads.map((r) => [r.op, r.item, r.pages, r.perProject]), spec.snapshot]),
    [spec.reads, spec.snapshot],
  );

  const subscribe = useCallback(
    (cb: () => void) => {
      // 既に描いた DOM も、世代の変化を受けたら同期で保留の表示へ切り替える
      const sync = () => flushSync(cb);
      const stops = [generation.subscribe(sync), hold?.subscribe(sync) ?? (() => {})];
      return () => stops.forEach((stop) => stop());
    },
    [generation, hold],
  );
  const current = useSyncExternalStore(subscribe, generation.read, generation.read);
  // 保留の判定を描くたびに読むため、保留の変化で描き直す
  useSyncExternalStore(
    subscribe,
    () => (hold === undefined ? "" : inner.projects.map((p) => hold.verdict(p)).join()),
    () => "",
  );

  const reload = useCallback(() => setRound((n) => n + 1), []);
  // 読み終えた回。round と違えば読み直している
  const [settled, setSettled] = useState(-1);

  useEffect(() => {
    let alive = true;
    if (depth.current.key !== key) depth.current = { key, pages: 1 };
    // この鍵で前に読めた値。読み直しに失敗しても残す
    const kind = innerRef.current.state.kind;
    const memory = shownKey.current === key && (kind === "rows" || kind === "empty") ? innerRef.current : null;
    const set = (next: Inner, sync = false) => {
      if (!alive) return;
      shownKey.current = key;
      if (sync) flushSync(() => setInner(next));
      else setInner(next);
    };
    void run({ spec: specRef.current, client, io, generation, hold, ref: innerRef, memory, depth: depth.current.pages, order: order.current, set, alive: () => alive, again: reload }).catch(() => {
      if (alive && innerRef.current.state.kind === "loading") set({ ...LOADING, state: { kind: "error" } });
    }).finally(() => {
      if (alive) setSettled(round);
    });
    return () => {
      alive = false;
    };
  }, [key, round, client, io, generation, hold, reload]);

  // 値を持たない保留の表示は、世代の変化・メモリの保留の確かめ直し・そろえ方の読み直し（見られる対象の記録か
  // 保留の件数の変化）を受けて読み直す。まだ見られるプロジェクトなら値を出し直す
  const held = inner.state.kind === "held";
  const device = io.device;
  useEffect(() => {
    if (!held) return;
    const stops = [generation.subscribe(reload), hold?.subscribe(reload) ?? (() => {}), device?.subscribe(reload) ?? (() => {})];
    return () => stops.forEach((stop) => stop());
  }, [held, generation, hold, device, reload]);
  // 描いていた値より世代が進んだ。保留の表示を描いたうえで、写しの判定か読み直しで確かめ直す
  const valueGeneration = "generation" in inner.state ? inner.state.generation : null;
  const outdated = valueGeneration !== null && current !== null && current > valueGeneration && inner.projects.length > 0;
  useEffect(() => {
    if (outdated) reload();
  }, [outdated, current, reload]);
  // 書く操作が済み、書いた後の読み直しの表（stale-reads.ts）でこのページの読み出しが当たったら読み直す
  const readOps = spec.reads.map((r) => r.op).join(",");
  useEffect(() => onStaleReads(readOps.split(","), reload), [readOps, reload]);
  const view = describe(inner, current, hold, spec.select);
  const loadMore = useMore(spec, client, io, generation, inner, setInner, () => depth.current.pages++);
  return { ...view, reload, loadMore, reloading: settled !== round };
}

// 内側の状態を描く状態へ。値の世代より今の世代が新しいか、世代を読めなければ、プロジェクトに属する値を描かない
function describe<T>(inner: Inner, current: number | null, hold: MemoryHold | undefined, select: (p: ReadParts) => T): ReadState<T> {
  const { state, projects } = inner;
  const value = "value" in state ? state.value : null;
  if (value !== null && projects.length > 0) {
    const generationOf = "generation" in state ? state.generation : null;
    if (current === null || (generationOf !== null && current > generationOf)) return { kind: "held" };
    const verdicts = hold === undefined ? [] : projects.map((p) => hold.verdict(p));
    if (verdicts.includes("hold")) return { kind: "held" };
    if (verdicts.includes("drop")) return { kind: "notFound" };
  }
  switch (state.kind) {
    case "rows":
    case "empty":
      return { ...state, value: select(state.value) };
    case "offline":
      return { kind: "offline", value: state.value === null ? null : select(state.value) };
    default:
      return state;
  }
}

function opsOf<R extends RouteId>(spec: ReadSpec<R, unknown>): string[] {
  return spec.reads.filter((r) => r.perProject === undefined).map((r) => r.op);
}

type Setter = (next: Inner, sync?: boolean) => void;

// 1 回の読み出しに要るもの
type ReadRun<R extends RouteId, T> = {
  spec: ReadSpec<R, T>;
  client: RouteClient<R>;
  io: ScreenIo;
  generation: AuthzGeneration;
  hold: MemoryHold | undefined;
  // 今の表示
  ref: { current: Inner };
  // この鍵で前に読めた値
  memory: Inner | null;
  // 読み足したページの数
  depth: number;
  order: { sent: number; applied: number };
  set: Setter;
  alive: () => boolean;
  again: () => void;
};

async function run<R extends RouteId, T>(r: ReadRun<R, T>): Promise<void> {
  const { spec, io, memory, set, alive } = r;
  const device = io.device;
  let shown: Inner | null = null;

  // 1. 写しを先に出す
  if (device !== null && spec.snapshot !== undefined) {
    const found = await readStored(device, spec.snapshot, opsOf(spec));
    if (!alive() || found.kind === "session") return;
    // 出した値を ref が映す前に 2 の判定をするので、間に await を挟まない
    shown = showSnapshot(r, spec.snapshot.kind, found);
  }

  // プロジェクトごとの読み分けは、場所の一覧の写しのプロジェクトごとの写しをつないで先に出す
  if (device !== null && spec.perProject !== undefined && (memory === null || !io.online())) {
    const stored = await storedPerProject(spec, device);
    if (!alive()) return;
    if (stored !== null) {
      shown = stored;
      set(stored);
    }
  }

  // 2. つながっていなければ読み直さない
  if (!io.online()) return showOffline(r, shown);

  if (spec.perProject !== undefined) return runPerProject(spec, r.client, io, r.generation, r.hold, r.ref, r.order, set, alive, r.again);
  return reread(r, shown);
}

// 写しの値を古い印を付けて出し、出した値を返す。値が無ければ null（保留なら保留の表示にする）
function showSnapshot<R extends RouteId, T>({ spec, memory, set }: ReadRun<R, T>, kind: SnapshotKind, found: Awaited<ReturnType<typeof readStored>>): Inner | null {
  if (found.kind === "held") set({ ...LOADING, state: { kind: "held" } });
  if (found.kind !== "value") return null;
  const shown: Inner = {
    state: { kind: "rows", value: partsOf(opsOf(spec), found.value), stale: true, failedAt: null, generation: found.generation },
    projects: projectIdsOf(kind, found.value),
    // 読み直しの間も「続き」を残す
    cursors: memory?.cursors ?? {},
  };
  set(shown);
  return shown;
}

// つながっていないときの表示。「読める」ルートは先に出した写しを、端末のデータを使えないか「読めない」ルートは表示中の行を出す
function showOffline<R extends RouteId, T>({ spec, io, ref, set }: ReadRun<R, T>, shown: Inner | null): void {
  const readable = (spec.offline ?? "readable") === "readable" && io.device !== null;
  const base = readable ? shown : ref.current;
  if (base === null || base.state.kind !== "rows") set({ state: { kind: "offline", value: null }, projects: [], cursors: {} });
  else set({ state: { kind: "offline", value: base.state.value }, projects: base.projects, cursors: {} });
}

// 3. 送る前に番号とセッションを取り、読み直した結果を出す。shown は先に出した写し
async function reread<R extends RouteId, T>(r: ReadRun<R, T>, shown: Inner | null): Promise<void> {
  const { spec, io, generation, hold, memory, order, set, alive, again } = r;
  const ticket = await ticketOf(io, generation);
  if (ticket === null || !alive()) return;
  const sent = ++order.sent;
  const fetched = await fetchReads(r, ticket.owner);
  if (fetched === "stop") return;

  const ops = opsOf(spec);
  const { verdict } = fetched.get(spec.reads[0].op)!;
  const parts = new Map([...fetched].map(([op, f]) => [op, partOf(f)]));
  const previous = shown !== null && shown.state.kind === "rows" ? snapshotValueOf(ops, { ...shown.state.value }) : null;
  const read = toScreenRead(spec, {
    groups: [{ snapshot: spec.snapshot, projectId: spec.projectId, parts, previous }],
  });

  if (verdict.kind === "aborted") return;
  if (verdict.kind === "error") return showFailed(io, shown ?? memory, verdict.reason, set);
  if (verdict.kind === "notFound") return applyNotFound(spec, io, ticket, read, shown, hold, sent, order, set, again);

  const { projects, cursors, next } = mergedInner(r, fetched, parts, previous === null ? carriedParts(memory, ticket.generation) : partsOf(ops, previous));
  const result = await present(io, ticket, read, projects, generation, hold, sent, order, next, set, alive, again);
  // 写しに残った新しい値か、削除の印のとおりの表示へ戻す。送る列の件を重ねるページは、重ねた写しの値を出す
  if (result === "dropped") await showStored(spec, io, ops, set, again);
  else if (result === "shown" && spec.overlaid === true) await showOverlaid(spec, io, ops, cursors, set);
}

// ページの読み出しを順に送り、操作の名前ごとの結果にする。読み出しをやめるなら stop
async function fetchReads<R extends RouteId, T>({ spec, client, io, depth, alive }: ReadRun<R, T>, owner: SessionOwner): Promise<Map<string, Fetched> | "stop"> {
  const fetched = new Map<string, Fetched>();
  for (const read of spec.reads) {
    const limit = spec.snapshot === undefined ? undefined : kindDefOf(spec.snapshot.kind)?.limit;
    const result = await fetchAll(client, read, read.item, io, spec.returnTo, owner, {
      depth,
      merge: (rows, page) => mergePage(rows, page, spec.order ?? "append", limit),
    });
    if (result === "stop" || !alive()) return "stop";
    fetched.set(read.op, result);
  }
  return fetched;
}

// 読み直せなかった。前の値（kept）を残し、上に「読み直せませんでした」を出す
function showFailed(io: ScreenIo, kept: Inner | null, reason: string | undefined, set: Setter): void {
  if (kept === null) set({ ...LOADING, state: { kind: "error", ...(reason === undefined ? {} : { reason }) } });
  else if (kept.state.kind === "rows") set({ ...kept, state: { ...kept.state, failedAt: io.clock.epochMs() } });
}

// 読めた部分を前の値（before）に重ねた、行ありか空の状態。世代は出すときに決まるので、next で受ける
function mergedInner<R extends RouteId, T>(
  { spec, io }: ReadRun<R, T>,
  fetched: ReadonlyMap<string, Fetched>,
  parts: ReadonlyMap<string, ReadPart>,
  before: ReadParts,
): Pick<Inner, "projects" | "cursors"> & { next: (gen: number) => Inner } {
  const value: Record<string, unknown> = { ...before };
  for (const [op, part] of parts) if (part.kind === "ok") value[op] = part.value;
  const projects = projectIdsOf(spec.snapshot?.kind ?? "section", value);
  const cursors = Object.fromEntries([...fetched].map(([op, f]) => [op, f.cursor]));
  const empty = fetched.get(spec.reads[0].op)!.verdict.kind === "empty";
  // 主でない読み出しだけが失敗したときも、その部分は前の値のままなので「読み直せませんでした」を出す
  const failedAt = [...fetched.values()].some((f) => f.verdict.kind === "error") ? io.clock.epochMs() : null;
  const next = (gen: number): Inner => ({
    state: empty ? { kind: "empty", value, generation: gen } : { kind: "rows", value, stale: false, failedAt, generation: gen },
    projects,
    cursors,
  });
  return { projects, cursors, next };
}

// 読めなかった部分に残す、前に読めた値。失効の世代が進む前の値は引き継がない。
// 見られなくなったプロジェクトが新しい世代の値として残るため
function carriedParts(memory: Inner | null, generation: number | null): ReadParts {
  if (memory === null || !("generation" in memory.state) || memory.state.generation !== generation) return {};
  return memory.state.value;
}

// 読み直した値を出す。端末のデータを使えれば応答を置いてから出し、置いた結果を返す（保留なら保留の表示にする）。
// 使えなければ、世代とセッションが送る前と同じで、後に送った応答を反映していないときだけ出して "applied" を返す。
// どちらも、出さずに止めたら null
async function present(
  io: ScreenIo,
  ticket: ReadTicket | { generation: number | null; owner: SessionOwner },
  read: OkRead,
  projects: readonly string[],
  generation: AuthzGeneration,
  hold: MemoryHold | undefined,
  sent: number,
  order: { sent: number; applied: number },
  next: (gen: number) => Inner,
  set: Setter,
  alive: () => boolean,
  again: () => void,
): Promise<Awaited<ReturnType<ScreenDevice["apply"]>> | "applied" | null> {
  if (io.device !== null && "fetchSeq" in ticket) {
    const result = await applyShown(io.device, ticket, read, projects, generation, (gen) => set(next(gen), true));
    if (!alive()) return null;
    if (result === "held") set({ ...LOADING, state: { kind: "held" } });
    return result;
  }
  // 前のセッションの応答は捨てる。世代が進んでいれば保留の表示にして確かめ直し、読み直す
  const gen = await checkUnstored(io, generation, hold, ticket, set, alive, again);
  if (gen === null || sent <= order.applied) return null;
  order.applied = sent;
  set(next(gen), true);
  return "applied";
}

// 端末のデータを使えないときの応答の照合。前のセッションの応答は捨てる。送った後に世代が進んだか世代を読めなければ、
// 保留の表示にしてメモリの保留に確かめ直させ、世代を読めれば新しい世代で読み直す。どちらも null を返す
async function checkUnstored(
  io: ScreenIo,
  generation: AuthzGeneration,
  hold: MemoryHold | undefined,
  ticket: { generation: number | null; owner: SessionOwner },
  set: Setter,
  alive: () => boolean,
  again: () => void,
): Promise<number | null> {
  if (!(await io.auth.isCurrent(ticket.owner)) || !alive()) return null;
  const gen = generation.read();
  if (gen !== null && gen === ticket.generation) return gen;
  set({ ...LOADING, state: { kind: "held" } }, true);
  await hold?.recheck();
  // 世代を読めないままなら、読めるようになって世代の知らせが届くまで保留の表示を続ける
  if (alive() && generation.read() !== null) again();
  return null;
}

// 応答を端末のデータへ置く。置けたら、今の世代の値を出す（世代を読めなければ出さない）
function applyShown(
  device: ScreenDevice,
  ticket: ReadTicket,
  read: Parameters<ScreenDevice["apply"]>[1],
  projects: readonly string[],
  generation: AuthzGeneration,
  show: (gen: number) => void,
): ReturnType<ScreenDevice["apply"]> {
  return device.apply(ticket, read, projects.map((project) => ({ project })), () => {
    const gen = generation.read();
    if (gen !== null) show(gen);
  });
}

async function ticketOf(io: ScreenIo, generation: AuthzGeneration): Promise<ReadTicket | { generation: number | null; owner: SessionOwner } | null> {
  if (io.device !== null) return io.device.begin();
  const owner = io.auth.current();
  return owner === null ? null : { generation: generation.read(), owner };
}

function partOf(f: Fetched): ReadPart {
  if (f.verdict.kind === "notFound") return { kind: "notFound" };
  if (f.verdict.kind === "rows" || f.verdict.kind === "empty") return { kind: "ok", value: f.value, complete: f.cursor === null };
  return { kind: "error" };
}

// 1 つの読み出しを送る。pages が all なら全ページ読み、途中で失敗したらその読み出しをエラーにする。
// 401 は送ったセッションで分け、取り直せたら 1 回だけ送り直す。サインインへ移るか前のセッションなら stop。
// 送る前に取ったセッション（owner）と違うセッションで送られた応答も stop にし、表示に使わない
async function fetchAll<R extends RouteId>(
  client: RouteClient<R>,
  read: ReadOp<R>,
  item: Readonly<Record<string, unknown>>,
  io: ScreenIo,
  returnTo: string,
  owner: SessionOwner,
  // 最初のページだけの読み出しで、読み足したページの数まで続きを読むときの重ね方
  more: { depth: number; merge: (rows: unknown[], page: unknown[]) => unknown[] } = { depth: 1, merge: (rows) => rows },
): Promise<Fetched | "stop"> {
  const verb = verbOf(read.op);
  let pages = 0;
  let rows: unknown[] | null = null;
  let cursor: string | null = null;
  let verdict: ReadVerdict;
  for (;;) {
    const send = () => callShared(client, owner, read.op, cursor === null ? item : { ...item, cursor });
    let reply = await send();
    for (let attempt = 0; ; attempt++) {
      if (reply.kind !== "aborted" && !sameSession(owner, reply.owner)) return "stop";
      verdict = classifyRead(reply, verb);
      if (verdict.kind !== "auth") break;
      const handled = await handleAuthReply(reply, io.auth, returnTo);
      if (handled !== "retry" || attempt >= AUTH_RETRY) return "stop";
      reply = await send();
    }
    if (verdict.kind !== "rows" && verdict.kind !== "empty") return { verdict, value: undefined, cursor: null };
    const page = pageOf(verdict);
    if (!Array.isArray(page.value)) return { verdict, value: page.value, cursor: null };
    rows = rows === null ? page.value : read.pages === "all" ? mergePage(rows, page.value, "append", undefined) : more.merge(rows, page.value);
    cursor = page.cursor;
    pages += 1;
    // 絞り込みに当たる行がまだ無いページ（行が空で続きがある）は、行が現れるか終わるまで読み進める
    if (cursor === null || (read.pages !== "all" && pages >= more.depth && rows.length > 0)) break;
  }
  const kind = rows.length === 0 ? "empty" : "rows";
  return { verdict: { kind, results: (verdict as { results: readonly unknown[] }).results }, value: rows, cursor };
}

async function applyNotFound<R extends RouteId, T>(
  spec: ReadSpec<R, T>,
  io: ScreenIo,
  ticket: ReadTicket | { generation: number | null; owner: SessionOwner },
  read: OkRead,
  shown: Inner | null,
  hold: MemoryHold | undefined,
  sent: number,
  order: { sent: number; applied: number },
  set: Setter,
  again: () => void,
): Promise<void> {
  const projectId = spec.projectId ?? shown?.projects[0];
  const device = io.device;
  if (device !== null && "fetchSeq" in ticket) {
    const result = await device.apply(ticket, read, [], () => set({ ...LOADING, state: { kind: "notFound" } }, true));
    if (result === "held") set({ ...LOADING, state: { kind: "held" } });
    if (result === "dropped") await showStored(spec, io, opsOf(spec), set, again);
    return;
  }
  if (!(await io.auth.isCurrent(ticket.owner))) return;
  // 後に送った読み出しが 404 になった後に、古い成功を出さない
  order.applied = Math.max(order.applied, sent);
  set({ ...LOADING, state: { kind: "notFound" } }, true);
  if (projectId !== undefined) await hold?.hold(projectId);
}

// 読み直しを写しへ置いた後に、送る列の件を重ねた写しの値を出す。写しを読めなければ、読み直した値の表示のままにする
async function showOverlaid<R extends RouteId, T>(
  spec: ReadSpec<R, T>,
  io: ScreenIo,
  ops: string[],
  // 読み直した一覧の続き。重ねた値を出しても読み足せるように残す
  cursors: Inner["cursors"],
  set: Setter,
): Promise<void> {
  if (io.device === null || spec.snapshot === undefined) return;
  const found = await readStored(io.device, spec.snapshot, ops);
  if (found.kind !== "value") return;
  set({
    state: { kind: "rows", value: partsOf(ops, found.value), stale: false, failedAt: null, generation: found.generation },
    projects: projectIdsOf(spec.snapshot.kind, found.value),
    cursors,
  });
}

type FoundSnapshot = Extract<Awaited<ReturnType<Device["readSnapshot"]>>, { kind: "value" }>;

// 写しの値を、読み直し済みで続きの無い行ありの状態にする
function storedRowsOf(kind: SnapshotKind, ops: string[], found: FoundSnapshot): Inner {
  return {
    state: { kind: "rows", value: partsOf(ops, found.value), stale: false, failedAt: null, generation: found.generation },
    projects: projectIdsOf(kind, found.value),
    cursors: {},
  };
}

// apply が退けた応答の後に、写しに残った値を出し直す。残った写しの形が違えば、新しい番号で読み直す。
// プロジェクトに属さない一覧には「見つからない」が無いので、写しも無ければ読み直す。見られるプロジェクトの一覧より先に送った応答に、
// 見られないプロジェクトの行があると全体が退けられ、次の読み直しまで一覧が出なくなるため。後に送る番号は、同じ理由では退けられない
async function showStored<R extends RouteId, T>(spec: ReadSpec<R, T>, io: ScreenIo, ops: string[], set: Setter, again: () => void): Promise<void> {
  if (io.device === null || spec.snapshot === undefined) return;
  const found = await readStored(io.device, spec.snapshot, ops);
  if (found.kind === "value") set(storedRowsOf(spec.snapshot.kind, ops, found));
  else if (found.kind === "mismatch" || (found.kind === "none" && spec.projectId === undefined && ops.every((op) => verbOf(op) === "list"))) again();
  else if (found.kind === "held") set({ ...LOADING, state: { kind: "held" } });
  else if (found.kind === "none") set({ ...LOADING, state: { kind: "notFound" } });
}

// ---- R16 のプロジェクトごとの読み分け ----

type ProjectOutcome = { kind: "ok"; value: unknown } | { kind: "notFound" } | { kind: "temporary" };
type PageOutcome = { kind: "ok"; value: unknown; cursor: string | null } | { kind: "notFound" } | { kind: "temporary" };

// プロジェクトごとのアイテムを 1 つのリクエストに入れて 1 ページ分を読む。cursor があるプロジェクトは、
// 同じ project_ids と条件に cursor を足す。送る前に取ったセッションと違うセッションで送られた応答なら null
async function sendPage<R extends RouteId>(
  client: RouteClient<R>,
  read: ReadOp<R>,
  cursors: ReadonlyMap<string, string | null>,
  io: ScreenIo,
  owner: SessionOwner,
): Promise<Map<string, PageOutcome> | null> {
  const out = new Map<string, PageOutcome>();
  const projects = [...cursors.keys()];
  const itemOf = (p: string) => {
    const cursor = cursors.get(p) ?? null;
    return cursor === null ? { ...read.item, project_ids: [p] } : { ...read.item, project_ids: [p], cursor };
  };
  let foreign = false;
  const call = async (ps: readonly string[]) => {
    const reply = await (client.call as unknown as (n: string, items: readonly unknown[]) => Promise<ApiReply>)(read.op, ps.map(itemOf));
    if (reply.kind !== "aborted" && !sameSession(owner, reply.owner)) foreign = true;
    return reply;
  };
  const take = (ps: readonly string[], reply: Response) => {
    const results = reply.result.ok ? (reply.result.results as readonly ItemResult[]) : [];
    ps.forEach((p, i) => {
      const r = results[i];
      if (r === undefined) out.set(p, { kind: "temporary" });
      else if (r.ok) out.set(p, { kind: "ok", value: r.items ?? r.item, cursor: r.items === undefined ? null : (r.next_cursor ?? null) });
      else out.set(p, r.status === 404 ? { kind: "notFound" } : { kind: "temporary" });
    });
  };
  let reply = await call(projects);
  // 要求全体の 429 は分けず、待ってから同じリクエストを 1 回送る
  if (reply.kind === "response" && reply.status === 429) {
    const now = io.clock.epochMs();
    await sleep(Math.max(0, retryUntilFrom(reply.retryAfter, reply.date, now, 0).retryUntil - now));
    reply = await call(projects);
  }
  if (foreign) return null;
  if (reply.kind === "response" && reply.result.ok) {
    take(projects, reply);
    return out;
  }
  const whole = reply.kind === "network" || (reply.kind === "response" && reply.status >= 500);
  if (!whole) {
    for (const p of projects) out.set(p, { kind: "temporary" });
    return out;
  }
  // 要求全体の 5xx・通信の失敗は、プロジェクトごとのリクエストに分けて送り直し、失敗したプロジェクトを特定する
  for (const p of projects) {
    const single = await call([p]);
    if (foreign) return null;
    if (single.kind === "response" && single.result.ok) take([p], single);
    else out.set(p, { kind: "temporary" });
  }
  return out;
}

// プロジェクトごとに全ページを読む。続きのページを読めなかったプロジェクトは、途中までの行を出さず一時的な失敗にする
async function sendPerProject<R extends RouteId>(
  client: RouteClient<R>,
  read: ReadOp<R>,
  projects: readonly string[],
  io: ScreenIo,
  owner: SessionOwner,
): Promise<Map<string, ProjectOutcome> | null> {
  const out = new Map<string, ProjectOutcome>();
  const rows = new Map<string, unknown[]>();
  let cursors = new Map<string, string | null>(projects.map((p) => [p, null]));
  while (cursors.size > 0) {
    const page = await sendPage(client, read, cursors, io, owner);
    if (page === null) return null;
    const next = new Map<string, string>();
    for (const [p, o] of page) {
      if (o.kind !== "ok") out.set(p, o);
      else if (!Array.isArray(o.value)) out.set(p, { kind: "ok", value: o.value });
      else {
        const merged = [...(rows.get(p) ?? []), ...o.value];
        rows.set(p, merged);
        if (o.cursor === null) out.set(p, { kind: "ok", value: merged });
        else next.set(p, o.cursor);
      }
    }
    cursors = next;
  }
  return out;
}

// 写しの対象（種類と対象の ID の前置き）ごとの操作の名前
function targetsOf<R extends RouteId>(spec: ReadSpec<R, unknown>): { kind: SnapshotKind; prefix: string; ops: string[] }[] {
  const targets = new Map<string, { kind: SnapshotKind; prefix: string; ops: string[] }>();
  for (const read of spec.reads) {
    if (read.perProject === undefined) continue;
    const { kind, prefix } = read.perProject;
    const key = `${kind}\u0000${prefix}`;
    const found = targets.get(key) ?? { kind, prefix, ops: [] };
    found.ops.push(read.op);
    targets.set(key, found);
  }
  return [...targets.values()];
}

// 場所の一覧の写し（そろえ方の段 1 が置く）のプロジェクトごとの写しを、操作ごとの行につなぐ。1 件も無ければ null。
// 保留か見られない写しは足さない
async function storedPerProject<R extends RouteId>(spec: ReadSpec<R, unknown>, device: NonNullable<ScreenIo["device"]>): Promise<Inner | null> {
  const places = await device.readSnapshot("places", "places");
  if (places.kind !== "value") return null;
  const listed = (places.value as { projects?: readonly { project_id: string }[] } | null)?.projects ?? [];
  const value: Record<string, unknown[]> = {};
  const projects = new Set<string>();
  for (const { project_id } of listed) {
    for (const target of targetsOf(spec)) {
      const found = await readStored(device, { kind: target.kind, targetId: `${target.prefix}:${project_id}` }, target.ops);
      if (found.kind !== "value") continue;
      projects.add(project_id);
      for (const [op, rows] of Object.entries(partsOf(target.ops, found.value))) {
        if (Array.isArray(rows)) value[op] = [...(value[op] ?? []), ...rows];
      }
    }
  }
  if (projects.size === 0) return null;
  return {
    state: { kind: "rows", value, stale: true, failedAt: null, generation: places.generation },
    projects: [...projects],
    cursors: {},
  };
}

async function runPerProject<R extends RouteId, T>(
  spec: ReadSpec<R, T>,
  client: RouteClient<R>,
  io: ScreenIo,
  generation: AuthzGeneration,
  hold: MemoryHold | undefined,
  ref: { current: Inner },
  order: { sent: number; applied: number },
  set: Setter,
  alive: () => boolean,
  again: () => void,
): Promise<void> {
  const check = spec.perProject!;
  const ticket = await ticketOf(io, generation);
  if (ticket === null) return;
  const sent = ++order.sent;
  const listed = await check.projects();
  if (!alive()) return;
  if (listed.kind !== "ok") {
    // 表示中の行を出したまま「読み直せませんでした」。数は出さない
    const shown = ref.current;
    if (shown.state.kind === "rows") set({ ...shown, state: { ...shown.state, failedAt: io.clock.epochMs(), unreadProjects: undefined } });
    else set({ ...LOADING, state: { kind: "error" } });
    return;
  }
  const projects = listed.projectIds;
  const reads = spec.reads.filter((r) => r.perProject !== undefined);
  const outcomes = new Map<string, Map<string, ProjectOutcome>>();
  for (const read of reads) {
    const byProject = await sendPerProject(client, read, projects, io, ticket.owner);
    // 前のセッションで送った応答は使わない
    if (byProject === null || !alive()) return;
    outcomes.set(read.op, byProject);
  }

  const temporary = new Set<string>();
  const notFound = new Set<string>();
  for (const byProject of outcomes.values()) {
    for (const [p, o] of byProject) {
      if (o.kind === "temporary") temporary.add(p);
      if (o.kind === "notFound") notFound.add(p);
    }
  }
  // 一時的に失敗したプロジェクトは、今も見られるかを読み直してから数える
  let counted = new Set<string>();
  if (temporary.size > 0) {
    const again = await check.projects();
    if (again.kind === "ok") {
      const ids = new Set(again.projectIds);
      for (const p of temporary) {
        if (ids.has(p)) counted.add(p);
        else notFound.add(p);
      }
    } else counted = new Set();
  }

  // 写しの対象ごとにまとめる
  const groups: (ReadGroup & { projectId: string })[] = [];
  const keyOf = (r: ReadOp<R>, p: string) => `${r.perProject!.kind}\u0000${r.perProject!.prefix}:${p}`;
  const byTarget = new Map<string, { snapshot: { kind: SnapshotKind; targetId: string }; projectId: string; parts: Map<string, ReadPart> }>();
  for (const p of projects) {
    for (const read of reads) {
      const k = keyOf(read, p);
      let g = byTarget.get(k);
      if (g === undefined) {
        g = { snapshot: { kind: read.perProject!.kind, targetId: `${read.perProject!.prefix}:${p}` }, projectId: p, parts: new Map() };
        byTarget.set(k, g);
      }
      const o = outcomes.get(read.op)?.get(p);
      g.parts.set(read.op, o?.kind === "ok" ? { kind: "ok", value: o.value, complete: true } : notFound.has(p) ? { kind: "notFound" } : { kind: "error" });
    }
  }
  // 数えるプロジェクトの行は、前の写しから出す
  const stored = new Map<string, unknown>();
  if (io.device !== null) {
    for (const g of byTarget.values()) {
      if (!counted.has(g.projectId)) continue;
      const found = await readStored(io.device, g.snapshot, [...g.parts.keys()]);
      if (found.kind === "value") stored.set(`${g.snapshot.kind}\u0000${g.snapshot.targetId}`, found.value);
    }
  }
  for (const g of byTarget.values()) {
    groups.push({ ...g, previous: stored.get(`${g.snapshot.kind}\u0000${g.snapshot.targetId}`) ?? null });
  }
  const read = toScreenRead(spec as ReadSpec<R, unknown>, { groups });

  // 成功したプロジェクトの行と、数えるプロジェクトの前の写しの行をつなぐ
  const value: Record<string, unknown[]> = {};
  for (const g of groups) {
    for (const [op, part] of g.parts) {
      const rows = part.kind === "ok" ? part.value : counted.has(g.projectId) ? partsOf([...g.parts.keys()], g.previous)[op] : undefined;
      if (Array.isArray(rows)) value[op] = [...(value[op] ?? []), ...rows];
      else value[op] ??= [];
    }
  }
  const shownProjects = groups
    .filter((g) => !notFound.has(g.projectId) && (!temporary.has(g.projectId) || counted.has(g.projectId)))
    .map((g) => g.projectId);
  const empty = Object.values(value).every((rows) => rows.length === 0);
  const next = (gen: number): Inner => ({
    // 読めた行が 0 件でも、読めないプロジェクトがあれば数を出すので、空にしない
    state: empty && counted.size === 0
      ? { kind: "empty", value, generation: gen }
      : { kind: "rows", value, stale: false, failedAt: null, unreadProjects: counted.size, generation: gen },
    projects: [...new Set(shownProjects)],
    cursors: {},
  });

  const result = await present(io, ticket, read, [...new Set(shownProjects)], generation, hold, sent, order, next, set, alive, again);
  // 後に読んだ写し（そろえ方の回など）がこの応答を退けた。reread の showStored と同じく、置かれた写しを出す。
  // 写しをつなげなければ読み直す（新しい番号で送るので、同じ理由では退けられない）（#449）
  if (result === "dropped") {
    const stored = await storedPerProject(spec, io.device!);
    if (!alive()) return;
    if (stored !== null) set(stored);
    else again();
  }
  // 端末のデータを使えないときは、見つからないプロジェクトをメモリの保留へ渡す
  if (result === "applied") for (const p of notFound) await hold?.hold(p);
}

// ---- 読み足し ----

function useMore<R extends RouteId, T>(
  spec: ReadSpec<R, T>,
  client: RouteClient<R>,
  io: ScreenIo,
  generation: AuthzGeneration,
  inner: Inner,
  setInner: (next: Inner) => void,
  added: () => void,
): (() => void) | null {
  const read = spec.reads.find((r) => r.pages === "first" && typeof inner.cursors[r.op] === "string");
  const busy = useRef(false);
  if (read === undefined || inner.state.kind !== "rows" || !io.online()) return null;
  const limit = spec.snapshot === undefined ? undefined : kindDefOf(spec.snapshot.kind)?.limit;
  const loaded = inner.state.value[read.op];
  // 過去へ遡る一覧は、上限まで読んだら、読み足した古い行をすぐ落とすことになる
  if (spec.order === "prepend" && limit !== undefined && Array.isArray(loaded) && loaded.length >= limit) return null;
  const cursor = inner.cursors[read.op]!;
  return () => {
    if (busy.current) return;
    busy.current = true;
    void (async () => {
      try {
        const ticket = await ticketOf(io, generation);
        if (ticket === null) return;
        const fetched = await fetchAll(client, { ...read, pages: "first" }, { ...read.item, cursor }, io, spec.returnTo, ticket.owner);
        if (fetched === "stop" || !Array.isArray(fetched.value)) return;
        added();
        const state = inner.state;
        if (state.kind !== "rows") return;
        const prev = state.value[read.op];
        const rows = mergePage(Array.isArray(prev) ? prev : [], fetched.value, spec.order ?? "append", limit);
        const value = { ...state.value, [read.op]: rows };
        const next = (gen: number): Inner => ({
          ...inner,
          state: { ...state, value, generation: gen },
          cursors: { ...inner.cursors, [read.op]: fetched.cursor },
        });
        const ops = opsOf(spec);
        if (io.device !== null && "fetchSeq" in ticket && spec.snapshot !== undefined) {
          const ok: OkRead = { kind: "ok", snapshots: [{ ...spec.snapshot, value: snapshotValueOf(ops, value) }], missing: [] };
          await applyShown(io.device, ticket, ok, inner.projects, generation, (gen) => flushSync(() => setInner(next(gen))));
          return;
        }
        const gen = generation.read();
        if (gen === null || gen !== ticket.generation || !(await io.auth.isCurrent(ticket.owner))) return;
        flushSync(() => setInner(next(gen)));
      } finally {
        busy.current = false;
      }
    })();
  };
}
