import { CONTAINER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ListRow, ScreenIo } from "../../app/operations.ts";
import { type UseTranscript, useTranscript } from "../../transcript/use-transcript.ts";
import { type ChangeMarks, ChangeMarksContext, createMarkGate, sessionNumbers, USAGE_GAP_MS, useIsShown, WHOLE } from "../shared/change-marks.ts";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { lastBranchOf, toChunk } from "./chunks.ts";
import { conversationKey } from "./kept-draft.ts";
import type { LocalClient, MachineRow, SessionRow, TalkRead } from "./local-session-types.ts";
import type { LocalInput } from "./question-answer.tsx";
import { createSessionCache, type SessionCache, type SessionRows } from "./session-cache.ts";
import { type BodyWatch, createBodyWatch } from "./body-watch.ts";
import { type ChainReader, createChainReader, pageOf, type Place as TalkPlace } from "./session-chain.ts";

// 手元の会話の読み出し（docs/nd-factory/detail/local-conversation.md の「表示の流れ」）。会話のページ（local-session.tsx）だけが使う。
// 端末のキャッシュ・最新のページ・読み足し・送った文・1 回の読み直しに分け、useLocalSession が組み合わせる

/** 読み出しの間隔（local-conversation.md の決定 205） */
export const POLL_MS = 2000;

export type MessageRow = ListRow<"local_messages.list">;

export const newestOf = (rows: readonly MessageRow[]): number | null => (rows.length === 0 ? null : Math.max(...rows.map((r) => r.seq)));

// ブランチを探す、新しい方のチャンクの数。Claude Code はほとんどの行にブランチを書くので、末尾だけで足りる
const BRANCH_CHUNKS = 5;

/** 送った文と答えを読む会話の数。切り替わる前の会話へ送ったものは、続きの会話へ渡るまでそのままの ID で残る */
const INPUT_CONVERSATIONS = 3;

/**
 * 古い方へ 1 回に読むチャンクの数（開いたときの最新のページと、上へ送ったときに読み足すページ）。サーバーの上限（50 チャンクか 4 MB）より小さく切り、
 * 開いたときに読んで描く量を減らす。画面の数スクロール分に足りなければ、流れの上端に近づいたときに続きを読み足す
 */
const OLDER_PAGE_CHUNKS = 20;

/** 会話 1 つを指す要求の値 */
export const requestOf = ({ machine_id, container_id, session_id }: TalkPlace) => ({ machine_id: machine_id as never, container_id, session_id });

/** 1 つ以上と分かっている要求の並び */
const itemsOf = <T,>(items: readonly T[]): readonly [T, ...T[]] => items as readonly [T, ...T[]];

/** 1 つの会話の、サブエージェントの会話の行と、上限で切って届かなかった残りの数 */
type KnownAgents = { readonly rows: readonly SessionRow[]; readonly remaining: number };

const bySession = ({ agents, session }: Pick<SessionRows, "agents" | "session">): ReadonlyMap<string, KnownAgents> =>
  new Map(agents.map((agent) => [conversationKey(agent), { rows: agents.filter((row) => conversationKey(row) === conversationKey(agent)), remaining: conversationKey(session) === conversationKey(agent) ? (session.subagents_remaining ?? 0) : 0 }]));

/** 読んだ位置。epoch が変わったら（Worker を作り直したら）最新のページから読み直す */
type Position = {
  epoch: number;
  loaded: boolean;
  // サーバーの最新のページより先に、端末にある分を出してよいこと
  restorable: boolean;
  newest: number | null;
  // 読んだ分の最後の会話の鍵
  tip: string;
  gone: boolean;
  // 枠の一覧から会話のつながりを受けたこと
  linked: boolean;
  // 末尾に付いている間に、上限で落とした新しい側を読み直したこと。その後の自動の読み足しは、また新しい側を落とす
  refilled: boolean;
  // 新しい側に、まだ読んでいないページが残っていること
  behind: boolean;
};

