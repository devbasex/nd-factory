// セッションのエディターの中継の運び方（docs/nd-factory/detail/session-editor.md の「中継の運び方」）。ブラウザーのエディターのパネルと nd ランタイムが、
// 中継（API Gateway の WebSocket と Lambda）を挟んで、ファイルの操作を運ぶ。中継は通の中身を開かずに相手へ渡すだけで、ここは両端の部品である。
// - 8 ミリ秒の間に出た通信（項目）を 1 つの包みに束ね、400 バイトを超えたら縮め（deflate）、暗号化し、base64 にして 32,000 字ずつの通に分ける
// - 通に番号を付け、受け手が並べ直す。受け取った番号を相手へ返し（ack）、返っていない通は 32 通までしか送らない。返らない通は送り直す
// - 暗号は、つなぐたびに作る P-256 の鍵の組を最初の通（hello）で交わし、ECDH と HKDF-SHA-256 で向きごとの AES-256-GCM の鍵を作る
// フロントでも動くよう node: の組み込みを読まず、Web Crypto と CompressionStream だけを使う（sealed-code.ts と同じ決まり）

/** 運び方の数（設計の値）。API Gateway は 32 KB を超えるフレームで接続を切るので、1 通の本文を 32,000 字にし、頭の番号を足しても収める */
export const RELAY_LIMITS = {
  chunkChars: 32_000,
  windowFrames: 32,
  compressOverBytes: 400,
  bundleMs: 8,
  retransmitMs: 1_500,
  /** 中身の無い包みを流す間隔。API Gateway は無通信が 10 分続くと接続を閉じるので、1 回落ちても間に合う短さにする */
  keepAliveMs: 4 * 60_000,
  /** 1 つの包みを開いた後の大きさの上限。縮めた通で大きなメモリを取らせない */
  maxPacketBytes: 64 * 1024 * 1024,
} as const;

/** 1 通の大きさの上限（API Gateway の 1 フレーム 32 KB） */
export const RELAY_MAX_FRAME_BYTES = 32 * 1024;

export type RelaySide = "browser" | "runtime";

/** 運ぶ通信の 1 つ。channel は束ねた中の要求の番号、kind はその種類（RELAY_KINDS） */
export type RelayItem = { readonly channel: number; readonly kind: number; readonly data: Uint8Array };

/**
 * 項目の種類。ファイルの操作（files）は、一覧・読む・書く・名前の検索・中身の検索・変わった知らせを運ぶ。中身と答えの形は editor-files.ts にある。
 * 手元の Chrome の操作（browser）の中身と答えの形は browser-relay.ts にある。
 * 別の PC で再開したときに引き継がなかったものの一覧（carry）の形は、contracts の session-carry.ts にある。
 * ターミナルパネルの入出力（terminal）の形は terminal-relay.ts にある。
 * browserStream は、手元の Chrome の接続が途切れをまたいで続きを合わせる通で、形は contracts の browser-extension.ts にある。
 * 「ステータス」パネルの頼みと測った値（status）の形は、contracts の machine-status.ts にある。
 * 1〜7 は code-server の形で使っていた番号で、前の版の相手と取り違えないよう使い回さない
 */
export const RELAY_KINDS = { files: 8, terminal: 9, browser: 10, carry: 11, browserStream: 12, status: 13 } as const;

/**
 * 開くファイルと行。path はリポジトリの作業場所からの相対の path、repo はそのリポジトリ（owner/name。無ければセッションの主リポジトリ）、issue は実行の作業場所（`.worktrees/run/<番号>/`）を先に探す Issue の番号。
 * 開くファイルと行は URL に入れない（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）
 */
export type EditorFileTarget = { readonly path: string; readonly line: number; readonly issue: number | null; readonly repo?: string };
/** ファイルを開いた作業場所。worktree は実行の作業場所、main はメインの作業場所 */
export type EditorFilePlace = "worktree" | "main";

const FILE_PATH_MAX = 1_024;
const LINE_MAX = 9_999_999;

/** 作業場所からの相対の path として受けてよいか。上の階層・絶対の path・制御文字・`-` で始まる名前は受けない */
export function isWorkspacePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > FILE_PATH_MAX || path.includes("\\") || [...path].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) return false;
  return !path.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("-"));
}

