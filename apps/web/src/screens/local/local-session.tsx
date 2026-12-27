import { CONTAINER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { FrameState, ListRow, RouteScreenProps, ScreenIo } from "../../app/operations.ts";
import { OPEN_SUBAGENTS_MAX } from "../../transcript/engine.ts";
import { findSubagent } from "../../transcript/subagent.ts";
import { type TranscriptStream, useTranscript } from "../../transcript/use-transcript.ts";
import { startForegroundPolling, useForegroundPolling } from "../shared/foreground-polling.ts";
import { createChainReader, pageOf, type Place as TalkPlace } from "./session-chain.ts";
import { lastBranchOf, toChunk } from "./chunks.ts";
import { createSessionCache, type SessionRows } from "./session-cache.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { DockLoading } from "./side-panel.tsx";
import { conversationKey } from "./kept-draft.ts";
import { SessionPreparing } from "./session-start.tsx";
import type { LocalInput } from "./question-answer.tsx";
import type { SubagentSource } from "./tool-view.tsx";
import { OpenTalk, UnreadTalk } from "./local-session-page.tsx";
import { useTalkPlace } from "./local-session-place.ts";
import { useTalk } from "./local-session-talk.ts";
import type { LocalClient, MachineRow, SessionRow, TalkRead } from "./local-session-types.ts";

// R17 手元の会話（docs/nd-factory/detail/local-conversation.md の「表示の流れ」「ページの置き方」）。末尾の 1 ページから開き、2 秒ごとに新しい方へ読んで末尾に足す。
// チャンクを解析して表示単位にまとめるのは Web Worker（useTranscript）で、このページは単位を受けて描くだけにする

/** 読み出しの間隔（local-conversation.md の決定 205） */
const POLL_MS = 2000;

type MessageRow = ListRow<"local_messages.list">;

const newestOf = (rows: readonly MessageRow[]): number | null => (rows.length === 0 ? null : Math.max(...rows.map((r) => r.seq)));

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
const requestOf = ({ machine_id, container_id, session_id }: TalkPlace) => ({ machine_id: machine_id as never, container_id, session_id });

/** 1 つ以上と分かっている要求の並び */
const itemsOf = <T,>(items: readonly T[]): readonly [T, ...T[]] => items as readonly [T, ...T[]];

const bySession = (agents: readonly SessionRow[]): ReadonlyMap<string, readonly SessionRow[]> =>
  new Map(agents.map((agent) => [conversationKey(agent), agents.filter((row) => conversationKey(row) === conversationKey(agent))]));

// rows は、枠の一覧で 1 本につながっている会話の行（古い順。無ければ空）。一覧をまだ読めていなければ null
// docked は、会話の横のパネルにこの会話の中身を出しているか。会話を 1 度も読めていないとパネルに何も出せないので、会話のタブが見えていなくても 1 回は読む（端末のキャッシュが後から開いたら、置くためにもう 1 回）。
function useLocalSession(client: LocalClient, io: ScreenIo, machineId: string, containerId: string, sessionId: string, rows: readonly SessionRow[] | null, docked: boolean): TalkRead {
  const transcript = useTranscript(`${machineId}/${containerId}/${sessionId}`);
  const [machine, setMachine] = useState<MachineRow | null>(null);
  const [session, setSession] = useState<SessionRow | null>(null);
  // 会話ごとの、サブエージェントの会話の行。切り替わる前の会話の分は、その会話を読んだときに 1 度だけ読む
  const [agentsOf, setAgentsOf] = useState<ReadonlyMap<string, readonly SessionRow[]>>(new Map());
  const knownAgents = useRef(agentsOf);
  const addAgents = useCallback((found: ReadonlyMap<string, readonly SessionRow[]>) => setAgentsOf((knownAgents.current = new Map([...knownAgents.current, ...found]))), []);
  // コンテナの ID の形でない URL（PC のシェルの会話を扱っていたころの host など）は、読まずに「見つかりません」にする
  const exists = CONTAINER_ID_PATTERN.test(containerId);
  const [status, setStatus] = useState<TalkRead["status"]>(exists ? "loading" : "notFound");
  const [branch, setBranch] = useState<string | null>(null);
  const [inputs, setInputs] = useState<readonly LocalInput[]>([]);
  // 渡している途中の答えか文があるか（問いが閉じた後も、結果が出るまで読み直す）。開いた直後は、前に送った分があるかもしれないので読む
  const delivering = useRef(true);
  const [olderMore, setOlderMore] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  // 端末のキャッシュを調べ終えたか（それまでは「つながると読めます」を出さない）と、キャッシュを受け取った時刻
  const [cacheChecked, setCacheChecked] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [cache] = useState(() => createSessionCache(`${machineId}/${containerId}/${sessionId}`));
  const latest = useRef(transcript);
  latest.current = transcript;
  const device = useRef(io.device);
  device.current = io.device;

  // 読んだ位置。epoch が変わったら（Worker を作り直したら）最新のページから読み直す
  // tip は、読んだ分の最後の会話の鍵。linked は、枠の一覧から会話のつながりを受けたこと。restorable は、サーバーの最新のページより先に、端末にある分を出してよいこと
  const position = useRef<{ epoch: number; loaded: boolean; restorable: boolean; newest: number | null; tip: string; gone: boolean; linked: boolean }>({
    epoch: -1,
    loaded: false,
    restorable: true,
    newest: null,
    tip: conversationKey({ machine_id: machineId, container_id: containerId, session_id: sessionId }),
    gone: !exists,
    linked: false,
  });
  // 読み出しと「古い分を読む」の入れ違いで連番の順を崩さない
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const serial = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = chain.current.then(task, task);
    chain.current = next.catch(() => {});
    return next;
  }, []);

  // 中継が切り替えた会話を 1 本にして読む。会話ごとの写しは、開いた URL の会話に 1 本の分を置く
  const reader = useMemo(
    () =>
      createChainReader(
        async (place, item) =>
          pageOf<MessageRow>(
            await client.call("local_messages.list", [{ ...requestOf(place), ...item, ...(item.direction === "older" ? { limit: OLDER_PAGE_CHUNKS } : {}) }]),
          ),
        { machine_id: machineId, container_id: containerId, session_id: sessionId },
      ),
    [client, machineId, containerId, sessionId],
  );
  const linkedRows = useRef(rows);
  linkedRows.current = rows;

  const markGone = useCallback(() => {
    position.current.gone = true;
    setStatus("notFound");
    cache.clear(device.current);
  }, [cache]);

  // Worker を作り直していたら、持っている分が消えているので、読んだ位置を初めに戻す
  const syncEpoch = useCallback(() => {
    const pos = position.current;
    if (pos.epoch === latest.current.epoch) return;
    Object.assign(pos, { epoch: latest.current.epoch, loaded: false, newest: null, restorable: true });
  }, []);

  // 端末にある分（落ちた Worker に渡していた分か、端末のキャッシュ）を先に出す。続きは、その最後の連番から読む
  const restore = useCallback(
    () =>
      serial(async () => {
        syncEpoch();
        const pos = position.current;
        if (pos.gone || pos.loaded || !pos.restorable) return;
        if (cache.tail().items.length === 0) {
          const found = device.current === null ? null : await cache.load(device.current).catch(() => null);
          setCacheChecked(true);
          if (found === null) return;
          setCachedAt(found.receivedAt);
          pos.tip = conversationKey(found.rows.session);
          // 先に読めたサーバーの行があれば、それを残す
          setSession((prev) => prev ?? found.rows.session);
          setMachine((prev) => prev ?? found.rows.machine);
          if (knownAgents.current.size === 0) addAgents(bySession(found.rows.agents));
        }
        const { items, older } = cache.tail();
        pos.restorable = false;
        if (items.length > 0) {
          const reload = await latest.current.append(items.map(toChunk), true);
          pos.newest = newestOf(items);
          pos.loaded = reload.length === 0;
          setOlderMore(older);
        }
        setStatus((prev) => (prev === "loading" ? "ready" : prev));
      }),
    [addAgents, cache, serial, syncEpoch],
  );

  const loadLatest = useCallback(async () => {
    const page = await reader.older(null);
    if (page.kind === "notFound") {
      markGone();
      return;
    }
    if (page.kind === "error") throw new Error("read");
    await latest.current.reset();
    position.current.restorable = false;
    cache.replace(page.items, page.next !== null);
    const reload = await latest.current.append(page.items.map(toChunk), true);
    position.current.loaded = true;
    position.current.newest = newestOf(page.items);
    setOlderMore(page.next !== null);
    if (reload.length > 0) position.current.loaded = false;
  }, [cache, markGone, reader]);

  const readNewer = useCallback(async () => {
    // 新しい方の行を落としている間は、新しい方へ読まない
    if (latest.current.trimmedAfter !== null) return;
    for (let guard = 0; guard < 20; guard += 1) {
      const cursor = position.current.newest;
      const page = cursor === null ? await reader.older(null) : await reader.newer(cursor);
      if (page.kind === "stale") return await loadLatest();
      if (page.kind === "notFound") {
        markGone();
        return;
      }
      if (page.kind === "error") throw new Error("read");
      // 前の読み出しより後に届いた古い応答は捨てる
      const fresh = page.items.filter((row) => cursor === null || row.seq > cursor);
      if (fresh.length > 0) {
        cache.newer(fresh);
        const reload = await latest.current.append(fresh.map(toChunk), page.next === null);
        position.current.newest = newestOf(fresh) ?? position.current.newest;
        if (reload.length > 0) {
          position.current.loaded = false;
          return;
        }
      }
      if (page.next === null) return;
    }
  }, [cache, loadLatest, markGone, reader]);

  // フロントから送った答えと文を読む。サーバーは、作ったばかりの渡す前のものがあれば、この読み出しで手元のマシンへ知らせる
  const readInputs = useCallback(async () => {
    // 読めなかったら、次の読み直しでもう一度読む
    delivering.current = true;
    const recent = reader.recentPlaces(INPUT_CONVERSATIONS);
    const reply = await client.call("local_inputs.list", itemsOf(recent.map(requestOf)));
    const pages = recent.map((_, i) => pageOf<LocalInput>(reply, i));
    // 前の会話の行は、保存の期限を過ぎて無いことがある
    if (pages.at(-1)?.kind !== "ok" || pages.some((page) => page.kind === "error")) return;
    const items = pages.flatMap((page) => (page.kind === "ok" ? page.items : []));
    delivering.current = items.some((input) => input.state === "pending" || input.state === "claimed");
    setInputs(items);
  }, [client, reader]);

  // 最後に読めたときの、端末のキャッシュ。まだ読めていなければ undefined
  const [readFor, setReadFor] = useState<ScreenIo["device"] | undefined>(undefined);
  const read = useCallback(async () => {
    const pos = position.current;
    if (pos.gone) return;
    await restore();
    const kept = device.current;
    await cache.prepare(kept);
    // 読む間に一覧が届いても、この回は同じつながりで読む
    const known = linkedRows.current;
    // 空は、まだつながりが分からないこと（止まった置き場の会話は、一覧に後から足される）
    if (known !== null && known.length > 0) {
      const moved = reader.update(known);
      // 巻き戻って並びが入れ替わったか、初めてつながりを受けたときに読んだ分が今の会話のものでなければ、今の会話の最新のページから読む
      if (moved || (!pos.linked && pos.tip !== conversationKey(reader.current()))) pos.loaded = false;
      pos.linked = true;
    }
    const [current, ...others] = reader.readPlaces();
    const places = [current!, ...others.filter((place) => !knownAgents.current.has(conversationKey(place)))].slice(0, MAX_ITEMS);
    const reply = await client.call("local_sessions.list", itemsOf(places.map(requestOf)));
    const pages = places.map((_, i) => pageOf<SessionRow>(reply, i));
    if (pages.some((page) => page.kind === "error")) throw new Error("read");
    const itemsAt = (i: number): readonly SessionRow[] => (pages[i]?.kind === "ok" ? pages[i].items : []);
    const body = itemsAt(0).find((row) => row.agent_id === null);
    if (body === undefined) {
      markGone();
      return;
    }
    // 枠の一覧より先に読んだ会話も、続きの会話なら区切りから出す
    if ((known ?? []).length === 0) reader.update([body]);
    setSession(body);
    if (delivering.current || (body.open_questions ?? []).length > 0) await readInputs();
    // マシンの状態（つながっていない）は添え書きのために読む。読めなくても会話は読む
    const machines = pageOf<MachineRow>(await client.call("machines.list", [{}]));
    const found = machines.kind === "ok" ? (machines.items.find((m) => m.machine_id === body.machine_id) ?? null) : null;
    setMachine(found);
    addAgents(new Map(places.map((place, i) => [conversationKey(place), itemsAt(i).filter((row) => row.agent_id !== null)])));
    await serial(async () => {
      syncEpoch();
      if (!pos.loaded) await loadLatest();
      else await readNewer();
    });
    if (pos.gone) return;
    setStatus("ready");
    if (!body.status?.workspace?.branch) setBranch((prev) => lastBranchOf(cache.tail().items.slice(-BRANCH_CHUNKS)) ?? prev);
    cache.commit({ machine: found, session: body, agents: [...knownAgents.current.values()].flat() } satisfies SessionRows);
    setReadFor(kept);
  }, [addAgents, cache, client, reader, serial, restore, markGone, syncEpoch, loadLatest, readNewer, readInputs]);

  const polling = useForegroundPolling(read, POLL_MS, docked && readFor !== io.device);

  // 端末のデータはフロントより後に開くことがある。開いたら、次の読み出しを待たずにキャッシュの分を出す
  useEffect(() => {
    if (io.device === null) return;
    if (exists) void restore().catch(() => {});
    else cache.clear(io.device);
  }, [io.device, restore, exists, cache]);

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

  const loadOlder = useCallback(async () => {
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
  }, [cache, reader, serial]);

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
  }, [cache, reader, serial]);

  // 最新の 1 ページから読み直す
  const backToLatest = useCallback(async () => {
    await serial(loadLatest);
  }, [serial, loadLatest]);

  const agents = useMemo(() => [...agentsOf.values()].flat(), [agentsOf]);
  // 読んだ分より前に、切り替わる前の会話がある
  const olderConversation = reader.hasBefore(transcript.oldestSeq);
  // 端末の写しを先に出した間は、つながりを受けるまで古い分があると言わない。頼んでも空が返り、流れは同じ並びでもう一度は頼まない
  return { transcript, machine, session, branch, inputs, readInputs, agents, status, olderMore: reader.isLinked(transcript.oldestSeq) && (olderMore || olderConversation), olderFailed, cacheChecked, readAt: polling.lastReadAt ?? cachedAt, polling, loadOlder, loadNewer, backToLatest, retry: read };
}