/** 会話 1 つの読み出しの部品が分け合うもの。status の外は、会話を開いている間は作り直さない */
type TalkBase = {
  reader: ChainReader;
  cache: SessionCache;
  latest: RefObject<UseTranscript>;
  device: RefObject<ScreenIo["device"]>;
  position: RefObject<Position>;
  /** 流れの末尾に付いているか */
  atEnd: RefObject<boolean>;
  watch: BodyWatch;
  status: TalkRead["status"];
  setStatus: Dispatch<SetStateAction<TalkRead["status"]>>;
  /** 読み出しと「古い分を読む」の入れ違いで連番の順を崩さないよう、1 つずつ行う。signal が中断になったら、終わりを待たずに次を始める */
  serial<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** 見つからない会話にして、読み出しを止める */
  markGone: () => void;
  /** Worker を作り直していたら、持っている分が消えているので、読んだ位置を初めに戻す */
  syncEpoch: () => void;
};

/** 中継が切り替えた会話を 1 本にして読む。会話ごとの写しは、開いた URL の会話に 1 本の分を置く */
function useChainReader(client: LocalClient, { machine_id, container_id, session_id }: TalkPlace): ChainReader {
  return useMemo(
    () =>
      createChainReader(
        async (place, item) =>
          pageOf<MessageRow>(
            await client.call("local_messages.list", [{ ...requestOf(place), ...item, ...(item.direction === "older" ? { limit: OLDER_PAGE_CHUNKS } : {}) }]),
          ),
        { machine_id, container_id, session_id },
      ),
    [client, machine_id, container_id, session_id],
  );
}

function useTalkBase(client: LocalClient, io: ScreenIo, place: TalkPlace, transcript: UseTranscript, exists: boolean): TalkBase {
  const [status, setStatus] = useState<TalkRead["status"]>(exists ? "loading" : "notFound");
  const [cache] = useState(() => createSessionCache(`${place.machine_id}/${place.container_id}/${place.session_id}`));
  const latest = useRef(transcript);
  latest.current = transcript;
  const device = useRef(io.device);
  device.current = io.device;
  const position = useRef<Position>({ epoch: -1, loaded: false, restorable: true, newest: null, tip: conversationKey(place), gone: !exists, linked: false, refilled: false, behind: false });
  const atEnd = useRef(true);
  const [watch] = useState(createBodyWatch);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const serial = useCallback(<T,>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const run = () => {
      signal?.throwIfAborted();
      return task();
    };
    const next = chain.current.then(run, run);
    const givenUp = signal === undefined ? [] : [new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))];
    chain.current = Promise.race([next, ...givenUp]).catch(() => {});
    return next;
  }, []);
  const reader = useChainReader(client, place);
  const markGone = useCallback(() => {
    position.current.gone = true;
    setStatus("notFound");
    cache.clear(device.current);
  }, [cache]);
  const syncEpoch = useCallback(() => {
    const pos = position.current;
    if (pos.epoch === latest.current.epoch) return;
    Object.assign(pos, { epoch: latest.current.epoch, loaded: false, newest: null, restorable: true });
  }, []);
  return { reader, cache, latest, device, position, atEnd, watch, status, setStatus, serial, markGone, syncEpoch };
}

/** 会話・マシン・サブエージェントの行 */
function useTalkRows() {
  const [machine, setMachine] = useState<MachineRow | null>(null);
  const [session, setSession] = useState<SessionRow | null>(null);
  // 会話ごとの、サブエージェントの会話の行。切り替わる前の会話の分は、その会話を読んだときに 1 度だけ読む
  const [agentsOf, setAgentsOf] = useState<ReadonlyMap<string, KnownAgents>>(new Map());
  const knownAgents = useRef(agentsOf);
  const addAgents = useCallback((found: ReadonlyMap<string, KnownAgents>) => setAgentsOf((knownAgents.current = new Map([...knownAgents.current, ...found]))), []);
  const agents = useMemo(() => [...agentsOf.values()].flatMap(({ rows }) => rows), [agentsOf]);
  const agentsRemaining = [...agentsOf.values()].reduce((sum, { remaining }) => sum + remaining, 0);
  return { machine, setMachine, session, setSession, agents, agentsRemaining, knownAgents, addAgents };
}
type TalkRows = ReturnType<typeof useTalkRows>;