/** 受けた値が、開いてよいファイルと行なら返す。path は isWorkspacePath で確かめる */
export function editorFileTarget(value: unknown): EditorFileTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const { path, line, issue } = value as Record<string, unknown>;
  if (!isWorkspacePath(path)) return null;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || line > LINE_MAX) return null;
  if (issue !== null && (typeof issue !== "number" || !Number.isInteger(issue) || issue < 1 || issue > LINE_MAX)) return null;
  return { path, line, issue };
}

/** ブラウザーが `Sec-WebSocket-Protocol` に載せる、運び方の名前。中継はこれを選んで返す */
export const EDITOR_PROTOCOL = "nd-editor.v1";
/** ブラウザーが `Sec-WebSocket-Protocol` に載せるチケットの頭（`nd-ticket.<チケット>`）。URL には入れない */
export const EDITOR_TICKET_PROTOCOL_PREFIX = "nd-ticket.";
/** nd ランタイムがチケットを載せるヘッダー */
export const EDITOR_TICKET_HEADER = "nd-editor-ticket";

export type RelayTransport = { send(text: string): void };

export type RelayEndpoint = {
  /** 最初の通（公開鍵）を送る */
  start(): void;
  /** 項目を送る列に入れる。束ねる時間の後にまとめて送る */
  send(item: RelayItem): void;
  /** 相手から届いた通を受ける。運び方の決まりに合わない通（API Gateway の誤りの知らせなど）は捨てる。鍵の食い違い・改ざんは投げる */
  receive(text: string): Promise<void>;
  /** 束ねる時間を待たずに送る */
  flush(): Promise<void>;
  /** 送る列に入れたが、相手が受け取りを返していない項目の中身の量（バイト。縮める前）。束ねるのを待つ分と、通にして送り待ちの分を含む */
  unacked(): number;
  /** 時計を止める */
  close(): void;
};

export type RelayEndpointOptions = {
  readonly bundleMs?: number;
  readonly retransmitMs?: number;
  /** この間隔で、中身の無い包みを流す。相手は項目の無い包みとして受け、受け取りを返すので、中継の両方の接続に通が流れる。省くと流さない */
  readonly keepAliveMs?: number;
  /** 今、keepAliveMs の包みを流すか。偽の間は流さず、途切れも数えない。省くといつも流す */
  readonly keepAliveWhen?: () => boolean;
  /** 鍵を交わした後、keepAliveMs の 3 回分の間、相手から何も届かなければ呼ぶ */
  readonly onSilent?: () => void;
};

export class RelayProtocolError extends Error {
  override name = "RelayProtocolError";
}

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const INFO = { browser: "nd-factory/editor-relay/v1/browser-to-runtime", runtime: "nd-factory/editor-relay/v1/runtime-to-browser" } as const;
const ITEM_HEADER_BYTES = 9;
/** 続けて何回、何も届かなければ、途切れたとみなすか */
const SILENT_TICKS = 3;
const RAW = 0;
const DEFLATED = 1;

type Subtle = typeof globalThis.crypto.subtle;
type Key = Awaited<ReturnType<Subtle["importKey"]>>;
const subtle = (): Subtle => globalThis.crypto.subtle;

/** バイト列を base64（標準の字）にする。大きな値でも引数の数の上限に当たらないよう、区切って文字にする */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export const base64url = (bytes: Uint8Array): string => toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => fromBase64(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4));