type OpenThread = { agentId: string; evict: () => void };
type OpenThreads = { makeRoom(agentId: string): void; add(thread: OpenThread): void; remove(thread: OpenThread): void };

// 開いているサブエージェントの会話。同時に開けるのは OPEN_SUBAGENTS_MAX までで、次を開く前に、最も前に開いた会話を
// 読み出しごと止めてカードを畳む。同じ会話を別のカードで開くときも、Worker の流れを取り合わないよう前のカードを畳む
function createOpenThreads(): OpenThreads {
  let threads: readonly OpenThread[] = [];
  return {
    makeRoom(agentId) {
      threads.find((thread) => thread.agentId === agentId)?.evict();
      while (threads.length >= OPEN_SUBAGENTS_MAX) threads[0]?.evict();
    },
    add(thread) {
      threads = [...threads, thread];
    },
    remove(thread) {
      threads = threads.filter((held) => held !== thread);
    },
  };
}

// 開いたサブエージェントの会話。本体と同じく末尾の 1 ページから読み、開いている間は 2 秒ごとに新しい方へ読む
function openSubagent(
  client: LocalClient,
  row: TalkPlace & { agent_id: string | null },
  transcript: () => { epoch: number; openStream(agentId: string): TranscriptStream },
  opened: OpenThreads,
): ReturnType<SubagentSource["open"]> {
  const agentId = row.agent_id ?? "";
  return {
    subscribe(onUnits, onClose) {
      opened.makeRoom(agentId);
      const stream = transcript().openStream(agentId);
      const off = stream.subscribe(onUnits);
      let newest: number | null = null;
      let epoch = transcript().epoch;
      let closed = false;
      const call = async (item: { direction: "older" | "newer"; cursor?: string }) =>
        pageOf<MessageRow>(
          await client.call("local_messages.list", [{ ...requestOf(row), agent_id: agentId, ...item }]),
        );
      const read = async () => {
        // Worker を作り直していたら、この流れの行も消えているので、末尾のページから読み直す
        if (epoch !== transcript().epoch) {
          epoch = transcript().epoch;
          newest = null;
        }
        for (let guard = 0; guard < 20; guard += 1) {
          const page = await call(newest === null ? { direction: "older" } : { direction: "newer", cursor: String(newest) });
          // 読んでいる間に閉じたら足さない（足すと、閉じた流れを Worker が作り直す）
          if (closed) return;
          if (page.kind !== "ok") throw new Error("read");
          const fresh = page.items.filter((m) => newest === null || m.seq > newest);
          if (fresh.length > 0) {
            const reload = await stream.append(fresh.map(toChunk), page.next === null);
            if (closed) return;
            newest = newestOf(fresh) ?? newest;
            if (reload.length > 0) {
              // バイト列が続かない。次の読み出しで末尾のページから読み直す
              await stream.reset();
              newest = null;
              return;
            }
          }
          if (page.next === null || newest === null) return;
        }
      };
      const stop = startForegroundPolling(read, POLL_MS);
      const close = () => {
        if (closed) return;
        closed = true;
        opened.remove(thread);
        stop();
        off();
        stream.close();
      };
      const thread: OpenThread = {
        agentId,
        evict: () => {
          close();
          onClose();
        },
      };
      opened.add(thread);
      return close;
    },
  };
}