type SetOlderMore = (more: boolean) => void;

/** 端末にある分（落ちた Worker に渡していた分か、端末のキャッシュ）を先に出す。続きは、その最後の連番から読む */
function useTalkRestore({ cache, latest, device, position, serial, setStatus, syncEpoch }: TalkBase, { setMachine, setSession, knownAgents, addAgents }: TalkRows, setOlderMore: SetOlderMore) {
  // 端末のキャッシュを調べ終えたか（それまでは「つながると読めます」を出さない）と、キャッシュを受け取った時刻
  const [cacheChecked, setCacheChecked] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const restore = useCallback(
    (signal?: AbortSignal) =>
      serial(async () => {
        syncEpoch();
        const pos = position.current;
        if (pos.gone || pos.loaded || !pos.restorable) return;
        if (cache.tail().items.length === 0) {
          const found = device.current === null ? null : await cache.load(device.current).catch(() => null);
          signal?.throwIfAborted();
          setCacheChecked(true);
          if (found === null) return;
          setCachedAt(found.receivedAt);
          pos.tip = conversationKey(found.rows.session);
          // 先に読めたサーバーの行があれば、それを残す
          setSession((prev) => prev ?? found.rows.session);
          setMachine((prev) => prev ?? found.rows.machine);
          if (knownAgents.current.size === 0) addAgents(bySession(found.rows));
        }
        const { items, older } = cache.tail();
        pos.restorable = false;
        if (items.length > 0) {
          const reload = await latest.current.append(items.map(toChunk), true);
          signal?.throwIfAborted();
          pos.newest = newestOf(items);
          pos.loaded = reload.length === 0;
          setOlderMore(older);
        }
        setStatus((prev) => (prev === "loading" ? "ready" : prev));
      }, signal),
    [addAgents, cache, device, knownAgents, latest, position, serial, setMachine, setOlderMore, setSession, setStatus, syncEpoch],
  );
  return { restore, cacheChecked, cachedAt };
}

/** 最新のページと、その続きの読み出し。どちらも serial の中で呼ぶ */
function useLatestPages({ reader, cache, latest, position, atEnd, watch, markGone }: TalkBase, setOlderMore: SetOlderMore) {
  const loadLatest = useCallback(async (signal?: AbortSignal) => {
    const page = await reader.older(null);
    signal?.throwIfAborted();
    if (page.kind === "notFound") {
      markGone();
      return;
    }
    if (page.kind === "error") throw new Error("read");
    watch.received(page.items.length);
    // 途中で失敗したら、次の読み直しでも最新のページから読む
    position.current.loaded = false;
    await latest.current.reset();
    signal?.throwIfAborted();
    position.current.restorable = false;
    cache.replace(page.items, page.next !== null);
    const reload = await latest.current.append(page.items.map(toChunk), true);
    signal?.throwIfAborted();
    position.current.loaded = reload.length === 0;
    position.current.newest = newestOf(page.items);
    position.current.behind = false;
    setOlderMore(page.next !== null);
  }, [cache, latest, markGone, position, reader, setOlderMore, watch]);

  const readNewer = useCallback(async (signal?: AbortSignal) => {
    const from = latest.current.trimmedAfter;
    if (from !== null) {
      // 新しい方の行を落としている間は、末尾に付いているときだけ読む。古い分を読んでいる途中で読むと、読んでいる所が落ちる
      if (!atEnd.current) return;
      // 落とした境目のチャンクも含めて読む
      position.current.newest = from - 1;
      position.current.refilled = true;
    }
    position.current.behind = true;
    for (let guard = 0; guard < 20; guard += 1) {
      const cursor = position.current.newest;
      const page = cursor === null ? await reader.older(null) : await reader.newer(cursor);
      signal?.throwIfAborted();
      if (page.kind === "stale") return await loadLatest(signal);
      if (page.kind === "notFound") {
        markGone();
        return;
      }
      if (page.kind === "error") throw new Error("read");
      watch.received(page.items.length);
      // 前の読み出しより後に届いた古い応答は捨てる
      const fresh = page.items.filter((row) => cursor === null || row.seq > cursor);
      // 落とした分がサーバーにもう無くても、末尾まで読んだことは伝える
      if (fresh.length > 0 || from !== null) {
        cache.newer(fresh);
        const reload = await latest.current.append(fresh.map(toChunk), page.next === null);
        signal?.throwIfAborted();
        position.current.newest = newestOf(fresh) ?? position.current.newest;
        if (reload.length > 0) {
          position.current.loaded = false;
          return;
        }
      }
      if (page.next === null) {
        position.current.behind = false;
        return;
      }
    }
  }, [atEnd, cache, latest, loadLatest, markGone, position, reader, watch]);
  return { loadLatest, readNewer };
}

