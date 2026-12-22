import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileEvent, type EditorFileReply, type EditorFileRequest } from "@nd-factory/core/editor-files";
import { createRelayEndpoint, EDITOR_PROTOCOL, EDITOR_TICKET_PROTOCOL_PREFIX, RELAY_KINDS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";

// エディターのパネルが中継へ直につなぐ 1 本（docs/nd-factory/detail/session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// フロントのオリジンから、チケットを Sec-WebSocket-Protocol に載せてつなぎ、nd ランタイムと鍵を交わし、ファイルの操作を項目の種類 files で運ぶ。
// 要求ごとに番号（channel）を振り、nd ランタイムは同じ番号で答える。変わった知らせは番号 0 で届く。中身は暗号文だけが中継を通る

/** 答えが来ないときに失敗とみなすまでの長さ */
const REPLY_TIMEOUT_MS = 30_000;
const FAILED: EditorFileReply = { ok: false, error: "failed" };

export type FilesLink = {
  /** ファイルの操作を 1 つ送り、答えを待つ。切れたか、答えが来なければ failed を返す */
  request(request: EditorFileRequest): Promise<EditorFileReply>;
  /** 接続を閉じる。待っている要求は failed で返す */
  close(): void;
};

export type FilesLinkOptions = {
  readonly relayUrl: string;
  readonly ticket: string;
  readonly connect: (url: string, protocols: string[]) => WebSocket;
  /** 中継へつながった */
  readonly onLinked: () => void;
  /** 中継が切れた（自分で閉じたときは呼ばない） */
  readonly onClosed: () => void;
  /** 見張るファイルが変わった */
  readonly onEvent: (event: EditorFileEvent) => void;
};

function parse(data: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(data)) as unknown;
  } catch {
    return null;
  }
}

const isReply = (value: unknown): value is EditorFileReply => typeof value === "object" && value !== null && typeof (value as { ok?: unknown }).ok === "boolean";

function eventOf(value: unknown): EditorFileEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const { event, path, sha256 } = value as Record<string, unknown>;
  return event === "changed" && typeof path === "string" && (sha256 === null || typeof sha256 === "string") ? { event, path, sha256 } : null;
}

export function connectFilesLink(options: FilesLinkOptions): FilesLink {
  const pending = new Map<number, (reply: EditorFileReply) => void>();
  let nextChannel = 1;
  let closed = false;
  const socket = options.connect(options.relayUrl, [EDITOR_PROTOCOL, `${EDITOR_TICKET_PROTOCOL_PREFIX}${options.ticket}`]);

  const finish = (): void => {
    const waiting = [...pending.values()];
    pending.clear();
    for (const resolve of waiting) resolve(FAILED);
  };
  const onItems = (items: RelayItem[]): void => {
    for (const item of items) {
      if (item.kind !== RELAY_KINDS.files) continue;
      const value = parse(item.data);
      if (item.channel === EDITOR_FILE_EVENT_CHANNEL) {
        const event = eventOf(value);
        if (event !== null) options.onEvent(event);
        continue;
      }
      const resolve = pending.get(item.channel);
      pending.delete(item.channel);
      resolve?.(isReply(value) ? value : FAILED);
    }
  };

  // 鍵を作り、中継へつながったら最初の通（公開鍵）を送る。つながる前の要求は、つながってから送る。
  // 出来事は鍵を作り終える前に届きうるので、受け取りは先に付け、鍵ができてから順に渡す
  const made = createRelayEndpoint("browser", { send: (text) => (socket.readyState === WebSocket.OPEN ? socket.send(text) : undefined) }, onItems);
  const opened = new Promise<void>((resolve) => {
    if (socket.readyState !== WebSocket.CONNECTING) resolve();
    else {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("close", () => resolve());
    }
  });
  socket.addEventListener("message", (event: MessageEvent) => {
    // 鍵の食い違いと改ざんは接続の誤りにする。中身はどこにも書かない
    if (typeof event.data === "string") void made.then((endpoint) => endpoint.receive(event.data as string)).catch(() => socket.close());
  });
  const ended = (endpoint: RelayEndpoint): void => {
    endpoint.close();
    finish();
    if (closed) return;
    closed = true;
    options.onClosed();
  };
  const ready = Promise.all([made, opened]).then(([endpoint]) => {
    if (socket.readyState === WebSocket.OPEN && !closed) {
      endpoint.start();
      options.onLinked();
    }
    socket.addEventListener("close", () => ended(endpoint));
    if (socket.readyState === WebSocket.CLOSED) ended(endpoint);
    return endpoint;
  });

  return {
    async request(request) {
      const endpoint = await ready;
      if (closed) return FAILED;
      const channel = nextChannel;
      nextChannel = nextChannel >= 0xffff_ffff ? 1 : nextChannel + 1;
      return await new Promise<EditorFileReply>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(channel);
          resolve(FAILED);
        }, REPLY_TIMEOUT_MS);
        pending.set(channel, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        endpoint.send({ channel, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(request)) });
      });
    },
    close() {
      closed = true;
      finish();
      socket.close();
    },
  };
}