/** サブエージェントの会話の行を引く表と、開く入口。フロントの再描画で作り直さない（開いた会話の購読を切らさない） */
function useSubagents(client: LocalClient, containerId: string, { agents, transcript }: TalkRead): SubagentSource {
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  return useMemo<SubagentSource>(() => {
    const opened = createOpenThreads();
    return {
      find: (call) => {
        const sessionIds = [...new Set(agentsRef.current.map((row) => row.session_id))];
        return sessionIds.map((id) => findSubagent({ id: call.id, resultAgentId: call.resultAgentId, containerId, sessionId: id }, agentsRef.current)).find((row) => row !== null) ?? null;
      },
      open: (row) => openSubagent(client, row, () => transcriptRef.current, opened),
      images: (row) => transcriptRef.current.imagesOf(row.agent_id ?? ""),
    };
  }, [client, containerId]);
}

type LocalSessionProps = { client: LocalClient; io: ScreenIo; frame: FrameState; machineId: string; containerId: string; sessionId: string; self?: string | null; onDeleted?: (() => void) | undefined };

/** R17。会話を読み、読み終えたら見出し・流れ・入力欄・横のパネル（local-session-page.tsx）を描く @internal */
export function LocalSession({ client, io, frame, machineId, containerId, sessionId, self = null, onDeleted }: LocalSessionProps) {
  const place = useTalkPlace(machineId, containerId, sessionId);
  const read = useLocalSession(client, io, machineId, containerId, sessionId, place.feed.kind === "loading" ? null : place.rows, place.ownDocks.length > 0);
  const subagents = useSubagents(client, containerId, read);
  const talk = useTalk({ client, io, frame, self, place, read, subagents });
  if (read.status !== "ready" || talk.session === null) return <UnreadTalk io={io} read={read} />;
  return <OpenTalk talk={talk} session={talk.session} onDeleted={onDeleted} />;
}