/** 流れの上端と下端から、利用者が頼んで読み足す分 */
function useMorePages({ reader, cache, latest, position, atEnd, serial }: TalkBase, loadLatest: () => Promise<void>, setOlderMore: SetOlderMore) {
  const [olderFailed, setOlderFailed] = useState(false);
  const loadOlder = useCallback(async (ahead = false) => {
    // 末尾に付いたまま上限に達した会話で、読み足しと新しい側の読み直しを繰り返さない
    if (ahead && atEnd.current && position.current.refilled) return;
    setOlderFailed(false);
    await serial(async () => {
      const { oldestSeq, trimmedBefore } = latest.current;
      // カーソルの連番のチャンクは返らない。上限で落とした境目のチャンクには落とした行が残るので、そのチャンクから読む
      const cursor = trimmedBefore === null ? oldestSeq : trimmedBefore + 1;
      if (cursor === null) return;
      try {
        const page = await reader.older(cursor);
        if (page.kind !== "ok") throw new Error("read");
        cache.older(page.items, cursor, page.next !== null);
        if (page.items.length > 0) await latest.current.prepend(page.items.map(toChunk));
        setOlderMore(page.next !== null && page.items.length > 0);
      } catch {
        setOlderFailed(true);
      }
    });
  }, [atEnd, cache, latest, position, reader, serial, setOlderMore]);

  const loadNewer = useCallback(async () => {
    await serial(async () => {
      const from = latest.current.trimmedAfter;
      if (from === null) return;
      // 落とした境目のチャンクも含めて読む
      const page = await reader.newer(from - 1);
      if (page.kind !== "ok") return;
      cache.newer(page.items);
      await latest.current.append(page.items.map(toChunk), page.next === null);
      position.current.newest = newestOf(page.items) ?? position.current.newest;
    });
  }, [cache, latest, position, reader, serial]);

  // 最新の 1 ページから読み直す
  const backToLatest = useCallback(async () => {
    // 失敗は API か Worker の失敗の記録に残り、次の間隔でまた読む
    await serial(() => loadLatest()).catch(() => {});
  }, [serial, loadLatest]);
  return { olderFailed, loadOlder, loadNewer, backToLatest };
}

