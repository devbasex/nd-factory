import { carryListReply, type CarryListReply, type CarryListRequest } from "@nd-factory/contracts/session-carry";
import { EDITOR_FILE_EVENT_CHANNEL, type EditorFileEvent, type EditorFileReply, type EditorFileRequest } from "@nd-factory/core/editor-files";
import { RELAY_KINDS, RELAY_LIMITS, type RelayItem } from "@nd-factory/core/editor-relay";
import type { TerminalRequest } from "@nd-factory/core/terminal-relay";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { classifyDirect } from "../shared/write-send.ts";
import { blockOfRefusal, type EditorBlock } from "./editor-state.ts";
import { connectRelay, type RelaySocketOptions } from "./relay-socket.ts";

// エディターのパネルが中継へ直につなぐ 1 本（docs/nd-factory/detail/session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// フロントのオリジンから、チケットを Sec-WebSocket-Protocol に載せてつなぎ、nd ランタイムと鍵を交わし、ファイルの操作を項目の種類 files で運ぶ。
// 別の PC で再開したときに引き継がなかったものの一覧も、項目の種類 carry で同じ 1 本に載せる。要求ごとに番号（channel）を振り、nd ランタイムは同じ番号で答える。変わった知らせは番号 0 で届く。
// ターミナルパネルの入出力も、項目の種類 terminal で同じ 1 本に載せる（番号の振り方と中身の読み方は terminal-tabs.ts）。中身は暗号文だけが中継を通る

/** 答えが来ないときに失敗とみなすまでの長さ */
const REPLY_TIMEOUT_MS = 30_000;
/** 開いたエディター。ticket は 60 秒で切れ、1 回だけ使える */
export type Opened = { readonly editor_id: string; readonly relay_url: string; readonly ticket: string };

/** 開く操作を呼び、開いたエディターか、断った理由を返す */
export async function openEditor(client: RouteClient<"R17">, place: Pick<ListRow<"session_containers.list">, "machine_id" | "session_id">): Promise<Opened | EditorBlock> {
  const reply = await client.call("session_editors.open", [place]);
  if (reply.kind === "aborted") return "failed";
  const verdict = classifyDirect(reply, false);
  // 確定したアイテムの結果は `{ ok, item }` の形
  if (verdict.kind === "confirmed") return verdict.item["item"] as Opened;
  return blockOfRefusal(verdict.kind === "rejected" ? verdict.reason : undefined);
}

const FAILED: EditorFileReply = { ok: false, error: "failed" };

/** 引き継がなかったものの一覧。left_bytes は、元の PC に残る分の大きさ（移動済みのセッションの元の PC だけが付ける） */
export type CarryList = Extract<CarryListReply, { ok: true }>;

export type FilesLink = {
  /** ファイルの操作を 1 つ送り、答えを待つ。切れたか、答えが来なければ failed を返す */
  request(request: EditorFileRequest): Promise<EditorFileReply>;
  /** 引き継がなかったものの一覧を受け取る。切れたか、答えが来なければ null */
  omitted(): Promise<CarryList | null>;
  /** ターミナルの要求を送る。答えは待たず、nd ランタイムからの項目は onTerminal で受ける。切れていれば捨てる */
  sendTerminal(channel: number, request: TerminalRequest): void;
  /** 接続を閉じる。待っている要求は failed で返す */
  close(): void;
};

export type FilesLinkOptions = Omit<RelaySocketOptions, "onItems" | "probeMs" | "probeWhen"> & {
  /** 見張るファイルが変わった */
  readonly onEvent: (event: EditorFileEvent) => void;
  /** ターミナルの項目が届いた */
  readonly onTerminal?: (channel: number, data: Uint8Array) => void;
  /** ターミナルを使っているか。使っている間は、無通信で中継が切れないように通を流す。省くと流さない */
  readonly usesTerminals?: () => boolean;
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
  const pending = new Map<number, { readonly kind: number; readonly resolve: (reply: unknown) => void }>();
  let nextChannel = 1;
  const finish = (): void => {
    const waiting = [...pending.values()];
    pending.clear();
    for (const { resolve } of waiting) resolve(null);
  };
  const onItems = (items: RelayItem[]): void => {
    for (const item of items) {
      if (item.kind === RELAY_KINDS.terminal) options.onTerminal?.(item.channel, item.data);
      if (item.kind !== RELAY_KINDS.files && item.kind !== RELAY_KINDS.carry) continue;
      const value = parse(item.data);
      if (item.channel === EDITOR_FILE_EVENT_CHANNEL) {
        const event = eventOf(value);
        if (event !== null) options.onEvent(event);
        continue;
      }
      const asked = pending.get(item.channel);
      if (asked?.kind !== item.kind) continue;
      pending.delete(item.channel);
      asked.resolve(value);
    }
  };

  const relay = connectRelay({
    relayUrl: options.relayUrl,
    ticket: options.ticket,
    connect: options.connect,
    onItems,
    onLinked: options.onLinked,
    onClosed: () => {
      finish();
      options.onClosed();
    },
    ...(options.usesTerminals === undefined ? {} : { probeMs: RELAY_LIMITS.keepAliveMs, probeWhen: options.usesTerminals }),
  });

  /** 要求を 1 つ送り、同じ番号の答えを待つ。切れたか、答えが来なければ null */
  const ask = async (kind: number, body: EditorFileRequest | CarryListRequest): Promise<unknown> => {
    const endpoint = await relay.ready;
    if (relay.closed()) return null;
    const channel = nextChannel;
    nextChannel = nextChannel >= 0xffff_ffff ? 1 : nextChannel + 1;
    return await new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(channel);
        resolve(null);
      }, REPLY_TIMEOUT_MS);
      pending.set(channel, {
        kind,
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
      });
      endpoint.send({ channel, kind, data: new TextEncoder().encode(JSON.stringify(body)) });
    });
  };

  return {
    async request(request) {
      const reply = await ask(RELAY_KINDS.files, request);
      return isReply(reply) ? reply : FAILED;
    },
    async omitted() {
      const reply = carryListReply.safeParse(await ask(RELAY_KINDS.carry, { op: "omitted" }));
      return reply.success && reply.data.ok ? reply.data : null;
    },
    sendTerminal(channel, request) {
      void relay.ready.then((endpoint) => {
        if (!relay.closed()) endpoint.send({ channel, kind: RELAY_KINDS.terminal, data: new TextEncoder().encode(JSON.stringify(request)) });
      });
    },
    close() {
      finish();
      relay.close();
    },
  };
}