/** 項目を 1 つのバイト列に並べる。項目ごとに channel（4 バイト）・kind（1 バイト）・長さ（4 バイト）・中身 */
export function encodeItems(items: readonly RelayItem[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(items.reduce((sum, item) => sum + ITEM_HEADER_BYTES + item.data.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const item of items) {
    view.setUint32(at, item.channel);
    view.setUint8(at + 4, item.kind);
    view.setUint32(at + 5, item.data.length);
    out.set(item.data, at + ITEM_HEADER_BYTES);
    at += ITEM_HEADER_BYTES + item.data.length;
  }
  return out;
}

export function decodeItems(bytes: Uint8Array): RelayItem[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const items: RelayItem[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + ITEM_HEADER_BYTES > bytes.length) throw new RelayProtocolError("項目の頭が欠けている");
    const length = view.getUint32(at + 5);
    const end = at + ITEM_HEADER_BYTES + length;
    if (end > bytes.length) throw new RelayProtocolError("項目の中身が欠けている");
    items.push({ channel: view.getUint32(at), kind: view.getUint8(at + 4), data: bytes.slice(at + ITEM_HEADER_BYTES, end) });
    at = end;
  }
  return items;
}

async function transform(data: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = new Blob([data]).stream().pipeThrough(stream).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new RelayProtocolError("包みが大きすぎる");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** 包みの通し番号から、向きごとの鍵で 1 回だけ使う IV を作る（12 バイトの末尾 8 バイトに番号） */
function ivOf(packet: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(packet));
  return iv;
}

type Keys = { readonly send: Key; readonly receive: Key };

async function deriveKeys(side: RelaySide, privateKey: Key, own: Uint8Array<ArrayBuffer>, peer: Uint8Array<ArrayBuffer>): Promise<Keys> {
  const peerKey = await subtle().importKey("raw", peer, CURVE, false, []);
  const shared = await subtle().deriveBits({ name: "ECDH", public: peerKey }, privateKey, 256);
  const base = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  // 塩は、ブラウザーの公開鍵と nd ランタイムの公開鍵をこの順につないだもの。両端で同じ値になる
  const [browser, runtime] = side === "browser" ? [own, peer] : [peer, own];
  const salt = new Uint8Array(browser.length + runtime.length);
  salt.set(browser, 0);
  salt.set(runtime, browser.length);
  const key = async (from: RelaySide, usage: "encrypt" | "decrypt"): Promise<Key> =>
    await subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: new TextEncoder().encode(INFO[from]) }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
  const other: RelaySide = side === "browser" ? "runtime" : "browser";
  return { send: await key(side, "encrypt"), receive: await key(other, "decrypt") };
}

// 通の形。h<公開鍵>・H<公開鍵>（受けた h への返し）・d<番号>.<包みの終わりなら 1>.<受け取った番号>:<base64 の一部>・a<受け取った番号>
const DATA_FRAME = /^d(\d{1,15})\.([01])\.(\d{1,15}):([A-Za-z0-9+/=]*)$/;
const ACK_FRAME = /^a(\d{1,15})$/;
const HELLO_FRAME = /^([hH])([A-Za-z0-9_-]{87})$/;

/** bytes は、この通で終わる包みの項目の中身の量。包みの途中の通は 0 */
type Outgoing = { readonly n: number; readonly last: boolean; readonly chunk: string; readonly bytes: number; sentAt: number | null };
type Incoming = Pick<Outgoing, "n" | "last" | "chunk">;
type Timer = ReturnType<typeof setTimeout>;

/** 項目を 1 つの包みにする。大きければ縮め、暗号化して base64 の字にする */
async function sealPacket(key: Key, packet: number, items: readonly RelayItem[]): Promise<string> {
  const plain = encodeItems(items);
  const deflate = plain.length > RELAY_LIMITS.compressOverBytes;
  const body = deflate ? await transform(plain, new CompressionStream("deflate-raw"), Number.MAX_SAFE_INTEGER) : plain;
  const framed = new Uint8Array(body.length + 1);
  framed[0] = deflate ? DEFLATED : RAW;
  framed.set(body, 1);
  return toBase64(new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: ivOf(packet) }, key, framed)));
}

/** 包みを復号する。縮めたものを戻して項目に分けるのは unpack */
async function openPacket(key: Key, packet: number, text: string): Promise<Uint8Array<ArrayBuffer>> {
  const sealed = fromBase64(text);
  try {
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: ivOf(packet) }, key, sealed));
  } catch {
    throw new RelayProtocolError("包みを開けない（鍵が違うか、改ざんされた）");
  }
}

async function unpack(framed: Uint8Array<ArrayBuffer>): Promise<RelayItem[]> {
  const body = framed.subarray(1);
  return decodeItems(framed[0] === DEFLATED ? await transform(body, new DecompressionStream("deflate-raw"), RELAY_LIMITS.maxPacketBytes) : body);
}

const bytesOf = (items: readonly RelayItem[]): number => items.reduce((sum, { data }) => sum + data.length, 0);