/** フロントから送った答えと文 */
function useSentInputs(client: LocalClient, reader: ChainReader) {
  const [inputs, setInputs] = useState<readonly LocalInput[]>([]);
  // 渡している途中の答えか文があるか（問いが閉じた後も、結果が出るまで読み直す）。開いた直後は、前に送った分があるかもしれないので読む
  const delivering = useRef(true);
  // サーバーは、作ったばかりの渡す前のものがあれば、この読み出しで手元のマシンへ知らせる
  const readInputs = useCallback(async (signal?: AbortSignal) => {
    // 読めなかったら、次の読み直しでもう一度読む
    delivering.current = true;
    const recent = reader.recentPlaces(INPUT_CONVERSATIONS);
    const reply = await client.call("local_inputs.list", itemsOf(recent.map(requestOf)));
    signal?.throwIfAborted();
    const pages = recent.map((_, i) => pageOf<LocalInput>(reply, i));
    // 前の会話の行は、保存の期限を過ぎて無いことがある
    if (pages.at(-1)?.kind !== "ok" || pages.some((page) => page.kind === "error")) return false;
    const items = pages.flatMap((page) => (page.kind === "ok" ? page.items : []));
    delivering.current = items.some((input) => input.state === "pending" || input.state === "claimed");
    setInputs(items);
    return true;
  }, [client, reader]);
  return { inputs, readInputs, delivering };
}

/** 枠の一覧から受けたつながりを読み出しへ渡し、読んだ分の並びが合わなくなったら、今の会話の最新のページから読ませる */
function linkRows(reader: ChainReader, pos: Position, known: readonly SessionRow[] | null): void {
  // 空は、まだつながりが分からないこと（止まった置き場の会話は、一覧に後から足される）
  if (known === null || known.length === 0) return;
  const moved = reader.update(known);
  // 巻き戻って並びが入れ替わったか、初めてつながりを受けたときに読んだ分が今の会話のものでなければ、今の会話の最新のページから読む
  if (moved || (!pos.linked && pos.tip !== conversationKey(reader.current()))) pos.loaded = false;
  pos.linked = true;
}

/** 枠の一覧より先に読んだ会話も、続きの会話なら区切りから出す */
function linkUnlisted(reader: ChainReader, listed: readonly SessionRow[] | null, row: SessionRow): void {
  if ((listed ?? []).length === 0) reader.update([row]);
}

/** 今の会話の行と、まだ読んでいない会話のサブエージェントの行を読む。body は今の会話の行で、無ければ undefined */
async function readSessionRows(client: LocalClient, reader: ChainReader, knownAgents: ReadonlyMap<string, KnownAgents>) {
  const [current, ...others] = reader.readPlaces();
  const places = [current!, ...others.filter((place) => !knownAgents.has(conversationKey(place)))].slice(0, MAX_ITEMS);
  const reply = await client.call("local_sessions.list", itemsOf(places.map(requestOf)));
  const pages = places.map((_, i) => pageOf<SessionRow>(reply, i));
  if (pages.some((page) => page.kind === "error")) throw new Error("read");
  const itemsAt = (i: number): readonly SessionRow[] => (pages[i]?.kind === "ok" ? pages[i].items : []);
  return {
    body: itemsAt(0).find((row) => row.agent_id === null),
    agents: new Map(places.map((place, i) => [conversationKey(place), { rows: itemsAt(i).filter((row) => row.agent_id !== null), remaining: itemsAt(i)[0]?.subagents_remaining ?? 0 }])),
  };
}

/** 会話のマシンの行。読めないか無ければ null */
async function readMachineOf(client: LocalClient, { machine_id }: SessionRow): Promise<MachineRow | null> {
  const machines = pageOf<MachineRow>(await client.call("machines.list", [{}]));
  return machines.kind === "ok" ? (machines.items.find((m) => m.machine_id === machine_id) ?? null) : null;
}

/** 添え書きに出すマシンの状態（つながっていない）。枠の一覧の行 listed があればそれを使い、無ければ、会話の行を読んだ回だけ読む */
async function machineToShow(client: LocalClient, listed: MachineRow | null, rowRead: SessionRow | null): Promise<MachineRow | null> {
  return listed ?? (rowRead === null ? null : await readMachineOf(client, rowRead));
}

