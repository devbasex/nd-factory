import type { LinkSocket, SocketSink } from "./link.ts";

// VS Code の画面の WebSocket を置き換える部品（docs/nd-factory/detail/session-editor.md の「試作で確かめたこと」）。
// VS Code が開く WebSocket を、読み込むページの中継の 1 本に載せる。置き換えるのは WebSocket の 1 つだけで、VS Code の
// 使う形（readyState・binaryType・send・close・open と message と close の出来事）を持つ。
// nd ランタイムは開いたことを知らせないので、開く項目を送った後に open を出す。nd ランタイムは code-server へつながるまで通を溜める

/** 読み込むページが VS Code の画面へ出す、中継への入口 */
export type FrameLink = { openSocket(url: string, sink: SocketSink): LinkSocket | null };

/** 読み込むページの window に置く入口の名前 */
export const FRAME_LINK_KEY = "ndEditorLink";

const STATES = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;
/** 相手から閉じられた（閉じる枠を運ばない）ときの理由のコード */
const ABNORMAL = 1006;

type Listener = ((this: WebSocket, event: Event) => unknown) | null;

export function createRelayWebSocket(link: () => FrameLink | null): typeof WebSocket {
  class RelayWebSocket extends EventTarget {
    static readonly CONNECTING = STATES.CONNECTING;
    static readonly OPEN = STATES.OPEN;
    static readonly CLOSING = STATES.CLOSING;
    static readonly CLOSED = STATES.CLOSED;
    readonly CONNECTING = STATES.CONNECTING;
    readonly OPEN = STATES.OPEN;
    readonly CLOSING = STATES.CLOSING;
    readonly CLOSED = STATES.CLOSED;
    readonly url: string;
    readonly protocol = "";
    readonly extensions = "";
    readonly bufferedAmount = 0;
    readyState: number = STATES.CONNECTING;
    binaryType: BinaryType = "blob";
    onopen: Listener = null;
    onmessage: Listener = null;
    onclose: Listener = null;
    onerror: Listener = null;
    #socket: LinkSocket | null;
    /** Blob を送るときだけ、読み終えるまで後の通を待たせ、順を保つ */
    #order: Promise<void> = Promise.resolve();

    constructor(url: string | URL, _protocols?: string | string[]) {
      super();
      this.url = String(url);
      const sink: SocketSink = {
        message: (data, binary) => this.#deliver(data, binary),
        closed: () => this.#finish(ABNORMAL, false),
      };
      this.#socket = link()?.openSocket(this.url, sink) ?? null;
      setTimeout(() => {
        if (this.#socket === null) {
          this.#emit(new Event("error"));
          this.#finish(ABNORMAL, false);
        } else if (this.readyState === STATES.CONNECTING) {
          this.readyState = STATES.OPEN;
          this.#emit(new Event("open"));
        }
      }, 0);
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.readyState === STATES.CONNECTING) throw new DOMException("まだ開いていない", "InvalidStateError");
      if (this.readyState !== STATES.OPEN) return;
      if (typeof data === "string") this.#push(Promise.resolve(new TextEncoder().encode(data)), false);
      else if (data instanceof Blob) this.#push(data.arrayBuffer().then((buffer) => new Uint8Array(buffer)), true);
      else if (ArrayBuffer.isView(data)) this.#push(Promise.resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()), true);
      else this.#push(Promise.resolve(new Uint8Array(data).slice()), true);
    }

    close(code?: number, reason?: string): void {
      if (this.readyState === STATES.CLOSING || this.readyState === STATES.CLOSED) return;
      this.readyState = STATES.CLOSING;
      const socket = this.#socket;
      this.#socket = null;
      void this.#order.then(() => socket?.close());
      this.#finish(code ?? 1000, true, reason ?? "");
    }

    #push(bytes: Promise<Uint8Array>, binary: boolean): void {
      // 閉じる前に送った通は、閉じた後でも送り終える（WebSocket と同じ）
      const socket = this.#socket;
      this.#order = this.#order.then(async () => {
        const data = await bytes;
        socket?.send(data, binary);
      });
    }

    #deliver(data: Uint8Array, binary: boolean): void {
      if (this.readyState !== STATES.OPEN) return;
      const payload = !binary ? new TextDecoder().decode(data) : this.binaryType === "arraybuffer" ? data.slice().buffer : new Blob([data.slice()]);
      this.#emit(new MessageEvent("message", { data: payload }));
    }

    #finish(code: number, wasClean: boolean, reason = ""): void {
      if (this.readyState === STATES.CLOSED) return;
      this.readyState = STATES.CLOSED;
      this.#socket = null;
      setTimeout(() => this.#emit(new CloseEvent("close", { code, reason, wasClean })), 0);
    }

    #emit(event: Event): void {
      const handler = { open: this.onopen, message: this.onmessage, close: this.onclose, error: this.onerror }[event.type];
      handler?.call(this as unknown as WebSocket, event);
      this.dispatchEvent(event);
    }
  }
  return RelayWebSocket as unknown as typeof WebSocket;
}