/** 送る側。包みを通に分けて番号を付け、相手が受け取りを返すまで持ち、返らなければ送り直す。acked は、こちらが続けて受け取った番号。onDelivered は、相手が受け取った項目の中身の量で呼ぶ */
function createSender(transport: RelayTransport, retransmitMs: number, acked: () => number, onDelivered: (bytes: number) => void) {
  // 次の通の番号・次の包みの番号・相手が受け取った番号・最後に返した番号・送り待ちと返り待ちの通
  let nextFrame = 1;
  let nextPacket = 0;
  let peerAcked = 0;
  let ackSent = 0;
  const outbox: Outgoing[] = [];
  let timer: Timer | null = null;
  let closed = false;

  const stopTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const pump = (): void => {
    const now = Date.now();
    for (const frame of outbox) {
      if (frame.n - peerAcked > RELAY_LIMITS.windowFrames) break;
      if (frame.sentAt !== null && now - frame.sentAt < retransmitMs) continue;
      frame.sentAt = now;
      ackSent = acked();
      transport.send(`d${frame.n}.${frame.last ? 1 : 0}.${ackSent}:${frame.chunk}`);
    }
    if (outbox.length > 0 && timer === null && !closed) {
      timer = setTimeout(() => {
        timer = null;
        pump();
      }, retransmitMs);
    }
  };

  return {
    pump,
    async seal(key: Key, items: readonly RelayItem[]): Promise<void> {
      const text = await sealPacket(key, nextPacket, items);
      nextPacket += 1;
      for (let at = 0; at < text.length; at += RELAY_LIMITS.chunkChars) {
        const last = at + RELAY_LIMITS.chunkChars >= text.length;
        outbox.push({ n: nextFrame, last, chunk: text.slice(at, at + RELAY_LIMITS.chunkChars), bytes: last ? bytesOf(items) : 0, sentAt: null });
        nextFrame += 1;
      }
    },
    /** 送る通が無くても、受け取った番号が進んでいれば返す */
    returnAck(): void {
      if (acked() === ackSent) return;
      ackSent = acked();
      transport.send(`a${ackSent}`);
    },
    takeAck(value: number): void {
      if (value <= peerAcked) return;
      peerAcked = Math.min(value, nextFrame - 1);
      while (outbox.length > 0 && (outbox[0]?.n ?? Infinity) <= peerAcked) onDelivered(outbox.shift()?.bytes ?? 0);
      if (outbox.length === 0) stopTimer();
    },
    isWaiting: (): boolean => outbox.length > 0,
    close(): void {
      closed = true;
      stopTimer();
    },
  };
}

/** 受ける側。通を番号の順に並べ直し、包みの終わりまで揃ったら開いて onItems へ渡す */
function createReceiver(onItems: (items: RelayItem[]) => void) {
  // 次に待つ通の番号・先に届いた通・包みの途中の字・次の包みの番号
  let expected = 1;
  const early = new Map<number, Incoming>();
  let partial: string[] = [];
  let nextPacket = 0;

  const open = async (key: Key, text: string): Promise<void> => {
    const framed = await openPacket(key, nextPacket, text);
    nextPacket += 1;
    onItems(await unpack(framed));
  };

  return {
    /** 続けて受け取った通の、最後の番号 */
    acked: (): number => expected - 1,
    /** 届いた通を、順が来るまで持つ。もう受け取った番号なら何もしない */
    hold(frame: Incoming): void {
      if (frame.n < expected) return;
      // 送り手は返っていない通を 32 通までしか送らないので、それより先の番号は決まりに反する
      if (frame.n >= expected + RELAY_LIMITS.windowFrames * 2) throw new RelayProtocolError("番号が先に進みすぎている");
      early.set(frame.n, frame);
    },
    /** 次に待つ番号から続いて届いている通を並べ、包みの終わりまで揃ったら開く */
    async drain(key: Key): Promise<void> {
      for (let frame = early.get(expected); frame !== undefined; frame = early.get(expected)) {
        early.delete(expected);
        expected += 1;
        partial.push(frame.chunk);
        if (frame.last) {
          const text = partial.join("");
          partial = [];
          await open(key, text);
        }
      }
    },
  };
}

/** 束ねる時間を計る時計。計っている間の schedule は重ねず、時間が来たら onDue を 1 回呼ぶ */
function createBundleTimer(bundleMs: number, onDue: () => void) {
  let timer: Timer | null = null;
  let closed = false;
  const stop = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    schedule(): void {
      if (timer !== null || closed) return;
      timer = setTimeout(() => {
        timer = null;
        onDue();
      }, bundleMs);
    },
    stop,
    close(): void {
      closed = true;
      stop();
    },
  };
}