type ReadParts = {
  base: TalkBase;
  talkRows: TalkRows;
  sent: ReturnType<typeof useSentInputs>;
  restore: (signal?: AbortSignal) => Promise<void>;
  pages: ReturnType<typeof useLatestPages>;
  marks: ChangeMarks;
  // 枠の一覧の PC の行。変化の印を使う間は、会話の側で PC の一覧を読まない
  feedMachine: MachineRow | null;
};

/** 1 回に読むもの。変化の印の番号の名前（talk は本文、inputs は送った文、row は会話の行）で指す */
type Names = ReadonlySet<string>;
const ROW = "row";

const hasBranch = ({ status }: SessionRow): boolean => Boolean(status?.workspace?.branch);

/** 送った文を読む回か。今の間隔で読む会話では、文を渡している途中か、開いている問いがあるときに読む */
const readsInputs = (isInterval: boolean, isDelivering: boolean, { open_questions }: SessionRow, isNamed: boolean): boolean => (isInterval ? isDelivering || (open_questions ?? []).length > 0 : isNamed);

/** 会話を末尾まで読む。serial の中で呼ぶ。rowRead はこの回に読んだ会話の行で、あれば本文が増えたかを見張りに渡す */
async function readTalk({ position, latest, watch, syncEpoch }: Pick<TalkBase, "position" | "latest" | "watch" | "syncEpoch">, { loadLatest, readNewer }: ReadParts["pages"], rowRead: SessionRow | null, signal?: AbortSignal): Promise<void> {
  const pos = position.current;
  syncEpoch();
  try {
    if (!pos.loaded) await loadLatest(signal);
    else await readNewer(signal);
  } finally {
    if (rowRead !== null) watch.check({ lastReceived: rowRead.last_chunk_at, newest: pos.newest, trimmed: latest.current.trimmedAfter !== null });
  }
}

/** 1 回の読み直し。会話の行・送った文・マシンの状態を読んでから、会話を末尾まで読む。readFor は、最後に読めたときの端末のキャッシュで、まだ読めていなければ undefined */
function useTalkReading(client: LocalClient, rows: readonly SessionRow[] | null, { base, talkRows, sent, restore, pages, marks, feedMachine }: ReadParts) {
  const { reader, cache, latest, device, position, watch, serial, markGone, setStatus, syncEpoch } = base;
  const { setMachine, setSession, knownAgents, addAgents } = talkRows;
  const { readInputs, delivering } = sent;
  const { loadLatest, readNewer } = pages;
  const [branch, setBranch] = useState<string | null>(null);
  const [readFor, setReadFor] = useState<ScreenIo["device"] | undefined>(undefined);
  const linkedRows = useRef(rows);
  linkedRows.current = rows;
  const listedMachine = useRef(feedMachine);
  listedMachine.current = feedMachine;
  // 最後に読めた会話の行。本文だけを読む回が使う
  const lastRow = useRef<SessionRow | null>(null);
  const read = useCallback(async (names: Names, signal?: AbortSignal): Promise<readonly string[]> => {
    const pos = position.current;
    const left: string[] = [];
    if (pos.gone) return left;
    const has = (name: string): boolean => names.has(WHOLE) || names.has(name) || lastRow.current === null;
    await restore(signal);
    const kept = device.current;
    await cache.prepare(kept);
    signal?.throwIfAborted();
    // 読む間に一覧が届いても、この回は同じつながりで読む
    const known = linkedRows.current;
    linkRows(reader, pos, known);
    const isRowRead = has(ROW);
    const { body, agents } = isRowRead ? await readSessionRows(client, reader, knownAgents.current) : { body: lastRow.current ?? undefined, agents: null };
    signal?.throwIfAborted();
    if (body === undefined) {
      markGone();
      return left;
    }
    lastRow.current = body;
    linkUnlisted(reader, known, body);
    setSession(body);
    const isInterval = marks.isInterval(body.machine_id, body.container_id);
    if (readsInputs(isInterval, delivering.current, body, has("inputs")) && !(await readInputs(signal))) left.push("inputs");
    const rowRead = isRowRead ? body : null;
    // マシンの状態は読めなくても、会話は読む
    const found = await machineToShow(client, isInterval ? null : listedMachine.current, rowRead);
    signal?.throwIfAborted();
    if (found !== null || isRowRead) setMachine(found);
    if (agents !== null) addAgents(agents);
    if (has("talk")) await serial(() => readTalk({ position, latest, watch, syncEpoch }, { loadLatest, readNewer }, rowRead, signal), signal);
    signal?.throwIfAborted();
    if (pos.gone) return left;
    setStatus("ready");
    if (!hasBranch(body)) setBranch((prev) => lastBranchOf(cache.tail().items.slice(-BRANCH_CHUNKS)) ?? prev);
    cache.commit({ machine: found, session: body, agents: [...knownAgents.current.values()].flatMap(({ rows }) => rows) } satisfies SessionRows);
    setReadFor(kept);
    return left;
  }, [addAgents, cache, client, delivering, device, knownAgents, latest, loadLatest, markGone, marks, position, readInputs, readNewer, reader, restore, serial, setMachine, setSession, setStatus, syncEpoch, watch]);
  return { read, branch, readFor };
}

