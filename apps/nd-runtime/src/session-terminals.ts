import type { HeartbeatRequest, SessionEditorInstruction, SessionTerminalInstruction } from "@nd-factory/contracts/machine-endpoint";
import { MACHINE_TERMINALS_MAX } from "@nd-factory/contracts/rows/local/session-terminals";
import { encodeTerminalEvent, encodeTerminalOutput, type TerminalEvent, type TerminalExitReason, type TerminalRefusal, terminalRequest, type TerminalSize } from "@nd-factory/core/terminal-relay";
import serializeAddon from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import { DockerEndpointError } from "./docker-engine.ts";
import type { TerminalShell } from "./terminal-shell.ts";

// ターミナルパネルの、nd ランタイムの側（docs/nd-factory/terminal-panel.md の「コンテナの側」「切れたとき・閉じたとき」）。
// API が渡した ID のシェルだけを開き、出力を見えない端末（@xterm/headless）にも流しておく。中継が切れてもシェルを 15 分残し、つなぎ直したら、
// その端末の表示を送り直して続ける。打った文字と出力はログに出さない。ログは出来事と理由のコードだけにする

/** 中継が切れたシェルを残す長さ */
export const TERMINAL_KEEP_MS = 15 * 60_000;
/** 見えない端末に残す過去の行の数 */
const SCROLLBACK = 1_000;
/** 見えない端末がまだ描いていない出力の上限（バイト）。超えたらシェルの出力を読むのを止める */
const UNDRAWN_MAX = 1024 * 1024;
/** 読むのを止めた後、再び読めるかを見る間隔 */
const RESUME_MS = 10;

/** ターミナルを映す相手。中継の 1 本 */
type TerminalViewer = {
  send(channel: number, data: Uint8Array): void;
  /** 送ったものが相手に届かず溜まっているか */
  busy(): boolean;
};

export type SessionTerminalDeps = {
  /** セッションのコンテナの folder で、新しいシェルを起こす */
  readonly openShell: (sessionId: string, folder: string, size: TerminalSize) => Promise<TerminalShell>;
  readonly log: (kind: string, fields?: Record<string, unknown>) => void;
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

/** 動いているシェル 1 つ。onEnded は、終わり始めたときに 1 回だけ呼ぶ。onEndFailed は、シェルか子のプロセスを終えられなかったときに呼ぶ */
function createLiveTerminal(shell: TerminalShell, size: TerminalSize, { log, onEnded, onEndFailed }: Pick<SessionTerminalDeps, "log"> & { readonly onEnded: () => void; readonly onEndFailed: () => void }): LiveTerminal {
  const { stream } = shell;
  const screen = new headless.Terminal({ ...size, scrollback: SCROLLBACK, allowProposedApi: true });
  const serializer = new serializeAddon.SerializeAddon();
  screen.loadAddon(serializer);
  let seat: Seat | null = null;
  /** 表示を送り終えるまでに出た出力。送り終えていれば null */
  let held: Buffer[] | null = null;
  let undrawn = 0;
  let ended = false;
  let keepTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;

  // 出力の多いコマンドで溜め込まないよう、相手か見えない端末が追いつくまで読まない。読まなければ端末の口が詰まり、コマンドの側が待つ
  const flow = (): void => {
    clearTimeout(resumeTimer);
    if (ended) return;
    if (undrawn <= UNDRAWN_MAX && seat?.viewer.busy() !== true) return void stream.resume();
    stream.pause();
    resumeTimer = setTimeout(flow, RESUME_MS);
  };

  const setSize = (next: TerminalSize): void => {
    screen.resize(next.cols, next.rows);
    shell.resize(next).catch(() => log("terminal_resize_failed"));
  };

  const end = (reason: TerminalExitReason, code: number | null = null): void => {
    if (ended) return;
    ended = true;
    clearTimeout(keepTimer);
    clearTimeout(resumeTimer);
    onEnded();
    log("terminal_ended", { reason });
    if (seat !== null) tell(seat, { event: "exit", reason, code });
    seat = null;
    // シェルが自分で終わったときも、裏に残した子を終える
    shell
      .end()
      .catch(() => {
        onEndFailed();
        log("terminal_end_failed", { reason });
      })
      .finally(() => {
        stream.destroy();
        screen.dispose();
      });
  };

  stream.on("data", (chunk: Buffer) => {
    if (ended) return;
    undrawn += chunk.length;
    screen.write(chunk, () => void (undrawn -= chunk.length));
    if (held !== null) held.push(chunk);
    else seat?.viewer.send(seat.channel, encodeTerminalOutput(chunk));
    flow();
  });
  stream.on("close", () => {
    if (ended) return;
    void shell
      .exitCode()
      .catch(() => null)
      .then((code) => end("exited", code));
  });

  return {
    attach(next, nextSize, resumed) {
      clearTimeout(keepTimer);
      if (seat !== null && !sameSeat(seat, next)) tell(seat, { event: "exit", reason: "taken", code: null });
      seat = next;
      const waiting: Buffer[] = [];
      held = waiting;
      setSize(nextSize);
      // ここまでに受けた出力を描き終えたところの表示を送り、その後の出力を続ける
      screen.write("", () => {
        if (ended || held !== waiting) return;
        tell(next, { event: "opened", resumed, screen: serializer.serialize() });
        held = null;
        for (const chunk of waiting) next.viewer.send(next.channel, encodeTerminalOutput(chunk));
      });
      flow();
    },
    detach(viewer) {
      if (ended || (seat !== null && seat.viewer !== viewer)) return;
      seat = null;
      held = null;
      clearTimeout(keepTimer);
      keepTimer = setTimeout(() => end("expired"), TERMINAL_KEEP_MS);
      flow();
    },
    input(from, text) {
      if (sameSeat(seat, from)) stream.write(text);
    },
    resize(from, next) {
      if (sameSeat(seat, from)) setSize(next);
    },
    end,
  };
}

/** API が渡した ID 1 つ。終わった後も、同じ ID で新しいシェルを開かせないために残す */
type Entry = { readonly sessionId: string; ended: boolean; live: Promise<LiveTerminal> | null };

export function createSessionTerminals({ openShell, log, onUnlinked }: SessionTerminalDeps): SessionTerminals {
  const entries = new Map<string, Entry>();
  const counts = { open: 0, ended: 0, end_failed: 0 };

  const launch = async (entry: Entry, folder: string, size: TerminalSize): Promise<LiveTerminal> => {
    const shell = await openShell(entry.sessionId, folder, size);
    log("terminal_opened");
    counts.open += 1;
    return createLiveTerminal(shell, size, {
      log,
      onEnded: () => {
        entry.ended = true;
        entry.live = null;
        counts.open -= 1;
        counts.ended += 1;
      },
      onEndFailed: () => void (counts.end_failed += 1),
    });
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
          const reason = error instanceof DockerEndpointError ? "endpoint" : "failed";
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
