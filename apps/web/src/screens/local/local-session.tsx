import { createClock } from "@nd-factory/core/clock";
import { useContext, useMemo, useRef, useState } from "react";
import type { FrameState, RouteScreenProps, ScreenIo } from "../../app/operations.ts";
import { OPEN_SUBAGENTS_MAX } from "../../transcript/engine.ts";
import { findSubagent } from "../../transcript/subagent.ts";
import type { TranscriptStream } from "../../transcript/use-transcript.ts";
import { type ChangeMarks, ChangeMarksContext, createMarkGate, sessionNumbers, WHOLE } from "../shared/change-marks.ts";
import { startForegroundPolling } from "../shared/foreground-polling.ts";
import { pageOf, type Place as TalkPlace } from "./session-chain.ts";
import { toChunk } from "./chunks.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { DockLoading } from "./side-panel.tsx";
import { SessionPreparing } from "./session-start.tsx";
import type { SubagentSource } from "./tool-view.tsx";
import { OpenTalk, UnreadTalk } from "./local-session-page.tsx";
import { useTalkPlace } from "./local-session-place.ts";
import { type MessageRow, newestOf, POLL_MS, requestOf, useLocalSession } from "./local-session-read.ts";
import { useTalk } from "./local-session-talk.ts";
import type { LocalClient, TalkRead } from "./local-session-types.ts";

// R17 手元の会話（docs/nd-factory/detail/local-conversation.md の「表示の流れ」「ページの置き方」）。末尾の 1 ページから開き、2 秒ごとに新しい方へ読んで末尾に足す。
// チャンクを解析して表示単位にまとめるのは Web Worker（useTranscript）で、このページは単位を受けて描くだけにする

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
  { client, marks, clock }: { client: LocalClient; marks: ChangeMarks; clock: ReturnType<typeof createClock> },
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
      // 読み終えていない行が残っていて、本文が届かなくても次の回に読む
      let isBehind = false;
      const call = async (item: { direction: "older" | "newer"; cursor?: string }) =>
        pageOf<MessageRow>(
          await client.call("local_messages.list", [{ ...requestOf(row), agent_id: agentId, ...item }]),
        );
      const read = async (_names: ReadonlySet<string>, _resumed: boolean, signal: AbortSignal) => {
        // Worker を作り直していたら、この流れの行も消えているので、末尾のページから読み直す
        if (epoch !== transcript().epoch) {
          epoch = transcript().epoch;
          newest = null;
        }
        isBehind = false;
        for (let guard = 0; guard < 20; guard += 1) {
          const page = await call(newest === null ? { direction: "older" } : { direction: "newer", cursor: String(newest) });
          // 読んでいる間に閉じたら足さない（足すと、閉じた流れを Worker が作り直す）
          if (closed) return;
          signal.throwIfAborted();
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
              isBehind = true;
              return;
            }
          }
          if (page.next === null || newest === null) return;
        }
        isBehind = true;
      };
      // 変化の印を使う間は、本文が届いたときと、この流れの行が消えたときだけ読む
      const { machine_id, container_id } = row;
      const gate = createMarkGate(marks, clock, () => (marks.isInterval(machine_id, container_id) || isBehind || epoch !== transcript().epoch ? [WHOLE] : []));
      const stop = startForegroundPolling(gate.wrap(read), POLL_MS);
      const wake = () => {
        gate.ask(null);
        stop.now();
      };
      const unfollow = marks.follow({ machineId: machine_id, containerId: container_id, isConversation: true, numbersOf: (mark) => sessionNumbers(mark, container_id, ["talk"]), rules: { talk: { recheck: false } }, wake });
      const close = () => {
        if (closed) return;
        closed = true;
        opened.remove(thread);
        stop();
        unfollow();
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
function useSubagents(client: LocalClient, containerId: string, { agents, agentsRemaining, transcript }: TalkRead): SubagentSource {
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const remainingRef = useRef(agentsRemaining);
  remainingRef.current = agentsRemaining;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const marks = useContext(ChangeMarksContext);
  const [clock] = useState(createClock);
  return useMemo<SubagentSource>(() => {
    const opened = createOpenThreads();
    return {
      find: (call) => {
        const sessionIds = [...new Set(agentsRef.current.map((row) => row.session_id))];
        return sessionIds.map((id) => findSubagent({ id: call.id, resultAgentId: call.resultAgentId, containerId, sessionId: id }, agentsRef.current)).find((row) => row !== null) ?? null;
      },
      remaining: () => remainingRef.current,
      open: (row) => openSubagent({ client, marks, clock }, row, () => transcriptRef.current, opened),
      images: (row) => transcriptRef.current.imagesOf(row.agent_id ?? ""),
    };
  }, [client, marks, clock, containerId]);
}

type LocalSessionProps = { client: LocalClient; io: ScreenIo; frame: FrameState; machineId: string; containerId: string; sessionId: string; self?: string | null; onDeleted?: (() => void) | undefined };

/** R17。会話を読み、読み終えたら見出し・流れ・入力欄・横のパネル（local-session-page.tsx）を描く @internal */
export function LocalSession({ client, io, frame, machineId, containerId, sessionId, self = null, onDeleted }: LocalSessionProps) {
  const place = useTalkPlace(machineId, containerId, sessionId);
  const read = useLocalSession(client, io, { machine_id: machineId, container_id: containerId, session_id: sessionId }, place.feed.kind === "loading" ? null : place.rows, place.ownDocks.length > 0, place.feed.machines.find((machine) => machine.machine_id === machineId) ?? null);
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