/**
 * 変化の印で、読むものがある回だけ読む（docs/nd-factory/detail/local-conversation.md の「会話の読み直し」）。印を使えない PC と、印の上限からこぼれた会話では、今の間隔ですべてを読む。
 * 本文が届いたら本文だけを読むので、新しい文が出るまでの往復は、印と本文の 2 回になる
 */
function useMarkedTalk({ latest, position, atEnd }: TalkBase, io: ScreenIo, marks: ChangeMarks, place: TalkPlace, rows: readonly SessionRow[] | null, read: (names: Names, signal?: AbortSignal) => Promise<readonly string[]>, readFor: ScreenIo["device"] | undefined) {
  const { machine_id: machineId, container_id: containerId } = place;
  const now = useRef(() => {});
  const always = useRef<() => readonly string[]>(() => []);
  useEffect(() => {
    always.current = () => {
      if (marks.isInterval(machineId, containerId)) return [WHOLE];
      const { loaded, epoch, behind } = position.current;
      const { trimmedAfter } = latest.current;
      // 本文を途中まで読んだか、Worker を作り直したか、新しい側の行を落とした後に末尾へ戻ったら、番号が進まなくても続きを読む
      const isTalkLeft = trimmedAfter !== null ? atEnd.current : behind || !loaded || epoch !== latest.current.epoch;
      // 端末のデータが後から開いたら、読めた分を置く
      return [...(isTalkLeft ? ["talk"] : []), ...(readFor !== io.device ? [ROW] : [])];
    };
  });
  const [gate] = useState(() => createMarkGate(marks, io.clock, () => always.current()));
  const isShown = useIsShown();
  useEffect(
    () =>
      marks.follow({
        machineId,
        containerId,
        isConversation: true,
        isShown,
        numbersOf(mark) {
          const numbers = sessionNumbers(mark, containerId, ["talk", "usage", "inputs"]);
          return numbers === null ? null : { ...numbers, [ROW]: String(mark.conversations.find(({ container_id }) => container_id === containerId)?.number ?? "none") };
        },
        rules: { talk: { recheck: false }, usage: { recheck: false, gapMs: USAGE_GAP_MS }, [ROW]: { recheck: false } },
        wake(names) {
          gate.ask(names === null ? null : names.map((name) => (name === "usage" ? ROW : name)));
          now.current();
        },
      }),
    [marks, gate, isShown, machineId, containerId],
  );
  // 中継が会話を切り替えたら、続きの会話を読む
  const chain = rows === null ? null : rows.map(conversationKey).join(" ");
  const linked = useRef(chain);
  useEffect(() => {
    if (linked.current === chain) return;
    linked.current = chain;
    if (marks.isInterval(machineId, containerId)) return;
    gate.ask([ROW, "talk"]);
    now.current();
  }, [marks, machineId, containerId, gate, chain]);
  const gated = gate.wrap(async (names, _resumed, signal) => {
    const left = await read(names, signal);
    if (left.length > 0) gate.ask(left);
  });
  return { gated, now };
}

