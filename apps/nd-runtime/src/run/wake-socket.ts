import type { SocketMessage } from "@nd-factory/contracts/machine-endpoint";
import { connectWake, wakeBackoffMs, type WakeHandle } from "../socket.ts";
import type { RuntimeState } from "../state.ts";
import type { RunBase } from "./base.ts";
import type { Link } from "./link.ts";

// 起こす合図の WebSocket。つなぐ時刻を決め、切れたらつなぎ直す

export type WakeSocket = {
  connected(): boolean;
  /** 次につなぐ時刻。つながない（URL を受けていない）ときは null */
  retryAtMs(): number | null;
  connect(): void;
  close(): void;
  /** 2xx の応答の後。URL を受けたか、nonce を受け直したら、つなぐ時刻を決める */
  afterOk(state: RuntimeState | null): void;
  /** 一時停止から再開した */
  resume(): void;
  /** 時計が大きく動いた。つなぎ直す */
  clockJumped(at: number): void;
};

/** `onReconnected` は、つなぎ直したときに呼ぶ（切れている間に届いた合図は失われている） */
export function createWakeSocket({ ctx, deps, initial, logger, muted, now, status, waker }: RunBase, link: Link, onMessage: (type: SocketMessage["type"]) => void, onReconnected: () => void): WakeSocket {
  let socketUrlKnown = initial.socket_url !== undefined && initial.socket_url !== "";
  const socket: { handle: WakeHandle | null } = { handle: null };
  let wsRetryAtMs: number | null = socketUrlKnown && !muted ? now() : null;
  let wsFailures = 0;
  let wsNeedsHttp = false;
  /** 今の接続がつながった時刻。つながっていなければ無し */
  let wsOpenedAtMs: number | null = null;
  /** この起動で一度でもつながったか（次につながったときは、つなぎ直しである） */
  let wsEverOpened = false;
  const close = (): void => {
    socket.handle?.close();
    socket.handle = null;
  };
  return {
    connected: () => socket.handle?.connected() === true,
    retryAtMs: () => (socketUrlKnown ? wsRetryAtMs : null),
    connect: () => {
      socket.handle?.close();
      wsRetryAtMs = Number.POSITIVE_INFINITY; // つなぐ間は、次を選ばない
      socket.handle = connectWake(ctx, onMessage, {
        ...(deps.pingMs === undefined ? {} : { pingMs: deps.pingMs }),
        ...(deps.pongTimeoutMs === undefined ? {} : { pongTimeoutMs: deps.pongTimeoutMs }),
        onOpen: () => {
          wsFailures = 0;
          wsOpenedAtMs = now();
          logger.info("wake_connected", { reconnect: wsEverOpened });
          // 切れている間に届いた入力の合図は失われているので、次の間隔を待たずに読む
          if (wsEverOpened) onReconnected();
          wsEverOpened = true;
          waker.wake();
        },
        onClosed: (info) => {
          socket.handle = null;
          const at = now();
          logger.info("wake_closed", {
            reason: info.reason,
            ...(info.status === undefined ? {} : { status: info.status }),
            ...(info.error === undefined ? {} : { error: info.error }),
            ...(info.closeCode === undefined ? {} : { close_code: info.closeCode }),
            ...(wsOpenedAtMs === null ? {} : { connected_ms: at - wsOpenedAtMs }),
          });
          wsOpenedAtMs = null;
          if (info.status === 401) {
            // 要求の nonce が古い。次の HTTP の応答で nonce を受けてからつなぐ
            wsNeedsHttp = true;
          } else if (info.status === 426) {
            wsRetryAtMs = null; // HTTP の要求の 426 で止まる
          } else if (info.status === 429) {
            const wait = Math.min((info.retryAfterSeconds ?? 60) * 1000, 86_400_000);
            link.blockedUntilMs = Math.max(link.blockedUntilMs, at + wait);
            wsRetryAtMs = at + wait;
          } else {
            if (info.everOpened) wsFailures = 0;
            wsRetryAtMs = at + wakeBackoffMs(wsFailures);
            wsFailures += 1;
          }
          waker.wake();
        },
      });
    },
    close,
    afterOk: (state) => {
      if (state?.socket_url !== undefined && state.socket_url !== "") {
        socketUrlKnown = true;
        if (wsRetryAtMs === null && !muted) wsRetryAtMs = now();
      }
      if (wsNeedsHttp) {
        wsNeedsHttp = false;
        wsRetryAtMs = now();
      }
    },
    resume: () => {
      if (socketUrlKnown && !muted) wsRetryAtMs = now();
    },
    clockJumped: (at) => {
      close();
      wsFailures = 0;
      if (socketUrlKnown && !muted && !status.paused) wsRetryAtMs = at;
    },
  };
}