/** 中身の無い包みを流す時計。beat は、数え過ぎていなければ keepAliveMs ごとに呼ぶ。isReady が偽の間は数えない */
function startKeepAlive(options: RelayEndpointOptions, isReady: () => boolean, beat: () => void) {
  let silentTicks = 0;
  const tick = (): void => {
    if (!isReady() || options.keepAliveWhen?.() === false) return;
    silentTicks += 1;
    if (silentTicks > SILENT_TICKS) return options.onSilent?.();
    beat();
  };
  const timer = options.keepAliveMs === undefined ? null : setInterval(tick, options.keepAliveMs);
  return {
    /** 相手から何かが届いた。数え直す */
    heard(): void {
      silentTicks = 0;
    },
    close(): void {
      if (timer !== null) clearInterval(timer);
    },
  };
}

/** 中継の片端を作る。onItems は、包みを開いた順（送られた順）に呼ばれる */
export async function createRelayEndpoint(side: RelaySide, transport: RelayTransport, onItems: (items: RelayItem[]) => void, options: RelayEndpointOptions = {}): Promise<RelayEndpoint> {
  const pair = await subtle().generateKey(CURVE, false, ["deriveBits"]);
  const own = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  const ownText = base64url(own);
  let peerText: string | null = null;
  let keys: Keys | null = null;

  const receiver = createReceiver(onItems);
  let unacked = 0;
  const sender = createSender(transport, options.retransmitMs ?? RELAY_LIMITS.retransmitMs, receiver.acked, (bytes) => void (unacked -= bytes));
  let queue: RelayItem[] = [];
  let sending: Promise<void> = Promise.resolve();
  let receiving: Promise<void> = Promise.resolve();

  const flush = async (): Promise<void> => {
    bundle.stop();
    if (keys === null) return;
    const key = keys.send;
    const items = queue;
    queue = [];
    sending = sending.then(async () => {
      if (items.length > 0) await sender.seal(key, items);
      sender.pump();
      sender.returnAck();
    });
    await sending;
  };

  const bundle = createBundleTimer(options.bundleMs ?? RELAY_LIMITS.bundleMs, () => void flush());

  const keepAlive = startKeepAlive(options, () => keys !== null, () => {
    // 送り待ちがあるときは、その通か送り直しが流れている
    if (keys === null || sender.isWaiting()) return;
    const key = keys.send;
    sending = sending.then(async () => {
      await sender.seal(key, []);
      sender.pump();
    });
  });

  const takeHello = async (kind: string, text: string): Promise<void> => {
    if (peerText !== null) {
      if (text !== peerText) throw new RelayProtocolError("相手の公開鍵が途中で変わった");
      return;
    }
    peerText = text;
    keys = await deriveKeys(side, pair.privateKey, own, fromBase64url(text));
    // 先につないだ側の hello は、相手がまだいなくて中継が捨てている。受けた h には H で返す
    if (kind === "h") transport.send(`H${ownText}`);
    await receiver.drain(keys.receive);
    if (queue.length > 0) await flush();
  };

  /** 届いた通を、形ごとに受ける。どの形でもなければ捨てる */
  const take = async (text: string): Promise<void> => {
    const data = DATA_FRAME.exec(text);
    if (data !== null) {
      sender.takeAck(Number(data[3]));
      receiver.hold({ n: Number(data[1]), last: data[2] === "1", chunk: data[4] ?? "" });
      // 相手の公開鍵の通より先に中身の通が届いたら（中継が順を入れ替えた）、鍵を交わすまで待たせる
      if (keys !== null) await receiver.drain(keys.receive);
      bundle.schedule();
      return sender.pump();
    }
    const ack = ACK_FRAME.exec(text);
    if (ack !== null) {
      sender.takeAck(Number(ack[1]));
      return sender.pump();
    }
    const hello = HELLO_FRAME.exec(text);
    if (hello !== null) await takeHello(hello[1] ?? "", hello[2] ?? "");
  };

  return {
    start: () => transport.send(`h${ownText}`),
    send(item) {
      queue.push(item);
      unacked += item.data.length;
      if (keys !== null) bundle.schedule();
    },
    async receive(text) {
      keepAlive.heard();
      receiving = receiving.then(() => take(text));
      await receiving;
    },
    flush,
    unacked: () => unacked,
    close() {
      bundle.close();
      sender.close();
      keepAlive.close();
    },
  };
}