/** 端末のキャッシュの、読み出しの外で起きる読み書き */
function useKeptCache(cache: SessionCache, device: ScreenIo["device"], exists: boolean, restore: () => Promise<void>): void {
  // 端末のデータはフロントより後に開くことがある。開いたら、次の読み出しを待たずにキャッシュの分を出す
  useEffect(() => {
    if (device === null) return;
    if (exists) void restore().catch(() => {});
    else cache.clear(device);
  }, [device, restore, exists, cache]);

  // ページを離れるか隠すときに、まだ書いていない分を書く
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") cache.flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cache.flush();
    };
  }, [cache]);
}

// rows は、枠の一覧で 1 本につながっている会話の行（古い順。無ければ空）。一覧をまだ読めていなければ null
// docked は、会話の横のパネルにこの会話の中身を出しているか。会話を 1 度も読めていないとパネルに何も出せないので、会話のタブが見えていなくても 1 回は読む（端末のキャッシュが後から開いたら、置くためにもう 1 回）。
export function useLocalSession(client: LocalClient, io: ScreenIo, place: TalkPlace, rows: readonly SessionRow[] | null, docked: boolean, feedMachine: MachineRow | null = null): TalkRead {
  const transcript = useTranscript(`${place.machine_id}/${place.container_id}/${place.session_id}`);
  // コンテナの ID の形でない URL（PC のシェルの会話を扱っていたころの host など）は、読まずに「見つかりません」にする
  const exists = CONTAINER_ID_PATTERN.test(place.container_id);
  const base = useTalkBase(client, io, place, transcript, exists);
  const { reader, status } = base;
  const [olderMore, setOlderMore] = useState(false);
  const talkRows = useTalkRows();
  const { restore, cacheChecked, cachedAt } = useTalkRestore(base, talkRows, setOlderMore);
  const pages = useLatestPages(base, setOlderMore);
  const more = useMorePages(base, pages.loadLatest, setOlderMore);
  const sent = useSentInputs(client, reader);
  const marks = useContext(ChangeMarksContext);
  const { read, branch, readFor } = useTalkReading(client, rows, { base, talkRows, sent, restore, pages, marks, feedMachine });
  const { gated, now } = useMarkedTalk(base, io, marks, place, rows, read, readFor);
  const polling = useForegroundPolling(gated, POLL_MS, docked && readFor !== io.device, now);
  const retry = useCallback(async () => void (await read(new Set([WHOLE]))), [read]);
  useKeptCache(base.cache, io.device, exists, restore);

  const { session, agents, agentsRemaining } = talkRows;
  const machine = (marks.isInterval(place.machine_id) ? null : feedMachine) ?? talkRows.machine;
  const { inputs } = sent;
  const readInputs = useCallback(async () => void (await sent.readInputs()), [sent.readInputs]);
  // 読んだ分より前に、切り替わる前の会話がある
  const olderConversation = reader.hasBefore(transcript.oldestSeq);
  // 端末の写しを先に出した間は、つながりを受けるまで古い分があると言わない。頼んでも空が返り、流れは同じ並びでもう一度は頼まない
  return { transcript, machine, session, branch, inputs, readInputs, agents, agentsRemaining, status, olderMore: reader.isLinked(transcript.oldestSeq) && (olderMore || olderConversation), cacheChecked, readAt: polling.lastReadAt ?? cachedAt, polling, atEnd: base.atEnd, ...more, retry };
}
