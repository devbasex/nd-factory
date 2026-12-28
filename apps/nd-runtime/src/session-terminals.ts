import type { HeartbeatRequest, SessionEditorInstruction, SessionTerminalInstruction } from "@nd-factory/contracts/machine-endpoint";
import { MACHINE_TERMINALS_MAX } from "@nd-factory/contracts/rows/local/session-terminals";
import type { TerminalControl } from "@nd-factory/contracts/runtime-channel/editor";
import { encodeTerminalEvent, type TerminalEvent, type TerminalExitReason, type TerminalRefusal, terminalRequest, type TerminalSize } from "@nd-factory/core/terminal-relay";
import type { RuntimeLog } from "./logs.ts";
import { SessionLinkError, type SessionLinks } from "./session-links.ts";

// ターミナルパネルの、nd ランタイムの本体の側（docs/nd-factory/terminal-panel.md の「コンテナの側」「切れたとき・閉じたとき」）。
// API が渡した ID のシェルだけを開き、だれに映すかを決める。中継が切れてもシェルを 15 分残し、つなぎ直したら続ける。シェルの出力を読み、
// 表示を送り直すのは、セッションのつなぎ（session-jobs/terminal-link.ts）である。打った文字と出力はログに出さない。ログは出来事と理由のコードだけにする

/** 中継が切れたシェルを残す長さ */
export const TERMINAL_KEEP_MS = 15 * 60_000;
/** 相手に届かず溜まっている間、続きを受けるのを待って見直す間隔 */
const RESUME_MS = 10;

/** ターミナルを映す相手。中継の 1 本 */
type TerminalViewer = {
  send(channel: number, data: Uint8Array): void;
  /** 送ったものが相手に届かず溜まっているか */
  busy(): boolean;
};

export type SessionTerminalDeps = {
  /** セッションのコンテナの中のシェルへのつなぎ */
  readonly links: SessionLinks;
  readonly log: RuntimeLog;
  /** ターミナルを映していた中継が切れた。守りのために切られたのかを、待つ時間を数えながらすぐ確かめさせる */
  readonly onUnlinked: () => void;
};

export type SessionTerminals = {
  /** API の指示。open の ID を開いてよいものに足し、close のシェルをすぐ終える */
  accept(instructions: readonly SessionTerminalInstruction[]): void;
  /** 中継の 1 本を結ぶ。receive は届いた項目を渡し、disconnect は中継が切れたときに呼ぶ */
  connect(target: Pick<SessionEditorInstruction, "session_id" | "repository">, viewer: TerminalViewer): { receive(channel: number, data: Uint8Array): void; disconnect(): void };
  /** ハートビートに載せる数と、受けていてまだ終わっていない ID の全部 */
  report(): NonNullable<HeartbeatRequest["terminals"]>;
  /** すべてのシェルを終える（止めるとき） */
  closeAll(): void;
};

type Seat = { readonly viewer: TerminalViewer; readonly channel: number };
const sameSeat = (a: Seat | null, b: Seat): boolean => a?.viewer === b.viewer && a.channel === b.channel;
const tell = ({ viewer, channel }: Seat, event: TerminalEvent): void => viewer.send(channel, encodeTerminalEvent(event));

type LiveTerminal = {
  /** 相手に映し始める。別の相手に映していたら、そちらを外す */
  attach(seat: Seat, size: TerminalSize, resumed: boolean): void;
  /** 相手から離れて、待つ時間を数え始める */
  detach(viewer: TerminalViewer): void;
  /** 今映している相手からの操作だけを受ける */
  input(seat: Seat, text: string): void;
  resize(seat: Seat, size: TerminalSize): void;
  end(reason: TerminalExitReason): void;
};

/** 動いているシェル 1 つを起こす。onEnded は、終わり始めたときに 1 回だけ呼ぶ。onEndFailed は、シェルか子のプロセスを終えられなかったときに呼ぶ */
async function openLiveTerminal(links: SessionLinks, target: { readonly session_id: string; readonly folder: string } & TerminalSize, { log, onEnded, onEndFailed }: Pick<SessionTerminalDeps, "log"> & { readonly onEnded: () => void; readonly onEndFailed: () => void }): Promise<LiveTerminal> {
  let seat: Seat | null = null;
  /** 映す相手の番号。相手を替えるたびに増やし、前の相手に向けた出力を次の相手へ渡さない */
  let turn = 0;
  let ended = false;
  let keepTimer: ReturnType<typeof setTimeout> | undefined;

  const shell = await links.open(
    { kind: "terminal", ...target },
    {
      onItem: ({ channel, data, note }) => {
        if (note === "resize_failed") log("terminal_resize_failed");
        else if (seat !== null && channel === turn) seat.viewer.send(seat.channel, data);
      },
      // 通り道が切れたら、シェルは本体が終えている
      onEnd: ({ lost, code }) => end(lost ? "stopped" : "exited", code),
      ready: async () => {
        while (seat?.viewer.busy() === true) await new Promise((resolve) => setTimeout(resolve, RESUME_MS));
      },
    },
  );
  const control = (body: TerminalControl): void => void shell.send(turn, new TextEncoder().encode(JSON.stringify(body)));

  const end = (reason: TerminalExitReason, code: number | null = null): void => {
    if (ended) return;
    ended = true;
    clearTimeout(keepTimer);
    onEnded();
    log("terminal_ended", { reason });
    if (seat !== null) tell(seat, { event: "exit", reason, code });
    seat = null;
    // シェルが自分で終わったときも、裏に残した子を終える
    void shell.close().then((clean) => {
      if (clean) return;
      onEndFailed();
      log("terminal_end_failed", { reason });
    });
  };

  return {
    attach(next, { cols, rows }, resumed) {
      clearTimeout(keepTimer);
      if (seat !== null && !sameSeat(seat, next)) tell(seat, { event: "exit", reason: "taken", code: null });
      seat = next;
      turn += 1;
      control({ op: "attach", resumed, cols, rows });
    },
    detach(viewer) {
      if (ended || (seat !== null && seat.viewer !== viewer)) return;
      seat = null;
      clearTimeout(keepTimer);
      keepTimer = setTimeout(() => end("expired"), TERMINAL_KEEP_MS);
      control({ op: "detach" });
    },
    input(from, text) {
      if (sameSeat(seat, from)) control({ op: "input", data: text });
    },
    resize(from, { cols, rows }) {
      if (sameSeat(seat, from)) control({ op: "resize", cols, rows });
    },
    end,
  };
}