/** ルートの値から R17 のページを組む */
export function LocalSessionScreen({ client, io, frame, self, params, onDeleted }: RouteScreenProps<"R17"> & Pick<LocalSessionProps, "onDeleted">) {
  const opened = { machine_id: params["machineId"] ?? "", container_id: params["containerId"] ?? "", session_id: params["sessionId"] ?? "" };
  const current = currentPlaceIn(useContext(SessionFeedContext), opened);
  // 別の PC へ移したセッションは、元の PC の URL でも移した先の会話を描く（URL は App.tsx が移す）。中継が切り替えた会話は、開いた URL のまま描く
  const { machine_id: machineId, container_id: containerId, session_id: sessionId } = current.machine_id === opened.machine_id ? opened : current;
  // 始めたばかりで会話がまだ無いセッションは、置き場と会話の両方がセッションのコンテナの ID になる
  if (containerId === sessionId && containerId.startsWith("ses_")) {
    return (
      <>
        <SessionPreparing key={`${machineId}/${sessionId}`} client={client} io={io} machineId={machineId} sessionId={sessionId} />
        <DockLoading />
      </>
    );
  }
  return <LocalSession key={`${machineId}/${containerId}/${sessionId}`} client={client} io={io} frame={frame} machineId={machineId} containerId={containerId} sessionId={sessionId} self={self} onDeleted={onDeleted} />;
}