/** API が渡した ID 1 つ。終わった後も、同じ ID で新しいシェルを開かせないために残す */
type Entry = { readonly sessionId: string; ended: boolean; live: Promise<LiveTerminal> | null };

export function createSessionTerminals({ links, log, onUnlinked }: SessionTerminalDeps): SessionTerminals {
  const entries = new Map<string, Entry>();
  const counts = { open: 0, ended: 0, end_failed: 0 };

  const launch = async (entry: Entry, folder: string, size: TerminalSize): Promise<LiveTerminal> => {
    const live = await openLiveTerminal(links, { session_id: entry.sessionId, folder, cols: size.cols, rows: size.rows }, {
      log,
      onEnded: () => {
        entry.ended = true;
        entry.live = null;
        counts.open -= 1;
        counts.ended += 1;
      },
      onEndFailed: () => void (counts.end_failed += 1),
    });
    log("terminal_opened");
    counts.open += 1;
    return live;
  };

  const endEntry = (entry: Entry, reason: TerminalExitReason): void => {
    entry.ended = true;
    // 起こしている途中なら、起きたところで終える
    entry.live?.then(
      (live) => live.end(reason),
      () => undefined,
    );
  };

  return {
    accept(instructions) {
      for (const { session_id, terminal_id, action } of instructions) {
        const known = entries.get(terminal_id);
        const entry = known ?? { sessionId: session_id, ended: false, live: null };
        entries.set(terminal_id, entry);
        // ブラウザーが開きに来なかった ID を、開けるまま残さない（API の数の上限も空く）
        if (known === undefined) setTimeout(() => void (entry.ended ||= entry.live === null), TERMINAL_KEEP_MS).unref();
        if (action === "close") endEntry(entry, "closed");
      }
    },

    connect({ session_id, repository }, viewer) {
      const folder = `/work/${repository.slice(repository.indexOf("/") + 1)}`;
      const channels = new Map<number, Entry>();
      let connected = true;
      const refuse = (channel: number, reason: TerminalRefusal): void => viewer.send(channel, encodeTerminalEvent({ event: "refused", reason }));

      const open = async (channel: number, terminalId: string, size: TerminalSize): Promise<void> => {
        const entry = entries.get(terminalId);
        // ほかのセッションの ID も、渡していないものと同じに断る
        if (entry === undefined || entry.sessionId !== session_id) return refuse(channel, "unknown");
        if (entry.ended) return refuse(channel, "ended");
        if ((channels.get(channel) ?? entry) !== entry) return refuse(channel, "invalid");
        channels.set(channel, entry);
        const resumed = entry.live !== null;
        entry.live ??= launch(entry, folder, size);
        const starting = entry.live;
        try {
          const live = await starting;
          if (entry.ended) return refuse(channel, "ended");
          // 起こす間に中継が切れたら、切れたシェルとして待つ
          if (connected) live.attach({ viewer, channel }, size, resumed);
          else live.detach(viewer);
        } catch (error) {
          if (entry.live === starting) entry.live = null;
          const reason = error instanceof SessionLinkError ? error.reason : "failed";
          log("terminal_open_failed", { reason });
          refuse(channel, reason);
        }
      };

      return {
        receive(channel, data) {
          const request = terminalRequest(data);
          if (request === null) return refuse(channel, "invalid");
          if (request.op === "open") return void open(channel, request.terminal_id, request);
          const entry = channels.get(channel);
          if (entry === undefined) return refuse(channel, "invalid");
          if (request.op === "close") return endEntry(entry, "closed");
          const seat = { viewer, channel };
          void entry.live?.then(
            (live) => (request.op === "input" ? live.input(seat, request.data) : live.resize(seat, request)),
            () => undefined,
          );
        },
        disconnect() {
          connected = false;
          if (channels.size > 0) onUnlinked();
          for (const entry of new Set(channels.values())) {
            entry.live?.then(
              (live) => live.detach(viewer),
              () => undefined,
            );
          }
        },
      };
    },

    report: () => ({ ...counts, ids: [...entries].flatMap(([id, entry]) => (entry.ended ? [] : [id])).slice(0, MACHINE_TERMINALS_MAX) }),

    closeAll() {
      for (const entry of entries.values()) endEntry(entry, "stopped");
    },
  };
}
